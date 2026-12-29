/**
 * Embedding layer — two modes, mirroring KiroCrew's model discipline with a
 * deployment-shaped seam:
 *
 * - **semantic** (full deployment: the plugin package plus ONE model file):
 *   llama.cpp in-process via a deployable `node-llama-cpp` runtime running
 *   the fixed multilingual **Qwen3-Embedding-0.6B** GGUF (dim 1024) — the
 *   same model KiroCrew ships. Enables `meaning` recall, cross-language
 *   queries and semantic dedup; text never leaves the machine.
 * - **lexical** (lightweight deployment: package only): deterministic
 *   feature-hashed TF vectors — zero dependencies, lexical-level cosine.
 *   `meaning`/cross-language degrade; every other behavior is identical.
 *
 * The mode is decided purely by the model file's presence at startup:
 *   1. `embedModelPath` config (absolute path; KiroCrew `embed_model_path`)
 *   2. `<pluginDir>/models/Qwen3-Embedding-0.6B-Q8_0.gguf` (drop-in next to
 *      the plugin — the deployment default)
 *   3. `<dataDir>/models/Qwen3-Embedding-0.6B-Q8_0.gguf` (store-local copy)
 * No downloads, no provider switching: provisioning = placing one file.
 *
 * If the model file exists but the runtime cannot load, the layer falls
 * back to lexical with a single logged notice — a provisioned model never
 * degrades recall below the lightweight baseline.
 *
 * Vectors cross the SQLite boundary as little-endian float32 blobs
 * (episodic_write.py:296-308): Buffer, length = dim*4.
 */

import { createHash } from 'node:crypto';
import { createReadStream, existsSync, statSync } from 'node:fs';
import { join } from 'node:path';
import { createRequire } from 'node:module';
import os from 'node:os';

export const PRIORITY_INTERACTIVE = 0;
export const PRIORITY_NORMAL = 1;
export const PRIORITY_BULK = 2;

/** The one model this plugin binds to, exactly like KiroCrew's default. */
export const EMBEDDING_MODEL = {
  file: 'Qwen3-Embedding-0.6B-Q8_0.gguf',
  source: 'https://huggingface.co/Qwen/Qwen3-Embedding-0.6B-GGUF/resolve/main/Qwen3-Embedding-0.6B-Q8_0.gguf',
  dim: 1024,
};

export class EmbeddingProvider {
  constructor(config, log, dataDir, pluginDir) {
    this.config = config ?? {};
    this.log = log ?? (() => {});
    this.dim = Math.max(64, Math.floor(this.config.embeddingDim ?? 1024));
    this.dataDir = dataDir ?? null;
    this.pluginDir = pluginDir ?? null;
    // builtin runtime state
    this._runtime = null;
    this._runtimeLoading = null;
    this._lastUseAt = 0;
    this._idleTimer = null;
    this._identity = null;      // model file sha256 (vector space identity)
    this._mode = null;          // resolved once: 'semantic' | 'lexical'
    this._runtimeNoticeLogged = false;
  }

  /** Resolved embedding mode: 'semantic' when the model file is deployed. */
  get mode() {
    if (this._mode === null) this._mode = this.modelFile ? 'semantic' : 'lexical';
    return this._mode;
  }

  /** Always true: lexical is the always-available baseline. */
  get available() {
    return true;
  }

  /**
   * The deployed model file, or null in lightweight deployment.
   * Search order: embedModelPath → <pluginDir>/models/ → <dataDir>/models/.
   */
  get modelFile() {
    if (this.config.embedModelPath) return this.config.embedModelPath;
    const file = this.config.embedModelFile ?? EMBEDDING_MODEL.file;
    for (const base of [this.pluginDir, this.dataDir]) {
      if (!base) continue;
      const path = join(base, 'models', file);
      if (existsSync(path) && statSync(path).size > 1024 * 1024) return path;
    }
    return null;
  }

