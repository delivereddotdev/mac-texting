import { z } from "zod";
import { parseInstant } from "../clock.ts";
import type {
  LeadHandle,
  MessageGuid,
  ThisAccountChange,
  SeenMessage,
  SendOutcome,
} from "../conversations/index.ts";

/**
 * imsg's JSON, and the privacy gate. Private to imessage; nothing outside sees these shapes.
 * Field meanings are from imsg docs/json.md and docs/rpc.md.
 */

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

const Change = z.object({
  guid: z.string(),
  is_from_me: z.boolean(),
  created_at: z.string(),
  edited_at: z.string().optional(),
  unsent_at: z.string().optional(),
});

export type PrivacyGateResult =
  | { kind: "skip" }
  /** A new row. `message` is null unless it is in a lead's direct chat. */
  | { kind: "row"; rowid: number; message: SeenMessage | null }
  | { kind: "change"; change: ThisAccountChange };

/**
 * imsg's `participants` filter on watch.subscribe matches the sender, so it would drop our own
 * echoes and Alex's typed messages. That is why the filter is here and not in the subscription.
 */
export function privacyGate(
  message: unknown,
  leadHandleFor: (participant: string) => LeadHandle | null,
  businessNumber: string,
): PrivacyGateResult {
  const routing = Routing.safeParse(message);
  if (!routing.success) return { kind: "skip" };
  const { id, type, is_group, participants } = routing.data;
  const only = participants.length === 1 && !is_group ? participants[0] : undefined;
  const handle = only === undefined ? null : leadHandleFor(only);

  if (type !== undefined) {
    if (handle === null || (type !== "edited" && type !== "unsent")) return { kind: "skip" };
    const change = Change.safeParse(message);
    if (!change.success || !change.data.is_from_me) return { kind: "skip" };
    const { guid, created_at, edited_at, unsent_at } = change.data;
    return {
      kind: "change",
      change: {
        handle,
        guid: guid as MessageGuid,
        at: parseInstant(unsent_at ?? edited_at ?? created_at),
        change: type,
      },
    };
  }

  if (handle === null) return { kind: "row", rowid: id, message: null };
  const content = Content.safeParse(message);
  if (!content.success) return { kind: "row", rowid: id, message: null };
  const { guid, is_from_me, text, created_at, destination_caller_id, attachments } = content.data;
  const base = { handle, guid: guid as MessageGuid, at: parseInstant(created_at), text };
  return {
    kind: "row",
    rowid: id,
    message: is_from_me
      ? {
          ...base,
          from: "this_account",
          viaBusinessNumber:
            destination_caller_id === undefined ? null : destination_caller_id === businessNumber,
        }
      : { ...base, from: "parent", attachments: attachments.length },
  };
}

export type RpcReply =
  | { kind: "result"; result: unknown }
  | { kind: "error"; code: number; message: string; data: unknown }
  | { kind: "lost_before_write" }
  | { kind: "lost_after_write" };

const SendResult = z.object({
  ok: z.literal(true),
  id: z.number().int().optional(),
  guid: z.string().optional(),
});
const Delivery = z.object({ retry_safe: z.boolean(), disposition: z.string() });

const INVALID_PARAMS = -32602;
/** imsg's -32000: the server refused admission (too busy, or shutting down), so nothing ran. */
const SERVER_BUSY = -32000;

/** The row id of the outgoing row imsg saw, when a send reply names one. */
export function sentRowid(reply: RpcReply): number | null {
  if (reply.kind !== "result") return null;
  const result = SendResult.safeParse(reply.result);
  return result.success ? (result.data.id ?? null) : null;
}

export function toSendOutcome(reply: RpcReply): SendOutcome {
  switch (reply.kind) {
    case "result": {
      const result = SendResult.safeParse(reply.result);
      return result.success
        ? { kind: "sent", guid: (result.data.guid ?? null) as MessageGuid | null }
        : { kind: "unknown", detail: "unreadable_send_result" };
    }
    case "lost_after_write":
      return { kind: "unknown", detail: "no_reply_after_write" };
    case "lost_before_write":
      return { kind: "not_sent", retryable: true, detail: "imsg_not_running" };
    case "error": {
      const delivery = Delivery.safeParse(reply.data);
      if (delivery.success && delivery.data.retry_safe) {
        return { kind: "not_sent", retryable: true, detail: delivery.data.disposition };
      }
      if (reply.code === INVALID_PARAMS) {
        return { kind: "not_sent", retryable: false, detail: "invalid_params" };
      }
      if (reply.code === SERVER_BUSY) {
        return { kind: "not_sent", retryable: true, detail: "server_busy" };
      }
      return {
        kind: "unknown",
        detail: delivery.success ? delivery.data.disposition : `error_${reply.code}`,
      };
    }
  }
}

/** A send reply that leaves imsg's send lane blocked until the child restarts (docs/rpc.md). */
export function blocksSendLane(reply: RpcReply): boolean {
  if (reply.kind !== "error") return false;
  const delivery = Delivery.safeParse(reply.data);
  return (
    reply.code === -32004 || (delivery.success && delivery.data.disposition === "still_in_flight")
  );
}

const Status = z.object({
  database: z.object({ ready: z.boolean(), error: z.string().optional() }),
});

export function readStatus(reply: RpcReply): { ready: boolean; error: string | null } | null {
  if (reply.kind !== "result") return null;
  const status = Status.safeParse(reply.result);
  return status.success
    ? { ready: status.data.database.ready, error: status.data.database.error ?? null }
    : null;
}

export const Notification = z.discriminatedUnion("method", [
  z.object({ method: z.literal("message"), params: z.object({ message: z.unknown() }) }),
  z.object({
    method: z.literal("watch.overflow"),
    params: z.object({ resume_after_rowid: z.number().int() }),
  }),
]);

export const AfterPage = z.object({
  messages: z.array(z.unknown()),
  next_rowid: z.number().int(),
  has_more: z.boolean(),
});
