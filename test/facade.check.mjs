import { openDatabase } from '../src/db.js';
import { EmbeddingProvider } from '../src/embedding.js';
import { SemanticLayer } from '../src/semantic.js';
import { EpisodicLayer } from '../src/episodic.js';
import { LessonLayer } from '../src/lessons.js';
import { MemoryFiles } from '../src/files.js';
import { PinnedMemory } from '../src/pinned.js';
import { createManagementFacade } from '../src/manage.js';
import { mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

const dir = mkdtempSync(join(tmpdir(), 'mem-api-check-'));
const db = openDatabase(join(dir, 'memory.db'), () => {});
const warn = () => {};
const embedder = new EmbeddingProvider({ embeddingProvider: 'local' }, warn);
const semantic = new SemanticLayer({ db, embedder, log: warn });
const episodic = new EpisodicLayer({ db, embedder, log: warn });
const lessons = new LessonLayer({ db, embedder, log: warn, semantic });
const files = new MemoryFiles(dir, warn);
const pinned = new PinnedMemory({ db, semantic, episodic, lessons, log: warn });
const facade = createManagementFacade({ db, semantic, episodic, lessons, files, pinned, config: {}, log: warn, dataDir: dir });
for (const op of ['overview', 'records', 'record', 'docs', 'historyDays', 'pins', 'audit']) {
  try {
    const args = op === 'record' ? { kind: 'fact', id: 'x' } : op === 'history' ? {} : {};
    const result = facade[op]({ ...args, limit: 10, offset: 0 });
    console.log(`${op}: OK (${JSON.stringify(result).length} bytes)`);
  } catch (error) {
    console.log(`${op}: THREW ${error?.stack?.split('\n').slice(0, 3).join(' | ')}`);
  }
}

