import { mkdirSync } from "node:fs";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { storeConfig } from "./config.ts";

/**
 * One copy of the service at a time: a second one would fold its own stale view of the ledger.
 * The lock is an exclusive SQLite lock, which the OS drops when the process dies however it dies,
 * so a crash never leaves a stale lock behind. Throws when another copy holds it. Keep the
 * returned lock referenced until shutdown: closing it releases the lock.
 */
export function holdSingleInstanceLock(): { release(): void } {
  const { dataDir } = storeConfig();
  mkdirSync(dataDir, { recursive: true });
  const file = join(dataDir, "service.lock");
  const db = new DatabaseSync(file);
  try {
    db.exec("PRAGMA locking_mode = EXCLUSIVE; BEGIN EXCLUSIVE;");
  } catch {
    db.close();
    throw new Error(`Another copy of the service is already running: it holds ${file}.`);
  }
  return { release: () => db.close() };
}
