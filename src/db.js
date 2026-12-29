/**
 * SQLite schema and connection — faithful transcription of KiroCrew 0.19.0's
 * V1 lineage (`vector_memory_lifecycle.py:257-288`, migrations [1,2,3]) plus
 * the shared tables both lineages carry (memory_schema.py:186-211) and the
 * record-metadata extension tables (memory_record_metadata.py:158-200).
 *
 * ADAPTED additions, flagged per statement:
 * - `memory_fts` FTS5 index (KiroCrew's crew lineage has one, member stores
 *   only); used here for the `words` recall mode and keyword fallback.
 * - `pinned_memories` table: KiroCrew stores pins in a transcript metadata
 *   row; DSH has no such per-session header, so pins are session-keyed rows.
 * - consolidation progress keys live in `memory_meta` instead of transcript
 *   metadata (same key names).
 */

import { DatabaseSync } from 'node:sqlite';
import { mkdirSync } from 'node:fs';
import { createHash } from 'node:crypto';
import { join } from 'node:path';

export const MEMORY_DB_FILE = 'memory.db';   // memory_stores.py

export const SCHEMA_SQL = /* sql */ `
CREATE TABLE IF NOT EXISTS schema_version (
    version INTEGER PRIMARY KEY,
    applied_at TEXT NOT NULL
);

CREATE TABLE IF NOT EXISTS semantic_memory (
    key TEXT PRIMARY KEY,
    value_json TEXT NOT NULL,
    confidence REAL DEFAULT 0.5,
    source TEXT NOT NULL,
    created_at TEXT NOT NULL,
    updated_at TEXT NOT NULL,
    is_deleted INTEGER DEFAULT 0,
    embedding BLOB
);
CREATE INDEX IF NOT EXISTS idx_semantic_deleted ON semantic_memory(is_deleted);

CREATE TABLE IF NOT EXISTS episodic_memories (
    id TEXT PRIMARY KEY,
    conversation_id TEXT,
    text TEXT NOT NULL,
    embedding BLOB,
    tags TEXT DEFAULT '[]',
    importance REAL DEFAULT 0.5,
    created_at TEXT NOT NULL,
    last_accessed_at TEXT,
    is_deleted INTEGER DEFAULT 0
);
CREATE INDEX IF NOT EXISTS idx_episodic_deleted ON episodic_memories(is_deleted);
CREATE INDEX IF NOT EXISTS idx_episodic_created ON episodic_memories(created_at);
CREATE INDEX IF NOT EXISTS idx_episodic_conversation ON episodic_memories(conversation_id);

CREATE TABLE IF NOT EXISTS memory_events (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    event_type TEXT NOT NULL,
    memory_type TEXT NOT NULL,
    memory_key TEXT NOT NULL,
    old_value TEXT,
    new_value TEXT,
    source TEXT NOT NULL,
    created_at TEXT NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_events_type ON memory_events(memory_type, created_at);
CREATE INDEX IF NOT EXISTS idx_events_key ON memory_events(memory_key);

CREATE TABLE IF NOT EXISTS memory_meta (
    key TEXT PRIMARY KEY,
    value TEXT NOT NULL,
    updated_at TEXT NOT NULL
);

-- Extension tables (memory_record_metadata.py:158-200)
CREATE TABLE IF NOT EXISTS memory_record_meta (
    record_id TEXT PRIMARY KEY,
    kind TEXT NOT NULL,
    revision INTEGER NOT NULL,
    category TEXT NOT NULL DEFAULT '',
    subject TEXT NOT NULL DEFAULT '',
    predicate TEXT NOT NULL DEFAULT '',
    scope TEXT NOT NULL DEFAULT '',
    status TEXT NOT NULL DEFAULT 'active',
    valid_from TEXT NOT NULL DEFAULT '',
    valid_until TEXT NOT NULL DEFAULT '',
    observed_at TEXT NOT NULL DEFAULT '',
    source_ref TEXT NOT NULL DEFAULT '',
    content_hash TEXT NOT NULL,
    email_addresses TEXT NOT NULL DEFAULT '[]',
    updated_at TEXT NOT NULL
);
CREATE TABLE IF NOT EXISTS memory_revisions (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    record_id TEXT NOT NULL,
    revision INTEGER NOT NULL,
    base_revision INTEGER NOT NULL,
    status TEXT NOT NULL,
    operation TEXT NOT NULL,
    source TEXT NOT NULL,
    before_json TEXT,
    after_json TEXT,
    metadata_json TEXT NOT NULL,
    created_at TEXT NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_memory_revision_record ON memory_revisions(record_id, id);

-- ADAPTED: session-keyed pinned memory (KiroCrew keeps pins on the
-- transcript metadata row; see module docstring).
CREATE TABLE IF NOT EXISTS pinned_memories (
    session_key TEXT NOT NULL,
    kind TEXT NOT NULL,
    record_id TEXT NOT NULL,
    incarnation TEXT NOT NULL DEFAULT '',
    pinned_at REAL NOT NULL,
    by_session TEXT NOT NULL DEFAULT '',
    PRIMARY KEY (session_key, kind, record_id)
);

-- ADAPTED: FTS5 keyword index (crew-lineage memory_fts shape).
CREATE VIRTUAL TABLE IF NOT EXISTS memory_fts USING fts5(path UNINDEXED, content);
CREATE INDEX IF NOT EXISTS memory_fts_path ON memory_fts_content(c0);

-- ADAPTED: consolidation transcript buffer. KiroCrew reads the session
-- transcripts directly; a DSH host plugin keeps its own bounded buffer so
-- the consolidation offset machinery (marker + sub-offset) stays identical.
CREATE TABLE IF NOT EXISTS consolidation_messages (
    seq INTEGER PRIMARY KEY AUTOINCREMENT,
    session_key TEXT NOT NULL,
    role TEXT NOT NULL,
    text TEXT NOT NULL,
    is_human INTEGER NOT NULL DEFAULT 0,
    tools TEXT NOT NULL DEFAULT '',
    created_at TEXT NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_consolidation_session ON consolidation_messages(session_key, seq);
`;

