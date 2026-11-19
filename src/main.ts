/**
 * The Demo Studio texting service. launchd starts this file on the Mac Mini, in Alex's login
 * session, and starts it again whenever it exits.
 *
 * Module map. Each folder's index.ts is its whole public surface; a lint rule
 * (no-restricted-imports on "*\/conversations/*" and the like) fails the build on deep imports.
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

import { checkAllConfig } from "./config.ts";
import { openConversations } from "./conversations/index.ts";
import { startMessages } from "./imessage/index.ts";
import { startSiteSync } from "./site/index.ts";
import { startWorker } from "./worker.ts";

export async function main(): Promise<void> {
  // checkAllConfig();          // a missing setting stops the service now, not at the first lead
  // openConversations();       // replays the ledger into memory
  // const messages = startMessages();
  // const worker = startWorker();
  // const site = startSiteSync();
  //
  // On SIGTERM (the updater restarts the service this way):
  //   await worker.stop();     // finishes the job in hand, so a send is not cut off mid-flight
  //   await site.stop();
  //   await messages.stop();   // closes imsg's stdin; imsg drains accepted work, then exits
  //   process.exit(0);
  void checkAllConfig;
  void openConversations;
  void startMessages;
  void startWorker;
  void startSiteSync;
  throw new Error("not implemented");
}
