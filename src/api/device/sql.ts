/**
 * The slice of Durable Object SQLite (`ctx.storage.sql`) the device machine uses. Kept as an
 * interface so the machine runs unchanged against `node:sqlite` in unit tests.
 */
export type SqlValue = ArrayBuffer | string | number | null

export interface Sql {
  exec<T extends Record<string, SqlValue>>(query: string, ...bindings: Array<SqlValue>): { toArray(): Array<T> }
}

/** Schema for the device's own SQLite database. Idempotent; run on every DO start. */
export const MIGRATIONS: ReadonlyArray<string> = [
  `CREATE TABLE IF NOT EXISTS messages (
    id TEXT PRIMARY KEY,
    seq INTEGER NOT NULL,
    to_number TEXT NOT NULL,
    body TEXT NOT NULL,
    sim_slot INTEGER,
    attempt INTEGER NOT NULL,
    state TEXT NOT NULL,
    expires_at INTEGER NOT NULL,
    parts INTEGER,
    error_code TEXT,
    created_at INTEGER NOT NULL,
    updated_at INTEGER NOT NULL,
    dispatched_at INTEGER,
    accepted_at INTEGER,
    sent_at INTEGER,
    delivered_at INTEGER,
    failed_at INTEGER
  )`,
  `CREATE INDEX IF NOT EXISTS messages_state_seq ON messages (state, seq)`,
  `CREATE TABLE IF NOT EXISTS inbound (
    local_id TEXT PRIMARY KEY,
    from_number TEXT NOT NULL,
    body TEXT NOT NULL,
    sim_slot INTEGER,
    received_at TEXT NOT NULL,
    stored_at INTEGER NOT NULL
  )`,
  // Transactional outbox: events are written in the same synchronous step as the state change
  // and flushed to the events Queue afterwards, so a Queue outage never loses an event.
  `CREATE TABLE IF NOT EXISTS outbox (
    seq INTEGER PRIMARY KEY AUTOINCREMENT,
    event TEXT NOT NULL,
    created_at INTEGER NOT NULL
  )`,
  `CREATE TABLE IF NOT EXISTS meta (
    key TEXT PRIMARY KEY,
    value TEXT NOT NULL
  )`
]

/**
 * Column additions for DOs created before them, applied once each, in order. The version lives
 * in `meta.schemaVersion`; a database without it is version 1 (the tables above).
 */
export const UPGRADES: ReadonlyArray<ReadonlyArray<string>> = [
  // 1 → 2: the channel a `send` asks for; NULL = SMS (`channel` omitted).
  [`ALTER TABLE messages ADD COLUMN channel TEXT`]
]
