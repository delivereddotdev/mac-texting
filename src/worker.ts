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
