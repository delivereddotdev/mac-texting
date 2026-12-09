import { Schema } from "effect";

export const LeadLanguage = Schema.Literals(["en", "ko", "zh"]);

export type LeadLanguage = typeof LeadLanguage.Type;

export const LeadUtmSchema = Schema.Struct({
  source: Schema.optional(Schema.String),
  medium: Schema.optional(Schema.String),
  campaign: Schema.optional(Schema.String),
  term: Schema.optional(Schema.String),
  content: Schema.optional(Schema.String),
});

export const LeadAttributionSchema = Schema.Struct({
  eventId: Schema.optional(Schema.String),
  fbp: Schema.optional(Schema.String),
  fbc: Schema.optional(Schema.String),
  fbclid: Schema.optional(Schema.String),
  utm: Schema.optional(LeadUtmSchema),
  landingUrl: Schema.optional(Schema.String),
  clientIp: Schema.optional(Schema.String),
  userAgent: Schema.optional(Schema.String),
});

export type LeadAttributionData = typeof LeadAttributionSchema.Type;

export const LeadRecord = Schema.Struct({
  language: LeadLanguage,
  requestedAt: Schema.NonEmptyString,
  name: Schema.optional(Schema.String),
  handedOffAt: Schema.optional(Schema.String),
  eventId: Schema.optional(Schema.String),
  fbp: Schema.optional(Schema.String),
  fbc: Schema.optional(Schema.String),
  fbclid: Schema.optional(Schema.String),
  utm: Schema.optional(LeadUtmSchema),
  landingUrl: Schema.optional(Schema.String),
  clientIp: Schema.optional(Schema.String),
  userAgent: Schema.optional(Schema.String),
});

export type LeadRecord = typeof LeadRecord.Type;

export const LeadRecordFromJson = Schema.fromJsonString(LeadRecord);

export function attributionFromRecord(record: LeadRecord): LeadAttributionData | undefined {
  const attribution: {
    eventId?: string;
    fbp?: string;
    fbc?: string;
    fbclid?: string;
    utm?: typeof LeadUtmSchema.Type;
    landingUrl?: string;
    clientIp?: string;
    userAgent?: string;
  } = {};
  if (record.eventId !== undefined) attribution.eventId = record.eventId;
  if (record.fbp !== undefined) attribution.fbp = record.fbp;
  if (record.fbc !== undefined) attribution.fbc = record.fbc;
  if (record.fbclid !== undefined) attribution.fbclid = record.fbclid;
  if (record.utm !== undefined) attribution.utm = record.utm;
  if (record.landingUrl !== undefined) attribution.landingUrl = record.landingUrl;
  if (record.clientIp !== undefined) attribution.clientIp = record.clientIp;
  if (record.userAgent !== undefined) attribution.userAgent = record.userAgent;
  return Object.keys(attribution).length === 0 ? undefined : attribution;
}

export class Lead extends Schema.Class<Lead>("mac-texting/leads/Lead")({
  phone: Schema.NonEmptyString,
  language: LeadLanguage,
  requestedAt: Schema.NonEmptyString,
  name: Schema.optional(Schema.String),
  attribution: Schema.optional(LeadAttributionSchema),
}) {}

export class QueueError extends Schema.TaggedError<QueueError>()("QueueError", {
  message: Schema.String,
  cause: Schema.optional(Schema.Defect()),
}) {}

export class HandoffError extends Schema.TaggedError<HandoffError>()("HandoffError", {
  reason: Schema.String,
  retryable: Schema.Boolean,
}) {}
