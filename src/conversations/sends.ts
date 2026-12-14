import { nowIso } from "../clock.ts";
import { db, inTransaction } from "../store/index.ts";
import {
  aiMayAct,
  attributionOf,
  contactRow,
  effectiveReplyMode,
  type ContactRow,
} from "./contacts.ts";
import type {
  Author,
  ContactId,
  Delivery,
  IncomingRow,
  MessagesHeard,
  Route,
  SendOutcome,
  SendTicket,
} from "./types.ts";

export const MAX_TEXTS_PER_TURN = 3;

export function insertSend(
  contact: ContactRow,
  author: Extract<Author, "ai" | "auto">,
  key: string,
  text: string,
  turnId: number | null,
): SendTicket {
  const result = db().run(
    "INSERT INTO messages (contact_id, author, text, at, send_key, delivery, turn_id) VALUES (?, ?, ?, ?, ?, 'sending', ?)",
    [contact.id, author, text, nowIso(), key, turnId],
  );
  return {
    messageId: Number(result.lastInsertRowid),
    contactId: contact.id,
    to: contact.phone,
    text,
  } as SendTicket;
}

export type AiTextPermission =
  | { kind: "go"; ticket: SendTicket }
  | { kind: "refused"; reason: "operator_holds" | "not_auto" | "turn_limit" }
  | { kind: "already"; delivery: Delivery };

export function beginAiText(
  contactId: ContactId,
  turnId: number,
  callId: string,
  text: string,
): AiTextPermission {
  return inTransaction(() => {
    const earlier = deliveryOfSend(callId);
    if (earlier !== null) return { kind: "already", delivery: earlier };
    const contact = contactRow(contactId);
    if (contact === null || contact.held_by_operator === 1)
      return { kind: "refused", reason: "operator_holds" };
    if (!aiMayAct(contact)) return { kind: "refused", reason: "not_auto" };
    if (textsInTurn(turnId) >= MAX_TEXTS_PER_TURN) return { kind: "refused", reason: "turn_limit" };
    return { kind: "go", ticket: insertSend(contact, "ai", callId, text, turnId) };
  });
}

export function recordSendOutcome(ticket: SendTicket, outcome: SendOutcome): void {
  inTransaction(() => {
    const current = db()
      .query<{ delivery: Delivery | null }, [number]>("SELECT delivery FROM messages WHERE id = ?")
      .get(ticket.messageId);
    if (current === null) return;
    if (outcome.kind === "sent") {
      db().run("UPDATE messages SET delivery = 'sent', failure = NULL WHERE id = ?", [
        ticket.messageId,
      ]);
      return;
    }
    if (current.delivery === "sent") return;
    db().run("UPDATE messages SET delivery = ?, failure = ? WHERE id = ?", [
      outcome.kind,
      outcome.failure,
      ticket.messageId,
    ]);
  });
}

export function mayStillText(ticket: SendTicket): boolean {
  const message = db()
    .query<{ author: Author }, [number]>("SELECT author FROM messages WHERE id = ?")
    .get(ticket.messageId);
  const contact = contactRow(ticket.contactId);
  if (message === null || contact === null || contact.held_by_operator === 1) return false;
  return message.author === "ai" ? aiMayAct(contact) : effectiveReplyMode(contact) !== "off";
}

function signedUpOnAndroid(contactId: ContactId): boolean {
  const contact = contactRow(contactId);
  const userAgent = contact === null ? undefined : attributionOf(contact)?.userAgent;
  return typeof userAgent === "string" && /\bandroid\b/i.test(userAgent);
}

export function knownRoute(contactId: ContactId): Route | null {
  const latest = db()
    .query<{ route: Route }, [number]>(
      `SELECT a.route FROM send_attempts a JOIN messages m ON m.id = a.message_id
       WHERE m.contact_id = ? AND (a.heard = 'delivered' OR (a.route = 'sms' AND a.heard = 'sent'))
       ORDER BY a.at DESC, a.rowid DESC LIMIT 1`,
    )
    .get(contactId);
  if (latest !== null) return latest.route;
  return signedUpOnAndroid(contactId) ? "sms" : null;
}

