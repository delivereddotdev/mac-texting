import { plusSeconds, secondsBetween } from "../clock.ts";
import type { Instant, LanguageTag } from "../primitives.ts";
import type { ConversationView, Decision, LessonPlan, Trace } from "../brain/index.ts";
import { handleOfSend, sendIdFor, type LedgerEvent } from "./events.ts";
import type {
  Attention,
  Command,
  Floor,
  Lead,
  LeadHandle,
  MessageGuid,
  Pause,
  SeenChange,
  SeenMessage,
  SendId,
  SendOutcome,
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
  /** Seq of the newest pause. A decision based on the thread before it is never sent. */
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
  /** False until the chat has been read from just before the lead. The greeting waits for it. */
  readonly caughtUp: boolean;
  readonly floor: Floor;
  /** In time order, by each message's own time. */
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
  /** When the duty arose, on the app clock. */
  readonly since: Instant;
  /** Seconds to wait after `since` before deciding: the quiet window after a parent's text, else 0. */
  readonly wait: number;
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
 * "sending" back to an attempt, which is how an uncertain send is never repeated. A text that
 * has not started yet is cancelled the moment the thread moves on or the service is paused.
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
  return {
    lastSeq: 0 as Seq,
    pause: null,
    lastPauseSeq: 0 as Seq,
    conversations: new Map(),
    attention: [],
  };
}

/**
 * Should this fact be stored at all? Checked before the insert, so facts that are not part of a
 * conversation never reach the ledger file.
 *
 *   message          only if its conversation exists and it is no older than the lead, less the grace.
 *                    (A lead who already texts Alex personally: their older history is never stored.)
 *   message_changed  only an edit or unsend of one of the AI's own texts.
 *   all else         yes. Commands for unknown numbers are stored so they are acked, and have no effect.
 */
export function admits(world: World, event: LedgerEvent): boolean {
  switch (event.kind) {
    case "message": {
      const conv = world.conversations.get(event.message.handle);
      return (
        conv !== undefined &&
        secondsBetween(event.message.at, conv.openedAt) <= OPENED_GRACE_SECONDS
      );
    }
    case "message_changed": {
      const conv = world.conversations.get(event.change.handle);
      return (
        conv !== undefined &&
        conv.transcript.some((e) => e.from === "ai" && e.guid === event.change.guid)
      );
    }
    default:
      return true;
  }
}

/** The fold. Returns the next world; never mutates the old one. */
export function apply(world: World, entry: Entry): World {
  return { ...applyEvent(world, entry), lastSeq: entry.seq };
}

function applyEvent(world: World, entry: Entry): World {
  const { event } = entry;
  switch (event.kind) {
    case "lead":
      return onLead(world, entry, event.lead);
    case "rejected":
      return attend(world, entry, "urgent", null, {
        kind: "rejected",
        what: event.what,
        id: event.id,
        problem: event.problem,
      });
    case "command":
      return onCommand(world, entry, event.command);
    case "message":
      return event.message.from === "parent"
        ? onParentText(world, entry, event.message)
        : onOwnAccountText(world, entry, event.message);
    case "message_changed":
      return onChange(world, entry, event.change);
    case "caught_up":
      return update(world, entry, event.handle, (conv) => ({ ...conv, caughtUp: true }));
    case "decided":
      return onDecided(world, entry, event);
    case "decide_failed":
      return onDecideFailed(world, entry, event);
    case "send_attempt":
      return updateSend(world, entry, event.sendId, (send) =>
        canStart(send.state)
          ? {
              ...send,
              state: { kind: "sending", attempt: event.attempt, since: entry.at, doubt: null },
            }
          : send,
      );
    case "send_result":
      return onSendResult(world, entry, event.sendId, event.attempt, event.outcome);
    case "handed_to_operator":
      return onUnconfirmed(world, entry, event.sendId);
  }
}

function onLead(world: World, entry: Entry, lead: Lead): World {
  const handle = lead.phone as LeadHandle;
  const existing = world.conversations.get(handle);
  if (existing) {
    const next = put(world, entry, { ...existing, leads: [...existing.leads, lead] });
    return attend(next, entry, "info", handle, { kind: "lead_again" });
  }
  return put(world, entry, {
    handle,
    leads: [lead],
    openedAt: lead.submittedAt,
    siteLanguage: lead.language,
    caughtUp: false,
    floor: { holder: "ai" },
    transcript: [],
    owed: owe(entry, 0),
    sends: new Map(),
    lastInterruptSeq: 0 as Seq,
    greetedAt: null,
    lesson: null,
    flags: [],
    updatedSeq: entry.seq,
  });
}

