/**
 * Owner-managed markdown memory files — port of KiroCrew 0.19.0's file layer:
 * - preferences.md / projects.md: memory_files.py (wholesale replace by the
 *   consolidator, capped injection at session start)
 * - history/YYYY-MM-DD.md: memory.py:633-667 (append `#### HH:MM TZ` entries)
 *   and memory.py:887-928 (three-tier decaying render) and prune_history
 *   (memory.py:744-765, 365+ days deleted from disk).
 */

import { mkdirSync, readFileSync, writeFileSync, readdirSync, existsSync, rmSync } from 'node:fs';
import { join } from 'node:path';
import { HISTORY_FULL_DAYS, HISTORY_SUMMARY_UNTIL_DAY, HISTORY_LOOKBACK_DAYS, HISTORY_MAX_DAYS_DEFAULT } from './constants.js';

export class MemoryFiles {
  constructor(dataDir, log = () => {}) {
    this.dir = join(dataDir, 'memory');
    this.historyDir = join(this.dir, 'history');
    mkdirSync(this.historyDir, { recursive: true });
    this.log = log;
  }

  get preferencesPath() { return join(this.dir, 'preferences.md'); }
  get projectsPath() { return join(this.dir, 'projects.md'); }

  _readFile(path, cap) {
    try {
      if (!existsSync(path)) return '';
      const text = readFileSync(path, 'utf8').trim();
      if (cap && text.length > cap) return text.slice(0, cap);
      return text;
    } catch (error) {
      this.log(`failed to read ${path}: ${error?.message ?? error}`);
      return '';
    }
  }

  /** preferences.md content (injected whole at session start, cap 4,250+). */
  readPreferences(cap) {
    return this._readFile(this.preferencesPath, cap);
  }

  /** projects.md content (cap 6,400+). */
  readProjects(cap) {
    return this._readFile(this.projectsPath, cap);
  }

  /**
   * Wholesale replace by the consolidator with compare-and-swap on the
   * expected baseline (history_consolidation_pass.py:1402-1461).
   */
  writeFileAtomic(path, content, expectedBaseline = undefined) {
    if (expectedBaseline !== undefined) {
      const current = this._readFile(path);
      if (current !== expectedBaseline) {
        return { ok: false, reason: 'baseline changed since it was read' };
      }
    }
    if (!isPlausibleMemoryFile(content)) {
      return { ok: false, reason: 'implausible memory file body' };
    }
    writeFileSync(path, content, 'utf8');
    return { ok: true };
  }

  writePreferences(content, expectedBaseline) {
    return this.writeFileAtomic(this.preferencesPath, content, expectedBaseline);
  }

  writeProjects(content, expectedBaseline) {
    return this.writeFileAtomic(this.projectsPath, content, expectedBaseline);
  }

  /**
   * append_history (memory.py:633-667): `#### HH:MM TZ` + entry; a new file
   * starts with `# YYYY-MM-DD`.
   */
  appendHistory(entry, date = new Date()) {
    const day = localDayKey(date);
    const stamp = localStamp(date);
    const path = join(this.historyDir, `${day}.md`);
    let content = '';
    try {
      if (existsSync(path)) content = readFileSync(path, 'utf8');
    } catch { content = ''; }
    let next;
    if (content.startsWith(`# ${day}`)) {
      next = `${content.trimEnd()}\n\n#### ${stamp}\n${entry.trim()}\n`;
    } else {
      next = `# ${day}\n\n#### ${stamp}\n${entry.trim()}\n`;
    }
    writeFileSync(path, next, 'utf8');
    return day;
  }

  /**
   * _read_recent_history_uncached (memory.py:887-928): tiered decay render.
   * 0-13 full; 14-60 day header + first entry + "N more entries";
   * 61-180 date + entry count only; 181+ not rendered (kept on disk).
   */
  readRecentHistory(now = new Date()) {
    const parts = [];
    for (let i = 0; i < HISTORY_LOOKBACK_DAYS; i += 1) {
      const date = new Date(now.getTime() - i * 86_400_000);
      const day = localDayKey(date);
      const path = join(this.historyDir, `${day}.md`);
      let content;
      try {
        if (!existsSync(path)) continue;
        content = readFileSync(path, 'utf8');
      } catch { continue; }
      if (i < HISTORY_FULL_DAYS) {
        parts.push(content.trim());
      } else if (i < HISTORY_SUMMARY_UNTIL_DAY) {
        parts.push(summarizeDay(day, content));
      } else {
        const n = countEntries(content);
        parts.push(`# ${day}\n_${n} conversation(s)_`);
      }
    }
    return parts.join('\n\n');
  }

  /**
   * prune_history (memory.py:744-765): hard-delete files older than
   * historyMaxDays (default 365).
   */
  pruneHistory(keepDays = HISTORY_MAX_DAYS_DEFAULT) {
    const cutoff = localDayKey(new Date(Date.now() - keepDays * 86_400_000));
    let removed = 0;
    let entries = [];
    try { entries = readdirSync(this.historyDir); } catch { return 0; }
    for (const name of entries) {
      if (!name.endsWith('.md')) continue;
      const day = name.slice(0, -3);
      if (!/^\d{4}-\d{2}-\d{2}$/.test(day)) continue;
      if (day < cutoff) {
        try {
          rmSync(join(this.historyDir, name));
          removed += 1;
        } catch (error) {
          this.log(`failed to prune ${name}: ${error?.message ?? error}`);
        }
      }
    }
    return removed;
  }
}

function localDayKey(date) {
  const y = date.getFullYear();
  const m = String(date.getMonth() + 1).padStart(2, '0');
  const d = String(date.getDate()).padStart(2, '0');
  return `${y}-${m}-${d}`;
}

function localStamp(date) {
  const hh = String(date.getHours()).padStart(2, '0');
  const mm = String(date.getMinutes()).padStart(2, '0');
  const offset = -date.getTimezoneOffset();
  const sign = offset >= 0 ? '+' : '-';
  const oh = String(Math.floor(Math.abs(offset) / 60)).padStart(2, '0');
  const om = String(Math.abs(offset) % 60).padStart(2, '0');
  return `${hh}:${mm} UTC${sign}${oh}${om}`;
}

/** _summarize_day (memory.py:916-928): header + first entry + "N more entries". */
function summarizeDay(day, content) {
  const lines = content.split('\n');
  const entries = [];
  let current = null;
  for (const line of lines) {
    if (/^#{4} /.test(line)) {
      if (current) entries.push(current);
      current = { stamp: line, body: [] };
    } else if (current && line.trim()) {
      current.body.push(line);
    }
  }
  if (current) entries.push(current);
  if (entries.length === 0) return content.trim();
  const first = entries[0];
  const more = entries.length - 1;
  const body = first.body.join('\n').slice(0, 300);
  return `# ${day}\n${first.stamp}\n${body}${more > 0 ? `\n_…${more} more entries_` : ''}`;
}

/** _entry_starts count (memory.py:911-913). */
function countEntries(content) {
  let n = 0;
  for (const line of content.split('\n')) {
    if (/^#{4} /.test(line)) n += 1;
  }
  return n;
}

/** _is_plausible_memory_file (history_consolidation_pass.py): header kept, no placeholders. */
function isPlausibleMemoryFile(content) {
  if (typeof content !== 'string') return false;
  const trimmed = content.trim();
  if (trimmed.length === 0) return false;
  const lower = trimmed.toLowerCase();
  const placeholders = ['unchanged', 'no changes', 'nothing changed', 'placeholder', 'n/a'];
  if (placeholders.some((p) => lower === p)) return false;
  return trimmed.startsWith('#');
}
