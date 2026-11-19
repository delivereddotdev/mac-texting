/**
 * The website side. Every 15 s: fetch new leads and Alex's commands, then report health and
 * changes. The site is the only place Alex's phone talks to, so this is the whole control plane.
 */

import { createHash } from "node:crypto";
import type { z } from "zod";
import { brainStatus } from "../brain/index.ts";
import { now, toInstant } from "../clock.ts";
import { siteConfig } from "../config.ts";
import {
  markReported,
  nextReport,
  recordCommand,
  recordLead,
  recordRejected,
  type Attention,
  type Command,
  type CommandId,
  type ConversationSummary,
  type Lead,
  type LeadId,
  type LedgerStatus,
  type Seq,
} from "../conversations/index.ts";
import { messagesStatus } from "../imessage/index.ts";
import { code, log } from "../log.ts";
import type { LanguageTag, Stoppable } from "../primitives.ts";
import { codeVersion } from "../version.ts";
import {
  CONTRACT_VERSION,
  InboxEnvelope,
  ReportResponse,
  WireCommand,
  WireLead,
  type ReportRequest,
  type WireAlert,
  type WireConversation,
  type WireHealth,
} from "./contract.ts";

const SYNC_EVERY_MS = 15_000;
const BACKOFF_MS = [15_000, 30_000, 60_000] as const;
const REPORT_PAGE = 20;
const REQUEST_TIMEOUT_MS = 20_000;

/** Lead and command ids stored since the last inbox call. Lost on a crash, which only means the site sends them once more and the ledger drops them. */
const toAck = { leads: new Set<string>(), commands: new Set<string>() };
const startedAt = now();

/**
 * Runs syncOnce every 15 s, one at a time. On failure waits 15, 30, then 60 s.
 * Nothing here alerts about the site being unreachable: the site's own watchdog notices the
 * missing heartbeat and tells Alex, which works even when the Mac Mini is off.
 */
export function startSiteSync(): Stoppable {
  let stopped = false;
  let failures = 0;
  let timer: NodeJS.Timeout | undefined;
  let running: Promise<void> = Promise.resolve();
  const pass = async (): Promise<void> => {
    try {
      await syncOnce();
      failures = 0;
    } catch {
      failures += 1;
      log("site_sync_failed", { failures });
    }
    if (stopped) return;
    const wait =
      failures === 0 ? SYNC_EVERY_MS : BACKOFF_MS[Math.min(failures, BACKOFF_MS.length) - 1];
    timer = setTimeout(() => {
      running = pass();
    }, wait);
  };
  running = pass();
  return {
    async stop() {
      stopped = true;
      clearTimeout(timer);
      await running;
    },
  };
}

/**
 * Inbox first, because leads carry the 5-minute promise; then the report, which is also the
 * heartbeat. Each runs even if the other fails, so a bad report never stops lead intake.
 */
export async function syncOnce(): Promise<void> {
  let failure: unknown = null;
  try {
    await pullInbox();
  } catch (error) {
    failure = error;
  }
  try {
    await pushReport();
  } catch (error) {
    failure ??= error;
  }
  if (failure !== null) throw failure;
}

async function pullInbox(): Promise<void> {
  const ackLeads = [...toAck.leads];
  const ackCommands = [...toAck.commands];
  const inbox = InboxEnvelope.parse(
    await post("/api/texting/inbox", { contract: CONTRACT_VERSION, ackLeads, ackCommands }),
  );
  for (const id of ackLeads) toAck.leads.delete(id);
  for (const id of ackCommands) toAck.commands.delete(id);

  for (const raw of inbox.leads) {
    const wire = WireLead.safeParse(raw);
    if (wire.success) recordLead(toLead(wire.data));
    else recordRejected("lead", idOf(raw), problemOf(wire.error));
    if (wire.success || hasId(raw)) toAck.leads.add(idOf(raw));
  }
  for (const raw of inbox.commands) {
    const wire = WireCommand.safeParse(raw);
    if (wire.success) recordCommand(toCommand(wire.data));
    else recordRejected("command", idOf(raw), problemOf(wire.error));
    if (wire.success || hasId(raw)) toAck.commands.add(idOf(raw));
  }
  if (inbox.leads.length + inbox.commands.length > 0) {
    log("inbox", { leads: inbox.leads.length, commands: inbox.commands.length });
  }
}

async function pushReport(): Promise<void> {
  const report = nextReport(REPORT_PAGE);
  const body: ReportRequest = {
    contract: CONTRACT_VERSION,
    sentAt: now(),
    health: health(report.status),
    conversations: report.conversations.map(toWireConversation),
    alerts: report.attention.map(toWireAlert),
    throughSeq: report.throughSeq,
  };
  const stored = ReportResponse.parse(await post("/api/texting/report", body));
  markReported(stored.storedThroughSeq as Seq);
}

async function post(path: string, body: unknown): Promise<unknown> {
  const { url, secret } = siteConfig();
  const response = await fetch(new URL(path, url), {
    method: "POST",
    headers: { authorization: `Bearer ${secret}`, "content-type": "application/json" },
    body: JSON.stringify(body),
    signal: AbortSignal.timeout(REQUEST_TIMEOUT_MS),
  });
  if (!response.ok) {
    log("site_refused", { status: response.status, endpoint: code(path) });
    throw new Error(`the site answered ${response.status} on ${path}`);
  }
  return response.json();
}

