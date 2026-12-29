/**
 * Lessons (learned corrections) — port of KiroCrew 0.19.0:
 * - write_lesson: vector_memory_runtime/lesson_write.py:122-823
 * - dedup: substring (lesson_write.py:586-615), topic overlap
 *   (memory_lesson_words.py:69,120-130), cosine > 0.85 (lesson_write.py:658)
 * - tiers: lesson_tiers.py (always / on_topic / unstated), authored only
 * - origin gates: memory_origin_gate.py (lesson + fact)
 * - injection: get_lessons_context (lessons.py:1010-1315) two-tier blocks
 *
 * A lesson is a semantic row with key `lesson.<md5(rule|scope)[:12]>` and a
 * mapping value {rule, category, negative, repo_scope?, applies?, ...}.
 */

import { createHash } from 'node:crypto';
import {
  LESSON_NEGATIVE_SEP, LESSON_KEY_SLUG_LEN, MAX_SHORT_STRING,
  LESSON_CONFIDENCE_USER_EXPLICIT, LESSON_CONFIDENCE_OTHER,
  LESSON_COSINE_SUPERSEDE, TOPIC_OVERLAP, SAME_ITEM_COSINE,
  LESSON_RULES_STARTUP_CAP, LESSON_EXPERIENCE_CAP,
  LESSON_TURN_MAX, LESSON_TURN_CHARS,
  LESSON_RULES_HEADER, LESSON_RULES_FOOTER,
  LESSON_EXPERIENCE_HEADER, LESSON_EXPERIENCE_FOOTER,
  LESSON_FOLD_NOTICE, LESSON_TOPIC_INDEX_NOTICE,
  LESSON_TOPIC_INDEX_CAP, LESSON_TOPIC_COSINE, LESSON_TOPIC_LABEL_WORDS,
  SOURCES,
} from './constants.js';
import {
  lessonKeywords, lessonSubjectWords, topicOverlap, foldText,
  containsInjection, queryWords, nowIso,
} from './text.js';
import { packVector, cosineBlob, unpackVector } from './embedding.js';
import { logEvent } from './db.js';

export const LESSON_OUTCOMES = {
  INSERTED: 'INSERTED',
  ENRICHED: 'ENRICHED',
  UNCHANGED: 'UNCHANGED',
  DEDUPED: 'DEDUPED',
  REFUSED: 'REFUSED',
};

export const LESSON_CATEGORIES = new Set(['tool', 'preference', 'knowledge']);
const VOLATILE_RE = [
  /you\s+are\s+running\s+(on|in|with)/i,
  /\b(current|this)\s+(model|session)\b.*\b(is|are)\b/i,
  /use\s+\w+\s+model\s+for\s+this/i,
];

export function lessonSlug(rule, repoScope) {
  const basis = repoScope ? `${rule}\u0000${repoScope}` : rule;
  return createHash('md5').update(basis).digest('hex').slice(0, LESSON_KEY_SLUG_LEN);
}

export function lessonKey(rule, repoScope) {
  return `lesson.${lessonSlug(rule, repoScope)}`;
}

/** _lesson_display_text (lessons.py:174-197). */
export function lessonDisplayText(value) {
  if (typeof value === 'string') return value;
  const rule = value?.rule ?? '';
  const negative = value?.negative ?? null;
  return negative ? `${rule}${LESSON_NEGATIVE_SEP}${negative}` : rule;
}

/** _lesson_embed_text (lessons.py:248-259): the rule only, no NOT clause. */
export function lessonEmbedText(value) {
  return typeof value === 'string' ? value : String(value?.rule ?? '');
}

function clampCategory(category) {
  const c = String(category ?? 'knowledge').toLowerCase();
  return LESSON_CATEGORIES.has(c) ? c : 'knowledge';
}

/** normalize_lesson_applies (lesson_validation.py:186-215): authored only. */
export function normalizeApplies(applies) {
  if (applies === 'always' || applies === 'on_topic') return applies;
  return undefined; // unstated — read side serves it as a standing rule
}

/** contains_volatile_lesson_fact (lesson_validation.py:83-100). */
function isVolatile(rule, negative) {
  const text = `${rule} ${negative ?? ''}`;
  return VOLATILE_RE.some((re) => re.test(text)) || containsInjection(text);
}

export class LessonLayer {
  constructor({ db, embedder, log, semantic }) {
    this.db = db;
    this.embedder = embedder;
    this.log = log;
    this.semantic = semantic;
  }

  _row(key) {
    return this.db.prepare(
      'SELECT key, value_json, confidence, source, created_at, updated_at, is_deleted, embedding FROM semantic_memory WHERE key = ?',
    ).get(key);
  }

