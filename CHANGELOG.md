# Changelog

All notable changes to this plugin are documented here. The format follows
[Keep a Changelog](https://keepachangelog.com/en/1.1.0/).

## [1.2.0] - 2026-12-31

### Added

- **Dual-generation webServer route adaptation.** The management API now
  auto-detects the host's route API at registration: raw
  `{ kind: 'exact' | 'prefix', path, handler(req, res) }` for
  `@deepseek-ai/dsh-host-webserver` 0.2.x hosts, and the original
  fetch-Request/Response `{ kind: 'handler' | 'resource', path,
  resource(request) → Response }` (WebResourceRoute) shapes, preserved
  verbatim, for the generation the plugin was first adapted to. New
  `apiRouteStyle` config (`auto` default, `raw`, `resource`) pins the
  transport when detection needs help. The op dispatch is shared; only the
  transport envelope differs, so behavior on either host generation matches
  its original contract.
- 7 further API tests covering the resource transport and mode overrides
  (24 total in `test/api.test.mjs`).

### Fixed

- Both write handlers require POST and return 405 with Allow for other methods.
  Malformed JSON returns 400. Storage failures are logged and return 500
  without exposing internal error details to the client.

## [1.1.2] - 2026-12-31

### Fixed

- **Management API answers the installed host's route contract.** The
  webServer routes now register raw `{ kind: 'exact', path, handler(req, res) }`
  entries — the shape `@deepseek-ai/dsh-host-webserver` 0.2.1-rc.3 dispatches —
  instead of the fetch-Request/Response `resource` style, which the dispatcher
  matches but cannot call (the route object carries no `.handler`), turning
  every `/memory-api` request into the listener's bare HTTP 400 fallback. The
  sidebar management page loads again. Reads keep the same trust gate as the
  /api bridge (`connection.requestRejection` on the raw request), add a 405
  method guard, and facade failures now answer 500 JSON instead of falling
  into the dispatcher's 400.

### Added

- 13 API contract tests (`test/api.test.mjs`) over a faithful mock of the
  installed webserver's `register`/`match` dispatch and raw req/res — the
  regression host injects no `webServer`, so this layer was previously
  untested and the 400 shipped unnoticed.

## [1.1.1] - 2026-12-30

### Fixed

- Count pending messages by session and cursor after pruning. Restore idle
  work on restart and isolate model selection across sessions.
- Honor persistence and write controls. Prevent stale backfill results
  from overwriting updated embeddings and invalidate vector caches correctly.
- Rank matching lessons in auto recall and redistribute unused context space.
  Share bounded MMR reranking and honor topK in all five explicit modes.

### Added

- Eight regression tests using temporary databases and a simulated host.

## [1.1.0] - 2026-12-29

### Added

- **Semantic embedding bound to one model** — the multilingual
  Qwen3-Embedding-0.6B GGUF (dim 1024), exactly KiroCrew's bundled model,
  run in-process through a deployable llama.cpp runtime (`node-llama-cpp`).
  Two deployment shapes, decided purely by the model file's presence:
  **full** (plugin + model file → `meaning` recall, cross-language queries,
  semantic dedup) and **lightweight** (package only → hashed lexical
  vectors). No provider switching, no downloads; provisioning is placing
  one file (see `docs/DEPLOY.md`).
- Vector-space reconciliation: a model identity change clears stored
  vectors once and a paced background sweep re-embeds every record
  (KiroCrew `reconcile_embedding_space` + `backfill_missing_embeddings`);
  idle unloading follows `embedding_idle_evict_secs` auto semantics.
## [1.0.1] - 2026-12-29

Parity alignment with KiroCrew's injection cadence and consolidation inputs.

### Changed

- **Per-message injections follow the KiroCrew cadence.** Episodic recall
  now fires once per fresh session (the first message) instead of on every
  message; afterwards the agent recalls explicitly through `memory_recall`
  (KiroCrew `turn_message.py:1356-1358`). The per-message lessons top-up
  now defaults to **off**, like `memory.inject_lessons_per_turn`; set
  `injectLessonsPerTurn: enforce` in the patch config to turn it back on.
- **Kind routing for `project.*` writes** (`kindRouting`, default
  `enforce`): before consolidation writes, one small label call classifies
  each `project.*` item as fact / event / state; transient work-state items
  are dropped and audited (KiroCrew `memory_kind_routing.py`). A failed or
  timed-out label call skips the routed items for that pass; set
  `kindRouting: off` to write everything unfiltered.
- **Consolidation transcript now records tool calls.** Assistant rows carry
  the tools used (`[tools: a, b]` in the prompt), so the consolidator sees what
  was done, not only what was said (KiroCrew
  `history_consolidation_span.py:207-221`).

## [1.0.0] - 2026-12-29

First release. A faithful reproduction of KiroCrew 0.19.0's persistent
memory system as a DeepSeek Harness host plugin (see NOTICE.md for
attribution).

### Added

- Six memory layers: `preferences.md` / `projects.md` documents, tiered
  daily history (14/60/180-day render decay, 365-day prune), semantic
  facts (hybrid 0.6·cosine + 0.4·keyword search, 0.8 confidence gate,
  exact 0.1 conflict gap, user-explicit priority), episodic memories
  (two-stage cosine gate, `cosine×(0.7+0.3·importance)·e^(−rate·days)`
  decay, MMR (λ=0.6) rerank, 0.88 dedup, 10,000-entry cap), and learned
  lessons (`lesson.<md5>` keys, substring/topic/cosine dedup, tiers,
  origin gates, two-tier injection).
- Two-path conversation consolidation: 30-message preferences path with
  its own offset; 3-hour-idle history path with a durable marker, 5-attempt
  backoff and span abandon; 65,536-char prompt budget; 20/10/10 extraction
  caps; fact and lesson origin gates (default `enforce`).
- Eight agent tools: `memory_recall` (auto/words/meaning/exact/latest/
  browse), `memory_list`, `memory_get`, `memory_write`, `memory_forget`,
  `learn_add`, `pinned_memory`, `memory_stats`.
- Per-message injections: episodic top-8 (≤3,000 chars) and per-turn
  lessons top-up (≤3 rules, ≤2,000 chars) via `agent/pre-step`.
- Session-start memory block as a system-prompt section, refreshed in the
  background.
- Pinned memory with the 30,000-character budget, starter-pin priority,
  supersession following, and person-taught lesson autopin.
- Integrated sidebar management panel: overview, facts / lessons /
  episodes browsing with edit, forget and restore, markdown documents
  with baseline compare-and-swap, daily history with retention pruning,
  pins per chat, and the full `memory_events` audit trail.
- Embedding provider seam: deterministic in-process hashed lexical
  vectors (default), Ollama (`ollama_http` equivalent), or any
  OpenAI-compatible endpoint; keyword-only degradation on failure.
