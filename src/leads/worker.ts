import { Context, Effect, Layer, Option, Ref, Schedule } from "effect";
import { code, log } from "../log.ts";
import { HandoffError, type Lead, type LeadAttributionData, type QueueError } from "./domain.ts";
import { LeadQueue } from "./queue.ts";

export class TextingBot extends Context.Service<
  TextingBot,
  {
    readonly handoff: (lead: Lead) => Effect.Effect<void, HandoffError>;
  }
>()("mac-texting/leads/TextingBot") {
  static layerFromTakeLead(
    take: (lead: {
      phone: string;
      language?: string;
      id?: string;
      attribution?: LeadAttributionData;
    }) => { created: boolean } | null,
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

export const drainQueue = processNext().pipe(
  Effect.repeat({ while: (worked) => worked }),
  Effect.asVoid,
  Effect.retry(queueRetrySchedule),
);

export type PollObserver = {
  readonly onHealthy?: () => void;
  readonly onError?: (error: QueueError) => void;
};

export const pollLoop = (observer?: PollObserver) =>
  Effect.gen(function* () {
    const queue = yield* LeadQueue;
    const recovered = yield* Ref.make(false);

    const runCycle = Effect.gen(function* () {
      const isRecovered = yield* Ref.get(recovered);
      if (!isRecovered) {
        const moved = yield* queue.recoverStale.pipe(Effect.retry(queueRetrySchedule));
        if (moved > 0) log("website_leads_recovered", { count: moved });
        yield* Ref.set(recovered, true);
      }
      yield* drainQueue;
      observer?.onHealthy?.();
    }).pipe(
      Effect.catchTag("QueueError", (error) =>
        Effect.gen(function* () {
          yield* Ref.set(recovered, false);
          observer?.onError?.(error);
          log("website_handoff_failed", { code: code("queue_error") });
        }),
      ),
    );

    yield* runCycle.pipe(Effect.repeat(Schedule.spaced("10 seconds")));
  });

export const makeLeadWorkerLayer = (observer?: PollObserver) =>
  Layer.effectDiscard(
    Effect.gen(function* () {
      yield* pollLoop(observer).pipe(Effect.forkScoped);
    }),
  );
