import type { AgentInputItem } from "@openai/agents";
import { createHash } from "node:crypto";
import { LESSON_CALENDAR } from "../calendar/index.ts";
import { nowIso } from "../clock.ts";
import { config } from "../config.ts";
import { facts, modelSettings, script, type ModelSettings } from "../content/index.ts";
import { CONTACT_FIELDS, MAX_TEXTS_PER_TURN, type MessageForAi } from "../conversations/index.ts";
import { howLongAgo, localIsoWithOffset, readableLocalTime } from "./time.ts";

const MECHANICS = `# How this works

You act only through tools. Text you write outside a tool is never sent to anyone.

- send_message texts the parent. A turn may send at most ${MAX_TEXTS_PER_TURN} texts.
- read_calendar shows Alex's calendar. Events you booked show their title and notes. Every other event is only a busy time.
- create_calendar_event adds an event to Alex's "${LESSON_CALENDAR.name}" calendar. update_calendar_event and delete_calendar_event work only on events you created in this parent's thread.
- check_open_slots checks remaining monthly student spots from live records. Pass YYYY-MM for one month or null for all listed months.
- update_contact saves what you learn about the family. Pass null for anything you did not learn.
- schedule_follow_up schedules a one-time 2.5-minute follow-up if the parent stays quiet after you answer an info question (only when your reply did not already ask a question). Never call it during a follow-up turn, after cancellations, after pauses to think or check with a spouse, after fit warnings, after price pushback, or once a consult or lesson is booked.
- alert_operator records a note for Alex in this thread when attention is needed.
- hand_off_to_operator silently pauses automated replies and hands this thread to Alex in manual mode. Use it when a parent asks for a person. If asked whether you are automated, answer honestly.

Times you pass to calendar tools are ISO 8601 with the offset, as in the current time in the server note.

Input comes in three kinds:

- A user message is a text the parent sent.
- A system message that starts with "SERVER NOTE" comes from our system. The parent never saw it. Never quote it to the parent.
- A system message that starts with "OPERATOR TEXTED" is a text Alex typed to the parent himself. The parent saw it. Do not repeat it or contradict it.

A tool result that starts with "Not sent" means the parent did not get that text. "In doubt" means the text may have reached the parent, so never send it again.

When you have done everything this turn needs, end the turn by answering with the single word DONE.`;

export function turnInstructions(): {
  instructions: string;
  settings: ModelSettings;
  contentHash: string;
} {
  const settings = modelSettings();
  const instructions = [
    script().text,
    MECHANICS,
    "# Facts",
    ...facts().map((file) => file.text),
  ].join("\n\n");
  const contentHash = createHash("sha256")
    .update(instructions)
    .update(JSON.stringify(settings))
    .digest("hex")
    .slice(0, 16);
  return { instructions, settings, contentHash };
}

export function turnTag(turnId: number): string {
  return `(turn ${turnId})`;
}

export function turnInput(turn: {
  turnId: number;
  messages: MessageForAi[];
  fields: Record<string, string>;
  previousMessageAt: string | null;
  handedBack: boolean;
  interrupted: boolean;
  followUpReason: string | null;
}): AgentInputItem[] {
  const at = nowIso();
  const opening = [
    `SERVER NOTE ${turnTag(turn.turnId)}: Now is ${readableLocalTime(at)} in ${config().timezone} (${localIsoWithOffset(at)}).`,
    turn.previousMessageAt === null
      ? null
      : `The message before the new ones was ${howLongAgo(turn.previousMessageAt, at)} ago.`,
    turn.handedBack ? "Alex handed this thread back to you." : null,
    turn.interrupted
      ? "Your previous turn was cut off before it finished. The tool results above show what happened."
      : null,
    turn.followUpReason === null
      ? null
      : `2.5 minutes passed with no new reply (follow-up note: ${turn.followUpReason}). Follow up once briefly now, and do not schedule another follow-up.`,
    `Contact fields: ${CONTACT_FIELDS.map(({ key, label }) => `${label}: ${turn.fields[key] ?? "not known"}`).join("; ")}.`,
  ]
    .filter((line) => line !== null)
    .join(" ");
  return [{ role: "system", content: opening }, ...turn.messages.map(asItem)];
}

function asItem(message: MessageForAi): AgentInputItem {
  const when = readableLocalTime(message.at);
  switch (message.author) {
    case "parent":
      return {
        role: "user",
        content: message.hasAttachments
          ? `${message.text}\n[The parent also sent an attachment you cannot see.]`.trim()
          : message.text,
      };
    case "operator":
      return { role: "system", content: `OPERATOR TEXTED (${when}): ${message.text}` };
    case "auto": {
      const label = message.sendKey?.startsWith("nudge:")
        ? "next-day follow-up"
        : "fixed first message";
      return {
        role: "system",
        content:
          message.delivery === "not_sent"
            ? `SERVER NOTE: The ${label} could not be sent (${when}). It said: ${message.text}`
            : `SERVER NOTE: We texted the ${label} (${when}): ${message.text}`,
      };
    }
  }
}