function onCommand(world: World, entry: Entry, command: Command): World {
  switch (command.kind) {
    case "pause": {
      const paused: World = {
        ...world,
        pause: { by: "operator", why: "operator_paused", since: entry.at },
        lastPauseSeq: entry.seq,
      };
      return cancelEverywhere(paused, entry);
    }
    case "resume": {
      if (world.pause === null) return world;
      let next: World = { ...world, pause: null };
      for (const conv of world.conversations.values()) {
        if (conv.floor.holder !== "ai") continue;
        next = put(next, entry, { ...conv, owed: needsAnswer(conv) ? owe(entry, 0) : null });
      }
      return next;
    }
    case "take_over":
      return update(world, entry, command.phone as LeadHandle, (conv) =>
        interrupt(conv, entry, {
          holder: "operator",
          why: "operator_took_over",
          since: entry.at,
          note: null,
        }),
      );
    case "hand_back": {
      const conv = world.conversations.get(command.phone as LeadHandle);
      if (conv === undefined || conv.floor.holder === "ai") return world;
      if (conv.floor.holder === "nobody" && conv.floor.why === "opted_out") {
        return attend(world, entry, "info", conv.handle, { kind: "hand_back_refused" });
      }
      const handedBack: Conversation = { ...conv, floor: { holder: "ai" } };
      return put(world, entry, {
        ...handedBack,
        owed: needsAnswer(handedBack) ? owe(entry, 0) : null,
      });
    }
    case "flag":
      return update(world, entry, command.phone as LeadHandle, (conv) => ({
        ...conv,
        flags: [...conv.flags, { at: command.issuedAt, note: command.note }],
      }));
  }
}

function onParentText(
  world: World,
  entry: Entry,
  message: SeenMessage & { from: "parent" },
): World {
  const conv = world.conversations.get(message.handle);
  if (conv === undefined) return world;
  const heard = withEntry(conv, {
    from: "parent",
    at: message.at,
    text: message.text,
    guid: message.guid,
    attachments: message.attachments,
  });
  if (isOptOut(message.text)) {
    const stopped = interrupt(heard, entry, {
      holder: "nobody",
      why: "opted_out",
      since: entry.at,
    });
    return attend(put(world, entry, stopped), entry, "info", conv.handle, { kind: "opted_out" });
  }
  const moved = cancelPlanned({ ...heard, lastInterruptSeq: entry.seq }, "thread_moved_on");
  return put(world, entry, {
    ...moved,
    owed: moved.floor.holder === "ai" ? owe(entry, QUIET_SECONDS) : null,
  });
}

function onOwnAccountText(
  world: World,
  entry: Entry,
  message: SeenMessage & { from: "this_account" },
): World {
  const conv = world.conversations.get(message.handle);
  if (conv === undefined) return world;
  const ours = matchSend(conv, message);
  if (ours === null) {
    const wasAi = conv.floor.holder === "ai";
    const operatorWrote = interrupt(
      withEntry(conv, { from: "operator", at: message.at, text: message.text, guid: message.guid }),
      entry,
      { holder: "operator", why: "operator_wrote", since: entry.at, note: null },
    );
    const next = put(world, entry, { ...operatorWrote, greetedAt: conv.greetedAt ?? message.at });
    return wasAi ? attend(next, entry, "info", conv.handle, { kind: "operator_took_over" }) : next;
  }
  const next = put(world, entry, confirmSent(conv, ours, message.guid, message.at));
  if (message.viaBusinessNumber !== false || next.pause?.why === "wrong_number") return next;
  const paused = cancelEverywhere(
    {
      ...next,
      pause: { by: "service", why: "wrong_number", since: entry.at },
      lastPauseSeq: entry.seq,
    },
    entry,
  );
  return attend(paused, entry, "urgent", conv.handle, { kind: "wrong_number_paused" });
}

/** Only Alex's own devices can edit or unsend the AI's text, so this is Alex stepping in. */
function onChange(world: World, entry: Entry, change: SeenChange): World {
  const conv = world.conversations.get(change.handle);
  if (conv === undefined) return world;
  const next = put(
    world,
    entry,
    interrupt(conv, entry, { holder: "operator", why: "operator_wrote", since: entry.at, note: null }),
  );
  return conv.floor.holder === "ai"
    ? attend(next, entry, "info", conv.handle, { kind: "operator_took_over" })
    : next;
}

