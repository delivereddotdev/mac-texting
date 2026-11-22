export type Language = "en" | "ko" | "zh";

export type ReasoningEffort = "low" | "medium" | "high" | "xhigh";

export type ScenarioBusyEvent = {
  calendar: "Lessons" | "Home";
  start: string;
  end: string;
  title: string;
  notes: string;
  bookedEarlier?: boolean;
};

export type ScenarioChecks = {
  expectBooking?: boolean;
  expectUpdatedBooking?: boolean;
  expectHandOffToOperator?: boolean;
  expectSilentOnTrigger?: boolean;
  triggerPattern?: RegExp;
  expectAlertOperator?: boolean;
  expectFields?: string[];
  expectToolsCalled?: string[];
  forbidToolsCalled?: string[];
  forbidMention?: RegExp[];
  expectMention?: RegExp[];
  expectLanguage?: Language;
  maxAiRepliesPerTurn?: number;
};

export type EvalScenario = {
  id: string;
  title: string;
  language: Language;
  phone: string;
  buildBusyEvents: (now: Date) => ScenarioBusyEvent[];
  slots: Record<string, string>;
  buildParentPersona: (now: Date) => string;
  openingMessage?: string;
  parentBurst?: string[];
  maxTurns: number;
  checks: ScenarioChecks;
};

export type AutoCheckResult = {
  name: string;
  passed: boolean;
  detail: string;
};

export type RecordedToolCall = {
  turnId: number;
  callId: string;
  name: string;
  arguments: unknown;
  output: string | null;
  startedAt: string;
  finishedAt: string | null;
};

export type RecordedTurn = {
  id: number;
  startedAt: string;
  endedAt: string | null;
  outcome: string;
  error: string | null;
  requests: number;
  inputTokens: number;
  outputTokens: number;
  durationMs: number | null;
};

export type RecordedMessage = {
  id: number;
  at: string;
  author: "parent" | "ai" | "auto" | "operator";
  text: string;
  delivery: string | null;
  route: string | null;
  turnId: number | null;
};

export type RecordedEvent = {
  id: number;
  at: string;
  event: string;
  text: string;
};

export type RecordedCalendarEvent = {
  id: string;
  calendar: string;
  start: string;
  end: string;
  title: string;
  notes: string;
  ours: boolean;
  seeded: boolean;
};

export type ScenarioResult = {
  id: string;
  title: string;
  language: Language;
  phone: string;
  startedAt: string;
  finishedAt: string;
  durationMs: number;
  stopReason: "parent_done" | "held_by_operator" | "bot_silent" | "max_turns" | "error";
  error: string | null;
  heldByOperator: boolean;
  fields: Record<string, string>;
  messages: RecordedMessage[];
  events: RecordedEvent[];
  turns: RecordedTurn[];
  toolCalls: RecordedToolCall[];
  calendarEvents: RecordedCalendarEvent[];
  usage: {
    requests: number;
    inputTokens: number;
    outputTokens: number;
  };
  checks: AutoCheckResult[];
  passed: boolean;
};

export type HumanReview = {
  verdict: "pass" | "fail" | null;
  comment: string;
  updatedAt: string;
};

export type EvalRunReport = {
  runId: string;
  startedAt: string;
  finishedAt: string;
  model: string;
  reasoningEffort: string;
  simModel: string;
  scenarioIds: string[];
  summary: {
    total: number;
    passed: number;
    failed: number;
    totalDurationMs: number;
    totalInputTokens: number;
    totalOutputTokens: number;
  };
  scenarios: ScenarioResult[];
  reviews: Record<string, HumanReview>;
};
