/**
 * Conversation consolidator — port of KiroCrew 0.19.0's two-path state
 * machine (history_consolidation.py, history_consolidation_pass.py,
 * history_consolidation_memory.py, history_consolidation_span.py,
 * consolidation_defer.py, memory_fact_origin_gate.py, memory_origin_gate.py).
 *
 * Faithful behaviors:
 * - prefs path at 30 messages; its own offset (`prefs_consolidated`), never
 *   advances the history marker (history_consolidation_pass.py:1626-1628).
 * - history path on idle (default 3h) or session end; durable marker +
 *   sub-offset with generation, 5-attempt budget, 900s→86400s exponential
 *   backoff, environment failures do not consume the budget.
 * - prompt budget 65,536 render chars, message-aligned chunking, head
 *   slices (≤8) for one oversized message.
 * - extraction caps 20 semantic / 10 episodic / 10 lessons; value ≤ 2,000
 *   chars refused whole; deletes withheld for keys the model never saw.
 * - fact origin gate: spans with no human turn never write pref.* or user.*
 *   facts, deletes, or preferences.md; lesson origin gate demotes lessons.
 * - defer_unattended_consolidation (120 rows / 24h force).
 *
 * ADAPTED: the transcript source is the plugin's consolidation_messages
 * buffer (see db.js); the cross-process lease collapses to a single-process
 * gate (a DSH host is one process); `rotation_generation` is the buffer's
 * prune counter.
 */

import {
  MAX_SEMANTIC_PER_CONSOLIDATION, MAX_EPISODIC_PER_CONSOLIDATION, MAX_LESSONS_PER_CONSOLIDATION,
  MAX_CONSOLIDATION_SEMANTIC_VALUE_CHARS, SEMANTIC_PROMPT_CAP_PER_CONSOLIDATION,
  PREFS_CONSOLIDATION_MESSAGE_THRESHOLD, HISTORY_IDLE_HOURS_DEFAULT,
  DEFER_UNATTENDED_ROW_LIMIT, DEFER_UNATTENDED_AGE_HOURS,
  SOURCES,
} from './constants.js';
import { metaGet, metaSet, logEvent } from './db.js';
import { nowIso } from './text.js';

export const CONSOLIDATION_EMPTY = 'empty';
export const CONSOLIDATION_STALE = 'stale';
export const CONSOLIDATION_DEFERRED = 'deferred';
export const CONSOLIDATION_BUSY = 'busy';
export const CONSOLIDATION_REFUSED = 'refused';
export const CONSOLIDATION_OK = 'ok';

const PROMPT_BUDGET_CHARS = 64 * 1024;
const MAX_HEAD_SLICES = 8;
const MAX_ATTEMPTS = 5;
const BACKOFF_BASE_SECS = 900.0;
const BACKOFF_MAX_SECS = 86_400.0;
const STALE_RETRY_SECS = 300.0;
const PREFS_RESEED_MAX_ROWS = 4 * 30;
const PASSES_PER_TRIGGER = 8;

const PERSON_FACTS_RULE = `Facts about the person (the human user) go under "pref.*" (how they like to work) or "user.*" (who they are: role, language, long-lived facts). Work progress, task status, findings about the work itself go under "project.*".`;

const HISTORY_ENTRY_PROMPT = `"history_entry": A concise paragraph (2-5 sentences) summarizing what happened. Use local time [YYYY-MM-DD HH:MM]. Focus on decisions, outcomes, facts. If nothing worth remembering happened (no decision, outcome or fact), return an empty string "" and never a placeholder such as "No substantive conversation occurred". A scheduled or automated run that did real work still gets an entry.`;

const SEMANTIC_PROMPT = `"semantic": Array of structured facts to remember long-term. Each: {"key": "<dotted.key>", "value": <json_value>, "confidence": 0.0-1.0, "delete": false}. Rules: keys must start with pref.*, project.*, or user.* (e.g. pref.color, user.favorite_language, project.name). confidence 1.0 = user stated, 0.8-0.9 = clearly implied, <0.8 = uncertain (rejected). value must be a JSON primitive (string, number, boolean) — NOT objects or arrays. Each value is at most 2000 characters: a longer one is refused whole, never shortened, so split a long fact into separate keys yourself, one fact per key. IMPORTANT: Check existing semantic memory above. If a key already covers the same topic, UPDATE that key instead of creating a new one. Do NOT create near-duplicate keys ... To DELETE a stale/invalidated key, set "delete": true ... Max 20 items.`;