function onDecided(world: World, entry: Entry, event: LedgerEvent & { kind: "decided" }): World {
  const conv = world.conversations.get(event.handle);
  if (conv === undefined) return world;
  const stale =
    Math.max(conv.lastInterruptSeq, world.lastPauseSeq) > event.basis ||
    conv.owed?.turn !== event.turn;
  if (stale) return world;
  const answered: Conversation = { ...conv, owed: null };
  const planned = (text: string): Conversation =>
    withSend(answered, {
      id: sendIdFor(event.handle, event.turn),
      handle: event.handle,
      decidedSeq: entry.seq,
      text,
      trace: event.trace,
      state: { kind: "waiting" },
    });
  const decision: Decision = event.decision;
  switch (decision.kind) {
    case "say":
      return put(world, entry, planned(decision.text));
    case "stay_quiet":
      return put(world, entry, answered);
    case "ask_operator": {
      const asked = decision.text === null ? answered : planned(decision.text);
      const next = put(world, entry, {
        ...asked,
        floor: holdUnlessClosed(asked.floor, {
          holder: "operator",
          why: "ai_asked",
          since: entry.at,
          note: decision.note,
        }),
      });
      return attend(next, entry, "urgent", event.handle, { kind: "ai_asked", note: decision.note });
    }
    case "arranged": {
      const next = put(world, entry, {
        ...planned(decision.text),
        floor: { holder: "nobody", why: "lesson_arranged", since: entry.at },
        lesson: decision.lesson,
      });
      return attend(next, entry, "urgent", event.handle, {
        kind: "lesson_arranged",
        lesson: decision.lesson,
      });
    }
  }
}

function onDecideFailed(
  world: World,
  entry: Entry,
  event: LedgerEvent & { kind: "decide_failed" },
): World {
  const conv = world.conversations.get(event.handle);
  if (conv?.owed?.turn !== event.turn) return world;
  const failures = conv.owed.failures + 1;
  if (failures <= DECIDE_RETRY_SECONDS.length) {
    return put(world, entry, {
      ...conv,
      owed: { ...conv.owed, failures, lastFailureAt: entry.at },
    });
  }
  const next = put(world, entry, {
    ...conv,
    owed: null,
    floor: holdUnlessClosed(conv.floor, {
      holder: "operator",
      why: "ai_unavailable",
      since: entry.at,
      note: null,
    }),
  });
  return attend(next, entry, "urgent", conv.handle, { kind: "ai_unavailable" });
}

function onSendResult(
  world: World,
  entry: Entry,
  sendId: SendId,
  attempt: number,
  outcome: SendOutcome,
): World {
  const conv = world.conversations.get(handleOfSend(sendId));
  const send = conv?.sends.get(sendId);
  if (conv === undefined || send === undefined) return world;
  const { state } = send;
  if (state.kind !== "sending" || state.attempt !== attempt) {
    return outcome.kind === "sent" && state.kind === "sent" && state.guid === null
      ? put(world, entry, confirmSent(conv, send, outcome.guid, state.at))
      : world;
  }
  switch (outcome.kind) {
    case "sent":
      return put(world, entry, confirmSent(conv, send, outcome.guid, state.since));
    case "unknown":
      return put(
        world,
        entry,
        withSend(conv, { ...send, state: { ...state, doubt: outcome.detail } }),
      );
    case "not_sent": {
      if (outcome.retryable && attempt <= SEND_RETRY_SECONDS.length) {
        return put(
          world,
          entry,
          withSend(conv, {
            ...send,
            state: { kind: "retrying", attempts: attempt, lastAt: entry.at },
          }),
        );
      }
      const failed = withSend(conv, { ...send, state: { kind: "failed" } });
      const next = put(world, entry, {
        ...failed,
        floor: holdUnlessClosed(failed.floor, {
          holder: "operator",
          why: "send_failed",
          since: entry.at,
          note: null,
        }),
      });
      return attend(next, entry, "urgent", conv.handle, { kind: "send_failed", text: send.text });
    }
  }
}

/** The send may have reached the parent. It counts as said, and Alex is asked to look. */
function onUnconfirmed(world: World, entry: Entry, sendId: SendId): World {
  const conv = world.conversations.get(handleOfSend(sendId));
  const send = conv?.sends.get(sendId);
  if (conv === undefined || send?.state.kind !== "sending") return world;
  const doubted = withEntry(withSend(conv, { ...send, state: { kind: "unconfirmed" } }), {
    from: "ai",
    at: send.state.since,
    text: send.text,
    guid: null,
    sendId,
    trace: send.trace,
    confirmed: false,
  });
  const next = put(world, entry, {
    ...doubted,
    floor: holdUnlessClosed(doubted.floor, {
      holder: "operator",
      why: "send_unconfirmed",
      since: entry.at,
      note: null,
    }),
  });
  return attend(next, entry, "urgent", conv.handle, { kind: "send_unconfirmed", text: send.text });
}