  /** Vector space identity: the model file's sha256 (KiroCrew embed_model_stamp). */
  async spaceIdentity() {
    if (this.mode !== 'semantic') return `lexical:${this.dim}`;
    if (this._identity) return this._identity;
    const file = this.modelFile;
    if (!file) return null;
    this._identity = await new Promise((resolve, reject) => {
      const hash = createHash('sha256');
      const stream = createReadStream(file);
      stream.on('data', (chunk) => hash.update(chunk));
      stream.on('end', () => resolve(hash.digest('hex')));
      stream.on('error', reject);
    });
    return this._identity;
  }

  /** try_embed port (embedding.py:78-212): any failure → null, never throws. */
  async tryEmbed(text, priority = PRIORITY_NORMAL) {
    try {
      if (this.mode === 'lexical') return this._embedLexical(text);
      const vec = await this._embedSemantic(text);
      if (!vec || vec.length === 0) return this._embedLexical(text);
      const unit = l2Normalize(vec);
      if (!unit) return null;
      return unit;
    } catch (error) {
      const message = String(error?.message ?? error);
      if (message.includes('runtime not found') || message.includes('failed to load')) {
        if (!this._runtimeNoticeLogged) {
          this._runtimeNoticeLogged = true;
          this.log(`semantic embedding unavailable (${message}); falling back to lexical vectors — deploy the runtime per docs/DEPLOY.md to enable semantic recall`);
        }
        this._mode = 'lexical'; // stop retrying the runtime this session
        return this._embedLexical(text);
      }
      this.log(`embedding failed (${this.mode}): ${message}`);
      return null;
    }
  }

  // ── semantic mode: llama.cpp over the deployed Qwen3 GGUF ─────────────────

  async _embedSemantic(text) {
    const runtime = await this._loadRuntime();
    this._lastUseAt = Date.now();
    const embedding = await runtime.context.getEmbeddingFor(text);
    return Array.from(embedding.vector);
  }

  async _loadRuntime() {
    if (this._runtime) return this._runtime;
    if (this._runtimeLoading) return this._runtimeLoading;
    this._runtimeLoading = (async () => {
      const { pathToFileURL } = await import('node:url');
      const { createRequire } = await import('node:module');
      const localRequire = createRequire(import.meta.url);
      // Runtime resolution order (deployment default first): the
      // `embeddingRuntimePath` config, the plugin's own
      // `runtime/node_modules/`, the store's `runtime/node_modules/`, then
      // the host's own resolution.
      const candidates = [];
      if (this.config.embeddingRuntimePath) candidates.push(this.config.embeddingRuntimePath);
      if (this.pluginDir) candidates.push(join(this.pluginDir, 'runtime', 'node_modules', 'node-llama-cpp'));
      if (this.dataDir) candidates.push(join(this.dataDir, 'runtime', 'node_modules', 'node-llama-cpp'));
      candidates.push('node-llama-cpp');
      let resolved = null;
      for (const candidate of candidates) {
        try {
          resolved = localRequire.resolve(candidate);
          break;
        } catch { /* try next */ }
      }
      if (!resolved) throw new Error('runtime not found');
      const nodeLlama = await import(pathToFileURL(resolved).href);
      const { getLlama } = nodeLlama;
      const llama = await getLlama({ build: 'never' });
      const model = await llama.loadModel({ modelPath: this.modelFile });
      const context = await model.createEmbeddingContext();
      if (model.embeddingDimension) this.dim = model.embeddingDimension;
      this._runtime = { model, context };
      this._lastUseAt = Date.now();
      this._scheduleIdleEvict();
      this.log(`semantic embedding ready: ${EMBEDDING_MODEL.file} (dim ${this.dim})`);
      return this._runtime;
    })();
    try {
      return await this._runtimeLoading;
    } catch (error) {
      this._runtime = null;
      throw error;
    } finally {
      this._runtimeLoading = null;
    }
  }

