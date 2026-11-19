/**
 * The Demo Studio texting service. launchd starts this file on the Mac Mini, in Alex's login
 * session, and starts it again whenever it exits.
 *
 *   conversations/  The ledger of facts and the rules over it: whose turn it is in each thread,
 *                   what is due, and the only way to get permission to send a text.
 *   brain/          What to say. Knowledge files, prompt files, OpenAI. Evals call it directly.
 *   imessage/       The imsg child process. The privacy gate on every incoming row, and send().
 *   site/           The website contract. Leads and Alex's commands in, reports and alerts out.
 *   worker.ts       Runs due work. Asks the brain, sends through imessage, records results.
 *
 * Every guarantee lives in one place:
 *   1 only leads           imessage/wire.ts privacyGate() + LeadHandle, which only conversations mints
 *   2 never twice          conversations ledger keys + SendTicket, which only beginSend mints
 *   3 Alex takes over       conversations/rules.ts, the "this_account" message case
 *   4 parent's language    brain (prompt + greetings) and evals
 *   5 traceable knowledge  brain/knowledge.ts content hashes, written on every decision
 *   6 offline evals        brain.decide(view) has no Messages, ledger or site dependency
 *   7 visible from phone   site reports every 15 s; the site's watchdog covers a dead Mac
 *   8 survives restarts    ledger replay at boot, imsg resume cursor, in-doubt sends never resent
 */

import { checkKnowledge } from "./brain/index.ts";
import { checkAllConfig } from "./config.ts";
import { openConversations } from "./conversations/index.ts";
import { startMessages } from "./imessage/index.ts";
import { code, log } from "./log.ts";
import { startSiteSync } from "./site/index.ts";
import { holdSingleInstanceLock } from "./single-instance-lock.ts";
import { codeVersion } from "./version.ts";
import { startWorker } from "./worker.ts";

export async function main(): Promise<void> {
  checkAllConfig();
  const lock = holdSingleInstanceLock();
  openConversations();
  checkKnowledge();
  const messages = startMessages();
  const worker = startWorker();
  const site = startSiteSync();
  log("started", { code: code(codeVersion()) });

  let stopping = false;
  const shutdown = async () => {
    if (stopping) return;
    stopping = true;
    log("stopping", {});
    await worker.stop();
    await site.stop();
    await messages.stop();
    lock.release();
    process.exit(0);
  };
  process.on("SIGTERM", () => void shutdown());
  process.on("SIGINT", () => void shutdown());
}

if (import.meta.main) await main();