function health(status: LedgerStatus): WireHealth {
  const messages = messagesStatus();
  const ai = brainStatus();
  return {
    code: codeVersion(),
    startedAt,
    paused: status.pause,
    messages: {
      child: messages.child,
      database: messages.database,
      watching: messages.watching,
      sendLane: messages.sendLane,
      detail: messages.detail,
    },
    ai: {
      knowledge: ai.knowledge,
      prompt: ai.prompt,
      model: ai.model,
      lastOkAt: ai.lastOkAt,
      lastError: ai.lastError,
    },
    counts: { open: status.open, needsOperator: status.needsOperator },
    oldestUngreeted: status.oldestUngreeted,
  };
}

/** Wire to domain. Brands the ids; phone is already E.164 by the contract. */
function toLead(wire: WireLead): Lead {
  return {
    id: wire.id as LeadId,
    phone: wire.phone,
    language: wire.language as LanguageTag,
    submittedAt: toInstant(wire.submittedAt),
    consent: wire.consent,
  };
}

function toCommand(wire: WireCommand): Command {
  return { ...wire, id: wire.id as CommandId, issuedAt: toInstant(wire.issuedAt) };
}

function hasId(raw: unknown): raw is { id: string } {
  return (
    typeof raw === "object" && raw !== null && typeof (raw as { id?: unknown }).id === "string"
  );
}

/** The site's id, or a stable stand-in for an item so broken it has none. */
function idOf(raw: unknown): string {
  if (hasId(raw)) return raw.id;
  return `unreadable-${createHash("sha256")
    .update(JSON.stringify(raw) ?? "")
    .digest("hex")
    .slice(0, 12)}`;
}

/** Field paths and zod's messages only; zod does not echo the values, so no phone number lands here. */
function problemOf(error: z.ZodError): string {
  return error.issues
    .map((issue) => `${issue.path.join(".") || "item"}: ${issue.message}`)
    .join("; ");
}

/** Domain to wire. The only place a LeadHandle becomes a plain "phone" string. */
function toWireConversation(summary: ConversationSummary): WireConversation {
  const { floor } = summary;
  return {
    phone: summary.handle,
    leadIds: summary.leadIds,
    submittedAt: summary.submittedAt,
    siteLanguage: summary.siteLanguage,
    greetedAt: summary.greetedAt,
    holder: floor.holder,
    why: floor.holder === "ai" ? null : floor.why,
    note: floor.holder === "operator" ? floor.note : null,
    lesson: summary.lesson,
    messages: summary.transcript.map((entry) =>
      entry.from === "parent"
        ? { at: entry.at, from: "parent", text: entry.text, attachments: entry.attachments }
        : entry.from === "ai"
          ? {
              at: entry.at,
              from: "ai",
              text: entry.text,
              trace: entry.trace,
              confirmed: entry.confirmed,
            }
          : { at: entry.at, from: "operator", text: entry.text },
    ),
    pending: summary.pending.map((p) => ({ text: p.text, state: p.state })),
    flags: summary.flags,
  };
}

function toWireAlert(attention: Attention): WireAlert {
  return {
    id: `alert-${attention.seq}`,
    at: attention.at,
    level: attention.level,
    phone: attention.handle,
    kind: attention.what.kind,
    text: alertText(attention),
  };
}

/** "+14695550134" as "+1 469-555-0134"; other countries as they are. */
function spoken(phone: string | null): string {
  if (phone === null) return "a parent";
  const us = /^\+1(\d{3})(\d{3})(\d{4})$/.exec(phone);
  return us ? `+1 ${us[1]}-${us[2]}-${us[3]}` : phone;
}

function quoted(text: string): string {
  return text.length > 60 ? `"${text.slice(0, 57)}..."` : `"${text}"`;
}

/** The push text Alex reads on his lock screen. Plain English, names the parent's number and what to do. */
function alertText(attention: Attention): string {
  const who = spoken(attention.handle);
  const { what } = attention;
  switch (what.kind) {
    case "ai_asked":
      return `AI needs you with ${who}: ${what.note}`;
    case "lesson_arranged":
      return `Free lesson set with ${who}: ${what.lesson.when}, ${what.lesson.where}, ${what.lesson.child}. Add it to your calendar.`;
    case "send_unconfirmed":
      return `Not sure this text reached ${who}: ${quoted(what.text)}. Check the thread, then hand back.`;
    case "send_failed":
      return `A text to ${who} could not be sent: ${quoted(what.text)}. Text them yourself, or hand back to try again.`;
    case "ai_unavailable":
      return `The AI could not answer ${who} because OpenAI kept failing. Reply yourself, or hand back later.`;
    case "wrong_number_paused":
      return `AI paused: a text to ${who} went out from a number that isn't the business line. Check Messages settings, then resume.`;
    case "operator_took_over":
      return `You wrote to ${who}, so the AI stopped in that thread until you hand it back.`;
    case "lead_again":
      return `${who} signed up again. They got no second greeting.`;
    case "opted_out":
      return `${who} asked not to be texted. The AI has stopped for good in that thread.`;
    case "hand_back_refused":
      return `${who} opted out, so the thread was not handed back to the AI.`;
    case "rejected":
      return `The site sent a ${what.what} (${what.id}) the Mac Mini could not read: ${what.problem}`;
  }
}
