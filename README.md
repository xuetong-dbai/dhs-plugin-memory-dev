# dsh-kirocrew-memory

English | [中文](README.zh.md)

A faithful reproduction of **KiroCrew 0.19.0's persistent memory system**
([kirodotdev/KiroCrew](https://github.com/kirodotdev/KiroCrew)) as a
DeepSeek Harness plugin. The port was written from the source after a
module-by-module study; every algorithm, constant, threshold and prompt
template below cites its KiroCrew origin, and every platform deviation is
flagged `ADAPTED` in code comments. See [NOTICE.md](NOTICE.md) for
attribution and [docs/research/](docs/research) for the transcription
specifications.

```
dsh-kirocrew-memory/
├── package.json            # bundle manifest (dsh.bundle.patch + client)
├── cordis.patch.yml        # inserts the kirocrew-memory plugin entry
├── locale/en.json, zh.json # Plugin Manager display metadata
├── icon.svg                # six-layer memory stack mark
├── docs/DETAIL.md          # bundle detail document
├── docs/research/          # transcription specifications (KiroCrew citations)
├── src/
│   ├── index.js            # plugin entry: tools + section + pre-step + timers
│   ├── constants.js        # every ported constant, with KiroCrew citations
│   ├── text.js             # tokenize/stem/keywords/MMR/injection screening
│   ├── embedding.js        # provider seam (local/ollama/openai) + float32 blobs
│   ├── db.js               # SQLite schema (V1 lineage + extensions, verbatim)
│   ├── semantic.js         # semantic facts: validation, conflict ladder, hybrid search
│   ├── episodic.js         # episodes: dedup, two-stage filter, decay score, MMR, cap
│   ├── lessons.js          # lessons: write pipeline, dedup, tiers, origin gates
│   ├── files.js            # preferences/projects.md + tiered daily history + prune
│   ├── consolidation.js    # two-path consolidator with prompts, gates, offsets
│   ├── recall.js           # memory_recall modes (words/meaning/exact/latest/browse/auto)
│   ├── context.js          # session-start assembly + per-message injections
│   ├── pinned.js           # pinned memory (30,000-char budget, starter pins first)
│   ├── manage.js           # management facade (one operation, two callers)
│   ├── api.js              # /memory-api routes with the /api trust gate
│   └── tools.js            # the 8 agent tools
├── client.js               # sidebar panel + management page (browser half)
└── test/engine.test.mjs    # 29 engine tests (node test/engine.test.mjs)
```

## The six layers, reproduced

| Layer | KiroCrew source | This port |
|---|---|---|
| Preferences | `preferences.md`, wholesale-replaced by the consolidator, 4,250+ char cap | `files.js` + `context.js` |
| Projects | `projects.md`, same lifecycle | `files.js` |
| Recent history | `history/YYYY-MM-DD.md`, 14/60/180-day render tiers, 365-day prune | `files.js` (`readRecentHistory`, `pruneHistory`) |
| Semantic memory | SQLite `semantic_memory`, hybrid `0.6·cosine + 0.4·keyword`, 0.8 confidence gate, 0.1 conflict gap | `semantic.js`, `db.js` |
| Episodic memory | two-stage cosine gate (0.55/0.42) → `cosine×(0.7+0.3·importance)·e^(−rate·days)` → MMR (λ=0.6), 0.88 dedup, 10,000 cap | `episodic.js` |
| Lessons | `lesson.<md5[:12]>` rows, mapping values, substring/topic(0.5)/cosine(0.85) dedup, tiers, origin gates, two-tier injection (37,000 + 1,650 chars) | `lessons.js` |

Cross-cutting behavior also ported: prompt-injection screening with
invisible-character decoding, value-frame neutralization, tombstone
deletes, supersession with episodic retirement (≤3 per write), audit
trail (`memory_events`), recall-use stats, `pinned_memory` with the
30,000-char budget and starter-pin priority, and the two-path
consolidation state machine (30-message prefs offset vs. the durable
history marker with 5-attempt backoff and span abandon).

## The management page (the plugin's own sidebar panel)

The plugin integrates its own management page: a **Memory** entry in the
sidebar's panel list (beside Plugins and Tasks) that opens the page in the
main column, using the same two registrations every shipped panel uses —
the page in the `main` slot (key `kirocrew-memory`) and the icon in
`sidebar.panellist`. Everything lives inside this one plugin package
(`client.js` + the Host-side `/memory-api` routes it talks to), with no
separate service. The page re-uses the exact layer methods the agent tools
call (one operation, two callers):

| Tab | What you can do |
|---|---|
| 概览 Overview | Layer counts against their context caps, decay rate, embedding provider, consolidation offsets, store path |
| 事实 Facts | Search/browse/edit/forget semantic facts, browse forgotten tombstones, revive a forgotten fact |
| 教训 Lessons | Add a lesson (rule / NOT clause / tier), edit via `write_lesson` (enrichment and dedup rules stay in force), forget |
| 情景 Episodes | Search episodic fragments, forget, restore tombstones |
| 文档 Documents | Edit `preferences.md` and `projects.md` with baseline compare-and-swap (stale saves are refused, exactly like the consolidator's CAS) |
| 历史 History | Open daily history files, prune files past the retention window |
| 固定 Pinned | See every chat's pins, unpin |
| 审计 Audit | The `memory_events` trail — every write, refusal, conflict and retirement, filterable by event and layer |

Transport: the Host registers `/memory-api` (GET reads) and
`/memory-api/mutate` (POST writes). Both run the same trust gate as the
`/api` bridge — the Host/Origin fence plus an authenticated browser Peer
(`connection.requestRejection`) — so a random web page or an
unauthenticated local process can neither read nor mutate memory. The
route shapes adapt to the host generation at registration: raw
`{ kind: 'exact', path, handler(req, res) }` on webServer 0.2.x hosts, the
fetch-Request/Response `resource` route on other generations, with
`apiRouteStyle` to pin the transport explicitly.

## Semantic embedding: one model file, two deployment shapes

The plugin binds to **one** model — the multilingual **Qwen3-Embedding-0.6B**
GGUF (dim 1024), exactly what KiroCrew ships — and picks its mode purely by
that file's presence:

- **Full deployment** = the plugin package + the model file (dropped in
  `<pluginDir>/models/`, the store's `models/`, or via `embedModelPath`):
  llama.cpp runs it in-process — `meaning` recall, cross-language queries
  and semantic dedup, text never leaves the machine.
- **Lightweight deployment** = the package alone: deterministic hashed
  lexical vectors, zero dependencies and zero network; `meaning`
  /cross-language degrade, everything else behaves identically.

No provider switching, no downloads: provisioning is placing one file
(see [docs/DEPLOY.md](docs/DEPLOY.md)). A model identity change clears
stored vectors once and a paced background sweep re-embeds every record.

## Installation

**Plugins → Add plugin** and pick this directory, or:

```
plugin_manager install_bundle target="<this directory>"
```

Data lands in `~/.dsh/kirocrew-memory/` (`memory.db`, `memory/preferences.md`,
`memory/projects.md`, `memory/history/`). The plugin declares no
`@deepseek-ai/*` package dependencies — all host interaction goes through
core services (`tools`, `systemPrompt`, `llm`, `timer`, `webServer`,
`connection`) — so it installs on any DSH release that ships the standard
web composition.

## Configuration (cordis.patch.yml)

```yaml
- insert:
    - id: kirocrew-memory
      name: dsh-kirocrew-memory
      config:
        embeddingProvider: local        # local | ollama | openai
        embeddingDim: 1024
        historyIdleHours: 3
        extractionInstructions: ""      # owner guidance for consolidation
        factOriginGate: enforce
        lessonOriginGate: enforce
        kindRouting: enforce            # label call drops transient project.* state items
        injectLessonsPerTurn: off       # enforce to top-up matching lessons on every message
        deferUnattendedConsolidation: false
        injectMemory: true
        injectLessons: true
        injectActivity: true
        apiRouteStyle: auto            # auto | raw | resource — webServer route generation
```

Consolidation model calls use the calling agent's provider/model by default;
set `consolidationProvider`/`consolidationModel` to pin them.

- `persistenceEnabled: false` stops transcript capture, session model storage and automatic consolidation. Manual writes remain available. Existing data stays in place and pending work can resume when re-enabled.
- `writesEnabled: false` also disables tool and management writes, embedding backfill and history pruning. Both switches default to true.
- After restart the idle sweep checks pending SQLite transcripts. A configured provider/model pair takes precedence over the model saved for that session. Legacy sessions without a saved model wait for activity in that session or a configured pair.
- The five explicit `memory_recall` modes accept integer `topK` (1–100, default 8) within 16 KiB. Auto mode matches lesson terms, accepts optional `repoScope` for project lessons, and passes unused space to facts and then episodes.

## What is deliberately not ported

- **Crew/member stores** (per-member SQLite silos, `memory_items` unified
  table, V2 review proposals). This port keeps KiroCrew's V1 lineage, which
  carries all decay/dedup behavior.
- **Dashboard memory UI** (Memories/Graph/Audit pages) — replaced by the
  integrated sidebar panel; the audit trail is the `memory_events` table.
- **`memory.dream`** propose pass and lesson triggers — maintenance passes
  around the core store, out of scope for a first release.
- **Local GGUF embedding model** — replaced by a deterministic hashed
  lexical provider (same seam, same failure semantics) or any
  Ollama/OpenAI-compatible endpoint.

## Verification

- `node --test test/regression.test.mjs` checks consolidation, restart, write controls and recall with a temporary database and simulated host.
- `node test/engine.test.mjs` — 29 tests over the ported algorithms
  (formulae, gates, dedup, decay, offsets, budgets) all pass.
- Live check: `plugin_manager` reports `application: applied`; the eight
  tools resolve through `Tool.listTools`; the store and markdown tree are
  created at `~/.dsh/kirocrew-memory/`; the management page renders from
  the sidebar entry with the trust gate answering 401 to unauthenticated
  requests.

## License

[Apache-2.0](LICENSE). KiroCrew's design is attributed in [NOTICE.md](NOTICE.md);
this implementation is original code written against the DeepSeek Harness
plugin APIs and is not affiliated with or endorsed by kirodotdev.
