import type { Instant } from "../primitives.ts";
import type { LedgerEvent } from "./events.ts";
import type { Seq } from "./types.ts";

/**
 * The ledger file. SQLite through node:sqlite (DatabaseSync), private to the conversations
 * module; nothing else opens it. Synchronous calls on Node's one thread mean a check in rules
 * and the insert that follows it cannot interleave with another fact.
 *
 *   PRAGMA journal_mode = WAL;  PRAGMA synchronous = FULL;
 *
 *   CREATE TABLE IF NOT EXISTS events (
 *     seq    INTEGER PRIMARY KEY AUTOINCREMENT,
 *     key    TEXT NOT NULL UNIQUE,   -- keyOf(event): the idempotency key
 *     handle TEXT,                   -- the lead's E.164 number, NULL for pause and resume
 *     at     TEXT NOT NULL,          -- the app clock when recorded
 *     body   TEXT NOT NULL           -- the LedgerEvent as JSON
 *   );
 *
 *   CREATE TABLE IF NOT EXISTS cursors (
 *     name  TEXT PRIMARY KEY,        -- 'watch': highest imsg row id handled
 *     value INTEGER NOT NULL         -- 'report': highest seq the site confirmed storing
 *   );
 *
 * Two tables. Conversation state is not a table; it is derived, so it cannot drift from the facts.
 */

let path: string | null = null;

export function openLedger(file: string): void {
  path = file;
  throw new Error("not implemented");
}

/** INSERT OR IGNORE. Returns the new seq, or null when a fact with this key is already stored. */
export function append(
  key: string,
  handle: string | null,
  at: Instant,
  event: LedgerEvent,
): Seq | null {
  void key;
  void handle;
  void at;
  void event;
  throw new Error("not implemented");
}

/** Every fact in seq order, parsed with parseEvent. Used once, at boot. */
export function readAll(): Iterable<{ seq: Seq; at: Instant; event: LedgerEvent }> {
  throw new Error("not implemented");
}

export function cursor(name: "watch" | "report"): number | null {
  void name;
  throw new Error("not implemented");
}

export function setCursor(name: "watch" | "report", value: number): void {
  void name;
  void value;
  throw new Error("not implemented");
}

/** BEGIN IMMEDIATE ... COMMIT around fn, ROLLBACK if it throws. */
export function inTransaction<T>(fn: () => T): T {
  void fn;
  void path;
  throw new Error("not implemented");
}
