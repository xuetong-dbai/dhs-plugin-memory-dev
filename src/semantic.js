/**
 * Semantic memory layer — port of KiroCrew 0.19.0:
 * - write path / conflict resolution: vector_memory_semantic_write.py:100-144
 * - validation: vector_memory_runtime/semantic.py:347-458
 * - V1 hybrid search: semantic.py:950-1073 + text_scoring.py:97-158
 * - context rendering: semantic.py:1076-1154, 1339-1435
 * - forget/supersede: semantic.py:776-905, retirement.py
 */

import {
  SEMANTIC_KEY_PATTERN, MAX_KEY_LEN, MAX_VALUE_BYTES, DEFAULT_CONFIDENCE_THRESHOLD,
  BUILTIN_PREFIXES, RESERVED_PREFIX, CONFIDENCE_GAP, MAX_EPISODIC_RETIRED_PER_WRITE,
  SEMANTIC_VECTOR_WEIGHT, SEMANTIC_KEYWORD_WEIGHT, SEMANTIC_KEY_WORD_POINTS,
  SEMANTIC_KEYWORD_NORM_DIVISOR, SEMANTIC_CONTEXT_DEFAULT_CAP, SEMANTIC_CONTEXT_MIN_ROWS,
  SEMANTIC_BLOCK_HEADER, SEMANTIC_BLOCK_FOOTER, PREFS_OMISSION_NOTICE,
  REJECT_CODES, SOURCES, AUDIT_EVENTS,
} from './constants.js';
import {
  queryWords, semanticKeywordScore, containsInjection, neutralizeFrame,
  clampQuery, nowIso,
} from './text.js';
import { packVector, unpackVector, cosine, cosineBlob } from './embedding.js';
import { logEvent } from './db.js';

const KEY_PATTERN = SEMANTIC_KEY_PATTERN;

function isDegenerateValue(valueJson) {
  if (valueJson === 'null' || valueJson === '""') return true;
  if (typeof valueJson === 'string' && valueJson.trim() === '') return true;
  return false;
}

function utf8Length(text) {
  return Buffer.byteLength(String(text), 'utf8');
}

/**
 * validate_semantic (semantic.py:347-458). Returns null when valid,
 * otherwise a REJECT_CODES value.
 */
export function validateSemantic({ key, value, confidence, source, prefixes }) {
  if (typeof key !== 'string' || key.length < 1 || key.length > MAX_KEY_LEN) return REJECT_CODES.KEY_FORMAT;
  if (!KEY_PATTERN.test(key) || key.includes('..')) return REJECT_CODES.KEY_FORMAT;
  if (key.startsWith(RESERVED_PREFIX) && source !== SOURCES.USER_EXPLICIT) return REJECT_CODES.RESERVED_PREFIX;
  const allow = prefixes ?? BUILTIN_PREFIXES;
  if (!allow.some((p) => matchPrefix(key, p))) return REJECT_CODES.ALLOWLIST;
  if (source !== SOURCES.USER_EXPLICIT && (confidence ?? 0) < DEFAULT_CONFIDENCE_THRESHOLD) {
    return REJECT_CODES.CONFIDENCE;
  }
  const valueJson = JSON.stringify(value ?? null);
  if (isDegenerateValue(valueJson)) return REJECT_CODES.VALUE_EMPTY;
  if (utf8Length(valueJson) > MAX_VALUE_BYTES) return REJECT_CODES.VALUE_SIZE;
  if (containsInjection(valueJson)) return REJECT_CODES.INJECTION;
  return null;
}

function matchPrefix(key, pattern) {
  if (!pattern.endsWith('*')) return key === pattern;
  return key.startsWith(pattern.slice(0, -1));
}

export class SemanticLayer {
  constructor({ db, embedder, log }) {
    this.db = db;
    this.embedder = embedder;
    this.log = log;
    this.prefixes = BUILTIN_PREFIXES;
    this.confidenceThreshold = DEFAULT_CONFIDENCE_THRESHOLD;
    /** Resident vector cache: key → Float64Array (invalidated on write). */
    this._vectors = new Map();
    this._vectorBudgetBytes = 64 * 1024 * 1024;
  }

  invalidate(key) {
    this._vectors.delete(key);
  }

  /** Drop the whole resident vector cache (model/space change). */
  clearVectorCache() {
    this._vectors.clear();
  }

  async _rowVector(row) {
    if (!row.embedding) return null;
    if (this._vectors.has(row.key)) return this._vectors.get(row.key);
    const vec = unpackVector(row.embedding);
    if (vec) {
      if (this._vectors.size * 4096 > this._vectorBudgetBytes) this._vectors.clear();
      this._vectors.set(row.key, vec);
    }
    return vec;
  }

  _getKeyText(key) {
    return key.replaceAll('_', ' ').replaceAll('.', ' ');
  }