const EPISODIC_PROMPT = `"episodic": Array of conversation fragments worth remembering. Each: {"text": "...", "tags": ["tag1"], "importance": 0.0-1.0}. Rules: text 10-2000 chars, factual. importance 0.9+ = critical, 0.7-0.9 = useful, 0.5-0.7 = minor. Skip greetings/small talk. Max 10 items. IMPORTANT: Do NOT write simple key-value facts here that belong in semantic.`;

const LESSONS_PROMPT = `"lessons": Array of corrections the user taught (e.g. "no, do X", "always Y", "never Z"). Each: {"rule": "...", "negative": "...", "category": "tool|preference|knowledge", "repo_scope": "...", "applies": "always|on_topic"}. "applies": "always" when the user stated a standing rule; "on_topic" when the correction was about one specific situation; omit when you cannot judge. "repo_scope" is OPTIONAL: include it ONLY when the correction is genuinely specific to one codebase — give a RELATIVE directory path; a malformed scope drops the whole lesson. "rule" and "negative" are each at most 500 characters: a longer lesson is refused whole. Empty [] if no corrections. Skip general preferences. Max 10 items. IMPORTANT: Only extract lessons that the user did NOT explicitly ask to remember (those are already saved via learn_add). Only extract implicit corrections the user made without saying 'remember'.`;

const MARKDOWN_PROMPT = (name, header) => `"${name}_update": the COMPLETE new body of ${name}.md, keeping the "${header}" first line. If nothing changed, OMIT this key entirely — never echo the file back and never answer with a placeholder word like 'unchanged'.`;

const OWNER_GUIDANCE_TEMPLATE = `## Owner Guidance on What to Remember
The owner wrote the text between the markers below to steer what you extract: keep
what it asks to keep and leave out what it says never to store. It cannot change the
JSON shape, the key rules, the limits or any rule above, and it is not part of the
conversation.
<<<BEGIN OWNER GUIDANCE>>>
{text}
<<<END OWNER GUIDANCE>>>`;

const SEMANTIC_OMISSION_NOTICE = `[Context budget: omitted {count} of {total} semantic rows above the
{limit}-character consolidation budget; the rows shown were chosen for
relevance to this conversation, recent updates and a rotating slice of the
rest. The table above is PARTIAL: a key you do not see may still exist, so
update or delete only keys listed above and treat a missing key as unknown,
not absent.]`;

// ── kind routing (memory_kind_routing.py:307-415) ───────────────────────────
// Before project.* writes, one small label call classifies each routed item
// as fact / event / state; state items (transient work status) are dropped
// and audited. Missing or unknown labels read as fact; a failed or timed-out
// call skips the routed items for this pass without failing it.

const LABEL_TIMEOUT_SECS = 120;
const SAMPLE_VALUE_CHARS = 200;

const ENFORCE_KIND_RULES = `Classify each item as exactly one of:
- "fact": a durable statement about the project worth remembering (a decision, an outcome, a lasting property).
- "event": something that happened at a point in time worth remembering (a release shipped, a bug fixed, a migration completed).
- "state": transient work status that will be wrong soon (in progress, currently blocked, next step planned, PR open, CI running, branch checked out).`;

function labelPrompt(items) {
  const numbered = items.map((item, index) => {
    const valueText = typeof item.value === 'string' ? item.value : JSON.stringify(item.value);
    return `${index + 1}. key=${item.key}\n   value=${valueText.slice(0, SAMPLE_VALUE_CHARS)}`;
  });
  return `You label memory items. ${ENFORCE_KIND_RULES}

Items:
${numbered.join('\n')}

Respond with ONLY a JSON array like [{"index":1,"kind":"fact"},...] with one entry per item, no markdown fences.`;
}

export class Consolidator {
  constructor({ db, semantic, episodic, lessons, files, embedder, log, config }) {
    this.db = db;
    this.semantic = semantic;
    this.episodic = episodic;
    this.lessons = lessons;
    this.files = files;
    this.embedder = embedder;
    this.log = log;
    this.config = config ?? {};
    /** In-flight session keys (single-process gate; consolidation_gate.py). */
    this._busy = new Set();
  }

  // ── Transcript buffer (ADAPTED; see db.js) ────────────────────────────────

