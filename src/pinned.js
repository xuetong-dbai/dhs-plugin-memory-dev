/**
 * Pinned memory — port of KiroCrew 0.19.0's pinned_memory.py:
 * - Pin {kind, id, incarnation, pinnedAt, by}; kinds fact/directive/episode.
 * - HARD_CHARS 30,000 budget; starter pins first, newest pinned first,
 *   greedy fit; left-out list names at most 10 records (40-char quotes) and
 *   is shown to the agent only.
 * - `[Kiro Crew pinned memory]` … `[End of pinned memory]` framing.
 * - Person-taught standing lessons are pinned automatically (autopin).
 *
 * ADAPTED: pins live in the `pinned_memories` table keyed by session
 * (KiroCrew keeps them on the transcript metadata row); incarnation tokens
 * come from the record id + content version.
 */

import { randomUUID } from 'node:crypto';
import {
  PINNED_HARD_CHARS, PINNED_LEFT_OUT_NAMED, PINNED_LEFT_OUT_QUOTE,
  PINNED_MEMORY_PREFIX, PINNED_MEMORY_FOOTER,
} from './constants.js';
import { nowIso } from './text.js';

export class PinnedMemory {
  constructor({ db, semantic, episodic, lessons, log }) {
    this.db = db;
    this.semantic = semantic;
    this.episodic = episodic;
    this.lessons = lessons;
    this.log = log;
  }

  list(sessionKey) {
    return this.db.prepare(
      `SELECT kind, record_id, incarnation, pinned_at, by_session FROM pinned_memories
       WHERE session_key = ? ORDER BY pinned_at ASC`,
    ).all(sessionKey);
  }

  pin(sessionKey, { kind, recordId, bySession = '' }) {
    if (!['fact', 'directive', 'episode'].includes(kind)) {
      return { ok: false, reason: `unknown kind ${kind}` };
    }
    const record = this.readRecord(kind, recordId);
    if (!record) return { ok: false, reason: 'record not found' };
    try {
      this.db.prepare(
        `INSERT INTO pinned_memories (session_key, kind, record_id, incarnation, pinned_at, by_session)
         VALUES (?, ?, ?, ?, ?, ?)
         ON CONFLICT(session_key, kind, record_id) DO NOTHING`,
      ).run(sessionKey, kind, recordId, record.incarnation, Date.now(), bySession);
    } catch (error) {
      return { ok: false, reason: String(error?.message ?? error) };
    }
    return { ok: true, pinned: record };
  }

  unpin(sessionKey, { kind, recordId }) {
    const info = this.db.prepare(
      'DELETE FROM pinned_memories WHERE session_key = ? AND kind = ? AND record_id = ?',
    ).run(sessionKey, kind, recordId);
    return { ok: info.changes > 0 };
  }

  /** Read one record's live text + incarnation token (pinned_memory._settle). */
  readRecord(kind, recordId) {
    if (kind === 'episode') {
      const row = this.db.prepare(
        'SELECT id, text, created_at, is_deleted FROM episodic_memories WHERE id = ?',
      ).get(recordId);
      if (!row || row.is_deleted) return null;
      return { kind, id: row.id, text: row.text, incarnation: `e:${row.id}` };
    }
    const row = this.db.prepare(
      'SELECT key, value_json, source, is_deleted FROM semantic_memory WHERE key = ?',
    ).get(recordId);
    if (!row || row.is_deleted) return null;
    const isLesson = row.key.startsWith('lesson.');
    const text = isLesson ? this._lessonText(row.value_json) : `${row.key}: ${row.value_json}`;
    return {
      kind: isLesson ? 'directive' : 'fact',
      id: row.key,
      text,
      incarnation: `s:${row.key}:${row.value_json.length}`,
    };
  }

  _lessonText(valueJson) {
    try {
      const value = JSON.parse(valueJson);
      if (value && typeof value === 'object' && value.rule) {
        return value.negative ? `${value.rule} — NOT: ${value.negative}` : value.rule;
      }
      return String(valueJson);
    } catch {
      return String(valueJson);
    }
  }

  /**
   * _settle (pinned_memory.py:689-753): drop deleted pins, follow
   * supersession chains via memory_events new_value.superseded_by.
   */
  settle(sessionKey) {
    const pins = this.list(sessionKey);
    const settled = [];
    for (const pin of pins) {
      let record = this.readRecord(pin.kind, pin.record_id);
      if (!record) {
        // Follow a supersede chain (loop-guarded).
        let current = pin.record_id;
        for (let hop = 0; hop < 8; hop += 1) {
          const event = this.db.prepare(
            `SELECT new_value FROM memory_events
             WHERE memory_key = ? AND event_type = 'conflict_retire'
             ORDER BY id DESC LIMIT 1`,
          ).get(current);
          const successor = event?.new_value ? JSON.parse(event.new_value)?.superseded_by : null;
          if (!successor) break;
          record = this.readRecord(pin.kind, successor);
          if (record) break;
          current = successor;
        }
      }
      if (record) settled.push({ ...pin, record });
    }
    return settled;
  }

  /**
   * render (pinned_memory.py:831-851) with the 30,000-char budget and
   * newest-first greedy fit; starter pins (by !== '') go first.
   */
  render(sessionKey) {
    const settled = this.settle(sessionKey);
    if (settled.length === 0) return { text: '', leftOut: [] };
    const ordered = [...settled].sort((a, b) => {
      const starter = (b.by_session ? 1 : 0) - (a.by_session ? 1 : 0);
      if (starter !== 0) return starter;
      return b.pinned_at - a.pinned_at;
    });
    const fitted = [];
    let total = PINNED_MEMORY_PREFIX.length + PINNED_MEMORY_FOOTER.length;
    const leftOut = [];
    for (const pin of ordered) {
      const line = `- [${pin.record.kind} ${pin.record.id}] ${pin.record.text}`;
      if (total + line.length <= PINNED_HARD_CHARS) {
        fitted.push(line);
        total += line.length;
      } else {
        leftOut.push(pin);
      }
    }
    if (fitted.length === 0) return { text: '', leftOut: [] };
    const parts = [PINNED_MEMORY_PREFIX, ...fitted];
    if (leftOut.length > 0) {
      const named = leftOut.slice(0, PINNED_LEFT_OUT_NAMED)
        .map((pin) => `"${pin.record.text.slice(0, 40)}"`);
      const rest = leftOut.length - named.length;
      parts.push(`[Pinned memory over its ${PINNED_HARD_CHARS}-character budget: ${leftOut.length} pin(s) were left out, most recently pinned that fit were sent. Not pinned this turn: ${named.join(', ')}${rest > 0 ? `, and ${rest} more` : ''}. Unpin records you no longer need.]`);
    }
    parts.push(PINNED_MEMORY_FOOTER);
    return { text: parts.join('\n'), leftOut: leftOut.map((pin) => pin.record.id) };
  }

  /**
   * Autopin (cron_lesson_autopin.py): a person-taught standing lesson written
   * via learn_add in this chat pins itself for the rest of the chat.
   */
  autopinLesson(sessionKey, key) {
    const record = this.readRecord('directive', key);
    if (!record) return { pinned: false };
    let applies = 'unstated';
    try {
      applies = JSON.parse(this.db.prepare('SELECT value_json FROM semantic_memory WHERE key = ?').get(key)?.value_json ?? '{}')?.applies ?? 'unstated';
    } catch { /* unstated */ }
    if (!['unstated', 'always'].includes(applies)) return { pinned: false, reason: 'on_topic finding' };
    return this.pin(sessionKey, { kind: 'directive', recordId: key });
  }
}
