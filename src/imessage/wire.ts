import { z } from "zod";
import { findContactByPhone, parsePhone, type ContactId, type IncomingRow, type SendOutcome } from "../conversations/index.ts";
import type { RpcReply } from "./rpc.ts";

const Routing = z.object({
  id: z.number().int(),
  is_group: z.boolean(),
  participants: z.array(z.string()),
  type: z.string().optional(),
});

const Content = z.object({
  guid: z.string().min(1),
  is_from_me: z.boolean(),
  text: z.string().nullable().catch(""),
  created_at: z.iso.datetime({ offset: true }),
  attachments: z.array(z.unknown()).catch([]),
});

export type Gated =
  | { kind: "unreadable" }
  | { kind: "dropped"; rowid: number }
  | { kind: "contact"; rowid: number; contactId: ContactId; fromMe: boolean; row: IncomingRow };

export function privacyGate(message: unknown): Gated {
  const routing = Routing.safeParse(message);
  if (!routing.success) return { kind: "unreadable" };
  const { id, is_group, participants, type } = routing.data;
  const only = !is_group && participants.length === 1 ? participants[0] : undefined;
  const phone = only === undefined ? null : parsePhone(only);
  const contactId = phone === null ? null : findContactByPhone(phone);
  if (contactId === null || type !== undefined) return { kind: "dropped", rowid: id };
  const content = Content.safeParse(message);
  if (!content.success) return { kind: "dropped", rowid: id };
  const { guid, is_from_me, text, created_at, attachments } = content.data;
  return {
    kind: "contact",
    rowid: id,
    contactId,
    fromMe: is_from_me,
    row: { guid, text: text ?? "", at: new Date(created_at).toISOString(), hasAttachments: attachments.length > 0 },
  };
}

export const Notification = z.discriminatedUnion("method", [
  z.object({ method: z.literal("message"), params: z.object({ message: z.unknown() }) }),
  z.object({ method: z.literal("watch.overflow"), params: z.object({ resume_after_rowid: z.number().int() }) }),
]);

const Status = z.object({ database: z.object({ ready: z.boolean() }) });

export function databaseReady(reply: RpcReply): boolean | null {
  if (reply.kind !== "result") return null;
  const status = Status.safeParse(reply.result);
  return status.success ? status.data.database.ready : null;
}

export const DATABASE_UNAVAILABLE = -32002;

const SendResult = z.object({ ok: z.literal(true), guid: z.string().optional() });

const Delivery = z.object({
  retry_safe: z.boolean().optional(),
  disposition: z.string().optional(),
  transport: z.string().optional(),
});

const INVALID_PARAMS = -32602;
const DISPATCH_FAILED = -32603;
const LANE_BLOCKED = -32004;

export type SendVerdict = {
  outcome: SendOutcome;
  permission: "ok" | "needs_permission" | null;
  restartImsg: boolean;
};

export function judgeSend(reply: RpcReply): SendVerdict {
  switch (reply.kind) {
    case "result": {
      const result = SendResult.safeParse(reply.result);
      return result.success
        ? { outcome: { kind: "sent", guid: result.data.guid ?? null }, permission: "ok", restartImsg: false }
        : { outcome: { kind: "in_doubt", failure: "unreadable_result" }, permission: null, restartImsg: false };
    }
    case "lost_before_write":
      return { outcome: { kind: "not_sent", failure: "imsg_down" }, permission: null, restartImsg: false };
    case "lost_after_write":
      return { outcome: { kind: "in_doubt", failure: "no_reply" }, permission: null, restartImsg: true };
    case "error": {
      const delivery = Delivery.safeParse(reply.data);
      const disposition = delivery.success ? delivery.data.disposition : undefined;
      if (reply.code === LANE_BLOCKED) {
        return { outcome: { kind: "not_sent", failure: "imsg_busy" }, permission: null, restartImsg: true };
      }
      if (delivery.success && delivery.data.retry_safe === true) {
        const blocked = reply.code === DISPATCH_FAILED && disposition === "not_started";
        return {
          outcome: { kind: "not_sent", failure: blocked ? "blocked_by_macos" : (disposition ?? "not_started") },
          permission: blocked ? "needs_permission" : null,
          restartImsg: false,
        };
      }
      if (reply.code === INVALID_PARAMS) {
        return { outcome: { kind: "not_sent", failure: "bad_params" }, permission: null, restartImsg: false };
      }
      return {
        outcome: { kind: "in_doubt", failure: disposition ?? `error_${reply.code}` },
        permission: null,
        restartImsg: disposition === "still_in_flight",
      };
    }
  }
}
