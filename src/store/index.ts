import { Database } from "bun:sqlite";
import { mkdirSync } from "node:fs";
import { join } from "node:path";
import { config } from "../config.ts";
import { SCHEMA } from "./schema.ts";

let database: Database | null = null;

export function openStore(): void {
  const dir = config().dataDir;
  mkdirSync(dir, { recursive: true });
  database = new Database(join(dir, "app.sqlite"), { create: true, strict: true });
  database.exec(SCHEMA);
  ensureColumn(database, "contacts", "first_message_due_at", "TEXT");
  ensureColumn(database, "contacts", "attribution", "TEXT");
  ensureColumn(database, "contacts", "follow_up_due_at", "TEXT");
  ensureColumn(database, "contacts", "follow_up_reason", "TEXT");
  ensureColumn(database, "contacts", "nudge_due_at", "TEXT");
}

function ensureColumn(conn: Database, table: string, column: string, definition: string): void {
  const columns = conn.query<{ name: string }, []>(`PRAGMA table_info(${table})`).all();
  if (columns.some((c) => c.name === column)) return;
  conn.exec(`ALTER TABLE ${table} ADD COLUMN ${column} ${definition}`);
}

export function closeStore(): void {
  database?.close();
  database = null;
}

export function storePath(): string {
  return join(config().dataDir, "app.sqlite");
}

export function db(): Database {
  if (database === null) throw new Error("The store is not open. openStore() runs at boot.");
  return database;
}

export function inTransaction<T>(work: () => T): T {
  return db().transaction(work).immediate();
}

export function readSetting(key: string): string | null {
  const row = db()
    .query<{ value: string }, [string]>("SELECT value FROM settings WHERE key = ?")
    .get(key);
  return row?.value ?? null;
}

export function writeSetting(key: string, value: string): void {
  db().run(
    "INSERT INTO settings (key, value) VALUES (?, ?) ON CONFLICT (key) DO UPDATE SET value = excluded.value",
    [key, value],
  );
}

export function holdOneCopyLock(): { release(): void } {
  const dir = config().dataDir;
  mkdirSync(dir, { recursive: true });
  const file = join(dir, "one-copy.lock");
  const lock = new Database(file, { create: true });
  try {
    lock.exec("PRAGMA locking_mode = EXCLUSIVE; BEGIN EXCLUSIVE;");
  } catch {
    lock.close();
    throw new Error(`Another copy of the service is already running. It holds ${file}.`);
  }
  return { release: () => lock.close() };
}
