import { z } from "zod";
import { toInstant } from "../clock.ts";
import type {
  LeadHandle,
  MessageGuid,
  SeenChange,
  SeenMessage,
  SendOutcome,
} from "../conversations/index.ts";

/**
 * imsg's JSON, and the privacy gate. Private to imessage; nothing outside sees these shapes.
 * Field meanings are from imsg docs/json.md and docs/rpc.md.
 */

/** The fields of a Message that decide whether we may look at it. Nothing else is read first. */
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

export type Gated =
  /** Not a new row, or one we cannot use. The cursor does not move. */
  | { kind: "skip" }
  /** A new row. `message` is null unless it is in a lead's direct chat. */
  | { kind: "row"; rowid: number; message: SeenMessage | null }
  /** An edit or unsend, in a lead's direct chat, of a row sent from Alex's account. */
  | { kind: "change"; change: SeenChange };

/**
 * The privacy gate. Every Message imsg reports, from the watch or from a catch-up read, passes
 * through here before anything else touches it, and nothing logs one. Only the routing fields
 * are read until the row is known to be in a lead's direct chat; only then is its content parsed.
 *
 * imsg's `participants` filter on watch.subscribe matches the sender, so it would drop our own
 * echoes and Alex's typed messages. That is why the filter is here and not in the subscription.
 */
export function gate(
  message: unknown,
  leadHandleFor: (participant: string) => LeadHandle | null,
  businessNumber: string,
): Gated {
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
        at: toInstant(unsent_at ?? edited_at ?? created_at),
        change: type,
      },
    };
  }

  if (handle === null) return { kind: "row", rowid: id, message: null };
  const content = Content.safeParse(message);
  if (!content.success) return { kind: "row", rowid: id, message: null };
  const { guid, is_from_me, text, created_at, destination_caller_id, attachments } = content.data;
  const base = { handle, guid: guid as MessageGuid, at: toInstant(created_at), text };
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
  | { kind: "lost"; written: boolean };

const SendResult = z.object({ ok: z.literal(true), guid: z.string().optional() });
const Delivery = z.object({ retry_safe: z.boolean(), disposition: z.string() });

/** imsg's -32602: the request itself was wrong, so sending it again cannot help. */
const INVALID_PARAMS = -32602;
/** imsg's -32000: the server refused admission (too busy, or shutting down), so nothing ran. */
const SERVER_BUSY = -32000;

/**
 * imsg's answer to one `send`, in the three cases that change what we do next. Anything that
 * does not prove the text never left is `unknown`, which is never retried.
 */
export function toSendOutcome(reply: RpcReply): SendOutcome {
  switch (reply.kind) {
    case "result": {
      const result = SendResult.safeParse(reply.result);
      return result.success
        ? { kind: "sent", guid: (result.data.guid ?? null) as MessageGuid | null }
        : { kind: "unknown", detail: "unreadable_send_result" };
    }
    case "lost":
      return reply.written
        ? { kind: "unknown", detail: "no_reply_after_write" }
        : { kind: "not_sent", retryable: true, detail: "imsg_not_running" };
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

/** initialize and status replies. Null when the reply is not a readable status. */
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