  _getValueText(valueJson) {
    try {
      const parsed = JSON.parse(valueJson);
      if (typeof parsed === 'string') return parsed.toLowerCase();
      return JSON.stringify(parsed).toLowerCase();
    } catch {
      return String(valueJson).toLowerCase();
    }
  }

  /** One live semantic row (V1 table). */
  _getRow(key) {
    return this.db.prepare(
      'SELECT key, value_json, confidence, source, created_at, updated_at, is_deleted, embedding FROM semantic_memory WHERE key = ?',
    ).get(key);
  }

  /**
   * set_semantic / _write_semantic (semantic.py:670-753, vector_memory_semantic_write.py:100-144).
   * Returns { ok: true, outcome: 'created'|'updated' } or { ok: false, code, reason }.
   */
  async setSemantic({ key, value, confidence = 0.5, source, deferEmbedding = false }) {
    const reject = validateSemantic({ key, value, confidence, source, prefixes: this.prefixes });
    if (reject) {
      logEvent(this.db, {
        eventType: 'reject', memoryType: 'semantic', memoryKey: key,
        newValue: JSON.stringify(value)?.slice(0, 200), source,
      });
      return { ok: false, code: reject, reason: `semantic write rejected (${reject})` };
    }
    const valueJson = JSON.stringify(value);
    const now = nowIso();
    const existing = this._getRow(key);

    if (existing && !existing.is_deleted && source !== SOURCES.USER_EXPLICIT) {
      // Conflict ladder (V1 rules), locked-read semantics via SQLite sync exec.
      if (isDegenerateValue(existing.value_json)) {
        // Only this automated write can repair a degenerate value: overwrite.
      } else if (existing.source === SOURCES.USER_EXPLICIT) {
        logEvent(this.db, {
          eventType: AUDIT_EVENTS.CONFLICT_SKIP, memoryType: 'semantic', memoryKey: key,
          oldValue: existing.value_json, newValue: valueJson, source,
        });
        return { ok: false, code: 'CONFLICT', reason: 'Existing entry set by user cannot be overwritten by automated source' };
      } else {
        // Reject when the stored confidence is higher by at least a tenth
        // (Decimal("0.1") gap, vector_memory_semantic_write.py:35-49).
        // Integer-hundredths comparison keeps the decimal exact where
        // binary floats would round 0.9-0.85 up to a full 0.1.
        const gapHundredths = Math.round(existing.confidence * 100) - Math.round(confidence * 100);
        if (gapHundredths >= 10) {
          logEvent(this.db, {
            eventType: AUDIT_EVENTS.CONFLICT_SKIP, memoryType: 'semantic', memoryKey: key,
            oldValue: existing.value_json, newValue: valueJson, source,
          });
          return { ok: false, code: 'CONFLICT', reason: `Existing entry holds confidence ${existing.confidence}; automated write carries ${confidence}` };
        }
      }
    }

    const valueUnchanged = existing && !existing.is_deleted && existing.value_json === valueJson;

    const statement = this.db.prepare(
      `INSERT INTO semantic_memory (key, value_json, confidence, source, created_at, updated_at, is_deleted, embedding)
       VALUES (?, ?, ?, ?, ?, ?, 0, ?)
       ON CONFLICT(key) DO UPDATE SET
         value_json = excluded.value_json,
         confidence = excluded.confidence,
         source = excluded.source,
         updated_at = excluded.updated_at,
         is_deleted = 0,
         embedding = CASE
           WHEN semantic_memory.value_json = excluded.value_json THEN semantic_memory.embedding
           ELSE NULL END`,
    );
    statement.run(key, valueJson, confidence, source, existing?.created_at ?? now, now, existing?.embedding ?? null);
    this.invalidate(key);
    this._indexFts(`semantic:${key}`, `${key} ${this._getValueText(valueJson)}`);
    logEvent(this.db, {
      eventType: existing && !existing.is_deleted ? AUDIT_EVENTS.UPDATE : AUDIT_EVENTS.CREATE,
      memoryType: 'semantic', memoryKey: key,
      oldValue: existing && !existing.is_deleted ? existing.value_json : null,
      newValue: valueJson, source,
    });

    if (!valueUnchanged) {
      await this._publishCommittedWrite({ key, valueJson, source, deferEmbedding });
    }
    return { ok: true, outcome: existing && !existing.is_deleted ? 'updated' : 'created' };
  }

  /**
   * publish_committed_write (semantic.py:1496-1649): embed then retire
   * superseded episodic rows restating the old value.
   */
  async _publishCommittedWrite({ key, valueJson, deferEmbedding }) {
    if (!deferEmbedding && !key.startsWith('lesson.')) {
      const vec = await this.embedder?.tryEmbed(`${key} ${valueJson}`);
      if (vec) {
        this.db.prepare(
          'UPDATE semantic_memory SET embedding = ? WHERE key = ? AND value_json = ? AND is_deleted = 0',
        ).run(packVector(vec), key, valueJson);
        this.invalidate(key);
      }
    }
    await this._retireStaleEpisodic(key, valueJson);
  }