export const SCHEMA_VERSION = 1;

/** Open (and initialize) the memory database under `dataDir`. */
export function openDatabase(dataDir, log = () => {}) {
  mkdirSync(dataDir, { recursive: true });
  const db = new DatabaseSync(join(dataDir, MEMORY_DB_FILE));
  db.exec('PRAGMA journal_mode = WAL');
  db.exec('PRAGMA busy_timeout = 5000');
  db.exec('PRAGMA foreign_keys = 0');
  db.exec(SCHEMA_SQL);
  const row = db.prepare('SELECT MAX(version) v FROM schema_version').get();
  if (!row?.v) {
    db.prepare('INSERT INTO schema_version (version, applied_at) VALUES (?, ?)')
      .run(SCHEMA_VERSION, new Date().toISOString());
  }
  log(`memory db opened at ${join(dataDir, MEMORY_DB_FILE)}`);
  return db;
}

// ── memory_meta helpers (used for consolidation progress + counters) ────────

export function metaGet(db, key) {
  const row = db.prepare('SELECT value FROM memory_meta WHERE key = ?').get(key);
  return row?.value;
}

export function metaSet(db, key, value) {
  db.prepare(
    `INSERT INTO memory_meta (key, value, updated_at) VALUES (?, ?, ?)
     ON CONFLICT(key) DO UPDATE SET value = excluded.value, updated_at = excluded.updated_at`,
  ).run(key, String(value), new Date().toISOString());
}

export function metaDelete(db, key) {
  db.prepare('DELETE FROM memory_meta WHERE key = ?').run(key);
}

/** Audit trail write (memory_events). `new_value`/`old_value` are JSON or null. */
export function logEvent(db, { eventType, memoryType, memoryKey, oldValue = null, newValue = null, source }) {
  db.prepare(
    `INSERT INTO memory_events (event_type, memory_type, memory_key, old_value, new_value, source, created_at)
     VALUES (?, ?, ?, ?, ?, ?, ?)`,
  ).run(eventType, memoryType, memoryKey, oldValue, newValue, source, new Date().toISOString());
}

/** sha256 helper for content hashes and digests. */
export function sha256(text) {
  return createHash('sha256').update(text).digest('hex');
}
