import { Context, Effect, Layer, Option, Ref, Schedule } from "effect";
import { code, log } from "../log.ts";
import { HandoffError, type Lead, type LeadAttributionData, type QueueError } from "./domain.ts";
import { LeadQueue } from "./queue.ts";

export class TextingBot extends Context.Service<
  TextingBot,
  {
    readonly handoff: (lead: Lead) => Effect.Effect<void, HandoffError>;
    readonly applyCommand?: (raw: string) => Effect.Effect<void, HandoffError>;
  }
>()("mac-texting/leads/TextingBot") {
  static layerFromTakeLead(
    take: (lead: {
      phone: string;
      language?: string;
      id?: string;
      name?: string;
      attribution?: LeadAttributionData;
    }) => { created: boolean } | null,
    applyCommand?: (raw: string) => Promise<unknown>,
  ) {
    return Layer.succeed(TextingBot)(
      TextingBot.of({
        handoff: Effect.fn("TextingBot.handoff")(function* (lead: Lead) {
          const taken = yield* Effect.try({
            try: () =>
              take({
                phone: lead.phone,
                language: lead.language,
                id: lead.requestedAt,
                ...(lead.name === undefined ? {} : { name: lead.name }),
                ...(lead.attribution === undefined ? {} : { attribution: lead.attribution }),
              }),
            catch: (error) =>
              new HandoffError({
                reason: error instanceof Error ? error.name : "intake_failed",
                retryable: true,
              }),
          });
          if (taken === null) {
            return yield* new HandoffError({ reason: "invalid_phone", retryable: false });
          }
        }),
        ...(applyCommand === undefined
          ? {}
          : {
              applyCommand: Effect.fn("TextingBot.applyCommand")(function* (raw: string) {
                yield* Effect.tryPromise({
                  try: () => applyCommand(raw),
                  catch: (error) =>
                    new HandoffError({
                      reason: error instanceof Error ? error.name : "command_failed",
                      retryable: true,
                    }),
                });
              }),
            }),
      }),
    );
  }
}

export const handoffRetrySchedule = Schedule.min([
  Schedule.exponential("500 millis"),
  Schedule.spaced("10 seconds"),
]).pipe(
  Schedule.jittered,
  Schedule.upTo({ times: 4 }),
  Schedule.setInputType<HandoffError>(),
  Schedule.while(({ input }) => input.retryable),
);

export const queueRetrySchedule = Schedule.min([
  Schedule.exponential("500 millis"),
  Schedule.spaced("10 seconds"),
]).pipe(Schedule.jittered, Schedule.upTo({ times: 3 }));

export const processNext = Effect.fn("leads.processNext")(function* (): Effect.fn.Return<
  boolean,
  QueueError,
  LeadQueue | TextingBot
> {
  const queue = yield* LeadQueue;
  const bot = yield* TextingBot;
  const maybeLead = yield* queue.claimNext;
  if (Option.isNone(maybeLead)) return false;
  const lead = maybeLead.value;
  const outcome = yield* bot.handoff(lead).pipe(
    Effect.retry(handoffRetrySchedule),
    Effect.as("ok" as const),
    Effect.catchTag("HandoffError", (error) => Effect.succeed(error)),
  );
  if (outcome === "ok") {
    yield* queue.ack(lead.phone);
    return true;
  }
  if (outcome.retryable) {
    log("website_lead_requeued", { code: code(outcome.reason) });
    yield* queue.requeue(lead.phone);
    return false;
  }
  log("website_lead_dropped", { code: code(outcome.reason) });
  yield* queue.ack(lead.phone);
  return true;
});

export const processNextCommand = Effect.fn("leads.processNextCommand")(
  function* (): Effect.fn.Return<
    "done" | "empty" | "requeued",
    QueueError,
    LeadQueue | TextingBot
  > {
    const queue = yield* LeadQueue;
    const bot = yield* TextingBot;
    if (bot.applyCommand === undefined) return "empty";
    const maybeRaw = yield* queue.claimNextCommand;
    if (Option.isNone(maybeRaw)) return "empty";
    const raw = maybeRaw.value;
    const outcome = yield* bot.applyCommand(raw).pipe(
      Effect.retry(handoffRetrySchedule),
      Effect.as("ok" as const),
      Effect.catchTag("HandoffError", (error) => Effect.succeed(error)),
    );
    if (outcome === "ok") {
      yield* queue.ackCommand(raw);
      return "done";
    }
    if (outcome.retryable) {
      log("ops_command_requeued", { code: code(outcome.reason) });
      yield* queue.requeueCommand(raw);
      return "requeued";
    }
    log("ops_command_dropped", { code: code(outcome.reason) });
    yield* queue.ackCommand(raw);
    return "done";
  },
);

export const drainCommands: Effect.Effect<
  { readonly count: number; readonly requeued: boolean },
  QueueError,
  LeadQueue | TextingBot
> = Effect.gen(function* () {
  let count = 0;
  while (true) {
    const step = yield* processNextCommand();
    if (step === "empty") return { count, requeued: false };
    if (step === "requeued") return { count, requeued: true };
    count += 1;
  }
}).pipe(Effect.retry(queueRetrySchedule));

export const drainQueue = processNext().pipe(
  Effect.repeat({ while: (worked) => worked }),
  Effect.asVoid,
  Effect.retry(queueRetrySchedule),
);

export type PollObserver = {
  readonly onHealthy?: () => void;
  readonly onError?: (error: QueueError) => void;
  readonly onCommandsDrained?: (count: number) => void;
  readonly onFirstCycleSettled?: () => void;
};

export const runPollCycle = (recovered: Ref.Ref<boolean>, observer?: PollObserver) =>
  Effect.gen(function* () {
    const queue = yield* LeadQueue;
    const isRecovered = yield* Ref.get(recovered);
    let recoveredWork = 0;
    if (!isRecovered) {
      const movedCommands = yield* queue.recoverStaleCommands.pipe(
        Effect.retry(queueRetrySchedule),
      );
      if (movedCommands > 0) log("ops_commands_recovered", { count: movedCommands });
      const movedLeads = yield* queue.recoverStale.pipe(Effect.retry(queueRetrySchedule));
      if (movedLeads > 0) log("website_leads_recovered", { count: movedLeads });
      recoveredWork = movedCommands + movedLeads;
      yield* Ref.set(recovered, true);
    }
    const hasWork =
      recoveredWork > 0 || (yield* queue.hasPendingWork.pipe(Effect.retry(queueRetrySchedule)));
    if (hasWork) {
      const drained = yield* drainCommands;
      if (drained.count > 0) observer?.onCommandsDrained?.(drained.count);
      if (!drained.requeued) {
        yield* drainQueue;
      }
    }
    observer?.onHealthy?.();
    observer?.onFirstCycleSettled?.();
  }).pipe(
    Effect.catchTag("QueueError", (error) =>
      Effect.gen(function* () {
        yield* Ref.set(recovered, false);
        observer?.onError?.(error);
        observer?.onFirstCycleSettled?.();
        log("website_handoff_failed", { code: code("queue_error") });
      }),
    ),
  );

export const pollLoop = (observer?: PollObserver) =>
  Effect.gen(function* () {
    const recovered = yield* Ref.make(false);
    yield* runPollCycle(recovered, observer).pipe(Effect.repeat(Schedule.spaced("10 seconds")));
  });

export const makeLeadWorkerLayer = (observer?: PollObserver) =>
  Layer.effectDiscard(
    Effect.gen(function* () {
      yield* pollLoop(observer).pipe(Effect.forkScoped);
    }),
  );