/**
 * Work that should happen now. Pure; index.ts passes the clock.
 *
 * Sends come first in each thread: a waiting one goes out, a retry goes out once its wait is
 * over, and one stuck in "sending" past UNCONFIRMED_AFTER_SECONDS is handed to Alex. A thread
 * with any text in hand gets no new decision (one text at a time per thread). Otherwise a
 * thread whose floor is the AI's, with a turn owed, is decided once the quiet window and any
 * model back-off have passed. While paused, nothing new starts.
 */
export function due(world: World, now: Instant): Work[] {
  const work: Work[] = [];
  const since = (instant: Instant) => secondsBetween(instant, now);
  for (const conv of world.conversations.values()) {
    if (!conv.caughtUp) {
      work.push({
        kind: "catch_up",
        handle: conv.handle,
        from: plusSeconds(conv.openedAt, -OPENED_GRACE_SECONDS),
      });
      continue;
    }
    let busy = false;
    for (const send of conv.sends.values()) {
      const { state } = send;
      if (state.kind === "waiting" || state.kind === "retrying") {
        busy = true;
        const ready =
          state.kind === "waiting" ||
          since(state.lastAt) >= (SEND_RETRY_SECONDS[state.attempts - 1] ?? 0);
        if (ready && world.pause === null) work.push({ kind: "send", sendId: send.id });
      } else if (state.kind === "sending") {
        busy = true;
        if (since(state.since) >= UNCONFIRMED_AFTER_SECONDS) {
          work.push({
            kind: "hand_to_operator",
            handle: conv.handle,
            why: "send_unconfirmed",
            sendId: send.id,
          });
        }
      }
    }
    const { owed } = conv;
    if (busy || world.pause !== null || conv.floor.holder !== "ai" || owed === null) continue;
    if (
      owed.lastFailureAt !== null &&
      since(owed.lastFailureAt) < (DECIDE_RETRY_SECONDS[owed.failures - 1] ?? 0)
    ) {
      continue;
    }
    if (since(owed.since) < owed.wait) continue;
    work.push({
      kind: "decide",
      handle: conv.handle,
      turn: owed.turn,
      basis: world.lastSeq,
      view: viewOf(conv, now),
    });
  }
  return work;
}

/**
 * May this send start an attempt now? Called by beginSend in the same synchronous step as the
 * insert of the attempt, so nothing can change in between. Plans the thread has moved past are
 * already cancelled by the fold, so the state alone answers, plus "never while paused".
 */
export function mayBegin(
  world: World,
  sendId: SendId,
): { ok: true; handle: LeadHandle; attempt: number; text: string } | { ok: false } {
  const send = world.conversations.get(handleOfSend(sendId))?.sends.get(sendId);
  if (send === undefined || world.pause !== null || !canStart(send.state)) return { ok: false };
  const attempt = (send.state.kind === "retrying" ? send.state.attempts : 0) + 1;
  return { ok: true, handle: send.handle, attempt, text: send.text };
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
  const sends = [...conv.sends.values()];
  return (
    sends.find((s) => s.state.kind === "sent" && s.state.guid === message.guid) ??
    sends.find(
      (s) =>
        (s.state.kind === "sending" ||
          s.state.kind === "unconfirmed" ||
          (s.state.kind === "sent" && s.state.guid === null)) &&
        sameText(s.text, message.text),
    ) ??
    null
  );
}

/** Unicode NFC, trimmed, inner whitespace runs collapsed. imsg's own receipt check is at least this loose. */
export function sameText(a: string, b: string): boolean {
  const norm = (s: string) => s.normalize("NFC").trim().replace(/\s+/g, " ");
  return norm(a) === norm(b);
}

/**
 * Does the AI owe an answer after a hand-back or resume? Yes when nobody has written yet (the
 * greeting) or the parent wrote last. No while one of the AI's texts is in hand, and no when the
 * AI or Alex wrote last: then it waits for the parent.
 */
export function needsAnswer(conv: Conversation): boolean {
  for (const send of conv.sends.values()) {
    if (send.state.kind === "waiting" || send.state.kind === "retrying") return false;
    if (send.state.kind === "sending") return false;
  }
  const last = conv.transcript.at(-1);
  return last === undefined || last.from === "parent";
}

