import { writeFileSync } from "node:fs";
import { z } from "zod";

export const CONTRACT_VERSION = 1;

const Iso = z.iso.datetime({ offset: true });
const E164 = z.string().regex(/^\+[1-9]\d{7,14}$/);

export const InboxRequest = z.object({
  contract: z.literal(CONTRACT_VERSION),

  ackLeads: z.array(z.string()),

  ackCommands: z.array(z.string()),
});

export const WireLead = z.object({
  id: z.string().min(1).max(64),

  phone: E164,

  language: z.string().min(2).max(35),
  submittedAt: Iso,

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

  leads: z.array(WireLead),

  commands: z.array(WireCommand),
});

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

  trace: Trace.optional(),

  confirmed: z.boolean().optional(),
  attachments: z.number().int().optional(),
});

export const WireConversation = z.object({
  phone: E164,
  leadIds: z.array(z.string()),
  submittedAt: Iso,
  siteLanguage: z.string(),

  greetedAt: Iso.nullable(),
  holder: z.enum(["ai", "operator", "nobody"]),

  why: z.string().nullable(),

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
  id: z.string(),
  at: Iso,

  level: z.enum(["urgent", "info"]),
  phone: E164.nullable(),
  kind: z.string(),

  text: z.string(),
});

export const WireHealth = z.object({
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

  conversations: z.array(WireConversation),
  alerts: z.array(WireAlert),

  throughSeq: z.number().int().nonnegative(),
});

export const ReportResponse = z.object({
  contract: z.literal(CONTRACT_VERSION),

  storedThroughSeq: z.number().int().nonnegative(),
});

export type WireLead = z.infer<typeof WireLead>;
export type WireCommand = z.infer<typeof WireCommand>;
export type WireConversation = z.infer<typeof WireConversation>;
export type WireAlert = z.infer<typeof WireAlert>;
export type WireHealth = z.infer<typeof WireHealth>;
export type ReportRequest = z.infer<typeof ReportRequest>;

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
