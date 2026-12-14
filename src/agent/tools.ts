import { tool, type Tool } from "@openai/agents";
import { z } from "zod";
import {
  createCalendarEvent,
  deleteCalendarEvent,
  LESSON_CALENDAR,
  listCalendarEvents,
  updateCalendarEvent,
  type CalendarEvent,
} from "../calendar/index.ts";
import {
  beginAiText,
  calendarEventIsFromThread,
  CONTACT_FIELDS,
  handOffToOperator,
  MAX_TEXTS_PER_TURN,
  recordAlert,
  recordCalendarEventChanged,
  recordCalendarEventCreated,
  scheduleFollowUp,
  updateContactFields,
  type ContactId,
  type Delivery,
} from "../conversations/index.ts";
import { send } from "../imessage/index.ts";
import { readOpenSlots } from "../leads/index.ts";
import { code, log } from "../log.ts";
import { sendScheduleForContact } from "../meta/index.ts";
import { localIsoWithOffset, readableLocalTime } from "./time.ts";
import { appendConversationItems, toolCallFinished, toolCallStarted } from "./turns.ts";

type Turn = { contactId: ContactId; turnId: number; isFollowUp: boolean };

type CallDetails = { toolCall?: { callId?: string } };

const OUTCOME_TEXT: Record<Delivery, string> = {
  sent: "Sent.",
  sending: "In doubt: the text may have reached the parent. Do not send it again.",
  in_doubt: "In doubt: the text may have reached the parent. Do not send it again.",
  not_sent: "Not sent: Messages could not send it.",
};

const REFUSAL_TEXT = {
  operator_holds: "Not sent: Alex has taken over this thread. Do nothing more and answer DONE.",
  not_auto: "Not sent: AI replies are turned off for this thread. Do nothing more and answer DONE.",
  turn_limit: `Not sent: a turn may send at most ${MAX_TEXTS_PER_TURN} texts.`,
} as const;

function recorded<Args>(
  turn: Turn,
  name: string,
  work: (args: Args, callId: string) => Promise<string>,
) {
  return async (args: Args, _context?: unknown, details?: CallDetails): Promise<string> => {
    const callId = details?.toolCall?.callId ?? `local-${crypto.randomUUID()}`;
    toolCallStarted(turn.turnId, callId, name, args);
    let output: string;
    try {
      output = await work(args, callId);
    } catch {
      log("tool_failed", { contact: turn.contactId, turn: turn.turnId, tool: code(name) });
      output = "Failed: something went wrong on our side.";
    }
    toolCallFinished(callId, output);
    appendConversationItems(turn.contactId, [
      {
        type: "function_call_result",
        name,
        callId,
        status: "completed",
        output: { type: "text", text: output },
      },
    ]);
    return output;
  };
}

const optional = (description: string) => z.string().nullable().describe(description);

