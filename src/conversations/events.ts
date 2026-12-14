import { nowIso } from "../clock.ts";
import { db } from "../store/index.ts";
import type { ContactId } from "./types.ts";

export type EventKind =
  | "lead_received"
  | "lead_repeated"
  | "first_message_skipped"
  | "taken_over"
  | "handed_back"
  | "reply_mode_changed"
  | "ai_alerted_operator"
  | "ai_handed_off"
  | "contact_updated"
  | "calendar_event_created"
  | "calendar_event_updated"
  | "calendar_event_deleted"
  | "closed"
  | "reopened"
  | "turn_failed"
  | "meta_event_sent"
  | "meta_event_failed";

export function addEvent(
  contactId: ContactId,
  kind: EventKind,
  text: string,
  data?: Record<string, unknown>,
): void {
  db().run("INSERT INTO events (contact_id, at, kind, text, data) VALUES (?, ?, ?, ?, ?)", [
    contactId,
    nowIso(),
    kind,
    text,
    data === undefined ? null : JSON.stringify(data),
  ]);
}

export function recordMetaEvent(
  contactId: ContactId,
  ok: boolean,
  text: string,
  data: Record<string, unknown>,
): void {
  addEvent(contactId, ok ? "meta_event_sent" : "meta_event_failed", text, data);
}

export function hasMetaEventSent(contactId: ContactId, eventName: string): boolean {
  const rows = db()
    .query<{ data: string | null }, [number]>(
      "SELECT data FROM events WHERE contact_id = ? AND kind = 'meta_event_sent'",
    )
    .all(contactId);
  for (const row of rows) {
    if (row.data === null) continue;
    try {
      const parsed = JSON.parse(row.data) as { eventName?: unknown };
      if (parsed.eventName === eventName) return true;
    } catch {
      continue;
    }
  }
  return false;
}

export function lastEventAt(contactId: ContactId, kind: EventKind): string | null {
  const row = db()
    .query<{ at: string }, [number, string]>(
      "SELECT at FROM events WHERE contact_id = ? AND kind = ? ORDER BY id DESC LIMIT 1",
    )
    .get(contactId, kind);
  return row?.at ?? null;
}
