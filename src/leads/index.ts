import { greetingFor } from "../content/index.ts";
import { parsePhone, recordLead, type ContactId } from "../conversations/index.ts";
import { send } from "../imessage/index.ts";
import { log } from "../log.ts";

const DEFAULT_LANGUAGE = "en";

export function takeLead(lead: { phone: string; language?: string; id?: string }): {
  contactId: ContactId;
  created: boolean;
} | null {
  const phone = parsePhone(lead.phone);
  if (phone === null) return null;
  const language = lead.language?.trim().toLowerCase() || DEFAULT_LANGUAGE;
  const taken = recordLead({ phone, language, leadId: lead.id ?? null, greeting: greetingFor(language).text });
  log("lead_taken", { contact: taken.contactId, created: taken.created, firstMessage: taken.firstMessage !== null });
  const ticket = taken.firstMessage;
  if (ticket !== null) void send(() => ({ ticket }));
  return { contactId: taken.contactId, created: taken.created };
}

export function websiteHandoff(): "not_built" {
  return "not_built";
}
