import { isoAfterSeconds, nextDayNudgeIso, nowIso } from "../clock.ts";
import { config } from "../config.ts";
import { db, inTransaction } from "../store/index.ts";
import {
  aiMayAct,
  contactRow,
  effectiveReplyMode,
  findContactByPhone,
  getThread,
  replyMode,
} from "./contacts.ts";
import { addEvent } from "./events.ts";
import { claimEcho, deliveryOfSend, insertSend, isCopyOfOwnText, isKnownGuid } from "./sends.ts";
import type {
  ContactId,
  IncomingRow,
  LeadAttribution,
  Phone,
  ReplyMode,
  SendTicket,
  Thread,
} from "./types.ts";

const MODE_NAMES: Record<ReplyMode, string> = {
  auto: "Auto",
  first_only: "First only",
  off: "Off",
};

function serializeAttribution(attribution: LeadAttribution | null | undefined): string | null {
  if (!attribution) return null;
  return Object.keys(attribution).length === 0 ? null : JSON.stringify(attribution);
}

function cleanParentName(name: string | null | undefined): string | null {
  const trimmed = name?.trim().replace(/\s+/g, " ") ?? "";
  return trimmed.length > 0 ? trimmed : null;
}

function parentNameFromFields(rawFields: string): string | null {
  try {
    const parsed = JSON.parse(rawFields) as Record<string, unknown>;
    return typeof parsed.parentName === "string" ? cleanParentName(parsed.parentName) : null;
  } catch {
    return null;
  }
}

export function recordLead(lead: {
  phone: Phone;
  language: string;
  leadId: string | null;
  name?: string | null;
  greeting: string;
  attribution?: LeadAttribution | null;
}): { contactId: ContactId; created: boolean; firstMessage: SendTicket | null } {
  const attributionJson = serializeAttribution(lead.attribution);
  const parentName = cleanParentName(lead.name);
  return inTransaction(() => {
    const existing = findContactByPhone(lead.phone);
    if (existing !== null) {
      if (attributionJson !== null) {
        db().run("UPDATE contacts SET attribution = ? WHERE id = ? AND attribution IS NULL", [
          attributionJson,
          existing,
        ]);
      }
      if (parentName !== null) {
        const row = contactRow(existing);
        if (row !== null && parentNameFromFields(row.fields) === null) {
          let fields: Record<string, string> = {};
          try {
            const parsed = JSON.parse(row.fields) as Record<string, unknown>;
            fields = Object.fromEntries(
              Object.entries(parsed).filter(
                (entry): entry is [string, string] => typeof entry[1] === "string",
              ),
            );
          } catch {
            fields = {};
          }
          fields.parentName = parentName;
          db().run("UPDATE contacts SET fields = ? WHERE id = ?", [
            JSON.stringify(fields),
            existing,
          ]);
        }
      }
      addEvent(existing, "lead_repeated", "Signed up on the website again. Nothing was sent.", {
        leadId: lead.leadId,
        language: lead.language,
      });
      return { contactId: existing, created: false, firstMessage: null };
    }
    const initialFields = parentName === null ? "{}" : JSON.stringify({ parentName });
    const inserted = db().run(
      "INSERT INTO contacts (phone, site_language, created_at, fields, attribution) VALUES (?, ?, ?, ?, ?)",
      [lead.phone, lead.language, nowIso(), initialFields, attributionJson],
    );
    const contactId = Number(inserted.lastInsertRowid) as ContactId;
    addEvent(contactId, "lead_received", `Signed up on the website (language: ${lead.language}).`, {
      leadId: lead.leadId,
    });
    const contact = contactRow(contactId);
    if (contact === null) throw new Error("The new contact vanished.");
    if (effectiveReplyMode(contact) === "off") {
      addEvent(
        contactId,
        "first_message_skipped",
        "Replies were off, so the first message was not sent.",
      );
      return { contactId, created: true, firstMessage: null };
    }
    const delaySeconds = config().firstTextDelaySeconds;
    if (delaySeconds > 0) {
      db().run("UPDATE contacts SET first_message_due_at = ? WHERE id = ?", [
        isoAfterSeconds(delaySeconds),
        contactId,
      ]);
      return { contactId, created: true, firstMessage: null };
    }
    const firstMessage = insertSend(contact, "auto", `first:${contactId}`, lead.greeting, null);
    db().run("UPDATE contacts SET nudge_due_at = ? WHERE id = ?", [
      nextDayNudgeIso(nowIso(), config().timezone),
      contactId,
    ]);
    return {
      contactId,
      created: true,
      firstMessage,
    };
  });
}

export function dueFirstMessages(): {
  contactId: ContactId;
  siteLanguage: string;
  parentName: string | null;
}[] {
  return db()
    .query<{ id: ContactId; site_language: string; fields: string }, [string]>(
      "SELECT id, site_language, fields FROM contacts WHERE first_message_due_at IS NOT NULL AND first_message_due_at <= ? ORDER BY first_message_due_at, id",
    )
    .all(nowIso())
    .map((row) => ({
      contactId: row.id,
      siteLanguage: row.site_language,
      parentName: parentNameFromFields(row.fields),
    }));
}

