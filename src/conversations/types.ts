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
// Work the rules hand to the worker
// ---------------------------------------------------------------------------------------------

export type CatchUpWork = { kind: "catch_up"; handle: LeadHandle; readFrom: Instant };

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
  /** When the first text from Alex's number, the AI's or Alex's own, was seen in the thread. */
  firstTextAt: Instant | null;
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
    | { kind: "messages_replaced" }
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
