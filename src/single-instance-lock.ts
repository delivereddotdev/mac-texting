import { mkdirSync } from "node:fs";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { storeConfig } from "./config.ts";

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
