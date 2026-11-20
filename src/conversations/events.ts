import { z } from "zod";
import { Decision, Trace } from "../brain/index.ts";
import type { Instant, LanguageTag } from "../primitives.ts";
import type { CommandId, LeadHandle, LeadId, MessageGuid, SendId, Seq } from "./types.ts";

const handle = z.string().transform((s) => s as LeadHandle);
const instant = z.string().transform((s) => s as Instant);
const seq = z
  .number()
  .int()
  .transform((n) => n as Seq);
const sendId = z.string().transform((s) => s as SendId);
const guid = z.string().transform((s) => s as MessageGuid);

const Lead = z.object({
  id: z.string().transform((s) => s as LeadId),
  phone: z.string(),

  language: z.string().transform((s) => s as LanguageTag),
  submittedAt: instant,

  consent: z.string(),
});
export type Lead = z.infer<typeof Lead>;

const commandBase = { id: z.string().transform((s) => s as CommandId), issuedAt: instant };

const Command = z.discriminatedUnion("kind", [
  z.object({ ...commandBase, kind: z.literal("pause") }),
  z.object({ ...commandBase, kind: z.literal("resume") }),
  z.object({ ...commandBase, kind: z.literal("take_over"), phone: z.string() }),
  z.object({ ...commandBase, kind: z.literal("hand_back"), phone: z.string() }),
  z.object({ ...commandBase, kind: z.literal("flag"), phone: z.string(), note: z.string() }),
]);
export type Command = z.infer<typeof Command>;

const messageBase = { handle, guid, at: instant, text: z.string() };

const SeenMessage = z.discriminatedUnion("from", [
  z.object({ ...messageBase, from: z.literal("parent"), attachments: z.number().int() }),
  z.object({
    ...messageBase,
    from: z.literal("this_account"),
    viaBusinessNumber: z.boolean().nullable(),
  }),
]);
export type SeenMessage = z.infer<typeof SeenMessage>;

const ThisAccountChange = z.object({
  handle,
  guid,
  at: instant,
  change: z.enum(["edited", "unsent"]),
});
export type ThisAccountChange = z.infer<typeof ThisAccountChange>;

const SendOutcome = z.discriminatedUnion("kind", [
  z.object({ kind: z.literal("sent"), guid: guid.nullable() }),

  z.object({ kind: z.literal("not_sent"), retryable: z.boolean(), detail: z.string() }),

  z.object({ kind: z.literal("unknown"), detail: z.string() }),
]);
export type SendOutcome = z.infer<typeof SendOutcome>;

const LedgerEvent = z.discriminatedUnion("kind", [
  z.object({ kind: z.literal("lead"), lead: Lead }),
  z.object({
    kind: z.literal("rejected"),
    what: z.enum(["lead", "command"]),
    id: z.string(),
    problem: z.string(),
  }),
  z.object({ kind: z.literal("command"), command: Command }),
  z.object({ kind: z.literal("message"), message: SeenMessage }),
  z.object({ kind: z.literal("message_changed"), change: ThisAccountChange }),
  z.object({ kind: z.literal("caught_up"), handle }),
  z.object({
    kind: z.literal("decided"),
    handle,
    turn: seq,
    basis: seq,
    decision: Decision,
    trace: Trace,
  }),
  z.object({
    kind: z.literal("decide_failed"),
    handle,
    turn: seq,
    attempt: z.number().int(),
    error: z.string(),
  }),
  z.object({ kind: z.literal("send_attempt"), sendId, attempt: z.number().int() }),
  z.object({
    kind: z.literal("send_result"),
    sendId,
    attempt: z.number().int(),
    outcome: SendOutcome,
  }),
  z.object({
    kind: z.literal("handed_to_operator"),
    handle,
    why: z.literal("send_unconfirmed"),
    sendId,
  }),
  z.object({
    kind: z.literal("messages_replaced"),
    cursorWas: z.number().int(),
    sentRowid: z.number().int(),
  }),
]);
export type LedgerEvent = z.infer<typeof LedgerEvent>;

export function keyOf(event: LedgerEvent): string {
  switch (event.kind) {
    case "lead":
      return `lead:${event.lead.id}`;
    case "rejected":
      return `rejected:${event.what}:${event.id}`;
    case "command":
      return `command:${event.command.id}`;
    case "message":
      return `message:${event.message.guid}`;
    case "message_changed":
      return `changed:${event.change.guid}:${event.change.change}:${event.change.at}`;
    case "caught_up":
      return `caught_up:${event.handle}`;
    case "decided":
      return sendIdFor(event.handle, event.turn);
    case "decide_failed":
      return `decide_failed:${event.handle}:${event.turn}:${event.attempt}`;
    case "send_attempt":
      return `send_attempt:${event.sendId}:${event.attempt}`;
    case "send_result":
      return `send_result:${event.sendId}:${event.attempt}`;
    case "handed_to_operator":
      return `handed_to_operator:${event.sendId}`;
    case "messages_replaced":
      return `messages_replaced:${event.cursorWas}:${event.sentRowid}`;
  }
}

export function handleOf(event: LedgerEvent): LeadHandle | null {
  switch (event.kind) {
    case "lead":
      return event.lead.phone as LeadHandle;
    case "command":
      return "phone" in event.command ? (event.command.phone as LeadHandle) : null;
    case "message":
      return event.message.handle;
    case "message_changed":
      return event.change.handle;
    case "send_attempt":
    case "send_result":
      return handleOfSend(event.sendId);
    case "rejected":
    case "messages_replaced":
      return null;
    case "caught_up":
    case "decided":
    case "decide_failed":
    case "handed_to_operator":
      return event.handle;
  }
}

export function sendIdFor(handle: LeadHandle, turn: Seq): SendId {
  return `decided:${handle}:${turn}` as SendId;
}

export function handleOfSend(sendId: SendId): LeadHandle {
  return sendId.split(":")[1] as LeadHandle;
}

export function parseEvent(json: string): LedgerEvent {
  return LedgerEvent.parse(JSON.parse(json));
}