  _scheduleIdleEvict() {
    if (this._idleTimer) return;
    // KiroCrew memory.embedding_idle_evict_secs "auto": 600s on machines
    // with up to 16 GiB, else 3600s; 0 keeps the model resident.
    const auto = (os.totalmem?.() ?? 8 * 1024 ** 3) <= 16 * 1024 ** 3 ? 600 : 3600;
    const secs = Number(this.config.embeddingIdleEvictSecs ?? auto);
    if (!Number.isFinite(secs) || secs <= 0) return;
    this._idleTimer = setInterval(() => {
      if (this._runtime && Date.now() - this._lastUseAt > secs * 1000) {
        this._runtime = null; // release the model weights
        this.log('embedding model unloaded after idle');
      }
    }, 60_000);
    if (typeof this._idleTimer.unref === 'function') this._idleTimer.unref();
  }

  // ── lexical mode: deterministic hashed TF vectors (lightweight baseline) ──

  _embedLexical(text) {
    return localHashEmbed(text, this.dim);
  }
}

/** Deterministic feature-hashed TF embedding with sublinear tf, L2-normalized. */
export function localHashEmbed(text, dim) {
  const words = String(text ?? '').toLowerCase().match(/[\p{L}\p{N}]+/gu) ?? [];
  if (words.length === 0) return null;
  const counts = new Map();
  for (const raw of words) {
    const word = raw.length > 4 ? raw.slice(0, 5) : raw; // crude stem cap
    counts.set(word, (counts.get(word) ?? 0) + 1);
  }
  const vec = new Float64Array(dim);
  for (const [word, count] of counts) {
    const digest = createHash('md5').update(word).digest();
    const slot = digest.readUInt32LE(0) % dim;
    const sign = (digest[4] & 1) === 0 ? 1 : -1;
    const second = digest.readUInt32LE(5) % dim;
    const weight = 1 + Math.log(count);
    vec[slot] += sign * weight;
    // A second hash slot reduces collision damage at 1024 dims.
    vec[second] += sign * 0.5 * weight;
  }
  return Array.from(vec);
}

export function l2Normalize(vec) {
  let sum = 0;
  for (let i = 0; i < vec.length; i += 1) {
    const x = vec[i];
    if (!Number.isFinite(x)) return null;
    sum += x * x;
  }
  if (sum <= 0) return null;
  const norm = Math.sqrt(sum);
  const out = new Float64Array(vec.length);
  for (let i = 0; i < vec.length; i += 1) out[i] = vec[i] / norm;
  return Array.from(out);
}

/** float32 little-endian blob pack (episodic_write.py:296-308). */
export function packVector(vec) {
  if (!vec || vec.length === 0) return null;
  const buffer = Buffer.alloc(vec.length * 4);
  for (let i = 0; i < vec.length; i += 1) buffer.writeFloatLE(vec[i], i * 4);
  return buffer;
}

export function unpackVector(blob) {
  if (!blob || blob.length === 0 || blob.length % 4 !== 0) return null;
  // node:sqlite returns BLOBs as Uint8Array; read via DataView for float32 LE.
  const view = blob instanceof DataView ? blob : new DataView(blob.buffer ?? blob, blob.byteOffset ?? 0, blob.byteLength ?? blob.length);
  const out = new Float64Array(view.byteLength / 4);
  for (let i = 0; i < out.length; i += 1) {
    const x = view.getFloat32(i * 4, true);
    if (!Number.isFinite(x)) return null;
    out[i] = x;
  }
  return out;
}

/** Cosine of two (already-normalized or raw) vectors; 0 on any mismatch. */
export function cosine(a, b) {
  if (!a || !b || a.length !== b.length || a.length === 0) return 0;
  let dot = 0;
  let na = 0;
  let nb = 0;
  for (let i = 0; i < a.length; i += 1) {
    dot += a[i] * b[i];
    na += a[i] * a[i];
    nb += b[i] * b[i];
  }
  if (na <= 0 || nb <= 0) return 0;
  return dot / Math.sqrt(na * nb);
}

/** Cosine against an already-stored blob; widths must match exactly. */
export function cosineBlob(queryVec, blob) {
  const rowVec = unpackVector(blob);
  if (!rowVec || rowVec.length !== queryVec.length) return 0;
  return cosine(queryVec, rowVec);
}
