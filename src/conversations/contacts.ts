import { db, readSetting, writeSetting } from "../store/index.ts";
import { phoneForReading } from "./phone.ts";
import {
  REPLY_MODES,
  type Author,
  type ContactId,
  type ContactMetaProfile,
  type ContactSummary,
  type Delivery,
  type LeadAttribution,
  type Phone,
  type ReplyMode,
  type Route,
  type Thread,
  type TimelineItem,
} from "./types.ts";

export type ContactRow = {
  id: ContactId;
  phone: Phone;
  site_language: string;
  created_at: string;
  fields: string;
  reply_mode_override: ReplyMode | null;
  held_by_operator: number;
  closed_at: string | null;
  openai_conversation_id: string | null;
  shown_to_ai_through: number;
  turn_due_at: string | null;
  turn_tries: number;
  first_message_due_at: string | null;
  attribution: string | null;
  follow_up_due_at: string | null;
  follow_up_reason: string | null;
  nudge_due_at: string | null;
};

const DEFAULT_REPLY_MODE: ReplyMode = "first_only";

export function replyMode(): ReplyMode {
  const stored = readSetting("reply_mode");
  return REPLY_MODES.find((mode) => mode === stored) ?? DEFAULT_REPLY_MODE;
}

export function setReplyMode(mode: ReplyMode): void {
  writeSetting("reply_mode", mode);
}

export function contactRow(id: number): ContactRow | null {
  return db().query<ContactRow, [number]>("SELECT * FROM contacts WHERE id = ?").get(id);
}

export function effectiveReplyMode(contact: ContactRow): ReplyMode {
  return contact.reply_mode_override ?? replyMode();
}

export function aiMayAct(contact: ContactRow): boolean {
  return effectiveReplyMode(contact) === "auto" && contact.held_by_operator === 0;
}

export function fieldsOf(contact: ContactRow): Record<string, string> {
  return JSON.parse(contact.fields) as Record<string, string>;
}

export function attributionOf(contact: ContactRow): LeadAttribution | null {
  if (contact.attribution === null) return null;
  try {
    const parsed: unknown = JSON.parse(contact.attribution);
    if (typeof parsed !== "object" || parsed === null) return null;
    return parsed as LeadAttribution;
  } catch {
    return null;
  }
}

export function contactMetaProfile(id: ContactId): ContactMetaProfile | null {
  const contact = contactRow(id);
  if (contact === null) return null;
  return {
    contactId: contact.id,
    phone: contact.phone,
    fields: fieldsOf(contact),
    attribution: attributionOf(contact),
  };
}

export function contactMetaProfileByPhone(phone: Phone): ContactMetaProfile | null {
  const contact = db()
    .query<ContactRow, [string]>("SELECT * FROM contacts WHERE phone = ?")
    .get(phone);
  if (contact === null) return null;
  return {
    contactId: contact.id,
    phone: contact.phone,
    fields: fieldsOf(contact),
    attribution: attributionOf(contact),
  };
}

export function findContactByPhone(phone: Phone): ContactId | null {
  const row = db()
    .query<{ id: ContactId }, [string]>("SELECT id FROM contacts WHERE phone = ?")
    .get(phone);
  return row?.id ?? null;
}

type MessageRow = {
  id: number;
  author: Author;
  text: string;
  at: string;
  delivery: Delivery | null;
  route: Route | null;
  has_attachments: number;
};

function summarize(contact: ContactRow): ContactSummary {
  const fields = fieldsOf(contact);
  const latest = db()
    .query<Pick<MessageRow, "author" | "text">, [number]>(
      "SELECT author, text FROM messages WHERE contact_id = ? ORDER BY at DESC, id DESC LIMIT 1",
    )
    .get(contact.id);
  const activity = db()
    .query<{ at: string }, [number, number, string]>(
      `SELECT max(
         coalesce((SELECT max(at) FROM messages WHERE contact_id = ?), ''),
         coalesce((SELECT max(at) FROM events WHERE contact_id = ?), ''),
         ?
       ) AS at`,
    )
    .get(contact.id, contact.id, contact.created_at);
  return {
    id: contact.id,
    phone: contact.phone,
    displayName: fields.parentName?.trim() || phoneForReading(contact.phone),
    fields,
    lastActivityAt: activity?.at ?? contact.created_at,
    preview: latest ?? null,
    effectiveReplyMode: effectiveReplyMode(contact),
    replyModeOverride: contact.reply_mode_override,
    heldByOperator: contact.held_by_operator === 1,
    closed: contact.closed_at !== null,
  };
}

function allContacts(): ContactRow[] {
  return db().query<ContactRow, []>("SELECT * FROM contacts").all();
}

export function listActiveConversations(): ContactSummary[] {
  return allContacts()
    .filter((contact) => contact.closed_at === null)
    .map(summarize)
    .sort((a, b) => b.lastActivityAt.localeCompare(a.lastActivityAt) || b.id - a.id);
}

export function listContacts(): ContactSummary[] {
  return allContacts()
    .map(summarize)
    .sort(
      (a, b) =>
        a.displayName.localeCompare(b.displayName, "en", { sensitivity: "base" }) || a.id - b.id,
    );
}

export function getThread(id: number): Thread | null {
  const contact = contactRow(id);
  if (contact === null) return null;
  const messages: TimelineItem[] = db()
    .query<MessageRow, [number]>(
      `SELECT id, author, text, at, delivery, has_attachments,
         (SELECT route FROM send_attempts WHERE message_id = messages.id ORDER BY rowid DESC LIMIT 1) AS route
       FROM messages WHERE contact_id = ?`,
    )
    .all(id)
    .map((m) => ({
      kind: "message",
      id: m.id,
      at: m.at,
      author: m.author,
      text: m.text,
      delivery: m.delivery,
      route: m.route,
      hasAttachments: m.has_attachments === 1,
    }));
  const events: TimelineItem[] = db()
    .query<{ id: number; at: string; kind: string; text: string }, [number]>(
      "SELECT id, at, kind, text FROM events WHERE contact_id = ?",
    )
    .all(id)
    .map((e) => ({ kind: "event", id: e.id, at: e.at, event: e.kind, text: e.text }));
  const timeline = [...messages, ...events].sort(
    (a, b) =>
      a.at.localeCompare(b.at) || (a.kind === b.kind ? a.id - b.id : a.kind === "event" ? -1 : 1),
  );
  return {
    contact: {
      ...summarize(contact),
      siteLanguage: contact.site_language,
      createdAt: contact.created_at,
    },
    timeline,
  };
}
