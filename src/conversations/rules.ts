import type { Instant, LanguageTag } from "../primitives.ts";
import type { ConversationView, LessonPlan, Trace } from "../brain/index.ts";
import type { LedgerEvent } from "./events.ts";
import type {
  Attention,
  Floor,
  Lead,
  LeadHandle,
  MessageGuid,
  Pause,
  SeenMessage,
  SendId,
  Seq,
  TranscriptEntry,
  Work,
} from "./types.ts";

/**
 * The conversation rules, as pure functions over the ledger.
 *
 * Everything the service knows about a thread is the fold of its facts through `apply`. Nothing
 * here does I/O or reads the clock; index.ts passes `now` in. The same fold runs at boot over the
 * whole ledger and after every new fact, so there is one code path for "what state are we in".
 *
 * To add behavior (say, a reminder the evening before the lesson), add a duty here so `due`
 * returns a decide job for it. That is the only road to a text: due -> brain.decide ->
 * recordDecision -> beginSend -> imessage.send. The types do not allow a shorter one.
 */

/** Seconds of parent silence before the AI answers, so a burst of texts gets one reply. */
export const QUIET_SECONDS = 20;
/** How long a send may sit unconfirmed before Alex is asked to look. imsg itself waits 8 s. */
export const UNCONFIRMED_AFTER_SECONDS = 180;
/** Waits between attempts that imsg proved never started. Past the last one, Alex is told. */
export const SEND_RETRY_SECONDS = [5, 15, 30, 60, 120] as const;
/** Waits between failed model calls for one turn. Past the last one, Alex is told. */
export const DECIDE_RETRY_SECONDS = [10, 30, 90] as const;
/** Messages older than the lead by more than this are not part of the conversation (clock drift between Vercel and the Mac). */
export const OPENED_GRACE_SECONDS = 60;
/** A whole message, trimmed and lowercased, that means "stop texting me". */
export const OPT_OUT_WORDS: ReadonlySet<string> = new Set([
  "stop",
  "stopall",
  "unsubscribe",
  "end",
  "quit",
  "停止",
  "退订",
  "取消订阅",
  "그만",
  "중지",
  "수신거부",
]);

export type World = {
  readonly lastSeq: Seq;
  readonly pause: Pause | null;
  /** Seq of the newest pause. A send planned before it is never sent after it, even once resumed. */
  readonly lastPauseSeq: Seq;
  readonly conversations: ReadonlyMap<LeadHandle, Conversation>;
  /** Everything Alex should hear about, in seq order. Rebuilt with the rest at boot. */
  readonly attention: readonly Attention[];
};

export type Conversation = {
  readonly handle: LeadHandle;
  readonly leads: readonly Lead[];
  /** The first lead's submit time. Older messages in that chat are not ours to read. */
  readonly openedAt: Instant;
  readonly siteLanguage: LanguageTag;
  readonly floor: Floor;
  readonly transcript: readonly TranscriptEntry[];
  /** The turn the AI must answer, named by the seq of the fact that created the duty. */
  readonly owed: Owed | null;
  readonly sends: ReadonlyMap<SendId, Send>;
  /** Seq of the newest fact that makes an earlier plan stale: a parent text, Alex's text, a take-over. */
  readonly lastInterruptSeq: Seq;
  readonly greetedAt: Instant | null;
  readonly lesson: LessonPlan | null;
  readonly flags: readonly { at: Instant; note: string }[];
  readonly updatedSeq: Seq;
};

export type Owed = {
  readonly turn: Seq;
  readonly since: Instant;
  readonly failures: number;
  readonly lastFailureAt: Instant | null;
};

export type Send = {
  readonly id: SendId;
  readonly handle: LeadHandle;
  readonly decidedSeq: Seq;
  readonly text: string;
  readonly trace: Trace;
  readonly state: SendState;
};

/**
 * One text's life. The only states from which an attempt may start are "waiting" and
 * "retrying", and "retrying" is reachable only from a not_sent outcome. Nothing leads from
 * "sending" back to an attempt, which is how an uncertain send is never repeated.
 */
