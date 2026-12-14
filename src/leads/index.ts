import { Effect, Layer, ManagedRuntime } from "effect";
import { config } from "../config.ts";
import { greetingMessagesFor, nudgeFor } from "../content/index.ts";
import {
  beginFirstFollowUpText,
  beginFirstText,
  beginNudgeText,
  dueFirstMessages,
  dueNudges,
  parsePhone,
  recordLead,
  type ContactId,
  type LeadAttribution,
  type SendTicket,
} from "../conversations/index.ts";
import { send } from "../imessage/index.ts";
import { log } from "../log.ts";
import { sendLeadForContact } from "../meta/index.ts";
import { LeadQueue, readUpstashConfig, UpstashConfig } from "./queue.ts";
import { makeLeadWorkerLayer, TextingBot } from "./worker.ts";

export {
  HandoffError,
  Lead,
  LeadLanguage,
  LeadRecord,
  LeadRecordFromJson,
  QueueError,
} from "./domain.ts";
export { LeadQueue, readUpstashConfig, UpstashConfig, type UpstashSettings } from "./queue.ts";
export { CAPACITY_PER_MONTH, readOpenSlots, type OpenSlotsResult } from "./slots.ts";
export {
  drainCommands,
  drainQueue,
  handoffRetrySchedule,
  makeLeadWorkerLayer,
  pollLoop,
  processNext,
  processNextCommand,
  queueRetrySchedule,
  runPollCycle,
  TextingBot,
} from "./worker.ts";

const DEFAULT_LANGUAGE = "en";
const FIRST_TEXT_PART_GAP_MS = 2_500;

export type WebsiteHandoffHealth = "ok" | "not_configured" | "failing" | "untested";

let health: WebsiteHandoffHealth = "not_configured";
let runtime: ManagedRuntime.ManagedRuntime<never, never> | null = null;
let stopping = false;
const inFlightFirstMessages = new Set<ContactId>();
const inFlightNudges = new Set<ContactId>();
const activeGreetingSequences = new Set<Promise<void>>();

async function sendFollowUpGreetingParts(contactId: ContactId, rest: string[]): Promise<void> {
  const gapMs = config().firstTextDelaySeconds > 0 ? FIRST_TEXT_PART_GAP_MS : 0;
  for (let i = 0; i < rest.length; i += 1) {
    if (stopping) break;
    if (gapMs > 0) await Bun.sleep(gapMs);
    if (stopping) break;
    const outcome = await send(() => beginFirstFollowUpText(contactId, i + 2, rest[i]!));
    if ("declined" in outcome || outcome.kind !== "sent") break;
  }
}

function trackGreetingSequence(task: Promise<void>): Promise<void> {
  activeGreetingSequences.add(task);
  void task.finally(() => {
    activeGreetingSequences.delete(task);
  });
  return task;
}

async function sendFirstGreetingSequence(
  contactId: ContactId,
  parts: string[],
  firstTicket?: SendTicket,
): Promise<void> {
  const [first, ...rest] = parts;
  if (first === undefined) return;
  const firstOutcome =
    firstTicket !== undefined
      ? await send(() => ({ ticket: firstTicket }))
      : await send(() => beginFirstText(contactId, first));
  if ("declined" in firstOutcome || firstOutcome.kind !== "sent") return;
  if (rest.length > 0) await sendFollowUpGreetingParts(contactId, rest);
}

export function sendDueFirstMessages(): void {
  if (stopping) return;
  for (const due of dueFirstMessages()) {
    if (inFlightFirstMessages.has(due.contactId)) continue;
    inFlightFirstMessages.add(due.contactId);
    const parts = greetingMessagesFor(due.siteLanguage, due.parentName);
    void trackGreetingSequence(
      sendFirstGreetingSequence(due.contactId, parts).finally(() => {
        inFlightFirstMessages.delete(due.contactId);
      }),
    );
  }
}

export function sendDueNudges(): void {
  if (stopping) return;
  for (const due of dueNudges()) {
    if (inFlightNudges.has(due.contactId)) continue;
    inFlightNudges.add(due.contactId);
    void send(() =>
      beginNudgeText(due.contactId, nudgeFor(due.siteLanguage, due.parentName)),
    ).finally(() => {
      inFlightNudges.delete(due.contactId);
    });
  }
}

