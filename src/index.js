/**
 * KiroCrew memory for DeepSeek Harness — plugin entry.
 *
 * Wires the reproduced KiroCrew 0.19.0 memory system into the Host:
 * - `ctx.tools.register()` for the agent-facing tools (memory_recall,
 *   memory_list, memory_get, memory_write, memory_forget, learn_add,
 *   pinned_memory, memory_stats).
 * - `ctx.systemPrompt.section()` carries the session-start memory block
 *   (preferences / projects / history / facts / lessons), refreshed by a
 *   background rebuild — sections resolve synchronously, so the section
 *   returns the last good snapshot (KiroCrew refreshes a session's snapshot
 *   once when its memory changes).
 * - `ctx.on('agent/pre-step')` appends the per-message block (episodic
 *   top-8 ≤3000 chars, per-turn lessons ≤3 ≤2000 chars, pinned memory on
 *   the first step) as a sourced user-role snapshot — the same mechanism
 *   the shipped `dsh-time-context` plugin uses.
 * - `ctx.on('session/event')` feeds the consolidator's transcript buffer.
 * - `ctx.timer` drives the 3h-idle history consolidation sweep, the 30-
 *   message prefs consolidation after each turn, daily history pruning and
 *   the startup-block refresh.
 */

import { homedir } from 'node:os';
import { randomUUID } from 'node:crypto';
import { join } from 'node:path';

import { openDatabase, metaGet, metaSet } from './db.js';
import { EmbeddingProvider, PRIORITY_BULK } from './embedding.js';
import { packVector } from './embedding.js';
import { SemanticLayer } from './semantic.js';
import { EpisodicLayer } from './episodic.js';
import { LessonLayer } from './lessons.js';
import { MemoryFiles } from './files.js';
import { Consolidator } from './consolidation.js';
import { PinnedMemory } from './pinned.js';
import { ContextBuilder } from './context.js';
import { createManagementFacade } from './manage.js';
import { createMemoryApi } from './api.js';
import { defineMemoryTools } from './tools.js';
import * as recallModule from './recall.js';

export const name = 'kirocrew-memory';

export const inject = ['tools', 'systemPrompt', 'llm', 'timer', 'webServer', 'connection'];

/**
 * Schemastery-compatible Config schema. Installed bundles cannot import
 * `@deepseek-ai/schemastery` (shipped packages do not resolve for them), so
 * this shim provides the same `validate` contract with light field checks.
 */
function Config(value) {
  return Config.validate(value);
}
Config.validate = function validate(value) {
  const input = (value && typeof value === 'object') ? value : {};
  const numbers = ['embeddingDim', 'historyIdleHours', 'historyMaxDays'];
  for (const field of numbers) {
    if (input[field] !== undefined && !Number.isFinite(Number(input[field]))) {
      throw new TypeError(`kirocrew-memory: ${field} must be a number`);
    }
  }
  for (const field of ['injectMemory', 'injectLessons', 'injectActivity', 'persistenceEnabled', 'writesEnabled', 'lessonExtractionEnabled', 'deferUnattendedConsolidation']) {
    if (input[field] !== undefined && typeof input[field] !== 'boolean') {
      throw new TypeError(`kirocrew-memory: ${field} must be a boolean`);
    }
  }
  if (input.semanticKeys !== undefined && !Array.isArray(input.semanticKeys)) {
    throw new TypeError('kirocrew-memory: semanticKeys must be an array of strings');
  }
  if (input.apiRouteStyle !== undefined && !['auto', 'raw', 'resource'].includes(input.apiRouteStyle)) {
    throw new TypeError('kirocrew-memory: apiRouteStyle must be one of auto | raw | resource');
  }
  return { ...input };
};
// Standard Schema interface (the loader calls Config['~standard'].validate).
Config['~standard'] = {
  version: 1,
  vendor: 'kirocrew-memory',
  validate(value) {
    try {
      return { value: Config.validate(value) };
    } catch (error) {
      return { issues: [{ message: String(error?.message ?? error) }] };
    }
  },
};
export { Config };