export type SendState =
  | { kind: "waiting" }
  | { kind: "retrying"; attempts: number; lastAt: Instant }
  | { kind: "sending"; attempt: number; since: Instant; doubt: string | null }
  | { kind: "sent"; guid: MessageGuid | null; at: Instant }
  | { kind: "cancelled"; why: "thread_moved_on" | "paused" }
  | { kind: "failed" }
  | { kind: "unconfirmed" };

export type Entry = { seq: Seq; at: Instant; event: LedgerEvent };

export function emptyWorld(): World {
  throw new Error("not implemented");
}

/**
 * Should this fact be stored at all? Checked before the insert, so facts that are not part of a
 * conversation never reach the ledger file.
 *
 *   message   only if its conversation exists and m.at >= openedAt - OPENED_GRACE_SECONDS.
 *             (A lead who already texts Alex personally: their older history is never stored.)
 *   all else  yes. Commands for unknown numbers are stored so they are acked, and have no effect.
 */
export function admits(world: World, event: LedgerEvent): boolean {
  void world;
  void event;
  throw new Error("not implemented");
}

/**
 * The fold. Returns the next world; never mutates the old one.
 *
 * lead
 *   new number   -> conversation { floor ai, owed { turn: seq, since: submittedAt }, empty transcript }
 *   known number -> add the lead; no new duty, so no second greeting. Attention info "lead_again".
 *
 * command
 *   pause      -> world.pause = { by: operator }; lastPauseSeq = seq
 *   resume     -> world.pause = null; every conversation with floor ai, no owed, and
 *                 needsAnswer(conv) gets owed { turn: seq }
 *   take_over  -> floor operator(operator_took_over) unless nobody; owed = null; lastInterruptSeq = seq
 *   hand_back  -> opted_out: no change, attention info "hand_back_refused".
 *                 otherwise floor ai; if needsAnswer(conv) then owed { turn: seq }
 *                 (lesson_arranged can be handed back, so the AI can help reschedule)
 *   flag       -> append to flags (exported later as an eval case)
 *
 * message from parent
 *   transcript += parent; lastInterruptSeq = seq
 *   isOptOut(text) -> floor nobody(opted_out); owed = null; attention info "opted_out"
 *   else if floor is ai -> owed = { turn: seq, since: m.at, failures: 0 }
 *   (floor operator or nobody: recorded for the transcript, nobody owes an answer)
 *
 * message from this_account (Alex's account: our echo, or Alex typing)
 *   send = matchSend(conv, m)
 *   found  -> it was ours. If not yet "sent": state sent { guid, at: m.at }, transcript += ai
 *             (or mark the unconfirmed ai entry confirmed), greetedAt ??= m.at.
 *             If m.viaBusinessNumber === false: world.pause = { by: service, why: wrong_number },
 *             lastPauseSeq = seq, attention urgent "wrong_number_paused".
 *   none   -> Alex wrote it. transcript += operator; lastInterruptSeq = seq; owed = null;
 *             floor operator(operator_wrote) unless nobody; attention info "operator_took_over" if floor was ai.
 *
 * decided
 *   stale if max(conv.lastInterruptSeq, world.lastPauseSeq) > event.basis, or owed?.turn !== turn.
 *   A stale decision stays in the ledger as a record and changes nothing; the newer turn gets its own.
 *   otherwise owed = null and:
 *     say        -> sends += waiting
 *     ask_operator    -> floor operator(ai_asked, note); attention urgent "ai_asked"; text? sends += waiting
 *     arranged   -> floor nobody(lesson_arranged); lesson; attention urgent "lesson_arranged"; sends += waiting
 *     stay_quiet -> nothing
 *
 * decide_failed   owed.failures += 1; owed.lastFailureAt = at
 * send_attempt    state sending { attempt, since: at, doubt: null }
 * send_result
 *   sent      -> state sent { guid, at } unless already sent; transcript += ai; greetedAt ??= at
 *   not_sent  -> retryable ? retrying { attempts: attempt, lastAt: at } : failed path via due()
 *                (non-retryable is folded as retrying with attempts = SEND_RETRY_SECONDS.length)
 *   unknown   -> stays sending, doubt = detail. Only an echo or the 3-minute hand-off moves it.
 * send_cancelled  state cancelled
 * handed_to_operator
 *   send_unconfirmed -> send unconfirmed; transcript += ai { confirmed: false }, so a later
 *                       hand-back does not answer the same question again
 *   send_failed      -> send failed (proved never sent, so a hand-back may answer again)
 *   ai_unavailable   -> owed = null
 *   all: floor operator(why) unless nobody; attention urgent
 *
 * Every case sets updatedSeq = seq on the conversation it touched.
 */