export function takeLead(lead: {
  phone: string;
  language?: string;
  id?: string;
  name?: string;
  attribution?: LeadAttribution;
}): {
  contactId: ContactId;
  created: boolean;
} | null {
  const phone = parsePhone(lead.phone);
  if (phone === null) return null;
  const language = lead.language?.trim().toLowerCase() || DEFAULT_LANGUAGE;
  const parts = greetingMessagesFor(language, lead.name);
  const taken = recordLead({
    phone,
    language,
    leadId: lead.id ?? null,
    name: lead.name ?? null,
    greeting: parts[0] ?? "",
    attribution: lead.attribution ?? null,
  });
  log("lead_taken", {
    contact: taken.contactId,
    created: taken.created,
    firstMessage: taken.firstMessage !== null,
  });
  if (taken.created) void sendLeadForContact(taken.contactId).catch(() => undefined);
  const ticket = taken.firstMessage;
  if (ticket !== null)
    void trackGreetingSequence(sendFirstGreetingSequence(taken.contactId, parts, ticket));
  return { contactId: taken.contactId, created: taken.created };
}

export type WebsiteHandoffOptions = {
  readonly applyCommand?: (raw: string) => Promise<unknown>;
  readonly onCommandsDrained?: (count: number) => void;
};

export function startWebsiteHandoff(options?: WebsiteHandoffOptions): Promise<void> {
  stopping = false;
  const settings = readUpstashConfig();
  if (settings === null) {
    health = "not_configured";
    return Promise.resolve();
  }
  health = "untested";
  let settleFirstCycle: (() => void) | null = null;
  const firstCycleDone = new Promise<void>((resolve) => {
    settleFirstCycle = resolve;
  });
  const finishFirstCycle = () => {
    const done = settleFirstCycle;
    settleFirstCycle = null;
    done?.();
  };

  const configLayer = Layer.succeed(UpstashConfig)(settings);
  const queueLayer = LeadQueue.layer.pipe(Layer.provide(configLayer));
  const botLayer = TextingBot.layerFromTakeLead(takeLead, options?.applyCommand);
  const workerLayer = makeLeadWorkerLayer({
    onHealthy: () => {
      health = "ok";
    },
    onError: () => {
      health = "failing";
    },
    onCommandsDrained: options?.onCommandsDrained,
    onFirstCycleSettled: finishFirstCycle,
  }).pipe(Layer.provide(Layer.merge(queueLayer, botLayer)));

  const managed = ManagedRuntime.make(workerLayer);
  runtime = managed;
  void managed.runPromise(Effect.void).catch(() => {
    if (runtime === managed) health = "failing";
    finishFirstCycle();
  });
  return firstCycleDone;
}

export async function stopWebsiteHandoff(): Promise<void> {
  stopping = true;
  const current = runtime;
  runtime = null;
  if (current !== null) await current.dispose();
}

export async function drainGreetingSequences(): Promise<void> {
  if (activeGreetingSequences.size > 0) await Promise.allSettled(activeGreetingSequences);
}

export function websiteHandoff(): WebsiteHandoffHealth {
  return health;
}

export async function probeWebsiteHandoff(): Promise<{
  health: "ok" | "not_configured" | "failing";
  detail: string | null;
}> {
  const settings = readUpstashConfig();
  if (settings === null) {
    return { health: "not_configured", detail: "missing Upstash Redis URL or token" };
  }
  const queueLayer = LeadQueue.layer.pipe(Layer.provide(Layer.succeed(UpstashConfig)(settings)));
  const outcome = await Effect.runPromise(
    Effect.gen(function* () {
      const queue = yield* LeadQueue;
      yield* queue.ping;
      return { health: "ok" as const, detail: null };
    }).pipe(
      Effect.catchTag("QueueError", (error) =>
        Effect.succeed({ health: "failing" as const, detail: error.message }),
      ),
      Effect.provide(queueLayer),
    ),
  );
  return outcome;
}
