import type { Brand, Instant, LanguageTag } from "../primitives.ts";
import type { ConversationView, Decision, LessonPlan, Trace } from "../brain/index.ts";

// ---------------------------------------------------------------------------------------------
// Identities
// ---------------------------------------------------------------------------------------------

/**
 * A parent's phone number in E.164 that came in as a lead. Only this module makes one
 * (leadHandleFor, and the lead fact itself), so code elsewhere cannot read or text a number
 * that is not a lead. The conversation is keyed by it: one number, one conversation.
 */
export type LeadHandle = Brand<string, "LeadHandle">;

/** The site's id for one form submission. Two submissions from one number are two leads, one conversation. */
export type LeadId = Brand<string, "LeadId">;

export type CommandId = Brand<string, "CommandId">;

/** A Messages message GUID. Stable across restarts and devices. */
export type MessageGuid = Brand<string, "MessageGuid">;

/** Position in the ledger. Every recorded fact gets the next one. A "turn" and a "basis" are seqs. */
export type Seq = Brand<number, "Seq">;

/**
 * One planned text. It equals the key of the decision that planned it, so one decision has at
 * most one send, and one turn has at most one decision.
 */
export type SendId = Brand<string, "SendId">;

// ---------------------------------------------------------------------------------------------
// Facts that come from outside
// ---------------------------------------------------------------------------------------------

/** A form submission, already parsed by the site module. `phone` is E.164. */
export type Lead = {
  id: LeadId;
  phone: string;
  /** The language the parent had picked on the site: en, zh or ko today. */
  language: LanguageTag;
  submittedAt: Instant;
  /** The exact consent sentence the form showed, kept with the lead. */
  consent: string;
};

/** Something Alex asked for on the site's admin page. */
export type Command = { id: CommandId; issuedAt: Instant } & (
  | { kind: "pause" }
  | { kind: "resume" }
  | { kind: "take_over"; phone: string }
  | { kind: "hand_back"; phone: string }
  | { kind: "flag"; phone: string; note: string }
);

/**
 * A new row in a lead's direct chat, already past the privacy gate in imessage.
 * "this_account" is any row with is_from_me: our own send echoing back, or Alex typing on his
 * iPhone. imsg cannot tell them apart; the rules do, by matching against our sends.
 */
export type SeenMessage = { handle: LeadHandle; guid: MessageGuid; at: Instant; text: string } & (
  | { from: "parent"; attachments: number }
  | { from: "this_account"; viaBusinessNumber: boolean | null }
);

/** An edit or unsend, seen in a lead's direct chat, of a row sent from Alex's account. */
export type SeenChange = {
  handle: LeadHandle;
  guid: MessageGuid;
  at: Instant;
  change: "edited" | "unsent";
};

// ---------------------------------------------------------------------------------------------
// Work the rules hand to the worker
// ---------------------------------------------------------------------------------------------

/**
 * Read the lead's chat from just before the lead was submitted, so a parent's text that landed
 * before the lead reached us is not lost. One per conversation; the greeting waits for it.
 */
export type CatchUpWork = { kind: "catch_up"; handle: LeadHandle; from: Instant };

export type DecideWork = {
  kind: "decide";
  handle: LeadHandle;
  /** The turn being answered. One decision per turn, ever. */
  turn: Seq;
  /** The ledger position the view reflects. If the thread moves on after it, the decision is dropped. */
  basis: Seq;
  view: ConversationView;
};

export type SendWork = { kind: "send"; sendId: SendId };

/** A send that may have left but was never seen in the thread. Alex is asked to look. */
export type HandToOperatorWork = {
  kind: "hand_to_operator";
  handle: LeadHandle;
  why: "send_unconfirmed";
  sendId: SendId;
};

export type Work = CatchUpWork | DecideWork | SendWork | HandToOperatorWork;

export type DecideResult =
  | { ok: true; decision: Decision; trace: Trace }
  | { ok: false; error: string };