  /** Lesson rows in scope, live, parseable (lessons.py:686-745). */
  lessonRows({ repoScope = null } = {}) {
    const rows = this.db.prepare(
      `SELECT key, value_json, confidence, source, created_at, updated_at, embedding
       FROM semantic_memory
       WHERE (key >= 'L' AND key < 'M' OR key >= 'l' AND key < 'm')
         AND key LIKE 'lesson.%' AND is_deleted = 0
       ORDER BY updated_at DESC, key`,
    ).all();
    const out = [];
    for (const row of rows) {
      let value;
      try { value = JSON.parse(row.value_json); } catch { continue; } // UNREADABLE
      if (value === null || typeof value !== 'object') {
        // legacy string form: "<rule> — NOT: <negative>"
        const sep = row.value_json.indexOf(LESSON_NEGATIVE_SEP);
        value = sep >= 0
          ? { rule: row.value_json.slice(0, sep), negative: row.value_json.slice(sep + LESSON_NEGATIVE_SEP.length) }
          : { rule: row.value_json };
      }
      const rowScope = value.repo_scope ?? null;
      if (repoScope && rowScope && rowScope !== repoScope) continue;
      if (!repoScope && rowScope) continue; // scope-local reads only
      out.push({ ...row, value, display: lessonDisplayText(value), embedText: lessonEmbedText(value) });
    }
    return out;
  }

  appliesOf(row) {
    return row.value?.applies ?? 'unstated';
  }

