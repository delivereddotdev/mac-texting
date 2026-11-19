/**
 * iMessage, through one supervised `imsg rpc` child.
 *
 * Owns everything about imsg: starting and restarting the child, the watch subscription and its
 * resume cursor, the privacy gate on incoming rows, and turning send replies into outcomes.
 * Lead rows go straight into conversations.observeRow; nothing else in the service sees imsg.
 */

import type { Instant, Stoppable } from "../primitives.ts";
import type { SendOutcome, SendTicket } from "../conversations/index.ts";

export type MessagesStatus = {
  child: "running" | "starting" | "down";
  /** imsg `status` database.ready: false means no Full Disk Access or no chat.db. */
  database: "ready" | "unavailable";
  watching: boolean;
  /** imsg blocked its send lane after a still_in_flight send; cleared by restarting the child. */
  sendLane: "open" | "blocked";
  lastStatusAt: Instant | null;
  /** imsg's own redacted error text from `status`, when something is wrong. */
  detail: string | null;
};

/**
 * Starts the child and keeps it alive.
 *
 *   on start:  initialize { protocol_version: 1 }
 *              watch.subscribe { since_rowid: watchResumePoint() ?? omitted, debounce_ms: 500,
 *                                buffer_limit: 1024 }   (omitted means start at the newest row)
 *   on "message" notification:
 *              g = gate(n, leadHandleFor, messagesConfig().businessNumber)
 *              g.kind === "row" -> observeRow(g.rowid, g.message)
 *   on "watch.overflow": resubscribe with since_rowid = resume_after_rowid (replays are deduped)
 *   every 60 s: status -> MessagesStatus; if the database is unavailable, retry subscribe
 *   on exit:   status down, reject in-flight requests (see rpc.ts), restart after 1 s, doubling
 *              to 60 s, and resubscribe from watchResumePoint()
 */
export function startMessages(): Stoppable {
  throw new Error("not implemented");
}

/**
 * Sends one attempt. Only a ticket from conversations.beginSend is accepted, so the attempt is
 * already on disk and ticket.to is a lead.
 *
 *   if !watching or database unavailable -> not_sent { retryable: true, "can't see the thread" }
 *     (we never send blind: without the watch we could not see Alex take over, or the echo)
 *   reply = child.request("send", { to: ticket.to, text: ticket.text, service: "auto",
 *                                   region: "US" }, 30_000)
 *   outcome = toSendOutcome(reply)
 *   if the reply's disposition was still_in_flight: restart the child after returning, which
 *     clears imsg's blocked send lane (imsg docs/rpc.md, "poison")
 *   return outcome
 */
export async function send(ticket: SendTicket): Promise<SendOutcome> {
  void ticket;
  throw new Error("not implemented");
}

export function messagesStatus(): MessagesStatus {
  throw new Error("not implemented");
}