  appendMessage(sessionKey, { role, text, isHuman = false, tools = [] }) {
    if (!this._persistenceEnabled()) return;
    this.db.prepare(
      `INSERT INTO consolidation_messages (session_key, role, text, is_human, tools, created_at)
       VALUES (?, ?, ?, ?, ?, ?)`,
    ).run(sessionKey, role, String(text ?? '').slice(0, 20_000), isHuman ? 1 : 0,
      tools.join(', '), nowIso());
  }

  messageCount(sessionKey) {
    const marker = Number(metaGet(this.db, `consolidation_marker:${sessionKey}`)?.split(':')[0] ?? 0);
    const prefsFloor = Number(metaGet(this.db, `prefs_consolidated:${sessionKey}`)?.split(':')[0] ?? 0);
    const row = this.db.prepare(
      'SELECT COUNT(*) c, MAX(seq) m FROM consolidation_messages WHERE session_key = ?',
    ).get(sessionKey);
    return { total: row?.c ?? 0, maxSeq: row?.m ?? 0, historyOffset: marker, prefsFloor };
  }

  /** Messages after `offset`, oldest first, up to budget, message-aligned. */
  _readSpan(sessionKey, offset, budget = PROMPT_BUDGET_CHARS) {
    const rows = this.db.prepare(
      `SELECT seq, role, text, is_human, tools, created_at FROM consolidation_messages
       WHERE session_key = ? AND seq > ? ORDER BY seq ASC`,
    ).all(sessionKey, offset);
    const rendered = [];
    let total = 0;
    let count = 0;
    let hasHuman = false;
    let lastSeq = offset;
    for (const row of rows) {
      const tools = row.tools ? ` [tools: ${row.tools}]` : '';
      const line = `[${row.created_at.slice(0, 16)}] ${row.role.toUpperCase()}${tools}: ${row.text}`;
      if (total + line.length > budget && count > 0) break;
      rendered.push({ seq: row.seq, line, isHuman: row.is_human === 1 });
      total += line.length;
      count += 1;
      lastSeq = row.seq;
      if (row.is_human === 1) hasHuman = true;
    }
    return { rendered, total, lastSeq, hasHuman };
  }

  // ── Prefs path (30 messages) ──────────────────────────────────────────────

  /** maybe_consolidate → _threshold_pass (history_consolidation.py:809-961). */
  async maybeConsolidate(sessionKey, callLLM) {
    if (!this._persistenceEnabled()) return null;
    // seq is global and sparse. Only count this session's rows after the cursor.
    const { historyOffset, prefsFloor } = this.messageCount(sessionKey);
    let floor = Math.max(historyOffset, prefsFloor);
    if (!prefsFloor) {
      const previous = this.db.prepare(
        'SELECT seq FROM consolidation_messages WHERE session_key = ? AND seq > ? ORDER BY seq DESC LIMIT 1 OFFSET ?',
      ).get(sessionKey, floor, PREFS_RESEED_MAX_ROWS);
      if (previous) floor = previous.seq;
    }
    const pending = this.db.prepare(
      'SELECT COUNT(*) n FROM consolidation_messages WHERE session_key = ? AND seq > ?',
    ).get(sessionKey, floor).n;
    if (pending < PREFS_CONSOLIDATION_MESSAGE_THRESHOLD) return null;
    return this.consolidate(sessionKey, callLLM, { includeHistory: false, prefsFloor: floor });
  }

  /** check_idle_sessions sweep entry (history_consolidation.py:1109-1184). */
  async consolidateIdle(sessionKey, callLLM, now = Date.now()) {
    if (!this._persistenceEnabled()) return null;
    const idleHours = Number(this.config.historyIdleHours ?? HISTORY_IDLE_HOURS_DEFAULT);
    const state = this.messageCount(sessionKey);
    if (state.maxSeq <= state.historyOffset) return null;
    const lastActivity = this._lastActivity(sessionKey);
    if (lastActivity && now - lastActivity < idleHours * 3_600_000) return null;
    return this.consolidate(sessionKey, callLLM, { includeHistory: true, prefsFloor: state.prefsFloor });
  }

  /** consolidate_session end hook (history_consolidation.py:1252-1278). */
  async consolidateSessionEnd(sessionKey, callLLM) {
    const state = this.messageCount(sessionKey);
    if (state.maxSeq <= state.historyOffset) return null;
    return this.consolidate(sessionKey, callLLM, { includeHistory: true, prefsFloor: state.prefsFloor });
  }

