import { nowIso } from "../clock.ts";
import { db, inTransaction } from "../store/index.ts";
import { aiMayAct, contactRow, fieldsOf } from "./contacts.ts";
import { addEvent, lastEventAt } from "./events.ts";
import { CONTACT_FIELDS, fieldLabel } from "./fields.ts";
import type { Author, ContactId, Delivery } from "./types.ts";

export type AiView = {
  contactId: ContactId;
  conversationId: string | null;
  shownThrough: number;
  dueAt: string | null;
  dueNow: boolean;
  tries: number;
  fields: Record<string, string>;
  mayAct: boolean;
};

export type MessageForAi = {
  id: number;
  author: Exclude<Author, "ai">;
  text: string;
  at: string;
  delivery: Delivery | null;
  hasAttachments: boolean;
};

export function dueTurns(): ContactId[] {
  return db()
    .query<{ id: ContactId }, [string]>(
      "SELECT id FROM contacts WHERE turn_due_at IS NOT NULL AND turn_due_at <= ? ORDER BY turn_due_at, id",
    )
    .all(nowIso())
    .map((row) => row.id);
}

export function aiView(contactId: ContactId): AiView | null {
  const contact = contactRow(contactId);
  if (contact === null) return null;
  return {
    contactId,
    conversationId: contact.openai_conversation_id,
    shownThrough: contact.shown_to_ai_through,
    dueAt: contact.turn_due_at,
    dueNow: contact.turn_due_at !== null && contact.turn_due_at <= nowIso(),
    tries: contact.turn_tries,
    fields: fieldsOf(contact),
    mayAct: aiMayAct(contact),
  };
}

export function saveConversationId(contactId: ContactId, conversationId: string): void {
  db().run("UPDATE contacts SET openai_conversation_id = ? WHERE id = ?", [conversationId, contactId]);
}

export function markShownToAi(contactId: ContactId, throughMessageId: number): void {
  db().run("UPDATE contacts SET shown_to_ai_through = max(shown_to_ai_through, ?) WHERE id = ?", [
    throughMessageId,
    contactId,
  ]);
}

export function messagesNotShownToAi(contactId: ContactId, shownThrough: number): MessageForAi[] {
  return db()
    .query<
      { id: number; author: MessageForAi["author"]; text: string; at: string; delivery: Delivery | null; has_attachments: number },
      [number, number]
    >(
      `SELECT id, author, text, at, delivery, has_attachments FROM messages
       WHERE contact_id = ? AND id > ? AND author != 'ai' ORDER BY at, id`,
    )
    .all(contactId, shownThrough)
    .map((m) => ({ ...m, hasAttachments: m.has_attachments === 1 }));
}

export function latestMessageShownToAiAt(contactId: ContactId, shownThrough: number): string | null {
  const row = db()
    .query<{ at: string | null }, [number, number]>(
      "SELECT max(at) AS at FROM messages WHERE contact_id = ? AND (id <= ? OR author = 'ai')",
    )
    .get(contactId, shownThrough);
  return row?.at ?? null;
}

export function handedBackSince(contactId: ContactId, since: string | null): boolean {
  const at = lastEventAt(contactId, "handed_back");
  return at !== null && (since === null || at >= since);
}

export function dropDueTurn(contactId: ContactId, claimedDueAt: string | null): void {
  db().run(
    "UPDATE contacts SET turn_tries = 0, turn_due_at = CASE WHEN turn_due_at IS ?1 THEN NULL ELSE turn_due_at END WHERE id = ?2",
    [claimedDueAt, contactId],
  );
}

export function retryTurnAt(contactId: ContactId, retryAt: string): void {
  db().run(
    "UPDATE contacts SET turn_tries = turn_tries + 1, turn_due_at = max(coalesce(turn_due_at, ''), ?) WHERE id = ?",
    [retryAt, contactId],
  );
}

export function giveUpTurn(contactId: ContactId, claimedDueAt: string | null, tries: number): void {
  inTransaction(() => {
    dropDueTurn(contactId, claimedDueAt);
    addEvent(contactId, "turn_failed", `The AI could not reply after ${tries} tries.`);
  });
}

export function updateContactFields(contactId: ContactId, changes: Record<string, string | null>): string[] {
  return inTransaction(() => {
    const contact = contactRow(contactId);
    if (contact === null) return [];
    const fields = fieldsOf(contact);
    const changed = CONTACT_FIELDS.flatMap(({ key }) => {
      const value = changes[key]?.trim();
      if (value === undefined || value === "" || fields[key] === value) return [];
      fields[key] = value;
      return [key];
    });
    if (changed.length === 0) return [];
    db().run("UPDATE contacts SET fields = ? WHERE id = ?", [JSON.stringify(fields), contactId]);
    for (const key of changed) {
      addEvent(contactId, "contact_updated", `AI saved ${fieldLabel(key)}: ${fields[key]}`, { field: key });
    }
    return changed;
  });
}

export function recordAlert(contactId: ContactId, reason: string): void {
  addEvent(contactId, "ai_alerted_operator", `AI alert for Alex: ${reason}`);
}

export function alertDelivery(): "not_built" {
  return "not_built";
}

export function recordCalendarEventCreated(
  contactId: ContactId,
  event: { id: string; externalId: string | null; start: string },
  text: string,
): void {
  inTransaction(() => {
    db().run(
      "INSERT OR REPLACE INTO calendar_events (event_id, contact_id, external_id, start, created_at) VALUES (?, ?, ?, ?, ?)",
      [event.id, contactId, event.externalId, event.start, nowIso()],
    );
    addEvent(contactId, "calendar_event_created", text, { eventId: event.id });
  });
}

export function calendarEventIsFromThread(contactId: ContactId, eventId: string): boolean {
  const row = db()
    .query<{ contact_id: number }, [string]>(
      "SELECT contact_id FROM calendar_events WHERE event_id = ? AND deleted_at IS NULL",
    )
    .get(eventId);
  return row?.contact_id === contactId;
}

export function recordCalendarEventChanged(
  contactId: ContactId,
  eventId: string,
  change: { kind: "updated"; start: string } | { kind: "deleted" },
  text: string,
): void {
  inTransaction(() => {
    if (change.kind === "deleted") {
      db().run("UPDATE calendar_events SET deleted_at = ? WHERE event_id = ?", [nowIso(), eventId]);
    } else {
      db().run("UPDATE calendar_events SET start = ? WHERE event_id = ?", [change.start, eventId]);
    }
    addEvent(contactId, change.kind === "deleted" ? "calendar_event_deleted" : "calendar_event_updated", text, {
      eventId,
    });
  });
}
