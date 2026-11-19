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
 *   imessage   leadHandleFor, observeRow, observeChange, watchResumePoint, catchUpStart
 *   site       recordLead, recordCommand, recordRejected, nextReport, markReported
 *   worker     due, recordCaughtUp, recordDecision, beginSend, finishSend, handToOperator
 *   evals      transcriptFor, flaggedPhones
 */

import { join } from "node:path";
import { now, secondsBetween } from "../clock.ts";
import { storeConfig } from "../config.ts";
import type { Instant, LanguageTag } from "../primitives.ts";
import { handleOf, keyOf, type LedgerEvent } from "./events.ts";
import {
  addCheckpoint,
  advanceCursor,
  append,
  checkpointFor,
  cursor,
  inTransaction,
  newestCheckpointAt,
  openLedger,
  readAll,
} from "./ledger.ts";
import { buildReport } from "./report.ts";
import { admits, apply, due as dueIn, emptyWorld, mayBegin, type World } from "./rules.ts";
import type {
  CatchUpWork,
  Command,
  DecideResult,
  DecideWork,
  HandToOperatorWork,
  Lead,
  LeadHandle,
  Report,
  SeenChange,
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
  CatchUpWork,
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
  SeenChange,
  SeenMessage,
  SendId,
  SendOutcome,
  SendTicket,
  SendWork,
  Seq,
  TranscriptEntry,
  Work,
} from "./types.ts";

/** How often the watch cursor is checkpointed against the clock, for catching up new leads. */
const CHECKPOINT_EVERY_SECONDS = 60;

/** The folded state. Module-private; changed only by record(). */
let world: World = emptyWorld();

/** Opens <dataDir>/ledger.sqlite and replays every fact through rules.apply. Call once at boot. */
export function openConversations(): void {
  openLedger(join(storeConfig().dataDir, "ledger.sqlite"));
  let folded = emptyWorld();
  for (const entry of readAll()) folded = apply(folded, entry);
  world = folded;
}

/** The single write path inside this module. */
function record(event: LedgerEvent): Seq | null {
  if (!admits(world, event)) return null;
  const at = now();
  const seq = append(keyOf(event), handleOf(event), at, event);
  if (seq === null) return null;
  world = apply(world, { seq, at, event });
  return seq;
}

// ---------------------------------------------------------------------------------------------
// Messages side
// ---------------------------------------------------------------------------------------------

/**
 * The lead check behind the privacy gate. `participant` is a raw handle from imsg. Returns the
 * LeadHandle only when a conversation exists for exactly that E.164 string.
 */
export function leadHandleFor(participant: string): LeadHandle | null {
  return world.conversations.has(participant as LeadHandle) ? (participant as LeadHandle) : null;
}

/**
 * Every new row imsg reports comes through here, lead or not. In one transaction the message
 * (deduped by GUID) is recorded and the watch cursor moves to this row. A row from any other
 * chat arrives as (rowid, null) and only moves the cursor.
 */
export function observeRow(rowid: number, message: SeenMessage | null): void {
  inTransaction(() => {
    const at = now();
    const newest = newestCheckpointAt();
    if (newest === null || secondsBetween(newest, at) >= CHECKPOINT_EVERY_SECONDS) {
      addCheckpoint(at, cursor("watch") ?? rowid - 1);
    }
    advanceCursor("watch", rowid);
    if (message !== null) record({ kind: "message", message });
  });
}

/** An edit or unsend in a lead's chat. Only one of the AI's own texts is stored; it means Alex stepped in. */
export function observeChange(change: SeenChange): void {
  record({ kind: "message_changed", change });
}

/** Where imsg's watch resumes after a restart. null on the very first run, meaning "from now". */
export function watchResumePoint(): number | null {
  return cursor("watch");
}

/** The watch row id to read a new lead's chat from, or null when there is nothing before now to read. */
export function catchUpStart(work: CatchUpWork): number | null {
  return checkpointFor(work.from);
}

// ---------------------------------------------------------------------------------------------
// Site side
// ---------------------------------------------------------------------------------------------

export function recordLead(lead: Lead): void {
  record({ kind: "lead", lead });
}

export function recordCommand(command: Command): void {
  record({ kind: "command", command });
}

/** A lead or command the site sent that could not be read. Stored so Alex is told once. */
export function recordRejected(what: "lead" | "command", id: string, problem: string): void {
  record({ kind: "rejected", what, id, problem });
}

/** The next page of changes the site has not confirmed. See report.ts. */
export function nextReport(limit: number): Report {
  return buildReport(world, (cursor("report") ?? 0) as Seq, limit);
}

/** The site confirmed storing everything through this seq. Never moves backward. */
export function markReported(through: Seq): void {
  advanceCursor("report", Math.min(through, world.lastSeq));
}

// ---------------------------------------------------------------------------------------------
// Worker side
// ---------------------------------------------------------------------------------------------

/** What should happen now. */
export function due(): Work[] {
  return dueIn(world, now());
}

export function recordCaughtUp(work: CatchUpWork): void {
  record({ kind: "caught_up", handle: work.handle });
}

/**
 * ok    -> record decided { turn, basis, decision, trace }. A second decision for the same turn
 *          collides on its key and is dropped, so a crash between the model call and this
 *          record costs at most one repeated model call, never a second text.
 * error -> record decide_failed for the turn's next attempt.
 */
export function recordDecision(work: DecideWork, result: DecideResult): void {
  if (result.ok) {
    record({
      kind: "decided",
      handle: work.handle,
      turn: work.turn,
      basis: work.basis,
      decision: result.decision,
      trace: result.trace,
    });
    return;
  }
  const owed = world.conversations.get(work.handle)?.owed;
  const attempt = owed?.turn === work.turn ? owed.failures + 1 : 1;
  record({
    kind: "decide_failed",
    handle: work.handle,
    turn: work.turn,
    attempt,
    error: result.error,
  });
}

/**
 * The gate in front of every text. The attempt is on disk before the ticket exists, so a crash
 * during the send leaves a "sending" record that is never retried. Returns null when the send is
 * no longer due (cancelled, paused, already attempted by another process).
 */
export function beginSend(work: SendWork): SendTicket | null {
  const check = mayBegin(world, work.sendId);
  if (!check.ok) return null;
  const seq = record({ kind: "send_attempt", sendId: work.sendId, attempt: check.attempt });
  if (seq === null) return null;
  return {
    sendId: work.sendId,
    attempt: check.attempt,
    to: check.handle,
    text: check.text,
  } as SendTicket;
}

export function finishSend(ticket: SendTicket, outcome: SendOutcome): void {
  record({ kind: "send_result", sendId: ticket.sendId, attempt: ticket.attempt, outcome });
}

export function handToOperator(work: HandToOperatorWork): void {
  record({ kind: "handed_to_operator", handle: work.handle, why: work.why, sendId: work.sendId });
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
  const conv = world.conversations.get(phone as LeadHandle);
  if (conv === undefined) return null;
  return {
    siteLanguage: conv.siteLanguage,
    openedAt: conv.openedAt,
    transcript: [...conv.transcript],
    flags: [...conv.flags],
  };
}

/** Numbers of every conversation Alex flagged on the admin page. */
export function flaggedPhones(): string[] {
  return [...world.conversations.values()]
    .filter((conv) => conv.flags.length > 0)
    .map((conv) => conv.handle);
}
