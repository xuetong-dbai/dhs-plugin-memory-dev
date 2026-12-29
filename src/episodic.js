/**
 * Episodic memory layer — port of KiroCrew 0.19.0:
 * - write: vector_memory_runtime/episodic_write.py:132-573
 * - search: episodic_search.py:160-413 (two-stage filter, decay score, MMR)
 * - context: get_episodic_context (episodic_search.py:1016-1065)
 * - cap eviction: _enforce_episodic_cap (episodic_write.py:687-710)
 *
 * ADAPTED: the FAISS IndexFlatIP layer and the numpy resident scoring set
 * become a resident Float32Array matrix with the same validity discipline;
 * brute-force cosine over it is exact (IndexFlatIP is brute force too).
 */

import { randomUUID } from 'node:crypto';
import {
  EPISODIC_TEXT_MIN, EPISODIC_TEXT_MAX, DEFAULT_EPISODIC_DEDUP_THRESHOLD,
  DEDUP_MERGE_LENGTH_RATIO, DEFAULT_EPISODIC_MAX, DEFAULT_EPISODIC_LIMIT,
  EPISODIC_RELEVANCE_THRESHOLD, EPISODIC_LONG_TEXT_CHARS, EPISODIC_LONG_TEXT_THRESHOLD,
  DEFAULT_DECAY_RATE, DECAY_RATE_MIN, DECAY_RATE_MAX,
  EPISODIC_BLOCK_TEXT_CHARS, EPISODIC_CONTEXT_CAP, EPISODIC_TAGS_MAX, EPISODIC_TAG_CHARS,
  EPISODIC_BLOCK_HEADER, EPISODIC_BLOCK_FOOTER, AUDIT_EVENTS,
} from './constants.js';
import {
  recallScore, daysOldFrom, containsInjection, neutralizeFrame,
  jaccard, tokenize, selectiveKeywords, nowIso,
} from './text.js';
import { packVector, unpackVector, cosine as cosineVec, cosineBlob } from './embedding.js';
import { logEvent } from './db.js';

export const EPISODIC_WRITE_OUTCOMES = {
  WRITTEN: 'WRITTEN',
  DUPLICATE: 'DUPLICATE',
  REFUSED: 'REFUSED',
  AT_CAPACITY: 'AT_CAPACITY',
};

export class EpisodicLayer {
  constructor({ db, embedder, log }) {
    this.db = db;
    this.embedder = embedder;
    this.log = log;
    this.dedupThreshold = DEFAULT_EPISODIC_DEDUP_THRESHOLD;
    this.episodicMax = DEFAULT_EPISODIC_MAX;
    this.episodicLimit = DEFAULT_EPISODIC_LIMIT;
    this.decayRates = {};       // tag → rate; 'default' overrides 0.03
    this.conversationId = null; // set per session by the plugin
    /** Resident vector matrix cache. */
    this._matrix = null;        // { ids: [], vectors: Float32Array[] , dataVersion }
  }

  setDecayRates(rates) {
    const clean = {};
    for (const [tag, rate] of Object.entries(rates ?? {})) {
      const r = Number(rate);
      if (Number.isFinite(r)) clean[String(tag).toLowerCase()] = Math.min(DECAY_RATE_MAX, Math.max(DECAY_RATE_MIN, r));
    }
    this.decayRates = clean;
  }

  /** Drop the resident matrix (model/space change or bulk vector update). */
  invalidateVectors() {
    this._matrix = null;
  }

  /** decay_rule_for (episodic_search.py:1098-1120): multi-tag takes the slowest rate. */
  decayRateFor(tagsJson) {
    let tags = [];
    try { tags = JSON.parse(tagsJson ?? '[]'); } catch { tags = []; }
    let rate = this.decayRates?.default ?? DEFAULT_DECAY_RATE;
    for (const tag of tags) {
      const tagged = this.decayRates?.[String(tag).toLowerCase()];
      if (Number.isFinite(tagged)) rate = Math.min(rate, tagged);
    }
    return rate;
  }

  _rowAgeDays(row, nowMs) {
    return daysOldFrom(row.created_at, nowMs);
  }

  /** duplicate_episode_id (episodic_write.py:95-129): first 80 chars, case-insensitive. */
  _textPrefixDuplicate(text) {
    const prefix = text.slice(0, 80).toLowerCase();
    const row = this.db.prepare(
      `SELECT id FROM episodic_memories
       WHERE is_deleted = 0 AND LOWER(SUBSTR(text, 1, 80)) = ? LIMIT 1`,
    ).get(prefix);
    return row?.id;
  }