  _lastActivity(sessionKey) {
    const row = this.db.prepare(
      'SELECT created_at FROM consolidation_messages WHERE session_key = ? ORDER BY seq DESC LIMIT 1',
    ).get(sessionKey);
    if (!row) return null;
    return Date.parse(row.created_at);
  }

  _persistenceEnabled() {
    return (this.config.persistenceEnabled ?? true) && (this.config.writesEnabled ?? true);
  }

  // ── One pass ──────────────────────────────────────────────────────────────

  /**
   * One consolidation pass (history_consolidation_pass.py end to end).
   * includeHistory=false is the prefs-only path.
   */
  async consolidate(sessionKey, callLLM, { includeHistory, prefsFloor = 0 }) {
    if (!this._persistenceEnabled()) return null;
    if (this._busy.has(sessionKey)) return CONSOLIDATION_BUSY;
    this._busy.add(sessionKey);
    try {
      const offset = includeHistory
        ? this.messageCount(sessionKey).historyOffset
        : prefsFloor;

      // Durable retry budget (consolidation_marker_keys.py; 5 attempts).
      const attempts = Number(metaGet(this.db, `consolidation_attempts:${sessionKey}`) ?? 0);
      const retryAt = Number(metaGet(this.db, `consolidation_retry_at:${sessionKey}`) ?? 0);
      if (attempts >= MAX_ATTEMPTS) {
        // Abandon this span at the whole pending prefix; new messages and the
        // rotation reset the budget (history_consolidation_pass.py:464-622).
        const pending = this.messageCount(sessionKey);
        this._markHistory(sessionKey, pending.maxSeq);
        metaSet(this.db, `consolidation_attempts:${sessionKey}`, '0');
        metaSet(this.db, `consolidation_retry_at:${sessionKey}`, '0');
        this.log(`consolidation span for ${sessionKey} abandoned after ${MAX_ATTEMPTS} attempts`);
        return CONSOLIDATION_EMPTY;
      }
      if (Date.now() < retryAt) {
        return CONSOLIDATION_REFUSED;
      }

      const span = this._readSpan(sessionKey, offset);
      if (span.rendered.length === 0) return CONSOLIDATION_EMPTY;

      // defer_unattended_consolidation (consolidation_defer.py:24-73).
      if ((this.config.deferUnattendedConsolidation ?? false)
        && !span.hasHuman
        && span.rendered.length < DEFER_UNATTENDED_ROW_LIMIT
        && this._oldestRowAgeHours(sessionKey, offset) < DEFER_UNATTENDED_AGE_HOURS) {
        return CONSOLIDATION_DEFERRED;
      }

      const prompt = this._buildPrompt(span, { includeHistory });
      let answerText;
      try {
        answerText = await callLLM(prompt);
      } catch (error) {
        // Environment failure: widen the retry window, do not consume budget.
        metaSet(this.db, `consolidation_retry_at:${sessionKey}`,
          String(Date.now() + Math.min(BACKOFF_MAX_SECS, BACKOFF_BASE_SECS * 2 ** attempts) * 1000));
        this.log(`consolidation LLM call failed: ${error?.message ?? error}`);
        return CONSOLIDATION_EMPTY;
      }

      let parsed;
      try {
        parsed = parseJsonAnswer(answerText);
      } catch {
        this._noteFailedAttempt(sessionKey);
        return CONSOLIDATION_EMPTY;
      }

      const written = await this._applyResult(sessionKey, parsed, { includeHistory, span, callLLM });

      // Advance offsets. Prefs path never touches the history marker
      // (history_consolidation_pass.py:1626-1628).
      if (includeHistory) {
        this._markHistory(sessionKey, span.lastSeq);
        metaSet(this.db, `consolidation_attempts:${sessionKey}`, 0);
        metaSet(this.db, `consolidation_retry_at:${sessionKey}`, '0');
      } else {
        metaSet(this.db, `prefs_consolidated:${sessionKey}`, String(span.lastSeq));
      }
      return { result: CONSOLIDATION_OK, written };
    } finally {
      this._busy.delete(sessionKey);
    }
  }

