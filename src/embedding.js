/**
 * Embedding provider abstraction — port of KiroCrew's `embed_fn` seam
 * (vector_memory_runtime/embedding.py).
 *
 * Providers (config `embedding.provider`):
 * - "local"   (default) deterministic feature-hashed TF embedding; a DSH host
 *   plugin cannot ship the vendored Qwen3 GGUF model, so the in-process
 *   provider is a stable hashed lexical vector space. Same discipline:
 *   L2-normalized, fixed dim, fail → null and the store degrades to
 *   keyword-only until vectors exist.
 * - "ollama"  POST {ollama_url}/api/embeddings {model, prompt} — the
 *   `ollama_http` provider of KiroCrew (memory.ollama_url / ollama_model).
 * - "openai"  POST {baseUrl}/embeddings with Bearer auth — any
 *   OpenAI-compatible embedding endpoint.
 *
 * Vectors cross the SQLite boundary as little-endian float32 blobs
 * (episodic_write.py:296-308): Buffer, length = dim*4.
 */

import { createHash } from 'node:crypto';

export const PRIORITY_INTERACTIVE = 0;
export const PRIORITY_NORMAL = 1;
export const PRIORITY_BULK = 2;

const PROBE_TEXT = '_kirocrew_embed_probe';

export class EmbeddingProvider {
  constructor(config, log) {
    this.config = config ?? {};
    this.log = log ?? (() => {});
    this.dim = Math.max(64, Math.floor(this.config.embeddingDim ?? 1024));
    this.provider = this.config.embeddingProvider ?? 'local';
    this.rebindCooldownSecs = 30.0;   // vector_memory.py:703
    this._lastFailedAt = 0;
    this._model = this.config.embeddingModel ?? '';
  }

  /** Whether this provider can embed at all. */
  get available() {
    if (this.provider === 'local') return true;
    if (this.provider === 'ollama') return Boolean(this.config.ollamaModel || this._model);
    if (this.provider === 'openai') return Boolean(this.config.openaiBaseUrl || this.config.openaiModel);
    return false;
  }

  /** try_embed port (embedding.py:78-212): any failure → null, never throws. */
  async tryEmbed(text, priority = PRIORITY_NORMAL) {
    try {
      const vec = await this._embed(text, priority);
      if (!vec || vec.length === 0) return null;
      const unit = l2Normalize(vec);
      if (!unit) return null;
      return unit;
    } catch (error) {
      this._lastFailedAt = Date.now();
      this.log(`embedding failed (${this.provider}): ${error?.message ?? error}`);
      return null;
    }
  }

  async _embed(text, priority) {
    switch (this.provider) {
      case 'local':
        return localHashEmbed(text, this.dim);
      case 'ollama':
        return this._embedHttp({
          url: `${(this.config.ollamaUrl ?? 'http://127.0.0.1:11434').replace(/\/$/, '')}/api/embeddings`,
          method: 'POST',
          headers: { 'content-type': 'application/json' },
          body: JSON.stringify({ model: this.config.ollamaModel || this._model, prompt: text }),
        });
      case 'openai':
        return this._embedHttp({
          url: `${(this.config.openaiBaseUrl ?? 'https://api.openai.com/v1').replace(/\/$/, '')}/embeddings`,
          method: 'POST',
          headers: {
            'content-type': 'application/json',
            ...(this.config.openaiApiKey ? { authorization: `Bearer ${this.config.openaiApiKey}` } : {}),
          },
          body: JSON.stringify({ model: this.config.openaiModel, input: text, dimensions: this.dim }),
        });
      default:
        return null;
    }
  }

  async _embedHttp(request) {
    const controller = new AbortController();
    const timeout = setTimeout(() => controller.abort(), 30_000);
    try {
      const response = await fetch(request.url, { ...request, signal: controller.signal });
      if (!response.ok) throw new Error(`HTTP ${response.status}`);
      const data = await response.json();
      const vec = data?.embedding ?? data?.data?.[0]?.embedding;
      if (!Array.isArray(vec) || vec.length === 0) throw new Error('no embedding in response');
      this.dim = vec.length;
      return vec;
    } finally {
      clearTimeout(timeout);
    }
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
