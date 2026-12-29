/**
 * Agent-facing tools — the DSH surface of KiroCrew's memory tools:
 * - `memory_recall` (SDK `memory_search`, modes from memory_recall_tools.py)
 * - `learn_add` (the MCP tool the KiroCrew LLM calls to save a lesson)
 * - `memory_list` / `memory_get` / `memory_write` / `memory_forget`
 *   (dashboard Memory page operations, here as agent tools)
 * - `pinned_memory` (dashboard pin/unpin + worker-chat pinning)
 * - `memory_stats` (`kirocrew memory stats`)
 */

export function defineMemoryTools({ semantic, episodic, lessons, pinned, files, db, config, view, recall, context }) {
  const readOnly = config?.writesEnabled === false;
  return [
    {
      name: 'memory_recall',
      description: 'Search long-term memory (semantic facts, episodic fragments, learned corrections). Modes: auto (mixed, default), words (keyword holders, newest first; reports words no memory holds), meaning (embedding similarity), exact (identifier search: PR numbers, SHAs, versions), latest (newest holders of all query words), browse (keys under a prefix).',
      parameters: {
        query: { type: 'string', required: true, description: 'What to search for, 1-2000 characters' },
        mode: { type: 'string', description: 'auto, words, meaning, exact, latest or browse; default auto' },
        repoScope: { type: 'string', description: 'Auto mode: include lessons for this relative project directory' },
        topK: { type: 'number', description: 'Maximum rows for explicit modes (1-100, default 8)' },
      },
      output: { schema: { type: 'string' }, render: (_args, value) => [{ type: 'text', text: value }] },
      async execute(args) {
        const limit = args.topK ?? recall.ROW_LIMIT;
        if (!Number.isInteger(limit) || limit < 1 || limit > 100) return 'Error: topK must be an integer from 1 to 100';
        const mode = args.mode ?? 'auto';
        const query = String(args.query ?? '');
        if (!query.trim()) return 'Error: query is empty';
        switch (mode) {
          case 'words':
            return recall.wordsSearch(view, query, limit);
          case 'meaning':
            return recall.meaningSearch(view, query, semantic.embedder, limit);
          case 'exact':
            return recall.exactSearch(view, query, limit);
          case 'latest':
            return recall.latestSearch(view, query, limit);
          case 'browse':
            return recall.browseSearch(view, query, limit);
          case 'auto':
            return recall.autoRecall(view, query, semantic.embedder, undefined, args.repoScope);
          default:
            return `Error: unknown mode ${mode}; use auto, words, meaning, exact, latest or browse`;
        }
      },
    },
    {
      name: 'memory_list',
      description: 'List stored semantic memory keys (facts and lessons) with their values and metadata. Use a key prefix such as pref. or project. or lesson. to browse one family.',
      parameters: {
        prefix: { type: 'string', description: 'Key prefix to browse, e.g. pref. or lesson.' },
        includeDeleted: { type: 'boolean', description: 'Include forgotten (tombstoned) records' },
        limit: { type: 'number', description: 'Page size; default 50, max 500' },
        offset: { type: 'number', description: 'Zero-based offset for paging' },
      },
      output: { schema: { type: 'string' }, render: (_args, value) => [{ type: 'text', text: value }] },
      async execute(args) {
        const limit = Math.min(500, Math.max(1, Math.floor(args.limit ?? 50)));
        const offset = Math.max(0, Math.floor(args.offset ?? 0));
        const { rows, total } = semantic.listSemantic({
          prefix: args.prefix, includeDeleted: args.includeDeleted === true, limit, offset,
        });
        const lines = [`Total ${total} record(s), showing ${rows.length} from offset ${offset}.`];
        for (const row of rows) {
          lines.push(`[${row.is_deleted ? 'forgotten ' : ''}${row.key}] confidence=${row.confidence} source=${row.source} updated=${String(row.updated_at).slice(0, 10)}`);
          lines.push(`  ${row.value_json}`);
        }
        if (rows.length < total) lines.push(`Continue with offset ${offset + rows.length}.`);
        return lines.join('\n');
      },
    },
    {
      name: 'memory_get',
      description: 'Read one stored memory record in full: its value, provenance and revision history. Episodes are addressed by id, facts and lessons by key.',
      parameters: {
        kind: { type: 'string', required: true, description: 'fact, lesson or episode' },
        id: { type: 'string', required: true, description: 'The record key (fact/lesson) or episode id' },
      },
      output: { schema: { type: 'string' }, render: (_args, value) => [{ type: 'text', text: value }] },
      async execute(args) {
        if (args.kind === 'episode') {
          const row = db.prepare('SELECT * FROM episodic_memories WHERE id = ?').get(args.id);
          if (!row) return `Error: no episode ${args.id}`;
          const revisions = db.prepare(
            'SELECT revision, status, operation, source, created_at FROM memory_revisions WHERE record_id = ? ORDER BY id DESC LIMIT 20',
          ).all(args.id);
          return [`[episode ${row.id}] recorded ${row.created_at}${row.is_deleted ? ' (forgotten)' : ''}`,
            row.text,
            `importance=${row.importance} tags=${row.tags} last_accessed=${row.last_accessed_at ?? 'never'}`,
            revisions.length ? `Revisions: ${revisions.map((r) => `#${r.revision} ${r.operation} by ${r.source} ${String(r.created_at).slice(0, 10)}`).join('; ')}` : '',
          ].filter(Boolean).join('\n');
        }
        const row = db.prepare('SELECT * FROM semantic_memory WHERE key = ?').get(args.id);
        if (!row) return `Error: no record with key ${args.id}`;
        const revisions = db.prepare(
          'SELECT id, revision, status, operation, source, before_json, after_json, created_at FROM memory_revisions WHERE record_id = ? ORDER BY id DESC LIMIT 20',
        ).all(args.id);
        const lines = [`[${args.id}] confidence=${row.confidence} source=${row.source} created=${row.created_at} updated=${row.updated_at}${row.is_deleted ? ' (forgotten)' : ''}`,
          row.value_json];
        for (const rev of revisions) {
          lines.push(`revision #${rev.revision} ${rev.status} ${rev.operation} by ${rev.source} at ${String(rev.created_at).slice(0, 16)}${rev.after_json ? ` → ${String(rev.after_json).slice(0, 120)}` : ''}`);
        }
        return lines.join('\n');
      },
    },
    {
      name: 'memory_write',
      description: 'Write or update one semantic fact (keys look like pref.* for how the user likes to work, user.* for who they are, project.* for work context). The current user request makes this a user-explicit write: it always wins over automated consolidation writes regardless of confidence.',
      parameters: {
        key: { type: 'string', required: true, description: 'Dotted key under pref.*, project.* or user.*' },
        value: { type: 'string', required: true, description: 'The fact as a short plain value; at most 4096 UTF-8 bytes' },
        confidence: { type: 'number', description: 'Ignored for user-explicit writes; stored as 1.0' },
      },
      output: { schema: { type: 'string' }, render: (_args, value) => [{ type: 'text', text: value }] },
      async execute(args) {
        if (readOnly) return 'Error: memory writes disabled';
        const result = await semantic.setSemantic({
          key: args.key, value: args.value, confidence: 1.0, source: 'user_explicit',
        });
        if (!result.ok) return `Error: ${result.reason}`;
        return `${result.outcome === 'updated' ? 'Updated' : 'Saved'} ${args.key}.`;
      },
    },
    {
      name: 'memory_forget',
      description: 'Forget one memory record (soft delete; restorable while a tombstone remains). Facts and lessons are addressed by key, episodes by id.',
      parameters: {
        kind: { type: 'string', required: true, description: 'fact, lesson or episode' },
        id: { type: 'string', required: true, description: 'Record key or episode id' },
      },
      output: { schema: { type: 'string' }, render: (_args, value) => [{ type: 'text', text: value }] },
      async execute(args) {
        if (readOnly) return 'Error: memory writes disabled';
        const result = args.kind === 'episode'
          ? episodic.deleteEpisodic(args.id, { source: 'user_explicit' })
          : args.kind === 'lesson'
            ? lessons.deleteLesson(args.id, { source: 'user_explicit' })
            : semantic.deleteSemantic({ key: args.id, source: 'user_explicit' });
        if (!result.ok) return `Error: ${result.reason}`;
        return `Forgot ${args.kind} ${args.id}.`;
      },
    },
    {
      name: 'learn_add',
      description: 'Save a learned correction (lesson) that overrides default behavior from now on — for example when the user says "always do X" or corrects an approach. Rules longer than 500 characters are refused.',
      parameters: {
        rule: { type: 'string', required: true, description: 'The rule, at most 500 characters' },
        negative: { type: 'string', description: 'What to avoid — the NOT clause of the rule' },
        category: { type: 'string', description: 'tool, preference or knowledge; default knowledge' },
        repoScope: { type: 'string', description: 'Relative directory path when the rule is specific to one codebase' },
        applies: { type: 'string', description: 'always (standing rule) or on_topic (one specific finding); omit when unclear' },
      },
      output: { schema: { type: 'string' }, render: (_args, value) => [{ type: 'text', text: value }] },
      async execute(args) {
        if (readOnly) return 'Error: memory writes disabled';
        const outcome = await lessons.writeLesson({
          rule: args.rule,
          negative: args.negative ?? null,
          category: args.category ?? 'knowledge',
          repoScope: args.repoScope ?? null,
          applies: args.applies,
          source: 'user_explicit',
        });
        if (!outcome.ok) return `Error: ${outcome.code ?? outcome.reason}`;
        switch (outcome.outcome) {
          case 'INSERTED':
            return `Lesson saved as ${outcome.key}.`;
          case 'ENRICHED':
            return `Existing lesson ${outcome.key} enriched with the new NOT clause.`;
          case 'UNCHANGED':
            return `Lesson already stored (${outcome.key}); nothing changed.`;
          case 'DEDUPED':
            return `Covered by the stored lesson ${outcome.key}: ${outcome.winner ?? ''}`.trim();
          default:
            return 'Refused.';
        }
      },
    },
    {
      name: 'pinned_memory',
      description: 'List, pin or unpin memories that stay in front of this chat. Pass another chat you started as chat to pin onto it; the worker cannot remove those pins itself.',
      parameters: {
        op: { type: 'string', required: true, description: 'list, pin or unpin' },
        kind: { type: 'string', description: 'fact, directive or episode — required for pin/unpin' },
        id: { type: 'string', description: 'Record key or episode id — required for pin/unpin' },
        chat: { type: 'string', description: 'Session key of a worker chat you started; default is this chat' },
      },
      output: { schema: { type: 'string' }, render: (_args, value) => [{ type: 'text', text: value }] },
      async execute(args, exec) {
        if (readOnly && args.op !== 'list') return 'Error: memory writes disabled';
        const sessionKey = args.chat || exec.agent?.session?.id || 'global';
        if (args.op === 'list') {
          const pins = pinned.list(sessionKey);
          if (pins.length === 0) return 'No pinned memories.';
          return pins.map((p) => `- [${p.kind} ${p.record_id}] pinned ${new Date(p.pinned_at).toISOString().slice(0, 16)}${p.by_session ? ` by ${p.by_session}` : ''}`).join('\n');
        }
        if (args.op === 'pin') {
          const result = pinned.pin(sessionKey, { kind: args.kind, recordId: args.id, bySession: args.chat ? (exec.agent?.session?.id ?? '') : '' });
          if (!result.ok) return `Error: ${result.reason}`;
          return `Pinned [${args.kind} ${args.id}] for chat ${sessionKey}.`;
        }
        if (args.op === 'unpin') {
          const result = pinned.unpin(sessionKey, { kind: args.kind, recordId: args.id });
          if (!result.ok) return `Error: that pin does not exist.`;
          return `Unpinned [${args.kind} ${args.id}].`;
        }
        return `Error: unknown op ${args.op}`;
      },
    },
    {
      name: 'memory_stats',
      description: 'Report memory store statistics: layer counts, character budgets, decay configuration.',
      parameters: {},
      output: { schema: { type: 'string' }, render: (_args, value) => [{ type: 'text', text: value }] },
      async execute() {
        const sem = db.prepare("SELECT COUNT(*) c FROM semantic_memory WHERE is_deleted = 0 AND key NOT LIKE 'lesson.%'").get()?.c ?? 0;
        const lessons = db.prepare("SELECT COUNT(*) c FROM semantic_memory WHERE is_deleted = 0 AND key LIKE 'lesson.%'").get()?.c ?? 0;
        const epi = db.prepare('SELECT COUNT(*) c FROM episodic_memories WHERE is_deleted = 0').get()?.c ?? 0;
        const tombstones = db.prepare('SELECT COUNT(*) c FROM episodic_memories WHERE is_deleted = 1').get()?.c ?? 0;
        const prefs = files.readPreferences().length;
        const projects = files.readProjects().length;
        const lines = [
          `Semantic facts: ${sem} (per-turn cap 12,000 chars)`,
          `Lessons: ${lessons} (startup rules budget 37,000 chars)`,
          `Episodic memories: ${epi} of 10,000 (${tombstones} forgotten, restorable)`,
          `preferences.md: ${prefs} chars (cap 4,250)`,
          `projects.md: ${projects} chars (cap 6,400)`,
          `History: 14 days full / 60 summarized / 180 counted / files pruned after 365 days`,
          `Decay: rate ${episodic.decayRateFor('[]')} per day (score = cosine × (0.7 + 0.3×importance) × e^(−rate×days))`,
          `Embeddings: ${semantic.embedder.mode === 'semantic' ? 'semantic (Qwen3-Embedding-0.6B, deployed model file)' : 'lexical (lightweight; deploy the model file per docs/DEPLOY.md for semantic recall)'} (dim ${semantic.embedder.dim})`,
        ];
        return lines.join('\n');
      },
    },
  ];
}
