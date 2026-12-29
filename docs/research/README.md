# Research specifications

These five documents were produced during the reproduction study of
KiroCrew 0.19.0 (`kirodotdev/KiroCrew`, Apache-2.0). They transcribe the
original memory system's algorithms, constants, thresholds and prompt
templates with file-and-line citations; the plugin's `src/` implements
them. They are reference material for maintainers, not shipped copy.

- `02-semantic-memory.md` — semantic facts: schema, write gating, conflict ladder, hybrid search
- `03-episodic-history.md` — episodic memory + tiered daily history decay
- `04-lessons.md` — lesson pipeline: dedup, tiers, origin gates, injection
- `05-consolidation-recall-context.md` — two-path consolidator, recall modes, context assembly
- `06-config-management-pinned.md` — configuration keys, edit/forget/restore, pinned memory, audit
