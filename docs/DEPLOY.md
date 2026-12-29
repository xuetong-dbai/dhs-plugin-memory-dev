# Deploying the semantic embedding (one model file)

The plugin has exactly two deployment shapes:

| Shape | Deployment | Embedding |
|---|---|---|
| **Lightweight** | the plugin package alone | lexical (hashed) vectors — zero dependencies, zero network; `meaning`/cross-language recall degrade, everything else identical |
| **Full** | the plugin package **plus one model file** | true multilingual semantic embedding (KiroCrew-equivalent) |

There is no provider switching and no download: the model is provisioned by
placing one file, and the plugin binds to it — exactly like KiroCrew's
bundled Qwen3-Embedding.

## The model file

- Model: **Qwen3-Embedding-0.6B**, GGUF quantization **Q8_0** (~640 MB,
  dim 1024, multilingual — this is what gives cross-language recall)
- Filename: `Qwen3-Embedding-0.6B-Q8_0.gguf`
- Source: HuggingFace `Qwen/Qwen3-Embedding-0.6B-GGUF` (or any mirror)

## Where to put it (any one of these)

1. **Beside the plugin** (the deployment default): `<pluginDir>/models/Qwen3-Embedding-0.6B-Q8_0.gguf`
2. **In the store**: `<dataDir>/models/Qwen3-Embedding-0.6B-Q8_0.gguf`
   (`<dataDir>` is shown on the management panel's Overview tab, by default
   `~/.dsh/kirocrew-memory/`)
3. **Anywhere**: patch config `embedModelPath: 'D:\models\Qwen3-Embedding-0.6B-Q8_0.gguf'`

The full-deployment plugin directory therefore looks like:

```
<pluginDir>/
├── <plugin files as shipped>
├── models/Qwen3-Embedding-0.6B-Q8_0.gguf
└── runtime/node_modules/          # node-llama-cpp + platform binding
```

On the next activation the plugin finds the file, computes its sha256 as
the vector-space identity, loads it through the llama.cpp runtime on first
use, and semantic recall works.

## The llama.cpp runtime

The runtime (`node-llama-cpp@3.22.5` + its platform binding, prebuilt
binaries, Node ≥ 20) is resolved in this order:

1. Patch config `embeddingRuntimePath`
2. `<pluginDir>/runtime/node_modules/` (deployment default)
3. `<dataDir>/runtime/node_modules/`
4. The host's own module resolution

Provisioning for an air-gapped machine: on a networked machine run
`npm i node-llama-cpp@3.22.5 --prefix <staging>`, then copy
`<staging>/node_modules/node-llama-cpp` and
`<staging>/node_modules/@node-llama-cpp` (the platform binding only, e.g.
`@node-llama-cpp/win-x64`) into `<pluginDir>/runtime/node_modules/`.

If the runtime is missing while the model file is present, the plugin logs
a single notice and uses lexical vectors — a provisioned model never
degrades recall below the lightweight baseline.

## Related configuration

| Field | Meaning |
|---|---|
| `embedModelPath` | Absolute path to the GGUF on disk (KiroCrew `embed_model_path`) |
| `embedModelFile` | Model filename override inside `models/` |
| `embeddingRuntimePath` | Directory containing the `node-llama-cpp` package |
| `embeddingIdleEvictSecs` | Unload the model after this many idle seconds; `auto` = 600 on ≤16 GiB machines, else 3600; `0` keeps it resident |

## Model change discipline

The model file's sha256 is the vector-space identity
(KiroCrew `embed_model_stamp`). Deploying a different file clears stored
vectors once and a paced background sweep re-embeds every record
(`reconcile_embedding_space` + `backfill_missing_embeddings`).

## Scaling notes

Qwen3-Embedding-0.6B at Q8_0 runs comfortably on CPU (~tens of
milliseconds per short text). The backfill sweep paces itself (8 records
per 200 ms) so re-embedding a large store stays out of the way of
interactive recall, and the model unloads after the idle window.