export function beginFirstFollowUpText(
  contactId: ContactId,
  part: number,
  text: string,
):
  | { ticket: SendTicket }
  | {
      declined: "already_sent" | "missing" | "operator_holds" | "replies_off" | "already_replied";
    } {
  return inTransaction(() => {
    const key = `first:${contactId}:${part}`;
    if (deliveryOfSend(key) !== null) return { declined: "already_sent" };
    const contact = contactRow(contactId);
    if (contact === null) return { declined: "missing" };
    if (contact.held_by_operator === 1) return { declined: "operator_holds" };
    if (effectiveReplyMode(contact) === "off") return { declined: "replies_off" };
    const replied = db()
      .query<{ found: number }, [number]>(
        "SELECT 1 AS found FROM messages WHERE contact_id = ? AND author != 'auto' LIMIT 1",
      )
      .get(contactId);
    if (replied !== null) return { declined: "already_replied" };
    return { ticket: insertSend(contact, "auto", key, text, null) };
  });
}

export function beginFirstText(
  contactId: ContactId,
  greeting: string,
):
  | { ticket: SendTicket }
  | { declined: "already_sent" | "missing" | "operator_holds" | "replies_off" | "already_texted" } {
  return inTransaction(() => {
    db().run("UPDATE contacts SET first_message_due_at = NULL WHERE id = ?", [contactId]);
    if (deliveryOfSend(`first:${contactId}`) !== null) return { declined: "already_sent" };
    const contact = contactRow(contactId);
    if (contact === null) return { declined: "missing" };
    if (contact.held_by_operator === 1) {
      addEvent(
        contactId,
        "first_message_skipped",
        "Alex took over before the first message went out.",
      );
      return { declined: "operator_holds" };
    }
    if (effectiveReplyMode(contact) === "off") {
      addEvent(
        contactId,
        "first_message_skipped",
        "Replies were off, so the first message was not sent.",
      );
      return { declined: "replies_off" };
    }
    const existing = db()
      .query<{ found: number }, [number]>(
        "SELECT 1 AS found FROM messages WHERE contact_id = ? LIMIT 1",
      )
      .get(contactId);
    if (existing !== null) {
      addEvent(
        contactId,
        "first_message_skipped",
        "The thread already had a text before the first message went out.",
      );
      return { declined: "already_texted" };
    }
    const ticket = insertSend(contact, "auto", `first:${contactId}`, greeting, null);
    db().run("UPDATE contacts SET nudge_due_at = ? WHERE id = ?", [
      nextDayNudgeIso(nowIso(), config().timezone),
      contactId,
    ]);
    return { ticket };
  });
}

export function dueNudges(): {
  contactId: ContactId;
  siteLanguage: string;
  parentName: string | null;
}[] {
  return db()
    .query<{ id: ContactId; site_language: string; fields: string }, [string]>(
      "SELECT id, site_language, fields FROM contacts WHERE nudge_due_at IS NOT NULL AND nudge_due_at <= ? ORDER BY nudge_due_at, id",
    )
    .all(nowIso())
    .map((row) => ({
      contactId: row.id,
      siteLanguage: row.site_language,
      parentName: parentNameFromFields(row.fields),
    }));
}

export function beginNudgeText(
  contactId: ContactId,
  text: string,
):
  | { ticket: SendTicket }
  | {
      declined:
        | "already_sent"
        | "missing"
        | "operator_holds"
        | "not_auto"
        | "closed"
        | "first_not_sent"
        | "already_replied";
    } {
  return inTransaction(() => {
    db().run("UPDATE contacts SET nudge_due_at = NULL WHERE id = ?", [contactId]);
    if (deliveryOfSend(`nudge:${contactId}`) !== null) return { declined: "already_sent" };
    const contact = contactRow(contactId);
    if (contact === null) return { declined: "missing" };
    if (contact.closed_at !== null) return { declined: "closed" };
    if (contact.held_by_operator === 1) return { declined: "operator_holds" };
    if (!aiMayAct(contact)) return { declined: "not_auto" };
    if (deliveryOfSend(`first:${contactId}`) !== "sent") return { declined: "first_not_sent" };
    const replied = db()
      .query<{ found: number }, [number]>(
        "SELECT 1 AS found FROM messages WHERE contact_id = ? AND author != 'auto' LIMIT 1",
      )
      .get(contactId);
    if (replied !== null) return { declined: "already_replied" };
    return { ticket: insertSend(contact, "auto", `nudge:${contactId}`, text, null) };
  });
}

