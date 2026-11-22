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
  | "turn_failed";

export function addEvent(contactId: ContactId, kind: EventKind, text: string, data?: Record<string, unknown>): void {
  db().run("INSERT INTO events (contact_id, at, kind, text, data) VALUES (?, ?, ?, ?, ?)", [
    contactId,
    nowIso(),
    kind,
    text,
    data === undefined ? null : JSON.stringify(data),
  ]);
}

export function lastEventAt(contactId: ContactId, kind: EventKind): string | null {
  const row = db()
    .query<{ at: string }, [number, string]>(
      "SELECT at FROM events WHERE contact_id = ? AND kind = ? ORDER BY id DESC LIMIT 1",
    )
    .get(contactId, kind);
  return row?.at ?? null;
}