  /**
   * write_lesson (lesson_write.py:122-823) — refused paths, two-pass dedup,
   * tier permissions, queued supersession after commit.
   */
  async writeLesson({
    rule, negative = null, category = 'knowledge', repoScope = null,
    applies = undefined, source, trigger = null,
  }) {
    rule = String(rule ?? '').trim();
    if (!rule) return { ok: false, outcome: LESSON_OUTCOMES.REFUSED, code: 'empty_rule' };
    if (isVolatile(rule, negative)) {
      return { ok: false, outcome: LESSON_OUTCOMES.REFUSED, code: 'volatile_session_fact' };
    }
    if (rule.length > MAX_SHORT_STRING) return { ok: false, outcome: LESSON_OUTCOMES.REFUSED, code: 'rule_too_long' };
    if (negative != null) {
      negative = String(negative).trim() || null;
      if (negative && negative.length > MAX_SHORT_STRING) {
        return { ok: false, outcome: LESSON_OUTCOMES.REFUSED, code: 'negative_too_long' };
      }
    }
    const normalizedApplies = normalizeApplies(applies);
    const cleanCategory = clampCategory(category);
    const confidence = source === SOURCES.USER_EXPLICIT
      ? LESSON_CONFIDENCE_USER_EXPLICIT
      : LESSON_CONFIDENCE_OTHER;

    const candidates = this.lessonRows({ repoScope: null }).filter((row) => (row.value.repo_scope ?? null) === (repoScope ?? null));
    const ruleLower = foldText(rule);
    const ruleWords = lessonKeywords(rule);
    const ruleSubjects = lessonSubjectWords(rule);
    const submissionStanding = normalizedApplies !== 'on_topic';
    const queryVec = this.embedder?.available ? await this.embedder.tryEmbed(lessonEmbedText({ rule })) : null;

    const outranks = (row) => row.source === SOURCES.USER_EXPLICIT && source !== SOURCES.USER_EXPLICIT;
    const deferredSupersedes = [];

    // Pass 1 — exact match by stored rule text (lower), enrich, never rewrite.
    const exact = candidates.find((row) => foldText(row.value.rule ?? '') === ruleLower);
    if (exact) {
      const existingNegative = exact.value.negative ?? null;
      if ((negative == null && existingNegative) || (negative ?? '') === (existingNegative ?? '')) {
        return { ok: true, outcome: LESSON_OUTCOMES.UNCHANGED, key: exact.key, reason: 'kept_stored_clause' };
      }
      // Enrichment: attach the submitted negative; category/scope/applies/
      // trigger stay write-once (lessons.py:443-477).
      const enriched = { ...exact.value, negative: negative ?? existingNegative };
      const valueJson = JSON.stringify(enriched);
      this.db.prepare(
        `UPDATE semantic_memory SET value_json = ?, updated_at = ? WHERE key = ?`,
      ).run(valueJson, nowIso(), exact.key);
      logEvent(this.db, {
        eventType: 'update', memoryType: 'semantic', memoryKey: exact.key,
        oldValue: exact.value_json, newValue: valueJson, source,
      });
      return { ok: true, outcome: LESSON_OUTCOMES.ENRICHED, key: exact.key };
    }

    // Authority pre-pass: a pure-semantic match against a higher-authority
    // row is declined before any deletion (lesson_write.py:473-540).
    const semanticMatch = (row) => {
      if (!queryVec || !row.embedding) return 0;
      const rowVec = unpackVector(row.embedding);
      if (!rowVec) return 0;
      return cosineBlob(queryVec, row.embedding);
    };

    // Pass 2 — substring → topic → cosine, all scope-local.
    for (const row of candidates) {
      const existingLower = foldText(row.value.rule ?? '');
      const existingWords = lessonKeywords(row.value.rule ?? '');
      const existingSubjects = lessonSubjectWords(row.value.rule ?? '');
      const existingStanding = this.appliesOf(row) !== 'on_topic';
      const mayRetireExisting = submissionStanding || !existingStanding;
      const coveringRowArrivesLessOften = submissionStanding && !existingStanding;

      // substring
      if (ruleLower.includes(existingLower) && existingLower.length > 0) {
        if (outranks(row) || !mayRetireExisting || coveringRowArrivesLessOften) {
          if (!coveringRowArrivesLessOften) {
            return { ok: true, outcome: LESSON_OUTCOMES.DEDUPED, key: row.key, reason: 'substring_covered', winner: row.display };
          }
        } else {
          deferredSupersedes.push({ key: row.key, body: row.value_json, reason: 'contains' });
          break;
        }
        continue;
      }
      if (existingLower.includes(ruleLower) && ruleLower.length > 0) {
        return { ok: true, outcome: LESSON_OUTCOMES.DEDUPED, key: row.key, reason: 'substring_covered', winner: row.display };
      }

      // topic overlap ≥ 0.5 (larger side denominator); keyword-less halves
      // compare subject words (memory_lesson_words.py:106-131).
      let overlap = topicOverlap(ruleWords, existingWords);
      if (ruleWords.size === 0 && existingWords.size === 0) {
        overlap = (ruleSubjects.size > 0 && sameSet(ruleSubjects, existingSubjects)) ? 1.0 : 0.0;
      }
      if (overlap >= TOPIC_OVERLAP) {
        if (outranks(row) || !mayRetireExisting) {
          return { ok: true, outcome: LESSON_OUTCOMES.DEDUPED, key: row.key, reason: `higher_authority_overlap`, winner: row.display };
        }
        if (coveringRowArrivesLessOften) continue;
        deferredSupersedes.push({ key: row.key, body: row.value_json, reason: `${Math.round(overlap * 100)}% keyword overlap` });
        break;
      }

      // cosine > 0.85 near-duplicate (V1 behaviour), newest wins.
      const sim = semanticMatch(row);
      if (sim > LESSON_COSINE_SUPERSEDE) {
        if (outranks(row)) {
          return { ok: true, outcome: LESSON_OUTCOMES.DEDUPED, key: row.key, reason: 'semantic_similarity', winner: row.display };
        }
        deferredSupersedes.push({ key: row.key, body: row.value_json, reason: 'semantic similarity' });
        break;
      }
    }

    // Commit the new lesson, then drain the supersede queue (lesson_write.py:699-781).
    const key = lessonKey(rule, repoScope);
    const value = {
      rule, category: cleanCategory, negative: negative ?? null,
      ...(repoScope ? { repo_scope: repoScope } : {}),
      ...(normalizedApplies ? { applies: normalizedApplies } : {}),
      ...(trigger ? { trigger } : {}),
    };
    const result = await this.semantic.setSemantic({
      key, value, confidence, source,
    });
    if (!result.ok) return { ok: false, outcome: LESSON_OUTCOMES.REFUSED, code: result.code, reason: result.reason };

    for (const sup of deferredSupersedes) {
      this.semantic.deleteSemantic({
        key: sup.key, expectValueJson: sup.body, source,
        supersededBy: key, supersedeReason: sup.reason,
      });
    }

    // Commit the rule vector.
    if (queryVec) {
      this.db.prepare(
        'UPDATE semantic_memory SET embedding = ? WHERE key = ? AND value_json = ? AND is_deleted = 0',
      ).run(packVector(queryVec), key, JSON.stringify(value));
      this.semantic.invalidate(key);
    }
    return { ok: true, outcome: LESSON_OUTCOMES.INSERTED, key };
  }