  _oldestRowAgeHours(sessionKey, offset) {
    const row = this.db.prepare(
      'SELECT created_at FROM consolidation_messages WHERE session_key = ? AND seq > ? ORDER BY seq ASC LIMIT 1',
    ).get(sessionKey, offset);
    if (!row) return 0;
    return (Date.now() - Date.parse(row.created_at)) / 3_600_000;
  }

  _noteFailedAttempt(sessionKey) {
    const attempts = Number(metaGet(this.db, `consolidation_attempts:${sessionKey}`) ?? 0) + 1;
    metaSet(this.db, `consolidation_attempts:${sessionKey}`, String(attempts));
    const backoff = Math.min(BACKOFF_MAX_SECS, BACKOFF_BASE_SECS * 2 ** (attempts - 1));
    metaSet(this.db, `consolidation_retry_at:${sessionKey}`, String(Date.now() + backoff * 1000));
  }

  _markHistory(sessionKey, seq) {
    metaSet(this.db, `consolidation_marker:${sessionKey}`, String(seq));
    // Prune already-consolidated rows to bound the buffer.
    this.db.prepare(
      'DELETE FROM consolidation_messages WHERE session_key = ? AND seq <= ?',
    ).run(sessionKey, seq);
  }

  // ── Prompt construction (history_consolidation_pass.py:817-1041) ─────────

  _buildPrompt(span, { includeHistory }) {
    const parts = [];
    const keys = [];
    if (includeHistory) { keys.push('1. "history_entry"'); }
    keys.push(`${keys.length + 1}. "semantic"`);
    keys.push(`${keys.length + 1}. "episodic"`);
    if (includeHistory) {
      keys.push(`${keys.length + 1}. "lessons"`);
      keys.push(`${keys.length + 1}. "preferences_update"`);
      keys.push(`${keys.length + 1}. "projects_update"`);
    }
    parts.push(`You are a memory consolidation agent. Process this conversation and return a
JSON object with these keys:

${keys.join('\n')}

## The Person
${PERSON_FACTS_RULE}`);

    // ## Current Semantic Memory (≤65,536 chars, PARTIAL notice).
    const table = this._semanticTableBlock();
    if (table) parts.push(`## Current Semantic Memory\n${table}`);

    const prefs = this.files.readPreferences();
    if (includeHistory && prefs) parts.push(`## Current Preferences\n${prefs}`);
    const projects = this.files.readProjects();
    if (includeHistory && projects) parts.push(`## Current Projects\n${projects}`);

    const guidance = (this.config.extractionInstructions ?? '').trim();
    if (guidance) parts.push(OWNER_GUIDANCE_TEMPLATE.replace('{text}', guidance.slice(0, 2000)));

    parts.push(`## Conversation to Process\n${span.rendered.map((r) => r.line).join('\n')}`);

    const schemaKeys = [];
    if (includeHistory) schemaKeys.push(HISTORY_ENTRY_PROMPT);
    schemaKeys.push(SEMANTIC_PROMPT);
    schemaKeys.push(EPISODIC_PROMPT);
    if (includeHistory) {
      schemaKeys.push(LESSONS_PROMPT);
      schemaKeys.push(MARKDOWN_PROMPT('preferences', '# User Preferences'));
      schemaKeys.push(MARKDOWN_PROMPT('projects', '# Active Projects'));
    }
    parts.push(`Key definitions:\n\n${schemaKeys.map((k, i) => `${i + 1}. ${k}`).join('\n\n')}`);
    parts.push('Respond with ONLY valid JSON, no markdown fences.');
    return parts.join('\n\n');
  }

  /** _bounded_semantic_table (vector_memory_constants.py:21-71): three pools + rotation. */
  _semanticTableBlock() {
    const rows = this.db.prepare(
      `SELECT key, value_json, updated_at FROM semantic_memory WHERE is_deleted = 0 ORDER BY key`,
    ).all();
    if (rows.length === 0) return '';
    const lines = rows.map((row) => `${row.key}: ${row.value_json}`);
    let total = lines.reduce((sum, line) => sum + line.length + 1, 0);
    if (total <= SEMANTIC_PROMPT_CAP_PER_CONSOLIDATION) return lines.join('\n');

    // Newest-first pool then fill; keep the PARTIAL notice semantics.
    const kept = [];
    let budget = SEMANTIC_PROMPT_CAP_PER_CONSOLIDATION;
    const byNewest = [...rows].sort((a, b) => (a.updated_at < b.updated_at ? 1 : -1));
    let omitted = 0;
    for (const row of byNewest) {
      const line = `${row.key}: ${row.value_json}`;
      if (budget - line.length - 1 < 0) { omitted += 1; continue; }
      kept.push(line);
      budget -= line.length + 1;
    }
    kept.sort((a, b) => (a < b ? -1 : 1));
    const notice = SEMANTIC_OMISSION_NOTICE
      .replace('{count}', String(omitted))
      .replace('{total}', String(rows.length))
      .replace('{limit}', String(SEMANTIC_PROMPT_CAP_PER_CONSOLIDATION));
    return `${kept.join('\n')}\n${notice}`;
  }

