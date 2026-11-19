import { writeFileSync } from "node:fs";
import { z } from "zod";

/**
 * The HTTP contract between the website (Astro on Vercel) and this service. This file is the
 * source of truth. `vp run contract-schema` writes contract.schema.json from these schemas; the
 * site repo keeps a copy and a test that checks its handlers against it. Any breaking change
 * bumps CONTRACT_VERSION, and both sides reject a version they do not know with 409.
 *
 * Both endpoints:
 *   POST, JSON body, HTTPS only
 *   Authorization: Bearer <TEXTING_SITE_SECRET>   (the site compares in constant time; 401 otherwise)
 *   Every call is safe to repeat. The service only makes outgoing calls.
 */
export const CONTRACT_VERSION = 1;

const Iso = z.iso.datetime({ offset: true });
const E164 = z.string().regex(/^\+[1-9]\d{7,14}$/);

// ---------------------------------------------------------------------------------------------
// POST /api/texting/inbox
// The service asks for new leads and Alex's commands, and confirms the ones it has stored.
// ---------------------------------------------------------------------------------------------

export const InboxRequest = z.object({
  contract: z.literal(CONTRACT_VERSION),
  /** Leads the service has durably stored. The site marks them taken and never returns them again. */
  ackLeads: z.array(z.string()),
  /** Commands the service has durably stored. Same rule. */
  ackCommands: z.array(z.string()),
});

export const WireLead = z.object({
  /** Unique and stable per form submission, made by the site (e.g. a ULID). */
  id: z.string().min(1).max(64),
  /** E.164. The site normalizes and validates what the parent typed before storing the lead. */
  phone: E164,
  /** The site's language picker value at submit time: "en", "zh" or "ko" today. */
  language: z.string().min(2).max(35),
  submittedAt: Iso,
  /** The consent sentence shown under the form, verbatim. */
  consent: z.string(),
});

export const WireCommand = z.discriminatedUnion("kind", [
  z.object({ id: z.string(), issuedAt: Iso, kind: z.literal("pause") }),
  z.object({ id: z.string(), issuedAt: Iso, kind: z.literal("resume") }),
  z.object({ id: z.string(), issuedAt: Iso, kind: z.literal("take_over"), phone: E164 }),
  z.object({ id: z.string(), issuedAt: Iso, kind: z.literal("hand_back"), phone: E164 }),
  z.object({
    id: z.string(),
    issuedAt: Iso,
    kind: z.literal("flag"),
    phone: E164,
    note: z.string().max(2000),
  }),
]);

export const InboxResponse = z.object({
  contract: z.literal(CONTRACT_VERSION),
  /** Every lead not yet acked, oldest first, at most 50. */
  leads: z.array(WireLead),
  /** Every command not yet acked, oldest first, at most 50. */
  commands: z.array(WireCommand),
});

/**
 * How the service reads an inbox response: the envelope strictly, each lead and command one at a
 * time, so one the service cannot read is acked and raised to Alex instead of blocking the rest.
 */
export const InboxEnvelope = z.object({
  contract: z.literal(CONTRACT_VERSION),
  leads: z.array(z.unknown()),
  commands: z.array(z.unknown()),
});

// ---------------------------------------------------------------------------------------------
// POST /api/texting/report
// The service says how it is and what changed. Sent every 15 s even when nothing changed, so it
// is also the heartbeat.
// ---------------------------------------------------------------------------------------------

const Trace = z.object({
  knowledge: z.string(),
  prompt: z.string(),
  model: z.string().nullable(),
  code: z.string(),
});

export const WireMessage = z.object({
  at: Iso,
  from: z.enum(["parent", "ai", "operator"]),
  text: z.string(),
  /** AI messages only. */
  trace: Trace.optional(),
  /** AI messages only. False when the service could not confirm the text arrived. */
  confirmed: z.boolean().optional(),
  attachments: z.number().int().optional(),
});

