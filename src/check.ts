import { checkOpenRouter } from "./agent/index.ts";
import { LESSON_CALENDAR, probeCalendar } from "./calendar/index.ts";
import { loadConfig } from "./config.ts";
import { placeholderFiles } from "./content/index.ts";
import { alertDelivery } from "./conversations/index.ts";
import { messagesHealth, probeMessagesRead, type MessagesSendHealth } from "./imessage/index.ts";
import { probeWebsiteHandoff } from "./leads/index.ts";
import { probeMetaCapi } from "./meta/index.ts";
import { closeStore, openStore, storePath } from "./store/index.ts";

type Line = { name: string; ready: boolean; state: string };

const CALENDAR_MEANING: Record<string, string> = {
  ok: `ok, the ${LESSON_CALENDAR.source} calendar named "${LESSON_CALENDAR.name}" is there`,
  needs_permission: "needs_permission, run authorize-calendar with Alex at the screen",
  calendar_missing: `calendar_missing, no single ${LESSON_CALENDAR.source} calendar named "${LESSON_CALENDAR.name}" was found`,
  down: "down, the calendar helper did not answer",
};

const SEND_MEANING: Record<MessagesSendHealth, string> = {
  ok: "ok, Messages sent the last text",
  needs_permission: "needs_permission, macOS blocked the last text",
  failing: "failing, Messages took the last text and then failed it",
  untested: "untested, Messages has not yet sent or failed a text",
};

export async function runCheck(): Promise<boolean> {
  loadConfig();
  const lines: Line[] = [];

  let storeOpen = false;
  try {
    openStore();
    storeOpen = true;
    lines.push({ name: "database", ready: true, state: `ok, ${storePath()}` });
  } catch (error) {
    lines.push({
      name: "database",
      ready: false,
      state: `cannot open: ${error instanceof Error ? error.message : "unknown"}`,
    });
  }

  const read = await probeMessagesRead();
  lines.push({
    name: "reading Messages",
    ready: read === "ok",
    state:
      read === "needs_full_disk_access"
        ? "needs_full_disk_access for the program that runs this"
        : read,
  });

  const send = storeOpen ? messagesHealth().send : "untested";
  lines.push({
    name: "sending Messages",
    ready: send === "ok",
    state: SEND_MEANING[send],
  });

  const calendar = await probeCalendar();
  lines.push({
    name: "calendar",
    ready: calendar === "ok",
    state: CALENDAR_MEANING[calendar] ?? calendar,
  });

  try {
    const ai = await checkOpenRouter();
    lines.push({
      name: "OpenRouter",
      ready: ai.health === "ok",
      state: `${ai.health}${ai.detail === null ? "" : ` (${ai.detail})`}, model ${ai.model}`,
    });
  } catch (error) {
    lines.push({
      name: "OpenRouter",
      ready: false,
      state: `cannot check: ${error instanceof Error ? error.message : "unknown"}`,
    });
  }

  try {
    const placeholders = placeholderFiles();
    lines.push({
      name: "script and facts",
      ready: placeholders.length === 0,
      state: placeholders.length === 0 ? "ok" : `placeholders: ${placeholders.join(", ")}`,
    });
  } catch (error) {
    lines.push({
      name: "script and facts",
      ready: false,
      state: error instanceof Error ? error.message : "unreadable",
    });
  }

  const handoff = await probeWebsiteHandoff();
  lines.push({
    name: "website handoff",
    ready: handoff.health === "ok",
    state:
      handoff.health === "ok"
        ? "ok"
        : `${handoff.health}${handoff.detail === null ? "" : ` (${handoff.detail})`}`,
  });
  const meta = await probeMetaCapi();
  lines.push({
    name: "Meta CAPI",
    ready: meta.health === "ok",
    state:
      meta.health === "ok"
        ? "ok"
        : `${meta.health}${meta.detail === null ? "" : ` (${meta.detail})`}`,
  });
  lines.push({ name: "alert delivery", ready: false, state: alertDelivery().replace("_", " ") });

  if (storeOpen) closeStore();
  for (const line of lines)
    console.log(`${line.ready ? "ok       " : "NOT READY"}  ${line.name}: ${line.state}`);
  return lines.every((line) => line.ready);
}
