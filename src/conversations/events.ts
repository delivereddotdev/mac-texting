import { z } from "zod";
import { Decision, Trace } from "../brain/index.ts";
import type { Instant, LanguageTag } from "../primitives.ts";
import type {
  Command,
  CommandId,
  HandToOperatorWork,
  Lead,
  LeadHandle,
  LeadId,
  MessageGuid,
  SeenChange,
  SeenMessage,
  SendId,
  SendOutcome,
  Seq,
} from "./types.ts";

/**
 * Every fact the service records, in one union. The ledger stores them as JSON, in order.
 * Conversation state is never stored; it is the fold of these through rules.apply.
 *
 * These shapes are persisted for the life of the business. A change must keep old rows
 * parseable: add optional fields, or add a new kind. parseEvent fails the boot on a row it
 * cannot read, rather than skipping it.
 */
export type LedgerEvent =
  | { kind: "lead"; lead: Lead }
  | { kind: "rejected"; what: "lead" | "command"; id: string; problem: string }
  | { kind: "command"; command: Command }
  | { kind: "message"; message: SeenMessage }
  | { kind: "message_changed"; change: SeenChange }
  | { kind: "caught_up"; handle: LeadHandle }
  | {
      kind: "decided";
      handle: LeadHandle;
      turn: Seq;
      basis: Seq;
      decision: Decision;
      trace: Trace;
    }
  | { kind: "decide_failed"; handle: LeadHandle; turn: Seq; attempt: number; error: string }
  | { kind: "send_attempt"; sendId: SendId; attempt: number }
  | { kind: "send_result"; sendId: SendId; attempt: number; outcome: SendOutcome }
  | { kind: "handed_to_operator"; handle: LeadHandle; why: HandToOperatorWork["why"]; sendId: SendId }
  | { kind: "messages_replaced"; cursorWas: number; sentRowid: number };

/**
 * The idempotency key. The ledger's UNIQUE index on it is the single mechanism behind
 * "never twice": a repeated lead, a replayed watch row, a re-sent command, a second decision for
 * a turn and a second record of one send attempt all collide here and are dropped.
 */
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

const handle = z.string().transform((s) => s as LeadHandle);
const instant = z.string().transform((s) => s as Instant);
const seq = z
  .number()
  .int()
  .transform((n) => n as Seq);
const sendId = z.string().transform((s) => s as SendId);
const guid = z.string().transform((s) => s as MessageGuid);

const LeadSchema = z.object({
  id: z.string().transform((s) => s as LeadId),
  phone: z.string(),
  language: z.string().transform((s) => s as LanguageTag),
  submittedAt: instant,
  consent: z.string(),
});

const commandBase = { id: z.string().transform((s) => s as CommandId), issuedAt: instant };
const CommandSchema = z.discriminatedUnion("kind", [
  z.object({ ...commandBase, kind: z.literal("pause") }),
  z.object({ ...commandBase, kind: z.literal("resume") }),
  z.object({ ...commandBase, kind: z.literal("take_over"), phone: z.string() }),
  z.object({ ...commandBase, kind: z.literal("hand_back"), phone: z.string() }),
  z.object({ ...commandBase, kind: z.literal("flag"), phone: z.string(), note: z.string() }),
]);

const messageBase = { handle, guid, at: instant, text: z.string() };
const SeenMessageSchema = z.discriminatedUnion("from", [
  z.object({ ...messageBase, from: z.literal("parent"), attachments: z.number().int() }),
  z.object({
    ...messageBase,
    from: z.literal("this_account"),
    viaBusinessNumber: z.boolean().nullable(),
  }),
]);

const SendOutcomeSchema = z.discriminatedUnion("kind", [
  z.object({ kind: z.literal("sent"), guid: guid.nullable() }),
  z.object({ kind: z.literal("not_sent"), retryable: z.boolean(), detail: z.string() }),
  z.object({ kind: z.literal("unknown"), detail: z.string() }),
]);

const LedgerEventSchema: z.ZodType<LedgerEvent> = z.discriminatedUnion("kind", [
  z.object({ kind: z.literal("lead"), lead: LeadSchema }),
  z.object({
    kind: z.literal("rejected"),
    what: z.enum(["lead", "command"]),
    id: z.string(),
    problem: z.string(),
  }),
  z.object({ kind: z.literal("command"), command: CommandSchema }),
  z.object({ kind: z.literal("message"), message: SeenMessageSchema }),
  z.object({
    kind: z.literal("message_changed"),
    change: z.object({ handle, guid, at: instant, change: z.enum(["edited", "unsent"]) }),
  }),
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
    outcome: SendOutcomeSchema,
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

/**
 * The ledger row boundary. Rows are external data like any other, so they are parsed with a
 * zod schema that reuses brain's Decision and Trace schemas (one definition of each shape).
 */
export function parseEvent(json: string): LedgerEvent {
  return LedgerEventSchema.parse(JSON.parse(json));
}
