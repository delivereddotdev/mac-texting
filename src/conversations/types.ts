import type { Brand, Instant, LanguageTag } from "../primitives.ts";
import type { ConversationView, Decision, LessonPlan, Trace } from "../brain/index.ts";

export type LeadHandle = Brand<string, "LeadHandle">;

export type LeadId = Brand<string, "LeadId">;

export type CommandId = Brand<string, "CommandId">;

export type MessageGuid = Brand<string, "MessageGuid">;

export type Seq = Brand<number, "Seq">;

export type SendId = Brand<string, "SendId">;

export type CatchUpWork = { kind: "catch_up"; handle: LeadHandle; readFrom: Instant };

export type DecideWork = {
  kind: "decide";
  handle: LeadHandle;

  turn: Seq;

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

export type SendTicket = Brand<
  {
    readonly sendId: SendId;
    readonly attempt: number;
    readonly to: LeadHandle;
    readonly text: string;
  },
  "SendTicket"
>;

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
  | { from: "ai"; sendId: SendId; trace: Trace; confirmed: boolean }
  | { from: "operator" }
);

export type ConversationSummary = {
  handle: LeadHandle;
  leadIds: LeadId[];
  submittedAt: Instant;
  siteLanguage: LanguageTag;

  firstTextAt: Instant | null;
  floor: Floor;
  lesson: LessonPlan | null;
  transcript: TranscriptEntry[];

  pending: { sendId: SendId; text: string; state: "waiting" | "sending" | "unconfirmed" }[];
  flags: { at: Instant; note: string }[];
  updatedSeq: Seq;
};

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

  oldestUngreeted: Instant | null;
};

export type Report = {
  conversations: ConversationSummary[];
  attention: Attention[];
  status: LedgerStatus;
  throughSeq: Seq;
};