  /**
   * gate_consolidation_lessons (memory_origin_gate.py:194-229): when the
   * span holds no human turn, every lesson demotes to on_topic and loses its
   * negative clause. Channel sessions are exempt (no live turn concept here —
   * the plugin passes `exempt` for non-chat sources).
   */
  static gateConsolidationLessons(lessons, { hasHumanTurn, exempt = false }) {
    if (exempt || hasHumanTurn) return lessons;
    return lessons.map((lesson) => ({
      ...lesson,
      applies: 'on_topic',
      negative: null,
    }));
  }

  /** gate_learn_add (memory_origin_gate.py:289-327). */
  static gateLearnAdd(lesson, { triggeringTurnIsHuman, hasTriggerTurn = true }) {
    if (!hasTriggerTurn) return lesson; // subagent/channel thread: unchanged
    if (triggeringTurnIsHuman) return lesson;
    return { ...lesson, applies: 'on_topic', source: SOURCES.AGENT_LEARN_ADD, dropNegative: true };
  }

  /**
   * get_lessons_context (lessons.py:1010-1315): two-tier block with budgets;
   * query-relevant findings only, withheld entirely when no wording overlaps.
   */
  renderLessonsContext({ queryText = '', rulesCap = LESSON_RULES_STARTUP_CAP, experienceCap = LESSON_EXPERIENCE_CAP } = {}) {
    const rows = this.lessonRows();
    const rules = rows.filter((row) => this.appliesOf(row) !== 'on_topic');
    const findings = rows.filter((row) => this.appliesOf(row) === 'on_topic');

    const rulesBody = renderRulesTier(rules, rulesCap);
    if (rulesBody.total > rulesCap) rulesBody.omittedNotice = true;

    let experienceBody = '';
    let experienceNotice = '';
    if (findings.length > 0) {
      const qWords = queryWords(queryText ?? '');
      const relevant = findings.filter((row) => anyWordOverlap(qWords, row));
      if (relevant.length === 0 && queryText) {
        experienceNotice = `[Withheld all ${findings.length} past findings: none of them share wording with this request. Call memory_recall to read them.]`;
      } else {
        const lines = [];
        let total = 0;
        for (const row of relevant) {
          const line = `- ${row.display}`;
          if (total + line.length > experienceCap) break;
          lines.push(line);
          total += line.length;
        }
        experienceBody = lines.join('\n');
      }
    }

    const parts = [];
    if (rulesBody.text) {
      let block = `${LESSON_RULES_HEADER}\n${rulesBody.text}\n${LESSON_RULES_FOOTER}`;
      if (rulesBody.folded > 0) block += `\n${LESSON_FOLD_NOTICE.replace('{count}', String(rulesBody.folded))}`;
      if (rulesBody.omitted > 0) {
        block += `\n[Context budget: omitted ${rulesBody.omitted} of ${rulesBody.total} retained rules above the ${rulesCap}-character rule budget. This is a BUDGET limit, not a judgement that they stopped applying: read them with memory_list or use memory_recall.]`;
      }
      parts.push(block);
    }
    if (experienceBody) {
      parts.push(`${LESSON_EXPERIENCE_HEADER}\n${experienceBody}\n${LESSON_EXPERIENCE_FOOTER}`);
    }
    if (experienceNotice) parts.push(experienceNotice);
    return parts.join('\n\n');
  }

  recallLessons(queryText, repoScope = null) {
    const terms = queryWords(queryText);
    const ranked = [];
    for (const row of this.lessonRows({ repoScope })) {
      const words = queryWords(row.value.rule ?? '');
      let hits = 0;
      for (const term of terms) if (words.has(term)) hits++;
      if (hits) ranked.push({ row, hits });
    }
    ranked.sort((a, b) => b.hits - a.hits || rankRow(a.row) - rankRow(b.row));
    return ranked.map(({ row }) => row.display);
  }

  /**
   * turn_lessons (lessons.py:1480-1562): per-message top-up, ≤3 rules and
   * ≤2000 chars, only rules sharing ≥2 rare stems with the request and not
   * shown earlier in the session.
   */
  turnLessons({ queryText, alreadyShown }) {
    const rows = this.lessonRows().filter((row) => this.appliesOf(row) !== 'on_topic');
    if (rows.length === 0) return { lines: [], shown: [] };
    const totalRows = Math.max(rows.length, 1);
    const qStems = queryWords(queryText ?? '');
    const df = new Map();
    for (const row of rows) {
      for (const w of queryWords(row.value.rule ?? '')) df.set(w, (df.get(w) ?? 0) + 1);
    }
    const scored = [];
    for (const row of rows) {
      if (alreadyShown?.has(row.key)) continue;
      const rowStems = queryWords(row.value.rule ?? '');
      const shared = [];
      for (const w of qStems) {
        if (!rowStems.has(w)) continue;
        const occurrences = df.get(w) ?? 0;
        if (occurrences <= LESSON_TURN_RARITY * totalRows && occurrences >= 1) shared.push(w);
      }
      if (shared.length < LESSON_TURN_TERMS) continue;
      scored.push({ row, weight: shared.length / Math.sqrt(rowStems.size || 1) });
    }
    scored.sort((a, b) => b.weight - a.weight);
    const lines = [];
    const shown = [];
    let total = 0;
    for (const { row } of scored) {
      if (lines.length >= LESSON_TURN_MAX) break;
      const line = `- ${row.display}`;
      if (total + line.length + 3 > LESSON_TURN_CHARS) break;
      lines.push(line);
      shown.push(row.key);
      total += line.length + 3;
    }
    return { lines, shown };
  }

