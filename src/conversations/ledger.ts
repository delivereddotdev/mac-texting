import { mkdirSync } from "node:fs";
import { dirname } from "node:path";
import { DatabaseSync } from "node:sqlite";
import type { Instant } from "../primitives.ts";
import { parseEvent, type LedgerEvent } from "./events.ts";
import type { Seq } from "./types.ts";

/**
 * The ledger file. SQLite through node:sqlite (DatabaseSync), private to the conversations
 * module; nothing else opens it. Synchronous calls on Node's one thread mean a check in rules
 * and the insert that follows it cannot interleave with another fact.
 */
const SCHEMA = `
  PRAGMA journal_mode = WAL;
  PRAGMA synchronous = FULL;
  PRAGMA busy_timeout = 5000;

  CREATE TABLE IF NOT EXISTS events (
    seq    INTEGER PRIMARY KEY AUTOINCREMENT,
    key    TEXT NOT NULL UNIQUE,
    handle TEXT,
    at     TEXT NOT NULL,
    body   TEXT NOT NULL
  );

  CREATE TABLE IF NOT EXISTS cursors (
    name  TEXT PRIMARY KEY,
    value INTEGER NOT NULL
  );

  CREATE TABLE IF NOT EXISTS checkpoints (
    at    TEXT PRIMARY KEY,
    watch INTEGER NOT NULL
  );
`;

let db: DatabaseSync | null = null;

function ledger(): DatabaseSync {
  if (db === null) throw new Error("the ledger is not open; call openConversations() first");
  return db;
}

export function openLedger(file: string): void {
  mkdirSync(dirname(file), { recursive: true });
  db = new DatabaseSync(file);
  db.exec(SCHEMA);
}

/** INSERT OR IGNORE. Returns the new seq, or null when a fact with this key is already stored. */
export function append(
  key: string,
  handle: string | null,
  at: Instant,
  event: LedgerEvent,
): Seq | null {
  const result = ledger()
    .prepare("INSERT OR IGNORE INTO events (key, handle, at, body) VALUES (?, ?, ?, ?)")
    .run(key, handle, at, JSON.stringify(event));
  return result.changes === 0 ? null : (Number(result.lastInsertRowid) as Seq);
}

/** Every fact in seq order, parsed with parseEvent. Used once, at boot. */
export function* readAll(): Iterable<{ seq: Seq; at: Instant; event: LedgerEvent }> {
  const rows = ledger().prepare("SELECT seq, at, body FROM events ORDER BY seq").iterate();
  for (const row of rows) {
    yield {
      seq: Number(row.seq) as Seq,
      at: String(row.at) as Instant,
      event: parseEvent(String(row.body)),
    };
  }
}

export function cursor(name: "watch" | "report"): number | null {
  const row = ledger().prepare("SELECT value FROM cursors WHERE name = ?").get(name);
  return row === undefined ? null : Number(row.value);
}

export function advanceCursor(name: "watch" | "report", value: number): void {
  ledger()
    .prepare(
      `INSERT INTO cursors (name, value) VALUES (?, ?)
       ON CONFLICT (name) DO UPDATE SET value = max(value, excluded.value)`,
    )
    .run(name, value);
}

/** For a replaced chat.db, whose row ids start over: the only way the watch cursor moves back. Its checkpoints go too. */
export function restartWatchCursor(value: number): void {
  ledger()
    .prepare(
      `INSERT INTO cursors (name, value) VALUES ('watch', ?)
       ON CONFLICT (name) DO UPDATE SET value = excluded.value`,
    )
    .run(value);
  ledger().exec("DELETE FROM checkpoints");
}

export function newestCheckpointAt(): Instant | null {
  const row = ledger().prepare("SELECT max(at) AS at FROM checkpoints").get();
  return row?.at == null ? null : (String(row.at) as Instant);
}

export function addCheckpoint(at: Instant, watch: number): void {
  ledger().prepare("INSERT OR IGNORE INTO checkpoints (at, watch) VALUES (?, ?)").run(at, watch);
}

export function watchCursorAsOf(at: Instant): number | null {
  const newestBefore = ledger()
    .prepare("SELECT watch FROM checkpoints WHERE at <= ? ORDER BY at DESC LIMIT 1")
    .get(at);
  const oldestAfter = () =>
    ledger().prepare("SELECT watch FROM checkpoints ORDER BY at LIMIT 1").get();
  const row = newestBefore ?? oldestAfter();
  return row === undefined ? null : Number(row.watch);
}

/** BEGIN IMMEDIATE ... COMMIT around fn, ROLLBACK if it throws. */
export function inTransaction<T>(fn: () => T): T {
  const database = ledger();
  database.exec("BEGIN IMMEDIATE");
  try {
    const result = fn();
    database.exec("COMMIT");
    return result;
  } catch (error) {
    database.exec("ROLLBACK");
    throw error;
  }
}
