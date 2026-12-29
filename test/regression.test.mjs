import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { setImmediate as tick } from 'node:timers/promises';
import { packVector } from '../src/embedding.js';
import { MMR_MAX_POOL } from '../src/constants.js';
import { apply } from '../src/index.js';
import { openDatabase, metaGet } from '../src/db.js';
import { Consolidator } from '../src/consolidation.js';
import { MemoryFiles } from '../src/files.js';
import { LessonLayer } from '../src/lessons.js';
import { SemanticLayer } from '../src/semantic.js';
import { EpisodicLayer } from '../src/episodic.js';
import { RecallView, autoRecall } from '../src/recall.js';

function fixture(t) {
  const dir = mkdtempSync(join(tmpdir(), 'memory-regression-'));
  const db = openDatabase(dir);
  t.after(() => {
    db.close();
    rmSync(dir, { recursive: true, force: true, maxRetries: 3 });
  });
  return { db, dir };
}

test('sparse session cursors survive repeated pruning and interleaved writes', async t => {
  const { db, dir } = fixture(t);
  const c = new Consolidator({ db, lessons: new LessonLayer({ db }), files: new MemoryFiles(dir), config: {}, log: assert.fail });
  const add = key => c.appendMessage(key, { text: key, role: 'user', isHuman: true });
  const answer = async () => '{}';
  for (let cycle = 0; cycle < 10; cycle++) {
    for (let i = 0; i < 29; i++) { add('other'); add('main'); }
    assert.equal(await c.maybeConsolidate('main', answer), null);
    add('main');
    assert.equal((await c.maybeConsolidate('main', answer)).result, 'ok');
    assert.equal((await c.consolidateSessionEnd('main', answer)).result, 'ok');
    add('main');
    assert.equal((await c.consolidateIdle('main', answer, Date.now() + 86400000)).result, 'ok');
    assert.equal(c.messageCount('main').total, 0);
  }
  assert.equal(c.messageCount('other').total, 290);
  let prompt;
  await c.maybeConsolidate('other', async p => { prompt = p; return '{}'; });
  assert.equal(prompt.match(/USER: other/g).length, 120);
});

async function host(dir, config = {}) {
  const events = {}, timers = [], tools = {}, calls = [], warnings = [];
  let dispose;
  await apply({
    on: (name, fn) => { events[name] = fn; },
    systemPrompt: { section() {} },
    tools: { register(tool) { tools[tool.name] = tool; } },
    timer: { interval(fn, ms) { timers.push({ fn, ms }); } },
    effect: init => { dispose = init(); },
    logger: { warn: msg => warnings.push(msg) },
    llm: { async *stream({ provider, model, messages }) {
      calls.push({ provider, model, prompt: messages[0].content[0].text });
      yield { type: 'text-delta', text: '{}' };
    } },
  }, { dataDir: dir, embedModelFile: 'test-lexical.gguf', historyIdleHours: 0, ...config });
  await tick();
  return {
    tools, calls, warnings, dispose,
    async feed(id) {
      await events['agent/pre-step']({
        agent: { session: { id } }, signal: { aborted: false },
        modelSelection: { provider: 'provider-' + id, model: 'model-' + id },
      }, async () => ({ messages: [] }));
      events['session/event']({ id }, { type: 'user/message', data: { content: 'question-' + id } });
      await tick();
    },
    async run(ms) {
      for (const timer of timers) if (timer.ms === ms) await timer.fn();
      await tick();
    },
  };
}

test('restart restores idle transcripts and keeps providers isolated; explicit model wins', async t => {
  const { dir, db } = fixture(t);
  const first = await host(dir);
  await first.feed('alpha');
  await first.feed('beta');
  first.dispose();
  const second = await host(dir);
  await second.run(300000);
  assert.deepEqual(second.warnings, []);
  assert.equal(second.calls.length, 2);
  for (const id of ['alpha', 'beta']) {
    const call = second.calls.find(x => x.prompt.includes('question-' + id));
    assert.equal(call.model, 'model-' + id);
    assert.equal(call.provider, 'provider-' + id);
  }
  assert.equal(db.prepare('SELECT COUNT(*) n FROM consolidation_messages').get().n, 0);
  second.dispose();
  const fixed = await host(dir, { consolidationProvider: 'dedicated', consolidationModel: 'summary' });
  await fixed.feed('gamma');
  await fixed.run(300000);
  assert.equal(fixed.calls[0].provider, 'dedicated');
  assert.equal(fixed.calls[0].model, 'summary');
  fixed.dispose();
});