  /**
   * write_episodic_outcome (episodic_write.py:132-573).
   * Returns { outcome, id?, reason? }.
   */
  async writeEpisodic({ text, tags = [], importance = 0.5, source = 'consolidation', deferEmbedding = false, preserveExisting = false, conversationId }) {
    const clean = String(text ?? '').trim();
    if (clean.length < EPISODIC_TEXT_MIN || clean.length > EPISODIC_TEXT_MAX) {
      return { outcome: EPISODIC_WRITE_OUTCOMES.REFUSED, reason: `text must be ${EPISODIC_TEXT_MIN}-${EPISODIC_TEXT_MAX} chars` };
    }
    if (containsInjection(clean)) {
      logEvent(this.db, {
        eventType: 'reject', memoryType: 'episodic', memoryKey: '',
        newValue: clean.slice(0, 200), source,
      });
      return { outcome: EPISODIC_WRITE_OUTCOMES.REFUSED, reason: 'prompt-injection pattern rejected' };
    }
    const cleanTags = (tags ?? [])
      .map((t) => String(t).trim().toLowerCase().slice(0, EPISODIC_TAG_CHARS))
      .filter(Boolean)
      .slice(0, EPISODIC_TAGS_MAX);
    const imp = Math.max(0, Math.min(1, Number(importance) || 0));

    const existingId = this._textPrefixDuplicate(clean);
    if (existingId) return { outcome: EPISODIC_WRITE_OUTCOMES.DUPLICATE, id: existingId, reason: 'text prefix duplicate' };

    let embedding = null;
    if (!deferEmbedding && this.embedder?.available) {
      const vec = await this.embedder.tryEmbed(clean);
      if (vec) embedding = packVector(vec);
    }

    // Lock-free second pass (single connection): re-check prefix dup.
    const existingId2 = this._textPrefixDuplicate(clean);
    if (existingId2) return { outcome: EPISODIC_WRITE_OUTCOMES.DUPLICATE, id: existingId2, reason: 'text prefix duplicate' };

    // FAISS cosine dedup replaced by full scan over live rows with vectors.
    if (embedding) {
      const dup = await this._cosineDedup(clean, embedding, { preserveExisting });
      if (dup) return dup;
    }

    if (!preserveExisting) this._enforceEpisodicCap();

    const id = randomUUID();
    try {
      this.db.prepare(
        `INSERT INTO episodic_memories (id, conversation_id, text, embedding, tags, importance, created_at, last_accessed_at, is_deleted)
         VALUES (?, ?, ?, ?, ?, ?, ?, NULL, 0)`,
      ).run(id, conversationId ?? this.conversationId ?? null, clean, embedding, JSON.stringify(cleanTags), imp, nowIso());
      if (embedding) {
        this._matrix = null; // invalidate resident matrix
        this._indexFts(id, clean);
      }
    } catch (error) {
      return { outcome: EPISODIC_WRITE_OUTCOMES.REFUSED, reason: String(error?.message ?? error) };
    }
    logEvent(this.db, {
      eventType: AUDIT_EVENTS.CREATE, memoryType: 'episodic', memoryKey: id,
      newValue: clean.slice(0, 200), source,
    });
    return { outcome: EPISODIC_WRITE_OUTCOMES.WRITTEN, id };
  }

  /**
   * Cosine dedup (episodic_write.py:380-444): similarity > threshold refuses,
   * unless the new text is >1.2× longer, which tombstones the old row (merge).
   */
  async _cosineDedup(cleanText, embedding, { preserveExisting }) {
    const rows = this.db.prepare(
      'SELECT id, text, embedding FROM episodic_memories WHERE is_deleted = 0 AND embedding IS NOT NULL',
    ).all();
    for (const row of rows) {
      const sim = cosineBlob(unpackVector(embedding), row.embedding);
      if (sim <= this.dedupThreshold) continue;
      if (preserveExisting) {
        logEvent(this.db, {
          eventType: AUDIT_EVENTS.CONFLICT_SKIP, memoryType: 'episodic', memoryKey: row.id,
          newValue: cleanText.slice(0, 200), source: 'import',
        });
        return { outcome: EPISODIC_WRITE_OUTCOMES.DUPLICATE, id: row.id, reason: `cosine ${sim.toFixed(2)} duplicate` };
      }
      if (cleanText.length > row.text.length * DEDUP_MERGE_LENGTH_RATIO) {
        this.deleteEpisodic(row.id, { source: 'consolidation', eventType: AUDIT_EVENTS.MERGE });
        return null; // merged: proceed to write the new row
      }
      return { outcome: EPISODIC_WRITE_OUTCOMES.DUPLICATE, id: row.id, reason: `cosine ${sim.toFixed(2)} duplicate` };
    }
    return null;
  }

