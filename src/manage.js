/**
 * Management facade — every operation the management page can read
 * or perform, expressed once over the same layers the agent tools use
 * (user-actions.md: one operation, two callers; edits run through the same
 * setSemantic / deleteSemantic / writeLesson / files CAS paths).
 */

import { readdirSync as fsReaddir, statSync as fsStat, readFileSync as fsRead } from 'node:fs';

import { HISTORY_MAX_DAYS_DEFAULT, PINNED_HARD_CHARS } from './constants.js';

export function createManagementFacade({
  db, semantic, episodic, lessons, files, pinned, config, log, dataDir,
}) {
  function overview() {
    const facts = db.prepare("SELECT COUNT(*) c FROM semantic_memory WHERE is_deleted = 0 AND key NOT LIKE 'lesson.%'").get()?.c ?? 0;
    const lessonsCount = db.prepare("SELECT COUNT(*) c FROM semantic_memory WHERE is_deleted = 0 AND key LIKE 'lesson.%'").get()?.c ?? 0;
    const forgotten = db.prepare('SELECT COUNT(*) c FROM semantic_memory WHERE is_deleted = 1').get()?.c ?? 0;
    const episodes = db.prepare('SELECT COUNT(*) c FROM episodic_memories WHERE is_deleted = 0').get()?.c ?? 0;
    const episodeTombs = db.prepare('SELECT COUNT(*) c FROM episodic_memories WHERE is_deleted = 1').get()?.c ?? 0;
    const events = db.prepare('SELECT COUNT(*) c FROM memory_events').get()?.c ?? 0;
    const pins = db.prepare('SELECT COUNT(*) c FROM pinned_memories').get()?.c ?? 0;
    let historyDays = 0;
    try { historyDays = fsReaddir(files.historyDir).filter((n) => n.endsWith('.md')).length; } catch { /* none */ }
    return {
      dataDir,
      facts, lessons: lessonsCount, forgotten, episodes, episodeTombs,
      auditEvents: events, pins, historyDays,
      preferencesChars: files.readPreferences().length,
      projectsChars: files.readProjects().length,
      caps: {
        preferences: 4250, projects: 6400, lessonsRules: 37000,
        lessonsExperience: 1650, semantic: 12000, episodic: 3000,
        pinned: PINNED_HARD_CHARS, episodicMax: episodic.episodicMax,
        historyMaxDays: config.historyMaxDays ?? HISTORY_MAX_DAYS_DEFAULT,
      },
      embedding: { mode: semantic.embedder.mode, dim: semantic.embedder.dim, modelFile: semantic.embedder.mode === 'semantic' ? semantic.embedder.modelFile : null },
      decayRate: episodic.decayRateFor('[]'),
      consolidation: {
        lastMarkers: db.prepare(
          "SELECT key, value FROM memory_meta WHERE key LIKE 'consolidation_marker:%' OR key LIKE 'prefs_consolidated:%' ORDER BY key",
        ).all(),
      },
    };
  }

  function records({ kind, query, prefix, includeDeleted, offset, limit }) {
    if (kind === 'episode') {
      const clauses = [];
      const params = [];
      if (!includeDeleted) clauses.push('is_deleted = 0');
      if (query) { clauses.push('text LIKE ?'); params.push(`%${query}%`); }
      const where = clauses.length ? `WHERE ${clauses.join(' AND ')}` : '';
      const rows = db.prepare(
        `SELECT id, conversation_id, text, tags, importance, created_at, last_accessed_at, is_deleted
         FROM episodic_memories ${where} ORDER BY created_at DESC LIMIT ? OFFSET ?`,
      ).all(...params, limit, offset);
      const total = db.prepare(`SELECT COUNT(*) c FROM episodic_memories ${where}`).get(...params)?.c ?? 0;
      return { kind, rows, total };
    }
    // facts + lessons share the semantic table
    const like = kind === 'lesson' ? "key LIKE 'lesson.%'" : kind === 'fact' ? "key NOT LIKE 'lesson.%'" : null;
    const clauses = [];
    const params = [];
    if (!includeDeleted) clauses.push('is_deleted = 0');
    if (like) clauses.push(like);
    if (prefix) { clauses.push('key LIKE ?'); params.push(`${prefix.replace(/[%_]/g, '')}%`); }
    if (query) { clauses.push('(key LIKE ? OR value_json LIKE ?)'); params.push(`%${query}%`, `%${query}%`); }
    const where = clauses.length ? `WHERE ${clauses.join(' AND ')}` : '';
    const rows = db.prepare(
      `SELECT key, value_json, confidence, source, created_at, updated_at, is_deleted
       FROM semantic_memory ${where} ORDER BY updated_at DESC LIMIT ? OFFSET ?`,
    ).all(...params, limit, offset);
    const total = db.prepare(`SELECT COUNT(*) c FROM semantic_memory ${where}`).get(...params)?.c ?? 0;
    return { kind, rows, total };
  }

  function record({ kind, id }) {
    if (kind === 'episode') {
      const row = db.prepare('SELECT * FROM episodic_memories WHERE id = ?').get(id);
      if (!row) return { error: 'no such episode' };
      const revisions = db.prepare(
        'SELECT id, revision, status, operation, source, after_json, created_at FROM memory_revisions WHERE record_id = ? ORDER BY id DESC LIMIT 30',
      ).all(id);
      return { kind, row, revisions };
    }
    const row = db.prepare('SELECT * FROM semantic_memory WHERE key = ?').get(id);
    if (!row) return { error: 'no such record' };
    const revisions = db.prepare(
      'SELECT id, revision, status, operation, source, before_json, after_json, created_at FROM memory_revisions WHERE record_id = ? ORDER BY id DESC LIMIT 30',
    ).all(id);
    const events = db.prepare(
      'SELECT id, event_type, memory_type, old_value, new_value, source, created_at FROM memory_events WHERE memory_key = ? ORDER BY id DESC LIMIT 30',
    ).all(id);
    return { kind: id.startsWith('lesson.') ? 'lesson' : 'fact', row, revisions, events };
  }

  function docs() {
    return {
      preferences: { path: files.preferencesPath, content: files.readPreferences() },
      projects: { path: files.projectsPath, content: files.readProjects() },
    };
  }

  function historyDays() {
    let names = [];
    try { names = fsReaddir(files.historyDir).filter((n) => n.endsWith('.md')).sort().reverse(); } catch { /* none */ }
    return names.map((name) => {
      let size = 0;
      try { size = fsStat(files.historyDir + '/' + name).size; } catch { /* ignore */ }
      return { day: name.slice(0, -3), size };
    });
  }

  function history(day) {
    if (!/^\d{4}-\d{2}-\d{2}$/.test(day)) return { error: 'bad day' };
    let content = '';
    try { content = fsRead(files.historyDir + '/' + day + '.md'); } catch { return { error: 'no such day' }; }
    return { day, content };
  }

  function pins() {
    const rows = db.prepare(
      'SELECT session_key, kind, record_id, pinned_at, by_session FROM pinned_memories ORDER BY pinned_at DESC',
    ).all();
    const sessions = new Map();
    for (const row of rows) {
      const record = pinned.readRecord(row.kind, row.record_id);
      const list = sessions.get(row.session_key) ?? [];
      list.push({
        kind: row.kind, id: row.record_id, pinnedAt: row.pinned_at,
        bySession: row.by_session, text: record?.text ?? '(record missing)',
      });
      sessions.set(row.session_key, list);
    }
    return { sessions: [...sessions.entries()].map(([sessionKey, list]) => ({ sessionKey, pins: list })) };
  }

  function audit({ offset, limit, memoryType, eventType }) {
    const clauses = [];
    const params = [];
    if (memoryType) { clauses.push('memory_type = ?'); params.push(memoryType); }
    if (eventType) { clauses.push('event_type = ?'); params.push(eventType); }
    const where = clauses.length ? `WHERE ${clauses.join(' AND ')}` : '';
    const rows = db.prepare(
      `SELECT id, event_type, memory_type, memory_key, old_value, new_value, source, created_at
       FROM memory_events ${where} ORDER BY id DESC LIMIT ? OFFSET ?`,
    ).all(...params, limit, offset);
    const total = db.prepare(`SELECT COUNT(*) c FROM memory_events ${where}`).get(...params)?.c ?? 0;
    return { rows, total };
  }

  async function mutate(body) {
    if (config?.writesEnabled === false) return { error: 'Memory writes disabled' };
    const action = body?.action;
    switch (action) {
      case 'setFact': {
        const result = await semantic.setSemantic({
          key: body.key, value: body.value, confidence: 1.0, source: 'user_explicit',
        });
        return result.ok ? { ok: true, outcome: result.outcome } : { error: result.reason };
      }
      case 'addLesson': {
        const outcome = await lessons.writeLesson({
          rule: body.rule, negative: body.negative ?? null,
          category: body.category ?? 'knowledge', repoScope: body.repoScope ?? null,
          applies: body.applies || undefined, source: 'user_explicit',
        });
        if (!outcome.ok) return { error: outcome.code ?? outcome.reason ?? 'refused' };
        return { ok: true, outcome: outcome.outcome, key: outcome.key, winner: outcome.winner };
      }
      case 'forget': {
        const result = body.kind === 'episode'
          ? episodic.deleteEpisodic(body.id, { source: 'user_explicit' })
          : body.kind === 'lesson'
            ? lessons.deleteLesson(body.id, { source: 'user_explicit' })
            : semantic.deleteSemantic({ key: body.id, source: 'user_explicit' });
        return result.ok ? { ok: true } : { error: result.reason };
      }
      case 'restoreEpisode': {
        const result = episodic.restoreEpisodic(body.id, { source: 'user_explicit' });
        return result.ok ? { ok: true } : { error: result.reason };
      }
      case 'saveFile': {
        const path = body.file === 'preferences' ? files.preferencesPath
          : body.file === 'projects' ? files.projectsPath : null;
        if (!path) return { error: 'unknown file' };
        const current = files._readFile(path);
        const result = files.writeFileAtomic(path, String(body.content ?? ''), body.baseline !== undefined ? body.baseline : current);
        return result.ok ? { ok: true } : { error: result.reason };
      }
      case 'pin': {
        const result = pinned.pin(body.sessionKey ?? 'global', { kind: body.kind, recordId: body.id });
        return result.ok ? { ok: true } : { error: result.reason };
      }
      case 'unpin': {
        const result = pinned.unpin(body.sessionKey ?? 'global', { kind: body.kind, recordId: body.id });
        return result.ok ? { ok: true } : { error: 'pin not found' };
      }
      case 'pruneHistory': {
        const removed = files.pruneHistory(config.historyMaxDays ?? HISTORY_MAX_DAYS_DEFAULT);
        return { ok: true, removed };
      }
      default:
        return { error: `unknown action ${action}` };
    }
  }

  return { overview, records, record, docs, historyDays, history, pins, audit, mutate };
}