export function isOptOut(text: string): boolean {
  return OPT_OUT_WORDS.has(
    text
      .trim()
      .toLowerCase()
      .replace(/[.!。！]+$/u, ""),
  );
}

/** The brain's input, built from the transcript only. Alex's other chats cannot be in it because they are not in the ledger. */
export function viewOf(conv: Conversation, now: Instant): ConversationView {
  return {
    siteLanguage: conv.siteLanguage,
    now,
    messages: conv.transcript.map((e) =>
      e.from === "parent"
        ? { from: "parent", text: e.text, at: e.at, attachments: e.attachments }
        : { from: e.from, text: e.text, at: e.at },
    ),
  };
}

function owe(entry: Entry, wait: number): Owed {
  return { turn: entry.seq, since: entry.at, wait, failures: 0, lastFailureAt: null };
}

function canStart(state: SendState): boolean {
  return state.kind === "waiting" || state.kind === "retrying";
}

/** Alex (or the parent opting out) moved the thread on: nothing planned before now may go out. */
function interrupt(conv: Conversation, entry: Entry, floor: Floor): Conversation {
  return cancelPlanned(
    {
      ...conv,
      lastInterruptSeq: entry.seq,
      owed: null,
      floor: floor.holder === "nobody" ? floor : holdUnlessClosed(conv.floor, floor),
    },
    "thread_moved_on",
  );
}

/** A thread closed by an arranged lesson or an opt-out stays closed until Alex hands it back. */
function holdUnlessClosed(current: Floor, next: Floor): Floor {
  return current.holder === "nobody" ? current : next;
}

function cancelPlanned(conv: Conversation, why: "thread_moved_on" | "paused"): Conversation {
  let next = conv;
  for (const send of conv.sends.values()) {
    if (canStart(send.state)) next = withSend(next, { ...send, state: { kind: "cancelled", why } });
  }
  return next;
}

function cancelEverywhere(world: World, entry: Entry): World {
  let next = world;
  for (const conv of world.conversations.values()) {
    const cancelled = cancelPlanned(conv, "paused");
    if (cancelled !== conv) next = put(next, entry, cancelled);
  }
  return next;
}

function confirmSent(
  conv: Conversation,
  send: Send,
  guid: MessageGuid | null,
  at: Instant,
): Conversation {
  const sent = withSend(conv, { ...send, state: { kind: "sent", guid, at } });
  const rest = sent.transcript.filter((e) => !(e.from === "ai" && e.sendId === send.id));
  return withEntry(
    { ...sent, transcript: rest, greetedAt: sent.greetedAt ?? at },
    { from: "ai", at, text: send.text, guid, sendId: send.id, trace: send.trace, confirmed: true },
  );
}

function withSend(conv: Conversation, send: Send): Conversation {
  const sends = new Map(conv.sends);
  sends.set(send.id, send);
  return { ...conv, sends };
}

/** Inserts by the message's own time, so a text sent before a parent's reply reads before it. */
function withEntry(conv: Conversation, entry: TranscriptEntry): Conversation {
  const transcript = [...conv.transcript];
  let index = transcript.length;
  while (index > 0 && (transcript[index - 1]?.at ?? "") > entry.at) index -= 1;
  transcript.splice(index, 0, entry);
  return { ...conv, transcript };
}

function put(world: World, entry: Entry, conv: Conversation): World {
  const conversations = new Map(world.conversations);
  conversations.set(conv.handle, { ...conv, updatedSeq: entry.seq });
  return { ...world, conversations };
}

function update(
  world: World,
  entry: Entry,
  handle: LeadHandle,
  change: (conv: Conversation) => Conversation,
): World {
  const conv = world.conversations.get(handle);
  return conv === undefined ? world : put(world, entry, change(conv));
}

function updateSend(
  world: World,
  entry: Entry,
  sendId: SendId,
  change: (send: Send) => Send,
): World {
  const conv = world.conversations.get(handleOfSend(sendId));
  const send = conv?.sends.get(sendId);
  return conv === undefined || send === undefined
    ? world
    : put(world, entry, withSend(conv, change(send)));
}

function attend(
  world: World,
  entry: Entry,
  level: Attention["level"],
  handle: LeadHandle | null,
  what: Attention["what"],
): World {
  return {
    ...world,
    attention: [...world.attention, { seq: entry.seq, at: entry.at, level, handle, what }],
  };
}
