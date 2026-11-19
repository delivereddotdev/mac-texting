/**
 * Conversations: the service's memory and its rules.
 *
 * One append-only ledger of facts (leads, Alex's commands, rows seen in lead chats, decisions,
 * send attempts and their outcomes). Conversation state is the fold of that ledger through
 * rules.apply, kept in memory and rebuilt at boot. Every fact carries an idempotency key, so
 * recording anything twice is a no-op. That one mechanism is what makes crashes, replays,
 * duplicate leads and re-sent commands harmless.
 *
 * Callers, and the verbs each one uses:
 *   imessage   leadHandleFor, observeRow, watchResumePoint
 *   site       recordLead, recordCommand, nextReport, markReported
 *   worker     due, recordDecision, beginSend, finishSend, handToOperator
 *   evals      transcriptFor
 */

import type { Instant, LanguageTag } from "../primitives.ts";
import type { World } from "./rules.ts";
import type {
  Command,
  DecideResult,
  DecideWork,
  HandToOperatorWork,
  Lead,
  LeadHandle,
  Report,
  SeenMessage,
  SendOutcome,
  SendTicket,
  SendWork,
  Seq,
  TranscriptEntry,
  Work,
} from "./types.ts";

export type {
  Attention,
  Command,
  CommandId,
  ConversationSummary,
  DecideResult,
  DecideWork,
  Floor,
  HandToOperatorWork,
  Lead,
  LeadHandle,
  LeadId,
  LedgerStatus,
  MessageGuid,
  Pause,
  Report,
  SeenMessage,
  SendId,
  SendOutcome,
  SendTicket,
  SendWork,
  Seq,
  TranscriptEntry,
  Work,
} from "./types.ts";

/** The folded state. Module-private; changed only by record(). */
let world: World | null = null;

/** Opens <dataDir>/ledger.sqlite and replays every fact through rules.apply. Call once at boot. */
export function openConversations(): void {
  // openLedger(join(storeConfig().dataDir, "ledger.sqlite"));
  // let w = emptyWorld();
  // for (const entry of readAll()) w = apply(w, entry);
  // world = w;
  void world;
  throw new Error("not implemented");
}

/**
 * The single write path inside this module. Not exported.
 *   if (!admits(world, event)) return null
 *   const at = now(); const seq = append(keyOf(event), handleOf(event), at, event)
 *   if (seq === null) return null          // already recorded: the idempotent case
 *   world = apply(world, { seq, at, event }); return seq
 */
function record(event: unknown): Seq | null {
  void event;
  throw new Error("not implemented");
}

// ---------------------------------------------------------------------------------------------
// Messages side
// ---------------------------------------------------------------------------------------------

/**
 * The lead check behind the privacy gate. `participant` is a raw handle from imsg. Returns the
 * LeadHandle only when a conversation exists for exactly that E.164 string.
 */
export function leadHandleFor(participant: string): LeadHandle | null {
  void participant;
  throw new Error("not implemented");
}

/**
 * Every new row imsg reports comes through here, lead or not. In one transaction:
 *   message !== null -> record({ kind: "message", message })   (deduped by GUID)
 *   setCursor("watch", max(current, rowid))
 * A row from any other chat arrives as (rowid, null) and only moves the cursor.
 */
export function observeRow(rowid: number, message: SeenMessage | null): void {
  void rowid;
  void message;
  void record;
  throw new Error("not implemented");
}

/** Where imsg's watch resumes after a restart. null on the very first run, meaning "from now". */
export function watchResumePoint(): number | null {
  throw new Error("not implemented");
}

// ---------------------------------------------------------------------------------------------
// Site side
// ---------------------------------------------------------------------------------------------

export function recordLead(lead: Lead): void {
  void lead;
  throw new Error("not implemented");
}

export function recordCommand(command: Command): void {
  void command;
  throw new Error("not implemented");
}

/** The next page of changes the site has not confirmed. See report.ts. */
export function nextReport(limit: number): Report {
  void limit;
  throw new Error("not implemented");
}

/** The site confirmed storing everything through this seq. Never moves backward. */
export function markReported(through: Seq): void {
  void through;
  throw new Error("not implemented");
}

// ---------------------------------------------------------------------------------------------
// Worker side
// ---------------------------------------------------------------------------------------------

/** What should happen now: rules.due(world, now()). */
export function due(): Work[] {
  throw new Error("not implemented");
}

/**
 * ok    -> record decided { turn, basis, decision, trace }. A second decision for the same turn
 *          collides on its key and is dropped, so a crash between the model call and this
 *          record costs at most one repeated model call, never a second text.
 * error -> record decide_failed { attempt: owed.failures + 1 }.
 */
export function recordDecision(work: DecideWork, result: DecideResult): void {
  void work;
  void result;
  throw new Error("not implemented");
}

/**
 * The gate in front of every text.
 *   const check = mayBegin(world, work.sendId)
 *   if (!check.ok) { if (check.cancel) record send_cancelled; return null }
 *   const seq = record({ kind: "send_attempt", sendId, attempt: check.attempt })
 *   if (seq === null) return null   // only if a second process recorded this attempt first
 *   return the ticket { sendId, attempt, to: check.handle, text: check.text }
 * The attempt is on disk before the ticket exists, so a crash during the send leaves a
 * "sending" record that is never retried.
 */
export function beginSend(work: SendWork): SendTicket | null {
  void work;
  throw new Error("not implemented");
}

export function finishSend(ticket: SendTicket, outcome: SendOutcome): void {
  void ticket;
  void outcome;
  throw new Error("not implemented");
}

export function handToOperator(work: HandToOperatorWork): void {
  void work;
  throw new Error("not implemented");
}

// ---------------------------------------------------------------------------------------------
// Evals
// ---------------------------------------------------------------------------------------------

/** A conversation's transcript, for evals/export.ts. Run on the Mac Mini, where the ledger lives. */
export function transcriptFor(phone: string): {
  siteLanguage: LanguageTag;
  openedAt: Instant;
  transcript: TranscriptEntry[];
  flags: { at: Instant; note: string }[];
} | null {
  void phone;
  throw new Error("not implemented");
}