  /** _enforce_episodic_cap (episodic_write.py:687-710): tombstone lowest-importance oldest first. */
  _enforceEpisodicCap() {
    const count = this.db.prepare('SELECT COUNT(*) c FROM episodic_memories WHERE is_deleted = 0').get()?.c ?? 0;
    if (count < this.episodicMax) return;
    const excess = count - this.episodicMax + 1;
    const doomed = this.db.prepare(
      `SELECT id FROM episodic_memories WHERE is_deleted = 0
       ORDER BY importance ASC, created_at ASC LIMIT ?`,
    ).all(excess);
    for (const row of doomed) {
      this.db.prepare('UPDATE episodic_memories SET is_deleted = 1 WHERE id = ?').run(row.id);
      logEvent(this.db, {
        eventType: AUDIT_EVENTS.DELETE, memoryType: 'episodic', memoryKey: row.id,
        source: 'capacity',
      });
    }
    this._matrix = null;
  }

  deleteEpisodic(id, { source = 'user_explicit', eventType = AUDIT_EVENTS.DELETE } = {}) {
    const row = this.db.prepare('SELECT id, text FROM episodic_memories WHERE id = ?').get(id);
    if (!row || this.db.prepare('SELECT is_deleted FROM episodic_memories WHERE id = ?').get(id)?.is_deleted) {
      return { ok: false, reason: 'not found' };
    }
    this.db.prepare('UPDATE episodic_memories SET is_deleted = 1 WHERE id = ?').run(id);
    this._matrix = null;
    this._indexFtsDelete(id);
    logEvent(this.db, { eventType, memoryType: 'episodic', memoryKey: id, oldValue: row.text.slice(0, 200), source });
    return { ok: true };
  }

  restoreEpisodic(id, { source = 'user_explicit' } = {}) {
    const row = this.db.prepare('SELECT id FROM episodic_memories WHERE id = ? AND is_deleted = 1').get(id);
    if (!row) return { ok: false, reason: 'no tombstone' };
    this.db.prepare('UPDATE episodic_memories SET is_deleted = 0 WHERE id = ?').run(id);
    this._matrix = null;
    const text = this.db.prepare('SELECT text FROM episodic_memories WHERE id = ?').get(id)?.text ?? '';
    this._indexFts(id, text);
    logEvent(this.db, { eventType: AUDIT_EVENTS.RESTORE, memoryType: 'episodic', memoryKey: id, source });
    return { ok: true };
  }

  /**
   * search_episodic (episodic_search.py:160-413) — the V1 ladder with the
   * two-stage filter: raw-cosine relevance gate BEFORE decay scoring and MMR.
   */
  async searchEpisodic({ queryText, limit = this.episodicLimit, relevanceFilter = true, tagFilter = null }) {
    const queryVec = this.embedder?.available ? await this.embedder.tryEmbed(queryText) : null;
    const rows = this.db.prepare(
      `SELECT id, conversation_id, text, embedding, tags, importance, created_at, last_accessed_at
       FROM episodic_memories WHERE is_deleted = 0 ORDER BY created_at DESC`,
    ).all();

    let candidates = [];
    if (queryVec) {
      const nowMs = Date.now();
      for (const row of rows) {
        if (tagFilter) {
          let tags = [];
          try { tags = JSON.parse(row.tags ?? '[]'); } catch { /* ignore */ }
          if (!tags.some((t) => tagFilter.includes(t))) continue;
        }
        if (!row.embedding) continue;
        const sim = cosineBlob(queryVec, row.embedding);
        // Two-stage filter stage 1: raw cosine gate on the un-decayed value,
        // before ranking (episodic_search.py:139-157).
        if (relevanceFilter) {
          const threshold = row.text.length > EPISODIC_LONG_TEXT_CHARS
            ? EPISODIC_LONG_TEXT_THRESHOLD
            : EPISODIC_RELEVANCE_THRESHOLD;
          if (Math.round(sim * 10000) / 10000 < threshold) continue;
        }
        const rate = this.decayRateFor(row.tags);
        const daysOld = this._rowAgeDays(row, nowMs);
        const score = recallScore(sim, row.importance ?? 0.5, rate, daysOld);
        candidates.push({
          id: row.id, text: row.text, tags: row.tags, importance: row.importance,
          createdAt: row.created_at, cosineSim: Math.round(sim * 10000) / 10000,
          score: Math.round(score * 10000) / 10000, tokens: tokenize(row.text),
        });
      }
      // Stage 2: decay-adjusted score ranking then MMR diversity rerank.
      candidates.sort((a, b) => b.score - a.score);
      candidates = mmrSelect(candidates, limit);
    } else {
      // Keyword fallback layer (episodic_search.py:402-413, fts5_episodic_search):
      // no cosine_sim, no relevance gate, newest first.
      candidates = this._keywordFallback(queryText, rows, limit, tagFilter);
    }
    return candidates;
  }

