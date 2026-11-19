/**
 * The worker: does whatever conversations says is due, one job at a time.
 *
 * It is the only file where the brain, imessage and conversations meet. It holds no state of
 * its own; each pass reads `due()` fresh, so a restart just picks up where the ledger says.
 * One job at a time keeps sends in order and matches imsg's one-at-a-time send lane.
 */

import type { Stoppable } from "./primitives.ts";
import { decide, type ConversationView } from "./brain/index.ts";
import {
  beginSend,
  due,
  finishSend,
  handToOperator,
  recordDecision,
  type DecideResult,
} from "./conversations/index.ts";
import { send } from "./imessage/index.ts";

/** decide() as a result value: a model failure is a fact to record, not an exception to crash on. */
async function tryDecide(view: ConversationView): Promise<DecideResult> {
  // try { return { ok: true, ...(await decide(view)) } }
  // catch (error) { return { ok: false, error: describeError(error) } }
  void decide;
  void view;
  throw new Error("not implemented");
}

/** Calls workOnce every second. stop() lets the job in hand finish. */
export function startWorker(): Stoppable {
  throw new Error("not implemented");
}

/**
 * for (const job of due()) {
 *   switch (job.kind) {
 *     case "decide":
 *       recordDecision(job, await tryDecide(job.view))
 *       break
 *     case "send": {
 *       const ticket = beginSend(job)          // null: cancelled or no longer due
 *       if (ticket) finishSend(ticket, await send(ticket))
 *       break
 *     }
 *     case "hand_to_operator":
 *       handToOperator(job)
 *       break
 *   }
 * }
 *
 * Jobs from one due() call can go stale while an earlier job awaits OpenAI. That is fine:
 * recordDecision drops a decision the thread has moved past, and beginSend re-checks everything
 * in the same synchronous step that records the attempt.
 */
export async function workOnce(): Promise<void> {
  void tryDecide;
  void beginSend;
  void due;
  void finishSend;
  void handToOperator;
  void recordDecision;
  void send;
  throw new Error("not implemented");
}
