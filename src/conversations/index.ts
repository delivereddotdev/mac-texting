import { join } from "node:path";
import { now, secondsBetween } from "../clock.ts";
import { storeConfig } from "../config.ts";
import type { Instant, LanguageTag } from "../primitives.ts";
import {
  handleOf,
  keyOf,
  type Command,
  type Lead,
  type LedgerEvent,
  type ThisAccountChange,
  type SeenMessage,
  type SendOutcome,
} from "./events.ts";
import {
  addCheckpoint,
  advanceCursor,
  append,
  cursor,
  inTransaction,
  newestCheckpointAt,
  openLedger,
  readAll,
  restartWatchCursor,
  watchCursorAsOf,
} from "./ledger.ts";
import { buildReport } from "./report.ts";
import { admits, apply, due as dueIn, emptyWorld, mayBegin, type World } from "./rules.ts";
import type {
  CatchUpWork,
  DecideResult,
  DecideWork,
  HandToOperatorWork,
  LeadHandle,
  Report,
  SendTicket,
  SendWork,
  Seq,
  TranscriptEntry,
  Work,
} from "./types.ts";

export type { Command, Lead, ThisAccountChange, SeenMessage, SendOutcome } from "./events.ts";
export type {
  Attention,
  CatchUpWork,
  CommandId,
  ConversationSummary,
  DecideResult,
  DecideWork,
  Floor,
  HandToOperatorWork,
  LeadHandle,
  LeadId,
  LedgerStatus,
  MessageGuid,
  Pause,
  Report,
  SendId,
  SendTicket,
  SendWork,
  Seq,
  TranscriptEntry,
  Work,
} from "./types.ts";

const CHECKPOINT_EVERY_SECONDS = 60;

let world: World = emptyWorld();

export function openConversations(): void {
  openLedger(join(storeConfig().dataDir, "ledger.sqlite"));
  let folded = emptyWorld();
  for (const entry of readAll()) folded = apply(folded, entry);
  world = folded;
}

function record(event: LedgerEvent): Seq | null {
  if (!admits(world, event)) return null;
  const at = now();
  const seq = append(keyOf(event), handleOf(event), at, event);
  if (seq === null) return null;
  world = apply(world, { seq, at, event });
  return seq;
}

export function leadHandleFor(participant: string): LeadHandle | null {
  return world.conversations.has(participant as LeadHandle) ? (participant as LeadHandle) : null;
}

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

export function restartWatchBefore(sentRowid: number): void {
  inTransaction(() => {
    const cursorWas = cursor("watch") ?? 0;
    restartWatchCursor(sentRowid - 1);
    record({ kind: "messages_replaced", cursorWas, sentRowid });
  });
}

export function observeChange(change: ThisAccountChange): void {
  record({ kind: "message_changed", change });
}

export function watchResumePoint(): number | null {
  return cursor("watch");
}

export function catchUpStart(work: CatchUpWork): number | null {
  return watchCursorAsOf(work.readFrom);
}

export function recordLead(lead: Lead): void {
  record({ kind: "lead", lead });
}

export function recordCommand(command: Command): void {
  record({ kind: "command", command });
}

export function recordRejected(what: "lead" | "command", id: string, problem: string): void {
  record({ kind: "rejected", what, id, problem });
}

export function nextReport(limit: number): Report {
  return buildReport(world, (cursor("report") ?? 0) as Seq, limit);
}

export function markReported(through: Seq): void {
  advanceCursor("report", Math.min(through, world.lastSeq));
}

export function due(): Work[] {
  return dueIn(world, now());
}

export function recordCaughtUp(work: CatchUpWork): void {
  record({ kind: "caught_up", handle: work.handle });
}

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
  record({
    kind: "decide_failed",
    handle: work.handle,
    turn: work.turn,
    attempt: nextDecideAttempt(work),
    error: result.error,
  });
}

function nextDecideAttempt(work: DecideWork): number {
  const owed = world.conversations.get(work.handle)?.owed;
  return owed?.turn === work.turn ? owed.failures + 1 : 1;
}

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

export function flaggedPhones(): string[] {
  return [...world.conversations.values()]
    .filter((conv) => conv.flags.length > 0)
    .map((conv) => conv.handle);
}