  _keywordFallback(queryText, rows, limit, tagFilter) {
    const words = selectiveKeywords(queryText);
    if (words.length === 0) {
      return rows.slice(0, limit).map((row) => this._fallbackCandidate(row));
    }
    const matched = [];
    for (const row of rows) {
      if (tagFilter) {
        let tags = [];
        try { tags = JSON.parse(row.tags ?? '[]'); } catch { /* ignore */ }
        if (!tags.some((t) => tagFilter.includes(t))) continue;
      }
      const lower = row.text.toLowerCase();
      if (words.some((w) => lower.includes(w))) matched.push(this._fallbackCandidate(row));
    }
    return matched.slice(0, limit);
  }

  _fallbackCandidate(row) {
    return {
      id: row.id, text: row.text, tags: row.tags, importance: row.importance,
      createdAt: row.created_at, cosineSim: null, score: null,
      tokens: tokenize(row.text),
    };
  }

  /**
   * get_episodic_context (episodic_search.py:1016-1065): render numbered
   * lines within the 3000-char cap, per-entry 1500-char render cap.
   */
  renderEpisodicContext(candidates, cap = EPISODIC_CONTEXT_CAP) {
    const lines = [];
    let total = 0;
    candidates.forEach((cand, index) => {
      const text = neutralizeFrame(cand.text.slice(0, EPISODIC_BLOCK_TEXT_CHARS));
      const line = `${index + 1}. ${text}`;
      if (total + line.length > cap) return; // skip, keep shorter lower-ranked lines
      lines.push(line);
      total += line.length;
    });
    return lines.join('\n');
  }

  wrapEpisodicBlock(body) {
    if (!body) return '';
    return `${EPISODIC_BLOCK_HEADER}\n${body}\n${EPISODIC_BLOCK_FOOTER}`;
  }

  /** touch_last_accessed (episodic_search.py:1202-1238) with debounce. */
  touchLastAccessed(ids) {
    if (!ids.length) return;
    const now = nowIso();
    const statement = this.db.prepare(
      'UPDATE episodic_memories SET last_accessed_at = ? WHERE id = ? AND is_deleted = 0',
    );
    for (const id of ids) statement.run(now, id);
  }

  /** Brute-force vector matrix (FAISS replacement) — reserved for bulk reuse. */
  _residentMatrix() {
    if (this._matrix) return this._matrix;
    const rows = this.db.prepare(
      'SELECT id, embedding FROM episodic_memories WHERE is_deleted = 0 AND embedding IS NOT NULL',
    ).all();
    const vectors = rows.map((r) => unpackVector(r.embedding)).filter(Boolean);
    this._matrix = { ids: rows.map((r) => r.id), vectors };
    return this._matrix;
  }

  _indexFts(path, content) {
    try {
      this.db.prepare('DELETE FROM memory_fts WHERE path = ?').run(path);
      this.db.prepare('INSERT INTO memory_fts (path, content) VALUES (?, ?)').run(path, content.slice(0, 100_000));
    } catch { /* optional */ }
  }

  _indexFtsDelete(path) {
    try {
      this.db.prepare('DELETE FROM memory_fts WHERE path = ?').run(path);
    } catch { /* optional */ }
  }
}

/** MMR select over scored episodic candidates (Jaccard diversity, λ=0.6). */
function mmrSelect(candidates, limit) {
  if (candidates.length === 0) return [];
  const maxScore = Math.max(...candidates.map((c) => c.score ?? 0));
  const denom = maxScore > 0 ? maxScore : 1;
  const lambda = 0.6;
  const penalty = 1 - lambda;
  const remaining = [...candidates];
  const picked = [];
  const out = [];
  while (remaining.length > 0 && out.length < limit) {
    let bestIdx = 0;
    let bestVal = -Infinity;
    for (let i = 0; i < remaining.length; i += 1) {
      const cand = remaining[i];
      let maxSim = 0;
      for (const p of picked) {
        const sim = jaccard(cand.tokens, p.tokens);
        if (sim > maxSim) maxSim = sim;
      }
      const mmr = lambda * ((cand.score ?? 0) / denom) - penalty * maxSim;
      if (mmr > bestVal) { bestVal = mmr; bestIdx = i; }
    }
    const [chosen] = remaining.splice(bestIdx, 1);
    picked.push(chosen);
    out.push(chosen);
  }
  return out;
}

export { cosineVec };
