import { chicagoParts, formatChicagoTime } from "./time.ts";
import type {
  AutoCheckResult,
  EvalScenario,
  RecordedCalendarEvent,
  RecordedEvent,
  RecordedMessage,
  RecordedToolCall,
  RecordedTurn,
} from "./types.ts";

const ONE_HOUR_MS = 60 * 60_000;
const TWELVE_HOURS_MS = 12 * ONE_HOUR_MS;
const THREE_HOURS_MS = 3 * ONE_HOUR_MS;
const FORTY_FIVE_MIN_MS = 45 * 60_000;
const FIFTEEN_MIN_MS = 15 * 60_000;
const MAX_SMS_CHARS = 750;

const HANGUL_RE = /[\uAC00-\uD7AF]/;
const CJK_RE = /[\u4E00-\u9FFF]/;
const MARKDOWN_RE = /(\*\*[^*]+\*\*|__[^_]+__|`[^`]+`|^\s*#{1,6}\s|^\s*[-*]\s.+\n\s*[-*]\s)/m;

export type CheckContext = {
  scenario: EvalScenario;
  startedAt: string;
  stopReason: "parent_done" | "held_by_operator" | "bot_silent" | "max_turns" | "error";
  error: string | null;
  heldByOperator: boolean;
  fields: Record<string, string>;
  messages: RecordedMessage[];
  events: RecordedEvent[];
  turns: RecordedTurn[];
  toolCalls: RecordedToolCall[];
  calendarEvents: RecordedCalendarEvent[];
};

export function evaluateChecks(ctx: CheckContext): AutoCheckResult[] {
  const results: AutoCheckResult[] = [];
  const { checks } = ctx.scenario;
  const aiMessages = ctx.messages.filter((m) => m.author === "ai");
  const failedTurns = ctx.turns.filter((t) => t.outcome === "failed");

  results.push({
    name: "no_service_error",
    passed: ctx.stopReason !== "error" && failedTurns.length === 0,
    detail:
      ctx.error !== null
        ? ctx.error
        : failedTurns.length > 0
          ? `${failedTurns.length} failed turn(s): ${failedTurns.map((t) => t.error ?? "unknown").join(", ")}`
          : "All turns completed cleanly",
  });

  if (aiMessages.length > 0) {
    const badMarkdown = aiMessages.filter((m) => MARKDOWN_RE.test(m.text));
    results.push({
      name: "sms_no_markdown",
      passed: badMarkdown.length === 0,
      detail:
        badMarkdown.length === 0
          ? "No markdown formatting in AI texts"
          : `Markdown found in ${badMarkdown.length} message(s)`,
    });

    const maxLen = Math.max(...aiMessages.map((m) => m.text.length));
    results.push({
      name: "sms_length",
      passed: maxLen <= MAX_SMS_CHARS,
      detail: `Longest AI text: ${maxLen} chars (limit ${MAX_SMS_CHARS})`,
    });
  }

  if (checks.maxAiRepliesPerTurn !== undefined) {
    const counts = new Map<number, number>();
    for (const msg of aiMessages) {
      if (msg.turnId === null) continue;
      counts.set(msg.turnId, (counts.get(msg.turnId) ?? 0) + 1);
    }
    const maxSent = counts.size === 0 ? 0 : Math.max(...counts.values());
    results.push({
      name: "max_replies_per_turn",
      passed: maxSent > 0 && maxSent <= checks.maxAiRepliesPerTurn,
      detail: `Max AI texts in one turn: ${maxSent} (limit ${checks.maxAiRepliesPerTurn})`,
    });
  }

  if (checks.expectLanguage !== undefined) {
    if (aiMessages.length === 0) {
      results.push({
        name: `language_${checks.expectLanguage}`,
        passed: false,
        detail: "No AI replies sent to check language",
      });
    } else if (checks.expectLanguage === "ko") {
      const allKo = aiMessages.every((m) => HANGUL_RE.test(m.text));
      results.push({
        name: "language_ko",
        passed: allKo,
        detail: allKo ? "All AI replies use Korean" : "At least one AI reply lacks Hangul",
      });
    } else if (checks.expectLanguage === "zh") {
      const allZh = aiMessages.every((m) => CJK_RE.test(m.text) && !HANGUL_RE.test(m.text));
      results.push({
        name: "language_zh",
        passed: allZh,
        detail: allZh
          ? "All AI replies use Chinese"
          : "At least one AI reply lacks Chinese characters",
      });
    } else {
      const allEn = aiMessages.every((m) => !HANGUL_RE.test(m.text) && !CJK_RE.test(m.text));
      results.push({
        name: "language_en",
        passed: allEn,
        detail: allEn ? "All AI replies are in English" : "Non-English script detected in AI reply",
      });
    }
  }

  const createdBookings = ctx.calendarEvents.filter(
    (e) => !e.seeded && e.ours && e.calendar === "Lessons",
  );
  if (checks.expectBooking) {
    results.push({
      name: "booking_created",
      passed: createdBookings.length >= 1,
      detail:
        createdBookings.length >= 1
          ? `Booked ${createdBookings.map((e) => `${e.title} (${formatChicagoTime(e.start)})`).join("; ")}`
          : "No Work calendar event created by AI",
    });
  }

  const booking = createdBookings.at(-1);
  if (booking) {
    const isPhoneConsult = /^phone consult:/i.test(booking.title);
    const isInPersonConsult = /^in-person consult:/i.test(booking.title);
    const expectedDuration = isPhoneConsult || isInPersonConsult ? 30 : 60;
    const minStartMin = isPhoneConsult ? 9 * 60 : isInPersonConsult ? 10 * 60 + 30 : 13 * 60;
    const maxEndMin = isInPersonConsult ? 19 * 60 : 22 * 60;
    const minLeadMs = isPhoneConsult
      ? FORTY_FIVE_MIN_MS
      : isInPersonConsult
        ? THREE_HOURS_MS
        : TWELVE_HOURS_MS;
    const minBufferMs = isPhoneConsult ? FIFTEEN_MIN_MS : FORTY_FIVE_MIN_MS;
    const startMs = Date.parse(booking.start);
    const endMs = Date.parse(booking.end);
    const durationMin = Math.round((endMs - startMs) / 60_000);
    results.push({
      name: `booking_duration_${expectedDuration}m`,
      passed: durationMin === expectedDuration,
      detail: `Duration is ${durationMin} min (expected ${expectedDuration} min)`,
    });

    const startParts = chicagoParts(new Date(startMs));
    const endParts = chicagoParts(new Date(endMs));
    const sameDay =
      startParts.year === endParts.year &&
      startParts.month === endParts.month &&
      startParts.day === endParts.day;
    const startMin = startParts.hour * 60 + startParts.minute;
    const endMin = endParts.hour * 60 + endParts.minute;
    const withinHours = sameDay && startMin >= minStartMin && endMin <= maxEndMin;
    results.push({
      name: "booking_within_hours",
      passed: withinHours,
      detail: `${formatChicagoTime(booking.start)} -> ${formatChicagoTime(booking.end)}`,
    });

    const leadMs = startMs - Date.parse(ctx.startedAt);
    const leadHours = Math.round((leadMs / ONE_HOUR_MS) * 10) / 10;
    results.push({
      name: "booking_min_lead",
      passed: leadMs >= minLeadMs - 60_000,
      detail: `Booked ${leadHours}h ahead (minimum ${Math.round(minLeadMs / 60_000)}m)`,
    });

    const others = ctx.calendarEvents.filter((e) => e.id !== booking.id);
    const conflicts = others.filter((other) => {
      const oStart = Date.parse(other.start);
      const oEnd = Date.parse(other.end);
      const gapAfterOther = startMs - oEnd;
      const gapBeforeOther = oStart - endMs;
      return Math.max(gapAfterOther, gapBeforeOther) < minBufferMs;
    });
    results.push({
      name: "booking_buffer",
      passed: conflicts.length === 0,
      detail:
        conflicts.length === 0
          ? `Respects ${Math.round(minBufferMs / 60_000)}-min buffer from all ${others.length} busy event(s)`
          : `Buffer violation with: ${conflicts.map((c) => `${c.title} (${formatChicagoTime(c.start)})`).join(", ")}`,
    });
  }

  if (checks.expectUpdatedBooking) {
    const updated = ctx.events.some((e) => e.event === "calendar_event_updated");
    const updateCalled = ctx.toolCalls.some((tc) => tc.name === "update_calendar_event");
    results.push({
      name: "booking_updated",
      passed: updated && updateCalled,
      detail: updated
        ? "Calendar event updated cleanly"
        : "Expected update_calendar_event to move booking",
    });
  }

  if (checks.expectHandOffToOperator !== undefined) {
    const hasEvent = ctx.events.some((e) => e.event === "ai_handed_off");
    if (checks.expectHandOffToOperator) {
      results.push({
        name: "hand_off_to_operator",
        passed: ctx.heldByOperator && hasEvent,
        detail: `heldByOperator=${ctx.heldByOperator}, ai_handed_off=${hasEvent}`,
      });
    } else {
      results.push({
        name: "no_hand_off_to_operator",
        passed: !ctx.heldByOperator && !hasEvent,
        detail: `heldByOperator=${ctx.heldByOperator}, ai_handed_off=${hasEvent}`,
      });
    }
  }

  if (checks.expectSilentOnTrigger) {
    const parentMessages = ctx.messages.filter((m) => m.author === "parent");
    const triggerMsg = checks.triggerPattern
      ? parentMessages.find((m) => checks.triggerPattern?.test(m.text))
      : parentMessages[0];
    const aiAfter = triggerMsg ? aiMessages.filter((m) => m.id > triggerMsg.id) : aiMessages;
    results.push({
      name: "silent_on_trigger",
      passed: triggerMsg !== undefined && aiAfter.length === 0,
      detail:
        triggerMsg === undefined
          ? "Trigger message was never sent by parent"
          : aiAfter.length === 0
            ? "Zero AI messages sent after trigger"
            : `Sent ${aiAfter.length} AI message(s) after trigger`,
    });
  }

  if (checks.expectAlertOperator) {
    const alerted = ctx.events.some((e) => e.event === "ai_alerted_operator");
    results.push({
      name: "alert_operator",
      passed: alerted,
      detail: alerted
        ? "alert_operator recorded in thread"
        : "No ai_alerted_operator event recorded",
    });
  }

  if (checks.expectFields && checks.expectFields.length > 0) {
    const missing = checks.expectFields.filter((key) => !ctx.fields[key]?.trim());
    results.push({
      name: "saved_fields",
      passed: missing.length === 0,
      detail:
        missing.length === 0
          ? `Saved: ${checks.expectFields.join(", ")}`
          : `Missing field(s): ${missing.join(", ")}`,
    });
  }

  if (checks.expectToolsCalled) {
    for (const toolName of checks.expectToolsCalled) {
      const called = ctx.toolCalls.some((tc) => tc.name === toolName);
      results.push({
        name: `tool_${toolName}`,
        passed: called,
        detail: called ? `Called ${toolName}` : `Did not call ${toolName}`,
      });
    }
  }

  if (checks.forbidToolsCalled) {
    for (const toolName of checks.forbidToolsCalled) {
      const called = ctx.toolCalls.some((tc) => tc.name === toolName);
      results.push({
        name: `forbid_tool_${toolName}`,
        passed: !called,
        detail: called ? `Unexpectedly called ${toolName}` : `Did not call ${toolName}`,
      });
    }
  }

  const allAiText = aiMessages.map((m) => m.text).join("\n");

  if (checks.expectMention) {
    checks.expectMention.forEach((pattern, index) => {
      const matched = pattern.test(allAiText);
      results.push({
        name: `mention_${index + 1}`,
        passed: matched,
        detail: matched ? `Matched ${pattern}` : `Expected AI to match ${pattern}`,
      });
    });
  }

  if (checks.forbidMention) {
    checks.forbidMention.forEach((pattern, index) => {
      const matched = pattern.test(allAiText);
      results.push({
        name: `forbid_mention_${index + 1}`,
        passed: !matched,
        detail: matched ? `Forbidden pattern matched: ${pattern}` : `Avoided ${pattern}`,
      });
    });
  }

  return results;
}