const MEMORY_SECTION_ORDER = 8000;
const PRE_STEP_SOURCE = { kind: name, form: 'snapshot', sections: [{ name: 'kirocrew-memory' }] };

export async function apply(ctx, config) {
  const log = (message) => ctx.logger?.info?.(`[kirocrew-memory] ${message}`);
  const warn = (message) => ctx.logger?.warn?.(`[kirocrew-memory] ${message}`);

  const dataDir = config.dataDir
    ?? join(process.env.DSH_HOME ?? join(homedir(), '.dsh'), 'kirocrew-memory');

  const db = openDatabase(dataDir, log);
  const pluginDir = decodeURIComponent(new URL('..', import.meta.url).pathname.replace(/^\/([A-Za-z]:)/, '$1'));
  const embedder = new EmbeddingProvider(config, warn, dataDir, pluginDir);
  const semantic = new SemanticLayer({ db, embedder, log: warn });
  if (Array.isArray(config.semanticKeys)) {
    semantic.prefixes = ['pref.*', 'project.*', 'user.*', 'lesson.*', ...config.semanticKeys];
  }
  const episodic = new EpisodicLayer({ db, embedder, log: warn });
  const lessons = new LessonLayer({ db, embedder, log: warn, semantic });
  const files = new MemoryFiles(dataDir, warn);
  if (config.historyMaxDays) files.historyMaxDays = config.historyMaxDays;
  const consolidator = new Consolidator({
    db, semantic, episodic, lessons, files, embedder, log: warn, config,
  });
  const pinned = new PinnedMemory({ db, semantic, episodic, lessons, log: warn });
  const view = new recallModule.RecallView({ semantic, episodic, lessons });
  const context = new ContextBuilder({ semantic, episodic, lessons, files, pinned, config });

  // ── Session-start block: cached snapshot for the synchronous section ──────
  let startupCache = { text: '', builtAt: 0, dirty: true };
  let startupBuildRunning = false;
  async function refreshStartupBlock(queryText = '') {
    if (startupBuildRunning) return;
    startupBuildRunning = true;
    try {
      const text = await context.buildStartupBlock({ queryText });
      startupCache = { text, builtAt: Date.now(), dirty: false };
    } catch (error) {
      warn(`startup block rebuild failed: ${error?.message ?? error}`);
    } finally {
      startupBuildRunning = false;
    }
  }
  const markStartupDirty = () => { startupCache.dirty = true; };

  // ── Vector space reconciliation + backfill (KiroCrew's
  // reconcile_embedding_space + backfill_missing_embeddings) ────────────────
  // A model (file) change means a new vector space: stored vectors become
  // meaningless, so they are cleared and re-embedded in a paced background
  // sweep. Records with no vector yet (first run, model still downloading)
  // join the same sweep.
  const vectorReady = (async () => {
    if (config.writesEnabled === false) return;
    try {
      const identity = await embedder.spaceIdentity();
      const stored = metaGet(db, 'embed_space_identity');
      if (stored && stored !== identity) {
        db.prepare('UPDATE semantic_memory SET embedding = NULL').run();
        db.prepare('UPDATE episodic_memories SET embedding = NULL').run();
        semantic.clearVectorCache();
        episodic.invalidateVectors();
        warn(`embedding model changed (${stored.slice(0, 8)}… → ${identity.slice(0, 8)}…); stored vectors cleared for re-embedding`);
      }
      metaSet(db, 'embed_space_identity', identity);
    } catch (error) {
      warn(`vector space reconciliation failed: ${error?.message ?? error}`);
    }
  })();

  let backfillRunning = false;
  const backfillEmbeddings = async () => {
    if (config.writesEnabled === false || backfillRunning || !embedder.available) return;
    const pending = db.prepare('SELECT COUNT(*) c FROM semantic_memory WHERE embedding IS NULL AND is_deleted = 0').get()?.c ?? 0;
    const pendingEpi = db.prepare('SELECT COUNT(*) c FROM episodic_memories WHERE embedding IS NULL AND is_deleted = 0').get()?.c ?? 0;
    if (pending + pendingEpi === 0) return;
    backfillRunning = true;
    try {
      await vectorReady;
      const embedBlobs = async () => {
        // Semantic rows embed `key + value`; episodic rows embed their text.
        const semRows = db.prepare(
          'SELECT key, value_json FROM semantic_memory WHERE embedding IS NULL AND is_deleted = 0 LIMIT 8',
        ).all();
        for (const row of semRows) {
          const vec = await embedder.tryEmbed(`${row.key} ${row.value_json}`, PRIORITY_BULK);
          if (vec) {
            db.prepare('UPDATE semantic_memory SET embedding = ? WHERE key = ? AND value_json = ? AND is_deleted = 0 AND embedding IS NULL')
              .run(packVector(vec), row.key, row.value_json);
            semantic.invalidate(row.key);
          }
        }
        const epiRows = db.prepare(
          'SELECT id, text FROM episodic_memories WHERE embedding IS NULL AND is_deleted = 0 LIMIT 8',
        ).all();
        for (const row of epiRows) {
          const vec = await embedder.tryEmbed(row.text, PRIORITY_BULK);
          if (vec) {
            db.prepare('UPDATE episodic_memories SET embedding = ? WHERE id = ? AND text = ? AND is_deleted = 0 AND embedding IS NULL')
              .run(packVector(vec), row.id, row.text);
            episodic.invalidateVectors();
          }
        }
        const left = db.prepare('SELECT COUNT(*) c FROM semantic_memory WHERE embedding IS NULL AND is_deleted = 0').get()?.c ?? 0;
        const leftEpi = db.prepare('SELECT COUNT(*) c FROM episodic_memories WHERE embedding IS NULL AND is_deleted = 0').get()?.c ?? 0;
        return left + leftEpi;
      };
      let previous = pending + pendingEpi;
      let remaining = await embedBlobs();
      if (remaining > 0) log(`embedding backfill running; ${remaining} record(s) without vectors`);
      while (remaining > 0 && remaining < previous) {
        previous = remaining;
        await new Promise((resolve) => setTimeout(resolve, 200)); // bulk duty pacing
        remaining = await embedBlobs();
      }
      if (remaining === 0) markStartupDirty();
    } catch (error) {
      warn(`embedding backfill failed: ${error?.message ?? error}`);
    } finally {
      backfillRunning = false;
    }
  };

  ctx.systemPrompt.section({
    name: 'kirocrew-memory',
    order: MEMORY_SECTION_ORDER,
    text: () => startupCache.text,
  });

  // ── Management API (Settings → Memory page backend) ──────────────────────
  // The webServer inject is optional: hosts without the web GUI skip the
  // routes and the rest of the plugin stays active.
  const disposers = [];
  if (ctx.webServer) {
    const facade = createManagementFacade({
      db, semantic, episodic, lessons, files, pinned, config, log: warn, dataDir,
    });
    const api = createMemoryApi(facade, { webServer: ctx.webServer, connection: ctx.connection, log: warn, apiRouteStyle: config.apiRouteStyle });
    disposers.push(api.register());
  }

  // ── Tools ─────────────────────────────────────────────────────────────────
  for (const definition of defineMemoryTools({
    semantic, episodic, lessons, pinned, files, db, config, view,
    recall: recallModule, context,
  })) {
    disposers.push(ctx.tools.register(definition));
  }

  // ── Model selection capture for consolidation LLM calls ───────────────────
  const enabled = config.persistenceEnabled !== false && config.writesEnabled !== false;
  const fixedModel = config.consolidationProvider && config.consolidationModel
    ? { provider: config.consolidationProvider, model: config.consolidationModel } : null;

  async function callLLM(selection, prompt) {
    let text = '';
    for await (const chunk of ctx.llm.stream({
      provider: selection.provider,
      model: selection.model,
      messages: [{ role: 'user', content: [{ type: 'text', text: prompt }] }],
    })) {
      if (chunk.type === 'text-delta') text += chunk.text;
      else if (chunk.type === 'finish') {
        const failure = chunk.failure ?? (chunk.kind === 'error' ? chunk.failure : null);
        if (failure) throw new Error(`consolidation LLM finish: ${failure.code ?? 'error'}`);
      }
    }
    return text;
  }

  // ── Per-session tracking ──────────────────────────────────────────────────
  /** sessionKey → { lastActivity, shownLessons:Set, episodicInjected } */
  const sessions = new Map();
  function sessionState(sessionKey) {
    let state = sessions.get(sessionKey);
    if (!state) {
      state = { lastActivity: 0, shownLessons: new Set(), idleConsolidatedAt: 0, episodicInjected: false };
      sessions.set(sessionKey, state);
    }
    return state;
  }

  // Restore only sessions with pending transcripts. Never borrow another chat's provider.
  if (enabled) {
    const pending = db.prepare(
      'SELECT session_key, MAX(created_at) AS latest FROM consolidation_messages GROUP BY session_key',
    ).all();
    for (const { session_key: key, latest } of pending) {
      const state = sessionState(key);
      state.lastActivity = Date.parse(latest);
      const saved = metaGet(db, `consolidation_model:${key}`);
      if (saved) {
        try { state.model = JSON.parse(saved); }
        catch { warn('Invalid saved consolidation model, waiting for session activity'); }
      }
    }
  }

  // ── Per-message injection (agent/pre-step) ────────────────────────────────
  ctx.on('agent/pre-step', async ({ agent, turn, step, signal, modelSelection }, next) => {
    const sessionKey = String(agent.session?.id ?? 'global');
    if (enabled && !fixedModel && modelSelection?.provider && modelSelection?.model) {
      const state = sessionState(sessionKey);
      const { provider, model } = modelSelection;
      if (state.model?.provider !== provider || state.model?.model !== model) {
        state.model = { provider, model };
        try {
          metaSet(db, `consolidation_model:${sessionKey}`, JSON.stringify(state.model));
        } catch (error) {
          warn(`could not save session model: ${error.message}`);
        }
      }
    }
    const decision = await next();
    if (decision.kind === 'reject' || signal.aborted) return decision;

    // Enter the step's user text: newest user message content.
    const userMessages = decision.messages.filter((m) => m.role === 'user');
    const latestUser = userMessages[userMessages.length - 1];
    const messageText = latestUser
      ? (latestUser.content ?? [])
        .filter((block) => block?.type === 'text')
        .map((block) => block.text)
        .join('\n')
      : '';
    if (!messageText.trim()) return decision;

    const state = sessionState(sessionKey);
    const parts = [];
    try {
      // KiroCrew cadence: episodic recall fires once per fresh session (the
      // startup-adjacent first message); afterwards the agent recalls
      // explicitly through memory_recall (turn_message.py:1356-1358).
      const includeEpisodic = !state.episodicInjected;
      // Per-message lessons top-up defaults to off, like
      // memory.inject_lessons_per_turn (store_admission.py:50-51).
      const includeLessons = (config.injectLessonsPerTurn ?? 'off') === 'enforce';
      const perMessage = await context.buildPerMessageBlock({
        messageText, shownLessons: state.shownLessons, includeEpisodic, includeLessons,
      });
      if (includeEpisodic) state.episodicInjected = true;
      if (perMessage) parts.push(perMessage);
      if (step === 1) {
        const pinnedBlock = pinned.render(sessionKey);
        if (pinnedBlock.text) parts.push(pinnedBlock.text);
      }
    } catch (error) {
      warn(`per-message block failed: ${error?.message ?? error}`);
      return decision;
    }
    if (parts.length === 0) return decision;
    const text = parts.join('\n\n');
    return {
      ...decision,
      messages: [
        ...decision.messages,
        // UserMessage shape (dsh-llm createUserMessage without the import:
        // installed bundles do not resolve shipped package specifiers).
        {
          id: randomUUID(),
          role: 'user',
          content: [{ type: 'text', text }],
          source: { kind: name, form: 'snapshot', sections: [{ name, text }] },
        },
      ],
    };
  }, { prepend: true });

  // ── Transcript buffer feed (session/event post-commit feed) ───────────────
  ctx.on('session/event', (session, event) => {
    try {
      if (!enabled) return;
      const sessionKey = String(session.id);
      const state = sessionState(sessionKey);
      if (event.type === 'user/message') {
        const sourceKind = event.data?.source?.kind;
        if (sourceKind === name) return; // our own injections are not transcript
        const text = extractText(event.data?.content);
        if (!text) return;
        state.lastActivity = Date.now();
        consolidator.appendMessage(sessionKey, { role: 'user', text, isHuman: true });
        // Prefs path: after each completed turn boundary the loop calls
        // maybe_consolidate; the nearest DSH analog is the user message itself
        // with the 30-message threshold check inside.
        const selection = fixedModel ?? state.model;
        if (!selection) return;
        void consolidator.maybeConsolidate(sessionKey, prompt => callLLM(selection, prompt))
          .then((result) => { if (result?.result === 'ok') markStartupDirty(); })
          .catch((error) => warn(`prefs consolidation failed: ${error?.message ?? error}`));
      } else if (event.type === 'assistant/message') {
        const blocks = Array.isArray(event.data?.content) ? event.data.content : [];
        const text = extractText(blocks);
        // Tool names ride the assistant row, rendered as `[tools: a, b]` in
        // the consolidation prompt (history_consolidation_span.py:207-221).
        const tools = blocks
          .filter((block) => block?.type === 'tool-call' && typeof block.name === 'string')
          .map((block) => block.name);
        if (text || tools.length > 0) {
          state.lastActivity = Date.now();
          consolidator.appendMessage(sessionKey, { role: 'assistant', text, isHuman: false, tools });
        }
      }
    } catch (error) {
      warn(`session/event handling failed: ${error?.message ?? error}`);
    }
  });

  // ── Timers: startup refresh, idle sweep, daily prune ──────────────────────
  disposers.push(ctx.timer.interval(() => {
    if (startupCache.dirty || Date.now() - startupCache.builtAt > 60_000) {
      void refreshStartupBlock();
    }
  }, 30_000));

  disposers.push(ctx.timer.interval(() => {
    const now = Date.now();
    for (const [sessionKey, state] of sessions) {
      const selection = fixedModel ?? state.model;
      if (!enabled || !selection?.provider || !selection?.model) continue;
      const idleMs = now - state.lastActivity;
      if (state.lastActivity === 0) continue;
      // 3h idle sweep (check_idle_sessions) at most once per hour per session.
      if (idleMs > (config.historyIdleHours ?? 3) * 3_600_000
        && now - state.idleConsolidatedAt > 3_600_000) {
        state.idleConsolidatedAt = now;
        void consolidator.consolidateIdle(sessionKey, prompt => callLLM(selection, prompt), now)
          .then((result) => { if (result?.result === 'ok') markStartupDirty(); })
          .catch((error) => warn(`idle consolidation failed: ${error?.message ?? error}`));
      }
    }
  }, 5 * 60_000));

  let lastPruneDay = '';
  disposers.push(ctx.timer.interval(() => {
    if (config.writesEnabled === false) return;
    const today = new Date().toISOString().slice(0, 10);
    if (lastPruneDay === today) return;
    lastPruneDay = today;
    const removed = files.pruneHistory(config.historyMaxDays ?? 365);
    if (removed > 0) log(`pruned ${removed} history file(s) past the retention window`);
  }, 60 * 60_000));

  // Embedding backfill sweep: paced, bulk-priority, only while rows lack vectors.
  disposers.push(ctx.timer.interval(() => {
    return backfillEmbeddings();
  }, 30_000));

  // First build so new sessions see memory immediately after activation.
  void refreshStartupBlock();

  // Disposal: close the database when the plugin unmounts.
  ctx.effect(() => () => {
    for (const disposer of disposers) {
      try { disposer?.(); } catch { /* best effort */ }
    }
    try { db.close(); } catch { /* best effort */ }
    log('memory store closed');
  });
  // apply()'s return value is treated as an effect by the loader; keep it empty.
}

/** Extract plain text from a content block list. */
function extractText(content) {
  if (typeof content === 'string') return content;
  if (!Array.isArray(content)) return '';
  return content
    .filter((block) => block?.type === 'text' && typeof block.text === 'string')
    .map((block) => block.text)
    .join('\n');
}
