import { z } from "zod";
import type { LeadHandle, SeenMessage, SendOutcome } from "../conversations/index.ts";

/**
 * imsg's JSON, and the privacy gate. Private to imessage; nothing outside sees these shapes.
 * Field meanings are from imsg docs/json.md and docs/rpc.md.
 */

/** The fields of a watch Message that decide whether we may look at it. Nothing else is read first. */
const Routing = z.object({
  id: z.number().int(),
  /** "edited" or "unsent" for changes to old rows. Absent for new rows. */
  type: z.string().optional(),
  is_group: z.boolean(),
  participants: z.array(z.string()),
});

/** The rest, read only after the row is known to be in a lead's direct chat. */
const Content = z.object({
  guid: z.string(),
  is_from_me: z.boolean(),
  text: z.string(),
  created_at: z.string(),
  destination_caller_id: z.string().optional(),
  attachments: z.array(z.unknown()),
});

void Routing;
void Content;

export type Gated =
  /** Not a new row (an edit, an unsend, or something unreadable). The cursor does not move. */
  | { kind: "skip" }
  /** A new row. `message` is null unless it is in a lead's direct chat. */
  | { kind: "row"; rowid: number; message: SeenMessage | null };

/**
 * The privacy gate. Every watch notification passes through here before anything else touches
 * it, and nothing logs a notification. Steps:
 *
 *   1. Parse Routing only. Failure -> skip (counted, never logged with content).
 *   2. type is set (edited, unsent) -> skip. Edits and unsends are ignored in this version.
 *   3. is_group, or participants.length !== 1 -> { row, message: null }
 *   4. handle = leadHandleFor(participants[0]); null -> { row, message: null }
 *   5. Only now parse Content and build the SeenMessage:
 *        is_from_me false -> { from: "parent", attachments: attachments.length }
 *        is_from_me true  -> { from: "this_account",
 *                              viaBusinessNumber: destination_caller_id === undefined
 *                                ? null : destination_caller_id === businessNumber }
 *
 * imsg's `participants` filter on watch.subscribe matches the sender, so it would drop our own
 * echoes and Alex's typed messages. That is why the filter is here and not in the subscription.
 */
export function gate(
  notification: unknown,
  leadHandleFor: (participant: string) => LeadHandle | null,
  businessNumber: string,
): Gated {
  void notification;
  void leadHandleFor;
  void businessNumber;
  throw new Error("not implemented");
}

/**
 * imsg's answer to one `send`, in the three cases that change what we do next.
 *
 *   result { ok: true, guid?, id? }                 -> sent { guid ?? null }
 *   error.data.retry_safe === true                  -> not_sent { retryable: true }
 *       (disposition not_started, and -32004 when the lane is blocked before dispatch)
 *   error -32602 invalid params                     -> not_sent { retryable: false }
 *   error.data.disposition may_have_completed,
 *     still_in_flight, or -32001                    -> unknown
 *   any other error                                 -> unknown   (when unsure, assume it may have left)
 *   request never written to stdin                  -> not_sent { retryable: true }
 *   child died or 30 s timeout after writing        -> unknown
 */
export function toSendOutcome(response: RpcReply): SendOutcome {
  void response;
  throw new Error("not implemented");
}

export type RpcReply =
  | { kind: "result"; result: unknown }
  | { kind: "error"; code: number; message: string; data: unknown }
  | { kind: "lost"; written: boolean };
