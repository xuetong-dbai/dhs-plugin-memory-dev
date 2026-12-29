# Changelog

All notable changes to this plugin are documented here. The format follows
[Keep a Changelog](https://keepachangelog.com/en/1.1.0/).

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
  decay, MMR λ=0.6 rerank, 0.88 dedup, 10,000-entry cap), and learned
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
