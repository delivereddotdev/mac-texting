import type { Brand } from "../brand.ts";

export const REPLY_MODES = ["auto", "first_only", "off"] as const;
export type ReplyMode = (typeof REPLY_MODES)[number];

export type Author = "parent" | "ai" | "auto" | "operator";

export type Delivery = "sending" | "sent" | "not_sent" | "in_doubt";

export type ContactId = Brand<number, "ContactId">;

export type Phone = Brand<string, "Phone">;

export type SendTicket = Brand<
  {
    readonly messageId: number;
    readonly contactId: ContactId;
    readonly to: Phone;
    readonly text: string;
  },
  "SendTicket"
>;

export type Route = "imessage" | "sms";

export type MessagesHeard = "delivered" | "sent" | "failed";

export type SendOutcome =
  | { kind: "sent" }
  | { kind: "not_sent"; failure: string }
  | { kind: "in_doubt"; failure: string };

export type IncomingRow = { guid: string; text: string; at: string; hasAttachments: boolean };

export type LeadUtm = {
  source?: string;
  medium?: string;
  campaign?: string;
  term?: string;
  content?: string;
};

export type LeadAttribution = {
  eventId?: string;
  fbp?: string;
  fbc?: string;
  fbclid?: string;
  utm?: LeadUtm;
  landingUrl?: string;
  clientIp?: string;
  userAgent?: string;
};

export type ContactMetaProfile = {
  contactId: ContactId;
  phone: Phone;
  fields: Record<string, string>;
  attribution: LeadAttribution | null;
};

export type ContactSummary = {
  id: number;
  phone: string;
  displayName: string;
  fields: Record<string, string>;
  lastActivityAt: string;
  preview: { author: Author; text: string } | null;
  effectiveReplyMode: ReplyMode;
  replyModeOverride: ReplyMode | null;
  heldByOperator: boolean;
  closed: boolean;
};

export type TimelineItem =
  | {
      kind: "message";
      id: number;
      at: string;
      author: Author;
      text: string;
      delivery: Delivery | null;
      route: Route | null;
      hasAttachments: boolean;
    }
  | { kind: "event"; id: number; at: string; event: string; text: string };

export type Thread = {
  contact: ContactSummary & { siteLanguage: string; createdAt: string };
  timeline: TimelineItem[];
};
