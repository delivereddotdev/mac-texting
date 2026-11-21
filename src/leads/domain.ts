import { Schema } from "effect";

export const LeadLanguage = Schema.Literals(["en", "ko", "zh"]);

export type LeadLanguage = typeof LeadLanguage.Type;

export const LeadRecord = Schema.Struct({
  language: LeadLanguage,
  requestedAt: Schema.NonEmptyString,
  handedOffAt: Schema.optional(Schema.String),
});

export type LeadRecord = typeof LeadRecord.Type;

export const LeadRecordFromJson = Schema.fromJsonString(LeadRecord);

export class Lead extends Schema.Class<Lead>("mac-texting/leads/Lead")({
  phone: Schema.NonEmptyString,
  language: LeadLanguage,
  requestedAt: Schema.NonEmptyString,
}) {}

export class QueueError extends Schema.TaggedError<QueueError>()("QueueError", {
  message: Schema.String,
  cause: Schema.optional(Schema.Defect()),
}) {}

export class HandoffError extends Schema.TaggedError<HandoffError>()("HandoffError", {
  reason: Schema.String,
  retryable: Schema.Boolean,
}) {}