export const WireConversation = z.object({
  phone: E164,
  leadIds: z.array(z.string()),
  submittedAt: Iso,
  siteLanguage: z.string(),
  /** First AI text confirmed in the thread. The site's 5-minute watchdog reads this. */
  greetedAt: Iso.nullable(),
  holder: z.enum(["ai", "operator", "nobody"]),
  /** Why the holder holds it, e.g. "ai_asked", "operator_wrote", "lesson_arranged", "opted_out". */
  why: z.string().nullable(),
  /** The AI's note for Alex when it asked for help. */
  note: z.string().nullable(),
  lesson: z
    .object({ when: z.string(), where: z.string(), child: z.string(), notes: z.string() })
    .nullable(),
  messages: z.array(WireMessage),
  pending: z.array(
    z.object({ text: z.string(), state: z.enum(["waiting", "sending", "unconfirmed"]) }),
  ),
  flags: z.array(z.object({ at: Iso, note: z.string() })),
});

export const WireAlert = z.object({
  /** "alert-<seq>". The site ignores ids it already has, so a re-sent report never re-notifies. */
  id: z.string(),
  at: Iso,
  /** urgent: push to Alex's phone. info: show on the admin page only. */
  level: z.enum(["urgent", "info"]),
  phone: E164.nullable(),
  kind: z.string(),
  /** Ready-to-show English for the push notification, written by the service. */
  text: z.string(),
});

export const WireHealth = z.object({
  /** git commit of the running service, and when it started. */
  code: z.string(),
  startedAt: Iso,
  paused: z.object({ by: z.enum(["operator", "service"]), why: z.string(), since: Iso }).nullable(),
  messages: z.object({
    child: z.enum(["running", "starting", "down"]),
    database: z.enum(["ready", "unavailable"]),
    watching: z.boolean(),
    sendLane: z.enum(["open", "blocked"]),
    detail: z.string().nullable(),
  }),
  ai: z.object({
    knowledge: z.string(),
    prompt: z.string(),
    model: z.string(),
    lastOkAt: Iso.nullable(),
    lastError: z.string().nullable(),
  }),
  counts: z.object({ open: z.number().int(), needsOperator: z.number().int() }),
  oldestUngreeted: Iso.nullable(),
});

export const ReportRequest = z.object({
  contract: z.literal(CONTRACT_VERSION),
  sentAt: Iso,
  health: WireHealth,
  /** Conversations that changed since the site's last confirmed seq. Replace by phone. */
  conversations: z.array(WireConversation),
  alerts: z.array(WireAlert),
  /** The highest service seq this report fully covers. */
  throughSeq: z.number().int().nonnegative(),
});

export const ReportResponse = z.object({
  contract: z.literal(CONTRACT_VERSION),
  /** Echo of throughSeq once stored. The service sends nothing older again. */
  storedThroughSeq: z.number().int().nonnegative(),
});

export type WireLead = z.infer<typeof WireLead>;
export type WireCommand = z.infer<typeof WireCommand>;
export type WireConversation = z.infer<typeof WireConversation>;
export type WireAlert = z.infer<typeof WireAlert>;
export type WireHealth = z.infer<typeof WireHealth>;
export type ReportRequest = z.infer<typeof ReportRequest>;

/** Every schema the site checks its handlers against, as JSON Schema. */
export function contractSchema(): Record<string, unknown> {
  return {
    contract: CONTRACT_VERSION,
    inbox: { request: z.toJSONSchema(InboxRequest), response: z.toJSONSchema(InboxResponse) },
    report: { request: z.toJSONSchema(ReportRequest), response: z.toJSONSchema(ReportResponse) },
  };
}

if (import.meta.main && process.argv.includes("--write-schema")) {
  writeFileSync("contract.schema.json", `${JSON.stringify(contractSchema(), null, 2)}\n`);
  console.log("wrote contract.schema.json");
}