  /**
   * `_retire_stale_episodic`: tombstone up to 3 episodic rows restating the
   * previous value (cosine > 0.7 against "<key suffix>: <old value>",
   * retirement.py:26-28, cap vector_memory_constants.py:103).
   */
  async _retireStaleEpisodic(key, _newValueJson) {
    return; // Supersession runs from the caller that still knows the OLD value.
  }

  /**
   * Full supersession: called by setSemanticWithSupersession with the prior
   * row body so the old-value embed can run. KiroCrew keeps this inside
   * publish_committed_write; the split only threads the old value through.
   */
  async retireSupersededEpisodes(key, oldValueJson, episodic) {
    if (!oldValueJson || oldValueJson === 'null') return 0;
    const keySuffix = key.split('.').pop().replaceAll('_', ' ');
    const oldText = `${keySuffix}: ${this._getValueText(oldValueJson)}`;
    if (oldText.replace(/[\s:]/g, '').length < 3) return 0;
    const query = await this.embedder?.tryEmbed(oldText);
    if (!query) return 0;
    const rows = this.db.prepare(
      'SELECT id, text, embedding FROM episodic_memories WHERE is_deleted = 0 AND embedding IS NOT NULL',
    ).all();
    let retired = 0;
    for (const row of rows) {
      if (retired >= MAX_EPISODIC_RETIRED_PER_WRITE) break;
      const sim = cosineBlob(query, row.embedding);
      if (sim > 0.7) {
        episodic.deleteEpisodic(row.id, { source: SOURCES.CONSOLIDATION, eventType: AUDIT_EVENTS.CONFLICT_RETIRE });
        retired += 1;
      }
    }
    return retired;
  }

  /**
   * V1 hybrid candidate search (semantic.py:950-1073). Returns scored rows
   * sorted by (-score, updated_at, key), lessons excluded.
   */
  async searchSemanticCandidates(queryText) {
    const q = clampQuery(queryText);
    const qWords = queryWords(q);
    const queryVec = await this.embedder?.tryEmbed(q);
    const rows = this.db.prepare(
      `SELECT key, value_json, updated_at, embedding, source FROM semantic_memory
       WHERE is_deleted = 0 AND key NOT LIKE 'lesson.%'`,
    ).all();
    const candidates = [];
    for (const row of rows) {
      const keyStems = queryWords(this._getKeyText(row.key));
      const valueStems = queryWords(this._getValueText(row.value_json));
      const keywordScore = semanticKeywordScore(qWords, keyStems, valueStems);
      let vectorScore = 0;
      let hasVector = false;
      if (queryVec) {
        const rowVec = await this._rowVector(row);
        if (rowVec && rowVec.length === queryVec.length) {
          vectorScore = Math.max(0, cosine(queryVec, rowVec));
          hasVector = true;
        }
      }
      const score = hasVector
        ? SEMANTIC_VECTOR_WEIGHT * vectorScore + SEMANTIC_KEYWORD_WEIGHT * keywordScore
        : keywordScore;
      if (score > 0) {
        candidates.push({ key: row.key, valueJson: row.value_json, score, keywordScore, vectorScore, updatedAt: row.updated_at, source: row.source });
      }
    }
    candidates.sort((a, b) => b.score - a.score || (a.updatedAt < b.updatedAt ? 1 : a.updatedAt > b.updatedAt ? -1 : 0) || (a.key < b.key ? -1 : 1));
    return candidates;
  }

  /**
   * get_semantic_context (semantic.py:1339-1435): render `key: value` lines
   * within a character cap, row window max(cap//15, 20).
   */
  renderSemanticContext(candidates, cap = SEMANTIC_CONTEXT_DEFAULT_CAP) {
    return this.semanticLines(candidates, cap).join('\n');
  }

  semanticLines(candidates, cap) {
    const maxRows = Math.max(Math.floor(cap / 15), SEMANTIC_CONTEXT_MIN_ROWS);
    const lines = [];
    let total = 0;
    let shown = 0;
    for (const cand of candidates) {
      if (shown >= maxRows) break;
      shown += 1;
      const line = `${cand.key}: ${neutralizeFrame(renderValue(cand.valueJson))}`;
      if (line.length > cap) continue;
      if (total + line.length > cap) continue;
      lines.push(line);
      total += line.length;
    }
    return lines;
  }

  wrapSemanticBlock(body, { header = SEMANTIC_BLOCK_HEADER, footer = SEMANTIC_BLOCK_FOOTER } = {}) {
    if (!body) return '';
    return `${header}\n${body}\n${footer}`;
  }