export function turnTools(turn: Turn): Tool[] {
  const contactFieldParameters = z.object(
    Object.fromEntries(
      CONTACT_FIELDS.map(({ key, label }) => [
        key,
        optional(`${label}, or null to leave it as it is.`),
      ]),
    ),
  );

  return [
    tool({
      name: "send_message",
      description: "Text the parent.",
      parameters: z.object({
        text: z.string().min(1).describe("The text to send, exactly as the parent will read it."),
      }),
      execute: recorded(turn, "send_message", async ({ text }: { text: string }, callId) => {
        const result = await send(() => {
          const permission = beginAiText(turn.contactId, turn.turnId, callId, text);
          if (permission.kind === "go") return { ticket: permission.ticket };
          return {
            declined:
              permission.kind === "refused"
                ? REFUSAL_TEXT[permission.reason]
                : OUTCOME_TEXT[permission.delivery],
          };
        });
        return "declined" in result ? result.declined : OUTCOME_TEXT[result.kind];
      }),
    }),
    tool({
      name: "read_calendar",
      description:
        "List Alex's calendar between two times. Events you booked show their title and notes. Every other event is only a busy time.",
      parameters: z.object({
        from: z.string().describe("Start, ISO 8601 with offset."),
        to: z.string().describe("End, ISO 8601 with offset."),
      }),
      execute: recorded(
        turn,
        "read_calendar",
        async ({ from, to }: { from: string; to: string }) => {
          const reply = await listCalendarEvents(from, to);
          if (!reply.ok) return `Failed: ${reply.error}`;
          return JSON.stringify({ events: reply.events.map(describeEvent) });
        },
      ),
    }),
    tool({
      name: "create_calendar_event",
      description: `Add an event to Alex's "${LESSON_CALENDAR.name}" calendar.`,
      parameters: z.object({
        title: z.string().min(1),
        start: z.string().describe("ISO 8601 with offset."),
        end: z.string().describe("ISO 8601 with offset."),
        notes: optional("Notes for Alex, or null."),
      }),
      execute: recorded(
        turn,
        "create_calendar_event",
        async (event: { title: string; start: string; end: string; notes: string | null }) => {
          const reply = await createCalendarEvent(event);
          if (!reply.ok) return `Failed: ${reply.error}`;
          recordCalendarEventCreated(
            turn.contactId,
            { id: reply.event.id, externalId: reply.event.externalId, start: reply.event.start },
            `AI added “${event.title}” to the calendar for ${readableLocalTime(reply.event.start)}.`,
          );
          await sendScheduleForContact(turn.contactId).catch(() => undefined);
          return JSON.stringify({ created: describeEvent(reply.event) });
        },
      ),
    }),
    tool({
      name: "update_calendar_event",
      description: "Change an event you created in this parent's thread.",
      parameters: z.object({
        id: z.string(),
        title: optional("New title, or null."),
        start: optional("New start, ISO 8601 with offset, or null."),
        end: optional("New end, ISO 8601 with offset, or null."),
        notes: optional("New notes, or null."),
      }),
      execute: recorded(
        turn,
        "update_calendar_event",
        async ({
          id,
          ...changes
        }: {
          id: string;
          title: string | null;
          start: string | null;
          end: string | null;
          notes: string | null;
        }) => {
          if (!calendarEventIsFromThread(turn.contactId, id))
            return "Refused: that event was not created in this thread.";
          const reply = await updateCalendarEvent(id, changes);
          if (!reply.ok) return `Failed: ${reply.error}`;
          recordCalendarEventChanged(
            turn.contactId,
            id,
            { kind: "updated", start: reply.event.start },
            `AI changed a calendar event, now ${readableLocalTime(reply.event.start)}.`,
          );
          return JSON.stringify({ updated: describeEvent(reply.event) });
        },
      ),
    }),
    tool({
      name: "delete_calendar_event",
      description: "Delete an event you created in this parent's thread.",
      parameters: z.object({ id: z.string() }),
      execute: recorded(turn, "delete_calendar_event", async ({ id }: { id: string }) => {
        if (!calendarEventIsFromThread(turn.contactId, id))
          return "Refused: that event was not created in this thread.";
        const reply = await deleteCalendarEvent(id);
        if (!reply.ok) return `Failed: ${reply.error}`;
        recordCalendarEventChanged(
          turn.contactId,
          id,
          { kind: "deleted" },
          "AI deleted a calendar event.",
        );
        return "Deleted.";
      }),
    }),
    tool({
      name: "check_open_slots",
      description: "Check remaining monthly student spots from live records.",
      parameters: z.object({ month: optional("Month as YYYY-MM, or null for all listed months.") }),
      execute: recorded(turn, "check_open_slots", async ({ month }: { month: string | null }) => {
        const result = await readOpenSlots(month);
        if (!result.ok) return "Unavailable: could not check open slots right now.";
        return JSON.stringify(result);
      }),
    }),
    tool({
      name: "update_contact",
      description: "Save what you learned about the family.",
      parameters: contactFieldParameters,
      execute: recorded(turn, "update_contact", async (changes: Record<string, string | null>) => {
        const changed = updateContactFields(turn.contactId, changes);
        return changed.length === 0 ? "Nothing changed." : `Saved: ${changed.join(", ")}.`;
      }),
    }),
    tool({
      name: "schedule_follow_up",
      description:
        "Schedule a one-time 2.5-minute follow-up if the parent stays quiet after you answer an info question without asking a question of your own.",
      parameters: z.object({
        reason: z
          .string()
          .min(1)
          .describe("Short English note on what to follow up on if the parent stays quiet."),
      }),
      execute: recorded(turn, "schedule_follow_up", async ({ reason }: { reason: string }) => {
        if (turn.isFollowUp)
          return "Refused: this turn is already a follow-up. Never chain follow-ups.";
        return scheduleFollowUp(turn.contactId, reason)
          ? "Scheduled a 2.5-minute follow-up if the parent stays quiet."
          : "Not scheduled: automated replies are not active for this thread.";
      }),
    }),
    tool({
      name: "alert_operator",
      description: "Leave a note for Alex in this thread when a person is needed.",
      parameters: z.object({
        reason: z.string().min(1).describe("What Alex needs to know or do, in English."),
      }),
      execute: recorded(turn, "alert_operator", async ({ reason }: { reason: string }) => {
        recordAlert(turn.contactId, reason);
        return "Recorded for Alex.";
      }),
    }),
    tool({
      name: "hand_off_to_operator",
      description: "Silently pause automated replies and hand this thread to Alex in manual mode.",
      parameters: z.object({
        reason: z.string().min(1).describe("Why you handed this thread to Alex, in English."),
      }),
      execute: recorded(turn, "hand_off_to_operator", async ({ reason }: { reason: string }) => {
        handOffToOperator(turn.contactId, reason);
        return "Handed off to Alex. This thread is now in manual mode. Do not send any message; answer DONE.";
      }),
    }),
  ];
}

function describeEvent(event: CalendarEvent) {
  return {
    ...(event.ours ? { id: event.id, title: event.title ?? "", notes: event.notes ?? "" } : {}),
    bookedByYou: event.ours,
    start: localIsoWithOffset(event.start),
    end: localIsoWithOffset(event.end),
    allDay: event.allDay,
    busy: event.availability !== "free",
  };
}