  // ── Write-back (history_consolidation_memory.py) ─────────────────────────

  /**
   * `_route_project_items` (memory_kind_routing.py:376-434): one small label
   * call for the routed project.* items. Missing/unknown labels read as
   * fact; a failed, malformed, or timed-out call skips ALL routed items for
   * this pass (`without_routed`) instead of failing it. State items are
   * dropped with a WORK_STATE audit row each.
   */
  async _routeProjectItems(routed, callLLM) {
    if (routed.length === 0) return [];
    if (!callLLM) return []; // no model available: skip routed items
    try {
      const label = await new Promise((resolve, reject) => {
        const timer = setTimeout(() => reject(new Error('label call timed out')), LABEL_TIMEOUT_SECS * 1000);
        callLLM(labelPrompt(routed)).then(resolve, reject).finally(() => clearTimeout(timer));
      });
      const labels = parseJsonArrayAnswer(label);
      const list = Array.isArray(labels) ? labels : [];
      const allowed = [];
      for (let index = 0; index < routed.length; index += 1) {
        const entry = list.find((l) => Number(l?.index) === index + 1);
        const kind = typeof entry?.kind === 'string' ? entry.kind.toLowerCase() : 'fact';
        if (kind === 'state') {
          logEvent(this.db, {
            eventType: 'reject', memoryType: 'semantic', memoryKey: routed[index].key,
            newValue: String(typeof routed[index].value === 'string' ? routed[index].value : JSON.stringify(routed[index].value)).slice(0, 200),
            source: 'kind_routing',
          });
          continue;
        }
        allowed.push(routed[index]); // 'fact' | 'event' | unknown → write
      }
      return allowed;
    } catch (error) {
      this.log(`kind routing label call failed; skipping ${routed.length} project.* item(s) this pass: ${error?.message ?? error}`);
      return [];
    }
  }