export function beginAttempt(ticket: SendTicket, route: Route): void {
  db().run("INSERT INTO send_attempts (message_id, route, at) VALUES (?, ?, ?)", [
    ticket.messageId,
    route,
    nowIso(),
  ]);
}

export function recordHeard(ticket: SendTicket, route: Route, heard: MessagesHeard): void {
  db().run("UPDATE send_attempts SET heard = ? WHERE message_id = ? AND route = ?", [
    heard,
    ticket.messageId,
    route,
  ]);
}

export function attachGuid(messageId: number, route: Route, guid: string): void {
  db().run(
    `UPDATE send_attempts SET guid = ?1 WHERE message_id = ?2 AND route = ?3 AND guid IS NULL
       AND NOT EXISTS (SELECT 1 FROM send_attempts WHERE guid = ?1)
       AND NOT EXISTS (SELECT 1 FROM messages WHERE guid = ?1)`,
    [guid, messageId, route],
  );
}

export function guidOfAttempt(ticket: SendTicket, route: Route): string | null {
  const row = db()
    .query<{ guid: string | null }, [number, string]>(
      "SELECT guid FROM send_attempts WHERE message_id = ? AND route = ?",
    )
    .get(ticket.messageId, route);
  return row?.guid ?? null;
}

export function isKnownGuid(guid: string): boolean {
  return (
    db()
      .query<{ found: number }, [string, string]>(
        "SELECT EXISTS (SELECT 1 FROM messages WHERE guid = ?) OR EXISTS (SELECT 1 FROM send_attempts WHERE guid = ?) AS found",
      )
      .get(guid, guid)?.found === 1
  );
}

export function markInterruptedSendsInDoubt(): number {
  return db().run(
    "UPDATE messages SET delivery = 'in_doubt', failure = 'interrupted' WHERE delivery = 'sending'",
  ).changes;
}

export function deliveryOfSend(key: string): Delivery | null {
  const row = db()
    .query<{ delivery: Delivery | null }, [string]>(
      "SELECT delivery FROM messages WHERE send_key = ?",
    )
    .get(key);
  return row?.delivery ?? null;
}

export function textsInTurn(turnId: number): number {
  const row = db()
    .query<{ n: number }, [number]>("SELECT count(*) AS n FROM messages WHERE turn_id = ?")
    .get(turnId);
  return row?.n ?? 0;
}

export function turnTexted(turnId: number): boolean {
  const row = db()
    .query<{ n: number }, [number]>(
      "SELECT count(*) AS n FROM messages WHERE turn_id = ? AND delivery IN ('sending', 'sent', 'in_doubt')",
    )
    .get(turnId);
  return (row?.n ?? 0) > 0;
}

const OWN_TEXT_COPIES_ARRIVE_WITHIN_MS = 10 * 60_000;

function ownTextsLike(contactId: ContactId, row: IncomingRow): number[] {
  const rowAt = Date.parse(row.at);
  return db()
    .query<{ id: number; text: string; at: string }, [number]>(
      `SELECT id, text, at FROM messages
       WHERE contact_id = ? AND author IN ('ai', 'auto') AND delivery IN ('sending', 'in_doubt', 'sent')
       ORDER BY id`,
    )
    .all(contactId)
    .filter(
      (own) =>
        own.text.trim() === row.text.trim() &&
        Math.abs(Date.parse(own.at) - rowAt) <= OWN_TEXT_COPIES_ARRIVE_WITHIN_MS,
    )
    .map((own) => own.id);
}

export function isCopyOfOwnText(contactId: ContactId, row: IncomingRow): boolean {
  return ownTextsLike(contactId, row).length > 0;
}

export function claimEcho(contactId: ContactId, row: IncomingRow): boolean {
  for (const messageId of ownTextsLike(contactId, row)) {
    const open = db()
      .query<{ route: Route }, [number]>(
        "SELECT route FROM send_attempts WHERE message_id = ? AND guid IS NULL ORDER BY rowid LIMIT 1",
      )
      .get(messageId);
    if (open === null) continue;
    attachGuid(messageId, open.route, row.guid);
    return true;
  }
  return false;
}