export function apply(world: World, entry: Entry): World {
  void world;
  void entry;
  throw new Error("not implemented");
}

/**
 * Work that should happen now. Pure; index.ts passes the clock.
 *
 * for each conversation:
 *   for each send:
 *     waiting                                   -> send
 *     retrying, attempts >= retry list length   -> hand_to_operator(send_failed)
 *     retrying, waited SEND_RETRY_SECONDS[attempts - 1]  -> send
 *     sending, older than UNCONFIRMED_AFTER_SECONDS      -> hand_to_operator(send_unconfirmed)
 *   (sends are listed even while paused: beginSend is what cancels them)
 *   skip the rest if paused, floor is not ai, or nothing is owed
 *   skip if any send is waiting, retrying or sending (one text at a time per thread)
 *   owed.failures >= DECIDE_RETRY_SECONDS.length  -> hand_to_operator(ai_unavailable)
 *   still inside the decide back-off              -> skip
 *   last parent text younger than QUIET_SECONDS   -> skip
 *   otherwise decide { turn: owed.turn, basis: conv.updatedSeq, view: viewOf(conv, now) }
 */
export function due(world: World, now: Instant): Work[] {
  void world;
  void now;
  throw new Error("not implemented");
}

/**
 * May this send start an attempt now? Called by beginSend in the same synchronous step as the
 * insert of the attempt, so nothing can change in between.
 *
 *   state not waiting or retrying                         -> { ok: false }
 *   paused, or lastPauseSeq > send.decidedSeq             -> { ok: false, cancel: "paused" }
 *   conv.lastInterruptSeq > send.decidedSeq               -> { ok: false, cancel: "thread_moved_on" }
 *   otherwise { ok: true, attempt: (retrying ? attempts : 0) + 1 }
 *
 * A send planned by the AI's own hand-off ("let me check with Alex") is allowed even though the
 * floor is Alex's, because that floor change is the decision itself, not a later interrupt.
 */
export function mayBegin(
  world: World,
  sendId: SendId,
):
  | { ok: true; handle: LeadHandle; attempt: number; text: string }
  | { ok: false; cancel: "paused" | "thread_moved_on" | null } {
  void world;
  void sendId;
  throw new Error("not implemented");
}

/**
 * Which of our sends is this is_from_me row? First by GUID among sent sends (a repeated echo),
 * then by text among sends that are sending, unconfirmed, or sent with no GUID yet. Text is
 * compared with sameText. A send that is waiting or retrying never matches: it has not left.
 * No match means Alex typed it.
 */
export function matchSend(
  conv: Conversation,
  message: SeenMessage & { from: "this_account" },
): Send | null {
  void conv;
  void message;
  throw new Error("not implemented");
}

/** Unicode NFC, trimmed, inner whitespace runs collapsed. imsg's own receipt check is at least this loose. */
export function sameText(a: string, b: string): boolean {
  void a;
  void b;
  throw new Error("not implemented");
}

/** The AI owes an answer after a hand-back or resume if it never spoke, or the parent spoke last. */
export function needsAnswer(conv: Conversation): boolean {
  void conv;
  throw new Error("not implemented");
}

export function isOptOut(text: string): boolean {
  void text;
  throw new Error("not implemented");
}

/** The brain's input, built from the transcript only. Alex's other chats cannot be in it because they are not in the ledger. */
export function viewOf(conv: Conversation, now: Instant): ConversationView {
  void conv;
  void now;
  throw new Error("not implemented");
}
