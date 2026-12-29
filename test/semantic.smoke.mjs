/**
 * Deployment diagnostic: verify the semantic embedding end-to-end with the
 * deployed model file + runtime. Run from the repo root:
 *
 *   node test/semantic.smoke.mjs [dataDir]
 *
 * Loads the plugin's EmbeddingProvider exactly as the host does, embeds an
 * English fact, and checks paraphrase / cross-language / unrelated cosines.
 */
import { homedir } from 'node:os';
import { join } from 'node:path';
import { EmbeddingProvider, cosine } from '../src/embedding.js';

const dataDir = process.argv[2] ?? join(homedir(), '.dsh', 'kirocrew-memory');
const pluginDir = new URL('..', import.meta.url).pathname.replace(/^\/([A-Za-z]:)/, '$1');
const embedder = new EmbeddingProvider({}, console.log, dataDir, pluginDir);

console.log('dataDir:', dataDir);
console.log('mode:', embedder.mode);
console.log('model file:', embedder.modelFile ?? '(none — lightweight lexical mode)');

const english = await embedder.tryEmbed('adopted sqlite for the memory store');
console.log(`embed dim: ${english?.length}`);
console.log('normalized:', Math.abs(Math.hypot(...english) - 1) < 1e-6);

const queries = {
  'english paraphrase': 'we chose sqlite as the storage engine',
  'chinese cross-lingual': '我们选择用 sqlite 作为存储引擎',
  'unrelated chinese': '今天天气很好适合散步',
  'unrelated english': 'the weather is nice for a walk',
};
for (const [label, text] of Object.entries(queries)) {
  const vec = await embedder.tryEmbed(text);
  console.log(`cosine(${label}) = ${cosine(english, vec).toFixed(4)}`);
}