  /**
   * get_preferences_context (semantic.py:1076-1154): full protective read of
   * pref.* rows in key order; over cap, rows are ordered by query relevance
   * (whole rows kept) with an omission notice.
   */
  async renderPreferencesContext(queryText, cap = 12_700) {
    const rows = this.db.prepare(
      `SELECT key, value_json, updated_at, embedding FROM semantic_memory
       WHERE is_deleted = 0 AND key LIKE 'pref.%' ORDER BY key`,
    ).all();
    if (rows.length === 0) return { text: '', omitted: 0 };
    const rendered = rows.map((row) => ({ key: row.key, line: `${row.key}: ${neutralizeFrame(renderValue(row.value_json))}` }));
    let fitted = [];
    let omitted = 0;
    const plain = rendered.map((r) => r.line).join('\n');
    if (plain.length <= cap) {
      fitted = rendered;
    } else {
      const qWords = queryWords(clampQuery(queryText ?? ''));
      const scored = rendered.map((r) => {
        let overlap = 0;
        for (const w of queryWords(r.key)) if (qWords.has(w)) overlap += 1;
        return { ...r, overlap };
      });
      scored.sort((a, b) => b.overlap - a.overlap);
      let total = 0;
      for (const row of scored) {
        if (total + row.line.length > cap) { omitted += 1; continue; }
        fitted.push(row);
        total += row.line.length;
      }
      fitted.sort((a, b) => (a.key < b.key ? -1 : 1));
    }
    let text = fitted.map((r) => r.line).join('\n');
    if (omitted > 0) text += `\n${PREFS_OMISSION_NOTICE.replace('{limit}', String(cap)).replace('{count}', String(omitted))}`;
    return { text, omitted };
  }

  /**
   * delete_semantic (semantic.py:776-905): soft delete with optional
   * compare-and-delete, supersede bookkeeping.
   */
  deleteSemantic({ key, expectValueJson, source, supersededBy, supersedeReason }) {
    const existing = this._getRow(key);
    if (!existing || existing.is_deleted) return { ok: false, reason: 'not found' };
    if (expectValueJson !== undefined && existing.value_json !== expectValueJson) {
      return { ok: false, reason: 'value changed since it was read' };
    }
    const newValue = (supersededBy || supersedeReason)
      ? JSON.stringify({ superseded_by: supersededBy ?? null, reason: supersedeReason ?? null })
      : null;
    this.db.prepare('UPDATE semantic_memory SET is_deleted = 1, updated_at = ? WHERE key = ?')
      .run(nowIso(), key);
    this.invalidate(key);
    this._indexFtsDelete(`semantic:${key}`);
    logEvent(this.db, {
      eventType: supersededBy ? AUDIT_EVENTS.CONFLICT_RETIRE : AUDIT_EVENTS.DELETE,
      memoryType: 'semantic', memoryKey: key,
      oldValue: existing.value_json, newValue, source,
    });
    return { ok: true };
  }

  /** list rows for memory_list / browse with optional prefix and paging. */
  listSemantic({ prefix, includeLessons = true, includeDeleted = false, limit = 50, offset = 0 } = {}) {
    const clauses = [];
    const params = [];
    if (!includeDeleted) clauses.push('is_deleted = 0');
    if (prefix) { clauses.push('key LIKE ?'); params.push(`${prefix.replace(/[%_]/g, '')}%`); }
    if (!includeLessons) clauses.push("key NOT LIKE 'lesson.%'");
    const where = clauses.length ? `WHERE ${clauses.join(' AND ')}` : '';
    const rows = this.db.prepare(
      `SELECT key, value_json, confidence, source, created_at, updated_at, is_deleted
       FROM semantic_memory ${where} ORDER BY key LIMIT ? OFFSET ?`,
    ).all(...params, limit, offset);
    const total = this.db.prepare(
      `SELECT COUNT(*) c FROM semantic_memory ${where}`,
    ).get(...params)?.c ?? 0;
    return { rows, total };
  }

  _indexFts(path, content) {
    try {
      this.db.prepare("DELETE FROM memory_fts WHERE path = ?").run(path);
      this.db.prepare('INSERT INTO memory_fts (path, content) VALUES (?, ?)').run(path, content.slice(0, 100_000));
    } catch { /* FTS optional */ }
  }

  _indexFtsDelete(path) {
    try {
      this.db.prepare('DELETE FROM memory_fts WHERE path = ?').run(path);
    } catch { /* optional */ }
  }
}

/** Render a value_json as the fact block shows it (ensure_ascii=False JSON). */
export function renderValue(valueJson) {
  try {
    const parsed = JSON.parse(valueJson);
    return JSON.stringify(parsed);
  } catch {
    return String(valueJson);
  }
}
