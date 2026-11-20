import { nowIso } from "../clock.ts";
import { db, inTransaction } from "../store/index.ts";
import { aiMayAct, contactRow, type ContactRow } from "./contacts.ts";
import type { Author, ContactId, Delivery, IncomingRow, SendOutcome, SendTicket } from "./types.ts";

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
  return { messageId: Number(result.lastInsertRowid), contactId: contact.id, to: contact.phone, text } as SendTicket;
}

export type AiTextPermission =
  | { kind: "go"; ticket: SendTicket }
  | { kind: "refused"; reason: "operator_holds" | "not_auto" | "turn_limit" }
  | { kind: "already"; delivery: Delivery };

export function beginAiText(contactId: ContactId, turnId: number, callId: string, text: string): AiTextPermission {
  return inTransaction(() => {
    const earlier = deliveryOfSend(callId);
    if (earlier !== null) return { kind: "already", delivery: earlier };
    const contact = contactRow(contactId);
    if (contact === null || contact.held_by_operator === 1) return { kind: "refused", reason: "operator_holds" };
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
      db().run(
        `UPDATE messages SET delivery = 'sent', failure = NULL,
           guid = CASE WHEN guid IS NULL AND NOT EXISTS (SELECT 1 FROM messages WHERE guid = ?1) THEN ?1 ELSE guid END
         WHERE id = ?2`,
        [outcome.guid, ticket.messageId],
      );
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

export function attachGuid(messageId: number, guid: string): void {
  db().run(
    "UPDATE messages SET guid = ?1 WHERE id = ?2 AND guid IS NULL AND NOT EXISTS (SELECT 1 FROM messages WHERE guid = ?1)",
    [guid, messageId],
  );
}

export function guidOfSend(ticket: SendTicket): string | null {
  const row = db().query<{ guid: string | null }, [number]>("SELECT guid FROM messages WHERE id = ?").get(ticket.messageId);
  return row?.guid ?? null;
}

export function markInterruptedSendsInDoubt(): number {
  return db().run("UPDATE messages SET delivery = 'in_doubt', failure = 'interrupted' WHERE delivery = 'sending'")
    .changes;
}

export function deliveryOfSend(key: string): Delivery | null {
  const row = db()
    .query<{ delivery: Delivery | null }, [string]>("SELECT delivery FROM messages WHERE send_key = ?")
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

function ownTextsLike(contactId: ContactId, row: IncomingRow): { id: number; guid: string | null }[] {
  const rowAt = Date.parse(row.at);
  return db()
    .query<{ id: number; guid: string | null; text: string; at: string }, [number]>(
      `SELECT id, guid, text, at FROM messages
       WHERE contact_id = ? AND author IN ('ai', 'auto') AND delivery IN ('sending', 'in_doubt', 'sent')
       ORDER BY id`,
    )
    .all(contactId)
    .filter(
      (own) =>
        own.text.trim() === row.text.trim() && Math.abs(Date.parse(own.at) - rowAt) <= OWN_TEXT_COPIES_ARRIVE_WITHIN_MS,
    );
}

export function isCopyOfOwnText(contactId: ContactId, row: IncomingRow): boolean {
  return ownTextsLike(contactId, row).length > 0;
}

export function claimEcho(contactId: ContactId, row: IncomingRow): boolean {
  const match = ownTextsLike(contactId, row).find((own) => own.guid === null);
  if (match === undefined) return false;
  attachGuid(match.id, row.guid);
  return true;
}
