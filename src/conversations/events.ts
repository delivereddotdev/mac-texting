import type { Decision, Trace } from "../brain/index.ts";
import type {
  Command,
  HandToOperatorWork,
  Lead,
  LeadHandle,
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
  | { kind: "command"; command: Command }
  | { kind: "message"; message: SeenMessage }
  | { kind: "decided"; handle: LeadHandle; turn: Seq; basis: Seq; decision: Decision; trace: Trace }
  | { kind: "decide_failed"; handle: LeadHandle; turn: Seq; attempt: number; error: string }
  | { kind: "send_attempt"; sendId: SendId; attempt: number }
  | { kind: "send_result"; sendId: SendId; attempt: number; outcome: SendOutcome }
  | { kind: "send_cancelled"; sendId: SendId; why: "thread_moved_on" | "paused" }
  | {
      kind: "handed_to_operator";
      handle: LeadHandle;
      why: HandToOperatorWork["why"];
      sendId: SendId | null;
      turn: Seq | null;
    };

/**
 * The idempotency key. The ledger's UNIQUE index on it is the single mechanism behind
 * "never twice": a repeated lead, a replayed watch row, a re-sent command, a second decision for
 * a turn and a second record of one send attempt all collide here and are dropped.
 *
 *   lead            lead:<lead id>
 *   command         command:<command id>
 *   message         message:<guid>
 *   decided         decided:<handle>:<turn>          (this string is also the SendId)
 *   decide_failed   decide_failed:<handle>:<turn>:<attempt>
 *   send_attempt    send_attempt:<sendId>:<attempt>
 *   send_result     send_result:<sendId>:<attempt>
 *   send_cancelled  send_cancelled:<sendId>
 *   handed_to_operator   handed_to_operator:<handle>:<sendId or turn>
 */
export function keyOf(event: LedgerEvent): string {
  void event;
  throw new Error("not implemented");
}

/** The conversation a fact belongs to, or null for service-wide facts (pause, resume). */
export function handleOf(event: LedgerEvent): LeadHandle | null {
  void event;
  throw new Error("not implemented");
}

export function sendIdFor(handle: LeadHandle, turn: Seq): SendId {
  // return `decided:${handle}:${turn}` as SendId;
  void handle;
  void turn;
  throw new Error("not implemented");
}

/**
 * The ledger row boundary. Rows are external data like any other, so they are parsed with a
 * zod schema that reuses brain's Decision and Trace schemas (one definition of each shape).
 */
export function parseEvent(json: string): LedgerEvent {
  void json;
  throw new Error("not implemented");
}
