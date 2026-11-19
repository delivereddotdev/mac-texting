/**
 * The website side. Every 15 s: fetch new leads and Alex's commands, then report health and
 * changes. The site is the only place Alex's phone talks to, so this is the whole control plane.
 */

import type { Stoppable } from "../primitives.ts";
import type { Attention, ConversationSummary, Lead, Command } from "../conversations/index.ts";

/** Lead and command ids stored since the last inbox call. Lost on a crash, which only means the site sends them once more and the ledger drops them. */
const toAck = { leads: new Set<string>(), commands: new Set<string>() };

/**
 * Runs syncOnce every 15 s, one at a time. On failure waits 15, 30, 60, then 60 s.
 * Nothing here alerts about the site being unreachable: the site's own watchdog notices the
 * missing heartbeat and tells Alex, which works even when the Mac Mini is off.
 */
export function startSiteSync(): Stoppable {
  throw new Error("not implemented");
}

/**
 * 1. inbox. POST /api/texting/inbox { contract, ackLeads, ackCommands }
 *    On 200: drop the acked ids from toAck. For each lead: recordLead(toLead(wire)), add id to
 *    toAck. Same for commands. A response that fails InboxResponse is a site bug: nothing is
 *    recorded or acked, so the lead stays waiting on the site and its watchdog fires at 4 min.
 * 2. report. r = nextReport(20)
 *    POST /api/texting/report { contract, sentAt, health, conversations, alerts, throughSeq }
 *    On 200: markReported(storedThroughSeq).
 *    health = conversations status + messagesStatus() + brainStatus() + code version.
 * Leads first, because they carry the 5-minute promise.
 */
export async function syncOnce(): Promise<void> {
  void toAck;
  throw new Error("not implemented");
}

/** Wire to domain. Brands the ids; phone is already E.164 by the contract. */
function toLead(wire: unknown): Lead {
  void wire;
  throw new Error("not implemented");
}

function toCommand(wire: unknown): Command {
  void wire;
  throw new Error("not implemented");
}

/** Domain to wire. The only place a LeadHandle becomes a plain "phone" string. */
function toWireConversation(summary: ConversationSummary): unknown {
  void summary;
  throw new Error("not implemented");
}

/**
 * The push text Alex reads on his lock screen. Plain English, names the parent's number and what
 * to do. Examples:
 *   ai_asked          "AI needs you with +1 469-555-0134: asks about Sunday lessons in Springfield."
 *   lesson_arranged   "Free lesson set: Sat Nov 22, 10 am, Springfield, Ethan (8th grade). Add it to your calendar."
 *   send_unconfirmed  "Not sure this text reached +1 469-555-0134: 'Great, Saturday works...'. Check the thread, then hand back."
 *   wrong_number_paused "AI paused: a text went out from a number that isn't the business line. Check Messages settings."
 */
function alertText(attention: Attention): string {
  void attention;
  throw new Error("not implemented");
}

void toLead;
void toCommand;
void toWireConversation;
void alertText;