export function recordParentText(contactId: ContactId, row: IncomingRow): void {
  inTransaction(() => {
    if (isCopyOfOwnText(contactId, row)) return;
    const inserted = db().run(
      "INSERT OR IGNORE INTO messages (contact_id, author, text, at, guid, has_attachments) VALUES (?, 'parent', ?, ?, ?, ?)",
      [contactId, row.text, row.at, row.guid, row.hasAttachments ? 1 : 0],
    );
    const contact = contactRow(contactId);
    if (inserted.changes === 0 || contact === null) return;
    db().run(
      "UPDATE contacts SET follow_up_due_at = NULL, follow_up_reason = NULL, nudge_due_at = NULL WHERE id = ?",
      [contactId],
    );
    if (!aiMayAct(contact)) return;
    db().run("UPDATE contacts SET turn_due_at = ? WHERE id = ?", [
      isoAfterSeconds(config().quietSeconds),
      contactId,
    ]);
  });
}

export function recordOwnAccountText(contactId: ContactId, row: IncomingRow): void {
  inTransaction(() => {
    if (isKnownGuid(row.guid) || claimEcho(contactId, row)) return;
    db().run(
      "INSERT INTO messages (contact_id, author, text, at, guid, has_attachments) VALUES (?, 'operator', ?, ?, ?, ?)",
      [contactId, row.text, row.at, row.guid, row.hasAttachments ? 1 : 0],
    );
    db().run(
      "UPDATE contacts SET follow_up_due_at = NULL, follow_up_reason = NULL, nudge_due_at = NULL WHERE id = ?",
      [contactId],
    );
    const contact = contactRow(contactId);
    if (contact === null || !aiMayAct(contact)) return;
    db().run(
      "UPDATE contacts SET held_by_operator = 1, turn_due_at = NULL, turn_tries = 0 WHERE id = ?",
      [contactId],
    );
    addEvent(contactId, "taken_over", "Alex texted, so he holds this thread now.");
  });
}

export function takeOver(contactId: number): Thread | null {
  inTransaction(() => {
    const contact = contactRow(contactId);
    if (contact === null || contact.held_by_operator === 1) return;
    db().run(
      "UPDATE contacts SET held_by_operator = 1, turn_due_at = NULL, turn_tries = 0, follow_up_due_at = NULL, follow_up_reason = NULL, nudge_due_at = NULL WHERE id = ?",
      [contactId],
    );
    addEvent(contact.id, "taken_over", "Alex took over this thread.");
  });
  return getThread(contactId);
}

export function handOffToOperator(contactId: ContactId, reason: string): void {
  inTransaction(() => {
    const contact = contactRow(contactId);
    if (contact === null) return;
    db().run(
      "UPDATE contacts SET held_by_operator = 1, turn_due_at = NULL, turn_tries = 0, follow_up_due_at = NULL, follow_up_reason = NULL, nudge_due_at = NULL WHERE id = ?",
      [contactId],
    );
    addEvent(contact.id, "ai_handed_off", `AI paused and handed off to Alex: ${reason}`);
  });
}

export function handBack(contactId: number): Thread | null {
  inTransaction(() => {
    const contact = contactRow(contactId);
    if (contact === null || contact.held_by_operator !== 1) return;
    db().run("UPDATE contacts SET held_by_operator = 0 WHERE id = ?", [contactId]);
    addEvent(contact.id, "handed_back", "Alex handed this thread back to the AI.");
    const after = contactRow(contactId);
    if (after === null || !aiMayAct(after) || !latestTextIsParents(contact.id)) return;
    db().run("UPDATE contacts SET turn_due_at = ?, turn_tries = 0 WHERE id = ?", [
      nowIso(),
      contactId,
    ]);
  });
  return getThread(contactId);
}

export function setContactReplyMode(contactId: number, mode: ReplyMode | null): Thread | null {
  inTransaction(() => {
    const contact = contactRow(contactId);
    if (contact === null || contact.reply_mode_override === mode) return;
    db().run("UPDATE contacts SET reply_mode_override = ? WHERE id = ?", [mode, contactId]);
    const text =
      mode === null
        ? `Replies for this thread now follow the app setting (${MODE_NAMES[replyMode()]}).`
        : `Replies for this thread set to ${MODE_NAMES[mode]}.`;
    addEvent(contact.id, "reply_mode_changed", text, { mode });
  });
  return getThread(contactId);
}

export function setClosed(contactId: number, closed: boolean): Thread | null {
  inTransaction(() => {
    const contact = contactRow(contactId);
    if (contact === null || (contact.closed_at !== null) === closed) return;
    if (closed) {
      db().run(
        "UPDATE contacts SET closed_at = ?, follow_up_due_at = NULL, follow_up_reason = NULL, nudge_due_at = NULL WHERE id = ?",
        [nowIso(), contactId],
      );
    } else {
      db().run("UPDATE contacts SET closed_at = NULL WHERE id = ?", [contactId]);
    }
    addEvent(contact.id, closed ? "closed" : "reopened", closed ? "Marked closed." : "Reopened.");
  });
  return getThread(contactId);
}

function latestTextIsParents(contactId: ContactId): boolean {
  const latest = db()
    .query<{ author: string }, [number]>(
      "SELECT author FROM messages WHERE contact_id = ? ORDER BY at DESC, id DESC LIMIT 1",
    )
    .get(contactId);
  return latest?.author === "parent";
}