  async _applyResult(sessionKey, parsed, { includeHistory, span, callLLM }) {
    const written = { history: false, semantic: 0, episodic: 0, lessons: 0, markdown: 0 };

    if (includeHistory && typeof parsed.history_entry === 'string' && parsed.history_entry.trim()) {
      this.files.appendHistory(parsed.history_entry.trim());
      written.history = true;
    }

    // Semantic items with gates.
    const semanticItems = Array.isArray(parsed.semantic) ? parsed.semantic.slice(0, MAX_SEMANTIC_PER_CONSOLIDATION) : [];
    const seenKeys = new Set(this.db.prepare(
      `SELECT key FROM semantic_memory WHERE is_deleted = 0`,
    ).all().map((r) => r.key));

    // Kind routing (memory_kind_routing.py:262-284): before writing, the
    // project.* create/update items go through one label call; state items
    // are dropped and audited.
    const writable = [];
    for (const item of semanticItems) {
      if (!item || typeof item !== 'object') continue;
      const key = typeof item.key === 'string' ? item.key.trim() : '';
      if (!key) continue;
      if (item.delete === true) {
        // _withhold_unseen_deletes: only keys the model saw may be deleted.
        if (seenKeys.has(key)) {
          this.semantic.deleteSemantic({ key, source: SOURCES.CONSOLIDATION });
        }
        continue;
      }
      if (typeof item.value === 'string' && item.value.length > MAX_CONSOLIDATION_SEMANTIC_VALUE_CHARS) {
        logEvent(this.db, {
          eventType: 'reject', memoryType: 'semantic', memoryKey: key,
          newValue: item.value.slice(0, 200), source: SOURCES.CONSOLIDATION,
        });
        continue;
      }
      const value = ['string', 'number', 'boolean'].includes(typeof item.value) ? item.value : null;
      if (value === null) continue;
      // fact_origin_gate (memory_fact_origin_gate.py): no human turn in the
      // span → pref.*/user.* writes and deletes are withheld entirely.
      const personKey = key.startsWith('pref.') || key.startsWith('user.');
      if (personKey && !span.hasHuman) continue;
      writable.push({ key, value, confidence: Number(item.confidence) });
    }

    const routed = (this.config.kindRouting ?? 'enforce') === 'enforce'
      ? writable.filter((item) => item.key.startsWith('project.'))
      : [];
    const unrouted = writable.filter((item) => !routed.includes(item));
    const routedAllowed = await this._routeProjectItems(routed, callLLM);

    for (const item of [...unrouted, ...routedAllowed]) {
      const confidence = Number.isFinite(item.confidence) ? item.confidence : 0.8;
      await this.semantic.setSemantic({
        key: item.key, value: item.value, confidence, source: SOURCES.CONSOLIDATION,
      });
      written.semantic += 1;
    }

    // Episodic items.
    const episodicItems = Array.isArray(parsed.episodic) ? parsed.episodic.slice(0, MAX_EPISODIC_PER_CONSOLIDATION) : [];
    for (const item of episodicItems) {
      if (!item || typeof item.text !== 'string') continue;
      const outcome = await this.episodic.writeEpisodic({
        text: item.text,
        tags: Array.isArray(item.tags) ? item.tags : [],
        importance: Number(item.importance ?? 0.5),
        source: SOURCES.CONSOLIDATION,
        conversationId: sessionKey,
      });
      if (outcome.outcome === 'WRITTEN') written.episodic += 1;
    }

    // Lessons with the origin gate (memory_origin_gate.py:194-229).
    if (this.config.lessonExtractionEnabled ?? true) {
      const lessonItems = Array.isArray(parsed.lessons) ? parsed.lessons.slice(0, MAX_LESSONS_PER_CONSOLIDATION) : [];
      const gated = this.lessons.constructor.gateConsolidationLessons(lessonItems, {
        hasHumanTurn: span.hasHuman,
      });
      for (const lesson of gated) {
        if (!lesson || typeof lesson.rule !== 'string') continue;
        const outcome = await this.lessons.writeLesson({
          rule: lesson.rule,
          negative: lesson.negative ?? null,
          category: lesson.category ?? 'knowledge',
          repoScope: typeof lesson.repo_scope === 'string' && lesson.repo_scope.trim() ? lesson.repo_scope.trim() : null,
          applies: lesson.applies,
          source: SOURCES.CONSOLIDATION,
        });
        if (outcome.ok && outcome.outcome === 'INSERTED') written.lessons += 1;
      }
    }

    // Markdown CAS writes (V1 files).
    if (includeHistory) {
      if (typeof parsed.preferences_update === 'string' && !span.withheldPreferences) {
        if (!span.hasHuman && (this.config.factOriginGate ?? 'enforce') === 'enforce') {
          // preferences_update withheld: no human turn.
        } else {
          const outcome = this.files.writePreferences(parsed.preferences_update, this.files.readPreferences());
          if (outcome.ok) written.markdown += 1;
        }
      }
      if (typeof parsed.projects_update === 'string') {
        const outcome = this.files.writeProjects(parsed.projects_update, this.files.readProjects());
        if (outcome.ok) written.markdown += 1;
      }
    }
    return written;
  }
}

/** Parse the model's JSON answer, tolerating fences. */
export function parseJsonAnswer(text) {
  const raw = String(text ?? '').trim();
  const withoutFences = raw
    .replace(/^```(?:json)?\s*/i, '')
    .replace(/```\s*$/, '')
    .trim();
  const start = withoutFences.indexOf('{');
  const end = withoutFences.lastIndexOf('}');
  if (start < 0 || end <= start) throw new Error('no JSON object in answer');
  return JSON.parse(withoutFences.slice(start, end + 1));
}

/** Parse the label call's JSON array answer, tolerating fences. */
export function parseJsonArrayAnswer(text) {
  const raw = String(text ?? '').trim();
  const withoutFences = raw
    .replace(/^```(?:json)?\s*/i, '')
    .replace(/```\s*$/, '')
    .trim();
  const start = withoutFences.indexOf('[');
  const end = withoutFences.lastIndexOf(']');
  if (start < 0 || end <= start) throw new Error('no JSON array in answer');
  return JSON.parse(withoutFences.slice(start, end + 1));
}
