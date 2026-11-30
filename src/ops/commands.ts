import { z } from "zod";
import { now, nowIso } from "../clock.ts";
import {
  findContactByPhone,
  handBack,
  parsePhone,
  REPLY_MODES,
  setClosed,
  setContactReplyMode,
  setReplyMode,
  takeOver,
} from "../conversations/index.ts";
import { code, log } from "../log.ts";
import { sendPurchaseEvent } from "../meta/index.ts";
import { db, inTransaction } from "../store/index.ts";

const TOGGLE_TTL_MS = 10 * 60 * 1000;
const PURCHASE_TTL_MS = 7 * 24 * 60 * 60 * 1000;

const ReplyModeSchema = z.enum(REPLY_MODES);

const BaseEnvelopeFields = {
  v: z.literal(1),
  id: z.string().min(1),
  issuedAt: z.string().min(1),
};

const CommandEnvelopeSchema = z.discriminatedUnion("kind", [
  z.object({
    ...BaseEnvelopeFields,
    kind: z.literal("set_global_reply_mode"),
    mode: ReplyModeSchema,
  }),
  z.object({
    ...BaseEnvelopeFields,
    kind: z.literal("set_hold"),
    phone: z.string().min(1),
    held: z.boolean(),
  }),
  z.object({
    ...BaseEnvelopeFields,
    kind: z.literal("set_thread_reply_mode"),
    phone: z.string().min(1),
    mode: ReplyModeSchema.nullable(),
  }),
  z.object({
    ...BaseEnvelopeFields,
    kind: z.literal("set_closed"),
    phone: z.string().min(1),
    closed: z.boolean(),
  }),
  z.object({
    ...BaseEnvelopeFields,
    kind: z.literal("send_purchase"),
    phone: z.string().min(1),
    value: z.number().finite().positive(),
    currency: z.string().min(1).default("USD"),
    email: z.string().optional(),
    eventId: z.string().min(1),
  }),
]);

export type CommandApplyOutcome = "applied" | "duplicate" | "expired" | "rejected" | "malformed";

function hasAppliedCommand(id: string): boolean {
  const row = db().query<{ id: string }, [string]>("SELECT id FROM applied_commands WHERE id = ?").get(id);
  return row !== null;
}

function recordAppliedCommand(id: string, outcome: "applied" | "rejected" | "expired", reason: string | null): void {
  db().run("INSERT INTO applied_commands (id, outcome, reason, at) VALUES (?, ?, ?, ?)", [
    id,
    outcome,
    reason,
    nowIso(),
  ]);
}

export async function applyQueuedCommand(rawJson: string): Promise<CommandApplyOutcome> {
  let parsedJson: unknown;
  try {
    parsedJson = JSON.parse(rawJson);
  } catch {
    log("ops_command_malformed", { code: code("invalid_json") });
    return "malformed";
  }

  const parsed = CommandEnvelopeSchema.safeParse(parsedJson);
  if (!parsed.success) {
    log("ops_command_malformed", { code: code("invalid_schema") });
    return "malformed";
  }

  const cmd = parsed.data;
  const issuedMs = Date.parse(cmd.issuedAt);
  if (Number.isNaN(issuedMs)) {
    log("ops_command_malformed", { code: code("invalid_issued_at") });
    return "malformed";
  }

  const ttlMs = cmd.kind === "send_purchase" ? PURCHASE_TTL_MS : TOGGLE_TTL_MS;
  const ageMs = now().getTime() - issuedMs;
  if (ageMs > ttlMs) {
    const outcome = inTransaction((): "duplicate" | "expired" => {
      if (hasAppliedCommand(cmd.id)) return "duplicate";
      recordAppliedCommand(cmd.id, "expired", "command_expired");
      return "expired";
    });
    log("ops_command_settled", { kind: code(cmd.kind), outcome: code(outcome) });
    return outcome;
  }

  if (cmd.kind === "send_purchase") {
    if (hasAppliedCommand(cmd.id)) {
      log("ops_command_settled", { kind: code(cmd.kind), outcome: code("duplicate") });
      return "duplicate";
    }
    const result = await sendPurchaseEvent({
      phone: cmd.phone,
      value: cmd.value,
      currency: cmd.currency,
      email: cmd.email,
      eventId: cmd.eventId,
    });
    if (!result.ok && result.reason === "request_failed") {
      const permanentClientError =
        result.status !== undefined && result.status >= 400 && result.status < 500 && result.status !== 429;
      if (!permanentClientError) {
        throw new Error(result.error ?? `meta_http_${result.status ?? "network"}`);
      }
    }
    const outcome = inTransaction((): "duplicate" | "applied" | "rejected" => {
      if (hasAppliedCommand(cmd.id)) return "duplicate";
      if (result.ok) {
        recordAppliedCommand(cmd.id, "applied", null);
        return "applied";
      }
      recordAppliedCommand(cmd.id, "rejected", result.reason);
      return "rejected";
    });
    log("ops_command_settled", { kind: code(cmd.kind), outcome: code(outcome) });
    return outcome;
  }

  const outcome = inTransaction((): "duplicate" | "applied" | "rejected" => {
    if (hasAppliedCommand(cmd.id)) return "duplicate";

    if (cmd.kind === "set_global_reply_mode") {
      setReplyMode(cmd.mode);
      recordAppliedCommand(cmd.id, "applied", null);
      return "applied";
    }

    const phone = parsePhone(cmd.phone);
    if (phone === null) {
      recordAppliedCommand(cmd.id, "rejected", "invalid_phone");
      return "rejected";
    }
    const contactId = findContactByPhone(phone);
    if (contactId === null) {
      recordAppliedCommand(cmd.id, "rejected", "contact_not_found");
      return "rejected";
    }

    if (cmd.kind === "set_hold") {
      if (cmd.held) takeOver(contactId);
      else handBack(contactId);
    } else if (cmd.kind === "set_thread_reply_mode") {
      setContactReplyMode(contactId, cmd.mode);
    } else if (cmd.kind === "set_closed") {
      setClosed(contactId, cmd.closed);
    }

    recordAppliedCommand(cmd.id, "applied", null);
    return "applied";
  });

  log("ops_command_settled", { kind: code(cmd.kind), outcome: code(outcome) });
  return outcome;
}
