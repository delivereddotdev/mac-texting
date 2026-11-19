/**
 * The worker: does whatever conversations says is due.
 *
 * It is the only file where the brain, imessage and conversations meet. It keeps no state of
 * the conversations; each pass reads `due()` fresh, so a restart just picks up where the ledger
 * says. Jobs run one at a time, which keeps sends in order and matches imsg's one-at-a-time send
 * lane. The one exception is a model call: up to 60 s, so it runs beside the loop, one at a time,
 * and a greeting or a send never waits for it.
 */

import { decide, needsModel, type ConversationView } from "./brain/index.ts";
import {
  beginSend,
  due,
  finishSend,
  handToOperator,
  recordCaughtUp,
  recordDecision,
  type DecideResult,
  type DecideWork,
} from "./conversations/index.ts";
import { catchUp, send } from "./imessage/index.ts";
import { code, log } from "./log.ts";
import type { Stoppable } from "./primitives.ts";

const PASS_EVERY_MS = 1_000;

let stopping = false;
let thinking: Promise<void> | null = null;

/** decide() as a result value: a model failure is a fact to record, not an exception to crash on. */
async function tryDecide(view: ConversationView): Promise<DecideResult> {
  try {
    return { ok: true, ...(await decide(view)) };
  } catch (error) {
    return { ok: false, error: error instanceof Error ? error.message : String(error) };
  }
}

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
      await thinking;
    },
  };
}

/**
 * Jobs from one due() call can go stale while an earlier job awaits imsg, and a decision can go
 * stale while its model call runs. That is fine:
 * recordDecision drops a decision the thread has moved past, and beginSend re-checks everything
 * in the same synchronous step that records the attempt.
 */
export async function workOnce(): Promise<void> {
  for (const job of due()) {
    if (stopping) return;
    switch (job.kind) {
      case "catch_up":
        if ((await catchUp(job)) === "caught_up") recordCaughtUp(job);
        break;
      case "decide":
        if (needsModel(job.view)) thinking ??= think(job);
        else recordDecision(job, await tryDecide(job.view));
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

function think(job: DecideWork): Promise<void> {
  return tryDecide(job.view)
    .then((result) => recordDecision(job, result))
    .catch((error: unknown) => {
      log("worker_failed", { error: code(error instanceof Error ? error.name : "unknown") });
    })
    .finally(() => {
      thinking = null;
    });
}
