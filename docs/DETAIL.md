# KiroCrew memory

Six-layer persistent memory reproduced from KiroCrew 0.19.0 as a DeepSeek
Harness host plugin. The port follows the original algorithms, constants and
prompt templates from the source; every deviation is flagged `ADAPTED` in
code comments and listed below.

## What it does

- **Session-start memory block.** A system-prompt section carries the
  KiroCrew startup assembly: `## User Preferences` (preferences.md + `pref.*`
  facts), `## Active Projects` (projects.md), `## Recent History` (daily
  markdown history with three-tier decay), the semantic facts block, the
  episodic block, and the two-tier learned-corrections block. The snapshot
  refreshes in the background when memory changes.
- **Per-message injections.** Each entering step can append a sourced
  user-role snapshot with the episodic top-8 (raw-cosine gate →
  decay-adjusted score → MMR diversity rerank, 3,000-char cap) and a
  per-turn lessons top-up (≤3 rules, ≤2,000 chars, never repeated in one
  session). Pinned memories ride along on the first step.
- **Consolidation.** Two independent paths, exactly like the original:
  the preferences path fires every 30 messages and owns its own offset; the
  history path fires after 3 idle hours (or session end), keeps a durable
  marker with retry bookkeeping (5 attempts, 900 s → 86,400 s backoff, span
  abandon), and never lets the prefs path advance it. The consolidator asks
  the model for `history_entry` / `semantic` / `episodic` / `lessons` /
  `preferences_update` / `projects_update` with the original caps (20 facts,
  10 episodes, 10 lessons, 2,000-char values, 65,536-char prompt budget) and
  withholds deletes for keys the model never saw.
- **Origin gates.** Spans with no human turn never write `pref.*`/`user.*`
  facts or preferences.md, and their lessons are demoted to `on_topic`
  findings without a NOT clause (both gates default `enforce`).
- **Lessons.** `lesson.<md5(rule|scope)[:12]>` semantic rows with mapping
  values, exact-match enrichment (NOT clause, write-once category/scope/
  tier), substring + topic-overlap (≥0.5, larger-side denominator) + cosine
  (>0.85) dedup, authority pre-pass for user-taught rules, queued
  supersession after commit.
- **Decay.** Episodic recall scores `cosine × (0.7 + 0.3×importance) ×
  e^(−rate×days)` with per-tag rates (default 0.03/day); history renders
  full entries for 14 days, first-entry summaries to 60 days, bare counts to
  180 days, and files are pruned from disk after 365 days.
- **Semantic write gating.** Key pattern, prefix allowlist
  (`pref.* project.* user.* lesson.*` + configured extras), reserved
  `system.*`, the 0.8 confidence gate for automated writes, user-explicit
  priority, the exact 0.1 confidence gap (integer-hundredths comparison),
  4,096-byte values and prompt-injection screening with invisible-character
  decoding.

## Tools for the agent

| Tool | Purpose |
|---|---|
| `memory_recall` | Search memory with `auto/words/meaning/exact/latest/browse` modes, including the missing-words and not-mentioned notes |
| `memory_list` | Browse keys and values with paging |
| `memory_get` | Full record with provenance and revision history |
| `memory_write` | User-explicit fact write (always wins) |
| `memory_forget` | Soft delete with tombstones |
| `learn_add` | Save a learned correction (lesson) |
| `pinned_memory` | Pin/unpin/list pins; pin onto a worker chat |
| `memory_stats` | Layer counts, budgets, decay settings |

## Management page (the Memory panel in the sidebar)

The plugin adds its own **Memory** entry to the sidebar's panel list; it
opens the management page in the main column for reviewing and
maintaining every stored artifact: an overview of layer counts against
their context caps, searchable facts / lessons / episodes with edit,
forget and restore (lesson edits re-run `write_lesson`, so enrichment and
dedup rules stay in force), the preferences.md / projects.md documents
with baseline compare-and-swap saves, daily history files with retention
pruning, pinned memories per chat, and the full write audit trail. Reads
and writes go through `/memory-api`, which applies the same trust gate as
the `/api` bridge (Host/Origin fence + authenticated browser peer).

## Storage

One SQLite database (`memory.db`) with KiroCrew's V1-lineage schema —
`semantic_memory`, `episodic_memories`, `memory_events`, `memory_meta`,
`schema_version` — plus the revision tables and an FTS5 index. Markdown
files live beside it: `memory/preferences.md`, `memory/projects.md`,
`memory/history/YYYY-MM-DD.md`. Default directory: `~/.dsh/kirocrew-memory`
(configurable).

## Configuration

All fields are optional. Highlights: `embeddingProvider` (`local` hashed
lexical vectors by default, `ollama` or `openai` endpoints), `embeddingDim`,
`consolidationProvider`/`consolidationModel` (default: the calling agent's
model), `historyIdleHours` (3), `extractionInstructions`,
`factOriginGate`/`lessonOriginGate` (`enforce`), `deferUnattendedConsolidation`,
`injectMemory`/`injectLessons`/`injectActivity`, `historyMaxDays` (365).

## Adaptations (full list in the package README)

- The FAISS/numpy resident scoring sets become plain in-memory vector
  caching; brute-force cosine produces the same scores.
- The default embedding provider is a deterministic hashed lexical vector
  space in-process (KiroCrew ships a local GGUF model); `ollama` and
  `openai` providers match the original's `ollama_http` seam.
- Pins are stored per session in SQLite instead of a transcript metadata
  row; the consolidator reads a bounded transcript buffer instead of the
  raw session files.
- No crew/member stores, no dashboard memory page, no `dream` UI; the
  audit trail is the `memory_events` table, readable with any SQLite tool.