/**
 * Permission to put one attempt of one send on the wire. Only conversations.beginSend makes one,
 * and only after the attempt is in the ledger. imessage.send takes nothing else, so a text can
 * never leave without a ledger record that stops it leaving twice.
 */
export type SendTicket = Brand<
  {
    readonly sendId: SendId;
    readonly attempt: number;
    readonly to: LeadHandle;
    readonly text: string;
  },
  "SendTicket"
>;

/** What imsg told us about one attempt, in the only three cases that change what we do next. */
export type SendOutcome =
  | { kind: "sent"; guid: MessageGuid | null }
  /** imsg proved the text never left. `retryable` is false when trying again cannot help. */
  | { kind: "not_sent"; retryable: boolean; detail: string }
  /** It may have left. Never retried. An echo in the thread or Alex settles it. */
  | { kind: "unknown"; detail: string };

// ---------------------------------------------------------------------------------------------
// Conversation state, as the rules derive it from the ledger
// ---------------------------------------------------------------------------------------------

/** Who answers the parent right now. */
export type Floor =
  | { holder: "ai" }
  | { holder: "operator"; why: AlexWhy; since: Instant; note: string | null }
  | { holder: "nobody"; why: "lesson_arranged" | "opted_out"; since: Instant };

export type AlexWhy =
  | "operator_wrote"
  | "operator_took_over"
  | "ai_asked"
  | "send_unconfirmed"
  | "send_failed"
  | "ai_unavailable";

export type Pause = { by: "operator" | "service"; why: "operator_paused" | "wrong_number"; since: Instant };

export type TranscriptEntry = { at: Instant; text: string; guid: MessageGuid | null } & (
  | { from: "parent"; attachments: number }
  /** `confirmed` is false for a send that may or may not have arrived. It still counts as said. */
  | { from: "ai"; sendId: SendId; trace: Trace; confirmed: boolean }
  | { from: "operator" }
);

/** One conversation as the site shows it to Alex. */
export type ConversationSummary = {
  handle: LeadHandle;
  leadIds: LeadId[];
  submittedAt: Instant;
  siteLanguage: LanguageTag;
  /** When the first text from Alex's number (the AI's or Alex's own) was seen in the thread. The site's 5-minute watchdog reads it. */
  greetedAt: Instant | null;
  floor: Floor;
  lesson: LessonPlan | null;
  transcript: TranscriptEntry[];
  /** AI texts not yet confirmed in the thread. */
  pending: { sendId: SendId; text: string; state: "waiting" | "sending" | "unconfirmed" }[];
  flags: { at: Instant; note: string }[];
  updatedSeq: Seq;
};

/** Something Alex should hear about. The site turns "urgent" into a push notification. */
export type Attention = {
  seq: Seq;
  at: Instant;
  level: "urgent" | "info";
  handle: LeadHandle | null;
  what:
    | { kind: "ai_asked"; note: string }
    | { kind: "lesson_arranged"; lesson: LessonPlan }
    | { kind: "send_unconfirmed"; text: string }
    | { kind: "send_failed"; text: string }
    | { kind: "ai_unavailable" }
    | { kind: "wrong_number_paused" }
    | { kind: "operator_took_over" }
    | { kind: "lead_again" }
    | { kind: "opted_out" }
    | { kind: "hand_back_refused" }
    /** The site sent a lead or command this service could not read. It was acked so it stops blocking the rest. */
    | { kind: "rejected"; what: "lead" | "command"; id: string; problem: string };
};

export type LedgerStatus = {
  pause: Pause | null;
  open: number;
  needsOperator: number;
  /** The oldest lead still waiting for its first text, if any. */
  oldestUngreeted: Instant | null;
};

/** A page of changes for the site. `throughSeq` is what to confirm with markReported. */
export type Report = {
  conversations: ConversationSummary[];
  attention: Attention[];
  status: LedgerStatus;
  throughSeq: Seq;
};
