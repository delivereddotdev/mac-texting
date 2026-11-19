/**
 * The worker: does whatever conversations says is due, one job at a time.
 *
 * It is the only file where the brain, imessage and conversations meet. It holds no state of
 * its own; each pass reads `due()` fresh, so a restart just picks up where the ledger says.
 * One job at a time keeps sends in order and matches imsg's one-at-a-time send lane.
 */

import { decide, type ConversationView } from "./brain/index.ts";
import {
  beginSend,
  due,
  finishSend,
  handToOperator,
  recordCaughtUp,
  recordDecision,
  type DecideResult,
} from "./conversations/index.ts";
import { catchUp, send } from "./imessage/index.ts";
import { code, log } from "./log.ts";
import type { Stoppable } from "./primitives.ts";

const PASS_EVERY_MS = 1_000;

let stopping = false;

/** decide() as a result value: a model failure is a fact to record, not an exception to crash on. */
async function tryDecide(view: ConversationView): Promise<DecideResult> {
  try {
    return { ok: true, ...(await decide(view)) };
  } catch (error) {
    return { ok: false, error: error instanceof Error ? error.message : String(error) };
  }
}

/** Calls workOnce every second. stop() lets the job in hand finish, so a send is not cut off. */
export function startWorker(): Stoppable {
  stopping = false;
  let timer: NodeJS.Timeout | undefined;
  let running: Promise<void> = Promise.resolve();
  const pass = async (): Promise<void> => {
    try {
      await workOnce();
    } catch (error) {
      log("worker_failed", { error: code(error instanceof Error ? error.name : "unknown") });
    }
    if (!stopping) {
      timer = setTimeout(() => {
        running = pass();
      }, PASS_EVERY_MS);
    }
  };
  running = pass();
  return {
    async stop() {
      stopping = true;
      clearTimeout(timer);
      await running;
    },
  };
}

/**
 * Jobs from one due() call can go stale while an earlier job awaits OpenAI. That is fine:
 * recordDecision drops a decision the thread has moved past, and beginSend re-checks everything
 * in the same synchronous step that records the attempt.
 */
export async function workOnce(): Promise<void> {
  for (const job of due()) {
    if (stopping) return;
    switch (job.kind) {
      case "catch_up":
        if (await catchUp(job)) recordCaughtUp(job);
        break;
      case "decide":
        recordDecision(job, await tryDecide(job.view));
        break;
      case "send": {
        const ticket = beginSend(job);
        if (ticket) finishSend(ticket, await send(ticket));
        break;
      }
      case "hand_to_operator":
        handToOperator(job);
        break;
    }
  }
}
