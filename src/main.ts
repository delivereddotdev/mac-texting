/**
 * The Demo Studio texting service. launchd starts this file on the Mac Mini, in Alex's login
 * session, and starts it again whenever it exits.
 *
 * Module map. Each folder's index.ts is its whole public surface; a lint rule
 * (no-restricted-imports in vite.config.ts) fails the build on deep imports.
 *
 *   conversations/  The ledger of facts and the rules over it: whose turn it is in each thread,
 *                   what is due, and the only way to get permission to send a text.
 *   brain/          What to say. Knowledge files, prompt files, OpenAI. Evals call it directly.
 *   imessage/       The imsg child process. The privacy gate on every incoming row, and send().
 *   site/           The website contract. Leads and Alex's commands in, reports and alerts out.
 *   worker.ts       Runs due work. Asks the brain, sends through imessage, records results.
 *
 * Every guarantee lives in one place:
 *   1 only leads           imessage/wire.ts gate() + LeadHandle, which only conversations mints
 *   2 never twice          conversations ledger keys + SendTicket, which only beginSend mints
 *   3 Alex takes over       conversations/rules.ts, the "this_account" message case
 *   4 parent's language    brain (prompt + greetings) and evals
 *   5 traceable knowledge  brain/knowledge.ts content hashes, written on every decision
 *   6 offline evals        brain.decide(view) has no Messages, ledger or site dependency
 *   7 visible from phone   site reports every 15 s; the site's watchdog covers a dead Mac
 *   8 survives restarts    ledger replay at boot, imsg resume cursor, in-doubt sends never resent
 */

import { mkdirSync } from "node:fs";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { brainStatus } from "./brain/index.ts";
import { checkAllConfig, storeConfig } from "./config.ts";
import { openConversations } from "./conversations/index.ts";
import { startMessages } from "./imessage/index.ts";
import { code, log } from "./log.ts";
import { startSiteSync } from "./site/index.ts";
import { codeVersion } from "./version.ts";
import { startWorker } from "./worker.ts";

let lock: DatabaseSync | null = null;

/**
 * One copy of the service at a time: a second one would fold its own stale view of the ledger.
 * The lock is an exclusive SQLite lock, which the OS drops when the process dies however it dies,
 * so a crash never leaves a stale lock behind.
 */
function holdServiceLock(): void {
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
  lock = db;
}

export async function main(): Promise<void> {
  checkAllConfig();
  holdServiceLock();
  openConversations();
  brainStatus();
  const messages = startMessages();
  const worker = startWorker();
  const site = startSiteSync();
  log("started", { code: code(codeVersion()), locked: lock !== null });

  let stopping = false;
  const shutdown = async () => {
    if (stopping) return;
    stopping = true;
    log("stopping", {});
    await worker.stop();
    await site.stop();
    await messages.stop();
    process.exit(0);
  };
  process.on("SIGTERM", () => void shutdown());
  process.on("SIGINT", () => void shutdown());
}

if (import.meta.main) await main();
