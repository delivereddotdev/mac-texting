import { z } from "zod";
import { isoAfterSeconds, now, nowIso } from "../clock.ts";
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
import { sendPurchaseEvent, type PurchaseResult } from "../meta/index.ts";
import { db, inTransaction } from "../store/index.ts";

const TOGGLE_TTL_MS = 10 * 60 * 1000;
const PURCHASE_TTL_MS = 7 * 24 * 60 * 60 * 1000;
const PURCHASE_BACKOFF_SECONDS = [30, 120, 600, 1800, 3600] as const;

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

type PendingPurchaseRow = {
  id: string;
  phone: string;
  value: number;
  currency: string;
  email: string | null;
  event_id: string;
  issued_at: string;
  attempts: number;
  next_try_at: string;
};

export type CommandApplyOutcome =
  | "applied"
  | "duplicate"
  | "expired"
  | "rejected"
  | "deferred"
  | "malformed";

let purchaseRetryInFlight: Promise<number> | null = null;
let purchasesStopping = false;
const inFlightPurchaseIds = new Set<string>();
const activePurchaseAttempts = new Set<Promise<unknown>>();

function hasAppliedCommand(id: string): boolean {
  const row = db()
    .query<{ id: string }, [string]>("SELECT id FROM applied_commands WHERE id = ?")
    .get(id);
  return row !== null;
}

function recordAppliedCommand(
  id: string,
  outcome: "applied" | "rejected" | "expired",
  reason: string | null,
): void {
  db().run("INSERT INTO applied_commands (id, outcome, reason, at) VALUES (?, ?, ?, ?)", [
    id,
    outcome,
    reason,
    nowIso(),
  ]);
}

function isPermanentPurchaseError(result: Exclude<PurchaseResult, { ok: true }>): boolean {
  if (result.reason !== "request_failed") return true;
  return (
    result.status !== undefined &&
    result.status >= 400 &&
    result.status < 500 &&
    result.status !== 429
  );
}

async function attemptPendingPurchase(
  row: PendingPurchaseRow,
): Promise<"applied" | "duplicate" | "expired" | "rejected" | "deferred"> {
  if (purchasesStopping || inFlightPurchaseIds.has(row.id)) {
    return "deferred";
  }

  inFlightPurchaseIds.add(row.id);
  const attempt = (async (): Promise<
    "applied" | "duplicate" | "expired" | "rejected" | "deferred"
  > => {
    try {
      if (hasAppliedCommand(row.id)) {
        db().run("DELETE FROM pending_purchases WHERE id = ?", [row.id]);
        return "duplicate";
      }

      const issuedMs = Date.parse(row.issued_at);
      if (Number.isNaN(issuedMs) || now().getTime() - issuedMs > PURCHASE_TTL_MS) {
        return inTransaction((): "duplicate" | "expired" => {
          db().run("DELETE FROM pending_purchases WHERE id = ?", [row.id]);
          if (hasAppliedCommand(row.id)) return "duplicate";
          recordAppliedCommand(row.id, "expired", "command_expired");
          return "expired";
        });
      }

      const result = await sendPurchaseEvent({
        phone: row.phone,
        value: row.value,
        currency: row.currency,
        ...(row.email ? { email: row.email } : {}),
        eventId: row.event_id,
      });

      if (result.ok) {
        return inTransaction((): "duplicate" | "applied" => {
          db().run("DELETE FROM pending_purchases WHERE id = ?", [row.id]);
          if (hasAppliedCommand(row.id)) return "duplicate";
          recordAppliedCommand(row.id, "applied", null);
          return "applied";
        });
      }

      if (isPermanentPurchaseError(result)) {
        return inTransaction((): "duplicate" | "rejected" => {
          db().run("DELETE FROM pending_purchases WHERE id = ?", [row.id]);
          if (hasAppliedCommand(row.id)) return "duplicate";
          recordAppliedCommand(row.id, "rejected", result.reason);
          return "rejected";
        });
      }

      const delaySeconds =
        PURCHASE_BACKOFF_SECONDS[Math.min(row.attempts, PURCHASE_BACKOFF_SECONDS.length - 1)]!;
      db().run(
        "UPDATE pending_purchases SET attempts = attempts + 1, next_try_at = ? WHERE id = ?",
        [isoAfterSeconds(delaySeconds), row.id],
      );
      return "deferred";
    } finally {
      inFlightPurchaseIds.delete(row.id);
    }
  })();

  activePurchaseAttempts.add(attempt);
  const cleanupAttempt = () => {
    activePurchaseAttempts.delete(attempt);
  };
  void attempt.then(cleanupAttempt, cleanupAttempt);
  return attempt;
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
    const pendingRow = inTransaction((): PendingPurchaseRow | null => {
      if (hasAppliedCommand(cmd.id)) return null;
      db().run(
        `INSERT OR IGNORE INTO pending_purchases
         (id, phone, value, currency, email, event_id, issued_at, attempts, next_try_at)
         VALUES (?, ?, ?, ?, ?, ?, ?, 0, ?)`,
        [
          cmd.id,
          cmd.phone,
          cmd.value,
          cmd.currency,
          cmd.email ?? null,
          cmd.eventId,
          cmd.issuedAt,
          nowIso(),
        ],
      );
      return db()
        .query<PendingPurchaseRow, [string]>("SELECT * FROM pending_purchases WHERE id = ?")
        .get(cmd.id);
    });
    if (pendingRow === null) {
      log("ops_command_settled", { kind: code(cmd.kind), outcome: code("duplicate") });
      return "duplicate";
    }
    const outcome = await attemptPendingPurchase(pendingRow);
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

export async function retryPendingPurchases(): Promise<number> {
  if (purchasesStopping) return 0;
  if (purchaseRetryInFlight !== null) return purchaseRetryInFlight;

  let due: PendingPurchaseRow[];
  try {
    due = db()
      .query<PendingPurchaseRow, [string]>(
        "SELECT * FROM pending_purchases WHERE next_try_at <= ? ORDER BY next_try_at ASC LIMIT 5",
      )
      .all(nowIso())
      .filter((row) => !inFlightPurchaseIds.has(row.id));
  } catch (error) {
    log("ops_purchase_retry_failed", {
      code: code(error instanceof Error ? error.name : "error"),
    });
    return 0;
  }
  if (due.length === 0) return 0;

  const task = (async () => {
    let settled = 0;
    for (const row of due) {
      if (purchasesStopping) break;
      if (inFlightPurchaseIds.has(row.id)) continue;
      try {
        const outcome = await attemptPendingPurchase(row);
        log("ops_command_settled", { kind: code("send_purchase"), outcome: code(outcome) });
        if (outcome !== "deferred") settled += 1;
      } catch (error) {
        log("ops_purchase_retry_failed", {
          code: code(error instanceof Error ? error.name : "error"),
        });
      }
    }
    return settled;
  })();

  purchaseRetryInFlight = task;
  const cleanupTask = () => {
    if (purchaseRetryInFlight === task) purchaseRetryInFlight = null;
  };
  void task.then(cleanupTask, cleanupTask);
  return task;
}

export async function stopPendingPurchases(): Promise<void> {
  purchasesStopping = true;
  try {
    if (purchaseRetryInFlight !== null) {
      await purchaseRetryInFlight.catch(() => undefined);
    }
    while (activePurchaseAttempts.size > 0) {
      await Promise.allSettled(activePurchaseAttempts);
    }
  } finally {
    purchasesStopping = false;
  }
}