  /**
   * lesson fold gate (memory_lesson_fold.py): near-duplicates (same text or
   * cosine ≥ 0.95) fold into their leader in the rules block. user_explicit
   * rows always lead.
   */
  async foldPairs(rows) {
    const leaders = [];
    const folded = [];
    for (const row of [...rows].sort((a, b) => rankRow(a) - rankRow(b))) {
      const vec = row.embedding ? unpackVector(row.embedding) : null;
      let foldedInto = null;
      for (const leader of leaders) {
        if (foldText(leader.value.rule ?? '') === foldText(row.value.rule ?? '')) { foldedInto = leader; break; }
        if (vec && leader.embedding) {
          const sim = cosineBlob(vec, leader.embedding);
          if (sim >= SAME_ITEM_COSINE) { foldedInto = leader; break; }
        }
      }
      if (foldedInto) folded.push(row);
      else leaders.push(row);
    }
    return { leaders, folded };
  }

  /** Topic index of budget-omitted rules (memory_lesson_topic_index.py). */
  renderTopicIndex(omittedRows) {
    if (!omittedRows.length) return '';
    const groups = [];
    for (const row of omittedRows) {
      const words = [...lessonKeywords(row.value.rule ?? '')].slice(0, LESSON_TOPIC_LABEL_WORDS);
      let placed = false;
      for (const group of groups) {
        if (topicOverlap(new Set(group.words), new Set(words)) >= LESSON_TOPIC_COSINE) {
          group.rows.push(row);
          placed = true;
          break;
        }
      }
      if (!placed) groups.push({ words, rows: [row] });
    }
    const lines = groups.map((g) => `- ${g.words.join(' ')} (${g.rows.length} rules)`);
    let text = lines.join('\n');
    if (text.length > LESSON_TOPIC_INDEX_CAP) text = text.slice(0, LESSON_TOPIC_INDEX_CAP);
    return LESSON_TOPIC_INDEX_NOTICE.replace('{index}', text);
  }

  deleteLesson(key, { source = SOURCES.USER_EXPLICIT } = {}) {
    const row = this._row(key);
    if (!row || row.is_deleted) return { ok: false, reason: 'not found' };
    // A person-taught rule can never be folded away by a model guess;
    // explicit forget is the one path (lesson tier guard).
    return this.semantic.deleteSemantic({ key, source });
  }

  listLessons({ limit = 50, offset = 0 } = {}) {
    const rows = this.lessonRows();
    const total = rows.length;
    return { rows: rows.slice(offset, offset + limit), total };
  }
}

function rankRow(row) {
  return row.source === SOURCES.USER_EXPLICIT ? 0 : 1;
}

function sameSet(a, b) {
  if (a.size !== b.size) return false;
  for (const w of a) if (!b.has(w)) return false;
  return true;
}

function anyWordOverlap(qWords, row) {
  if (qWords.size === 0) return false;
  const rowWords = queryWords(row.value.rule ?? '');
  for (const w of qWords) if (rowWords.has(w)) return true;
  return false;
}

/**
 * Rules tier rendering with the fold gate and authority order
 * (lessons.py:1131-1160, memory_lesson_fold.py).
 */
export function renderRulesTier(rows, cap) {
  const authoredAlways = [];
  const untagged = [];
  for (const row of rows) {
    if (row.value?.applies === 'always') authoredAlways.push(row);
    else untagged.push(row);
  }
  const ordered = [...authoredAlways, ...untagged];
  const lines = [];
  let total = 0;
  let omitted = 0;
  for (const row of ordered) {
    const line = `- ${row.display}`;
    if (total + line.length > cap) { omitted += 1; continue; }
    lines.push(line);
    total += line.length;
  }
  return { text: lines.join('\n'), total: rows.length, omitted, folded: 0 };
}