for (const flag of ['persistenceEnabled', 'writesEnabled']) {
  test(flag + ' off prevents transcript and provider storage', async t => {
    const { dir, db } = fixture(t);
    const h = await host(dir, { [flag]: false });
    await h.feed('private');
    assert.equal(metaGet(db, 'consolidation_model:private'), undefined);
    assert.equal(db.prepare('SELECT COUNT(*) n FROM consolidation_messages').get().n, 0);
    if (flag === 'writesEnabled') assert.match(await h.tools.memory_write.execute({}), /disabled/);
    h.dispose();
  });
}

test('backfill processes multiple rows and explicit recall honors topK', async t => {
  const { dir, db } = fixture(t);
  const h = await host(dir);
  for (let i = 0; i < 10; i++) {
    await h.tools.memory_write.execute({ key: 'pref.editor' + i, value: 'editor setting ' + i });
  }
  db.exec('UPDATE semantic_memory SET embedding = NULL');
  await h.run(30000);
  assert.deepEqual(h.warnings, []);
  assert.equal(db.prepare('SELECT COUNT(*) n FROM semantic_memory WHERE embedding IS NOT NULL').get().n, 10);
  for (const mode of ['words', 'latest', 'exact', 'meaning']) {
    const query = mode === 'meaning' ? 'pref.editor0 editor setting 0' : 'editor';
    const result = await h.tools.memory_recall.execute({ mode, query, topK: 1 });
    assert.equal(result.match(/\[memory:/g)?.length, 1, mode);
  }
  for (const topK of [1, 3, 9]) {
    const result = await h.tools.memory_recall.execute({ mode: 'browse', query: 'pref.', topK });
    assert.equal(result.match(/\[memory:/g).length, topK);
  }
  h.dispose();
});

test('auto recall matches lessons and lends unused capacity to complete episodes', async t => {
  const { db } = fixture(t);
  const semantic = new SemanticLayer({ db });
  const episodic = new EpisodicLayer({ db });
  const lessons = new LessonLayer({ db, semantic });
  const view = new RecallView({ semantic, episodic, lessons });
  for (const rule of ['Backup postgres before migration', 'Check React component state']) {
    assert.ok((await lessons.writeLesson({ rule, source: 'user_explicit' })).ok);
  }
  await lessons.writeLesson({ rule: 'Run postgres schema lint', repoScope: 'backend', source: 'user_explicit' });
  assert.equal(lessons.recallLessons('postgres', 'backend').length, 2);
  assert.equal(lessons.recallLessons('postgres', 'frontend').length, 1);
  semantic.searchSemanticCandidates = async () => [];
  episodic.searchEpisodic = async () => [{ text: 'x'.repeat(600) }];
  const out = await autoRecall(view, 'postgres migration', null, 1200);
  assert.match(out, /Backup postgres/);
  assert.doesNotMatch(out, /React/);
  assert.ok(out.includes('x'.repeat(600)));
  assert.ok(out.length <= 1200);
  assert.equal(await autoRecall(view, 'other', null, 20), '');
});

test('legacy transcripts wait for an explicit model instead of using a different chat', async t => {
  const { dir, db } = fixture(t);
  new Consolidator({ db }).appendMessage('legacy', { role: 'user', text: 'old text', isHuman: true });
  const h = await host(dir);
  await h.feed('new');
  await h.run(300000);
  assert.equal(h.calls.length, 1);
  assert.ok(!h.calls[0].prompt.includes('old text'));
  h.dispose();
  const fixed = await host(dir, { consolidationProvider: 'chosen', consolidationModel: 'summarizer' });
  await fixed.run(300000);
  assert.equal(fixed.calls.length, 1);
  assert.match(fixed.calls[0].prompt, /old text/);
  fixed.dispose();
});

test('episodic search bounds the MMR pool before selecting diverse candidates', async t => {
  const { db } = fixture(t);
  const query = new Float64Array([1, 0]);
  const episodic = new EpisodicLayer({ db, embedder: { available: true, tryEmbed: async () => query } });
  const insert = db.prepare('INSERT INTO episodic_memories (id, text, embedding, importance, created_at) VALUES (?, ?, ?, ?, ?)');
  const now = new Date().toISOString();
  db.exec('BEGIN');
  for (let i = 0; i < MMR_MAX_POOL; i++) insert.run(String(i), 'same words', packVector(query), 1, now);
  insert.run('outside', 'different terms', packVector(query), 0.9, now);
  db.exec('COMMIT');
  const result = await episodic.searchEpisodic({ queryText: 'test', limit: 2 });
  assert.equal(result.length, 2);
  assert.ok(result.every(row => row.id !== 'outside' && !('maxSim' in row)));
});
