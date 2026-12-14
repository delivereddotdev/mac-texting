import { z } from "zod";
import { config } from "../config.ts";
import { code, log } from "../log.ts";

export type CalendarHealth = "ok" | "needs_permission" | "calendar_missing" | "down";

export const LESSON_CALENDAR = { name: "Lessons", source: "iCloud" } as const;

const CALL_TIMEOUT_MS = 20_000;
const AUTHORIZE_TIMEOUT_MS = 300_000;
const PROBE_EVERY_MS = 300_000;

const CalendarEvent = z.object({
  id: z.string(),
  externalId: z.string().nullable().catch(null),
  calendar: z.string(),
  start: z.string(),
  end: z.string(),
  allDay: z.boolean(),
  availability: z.string(),
  recurring: z.boolean(),
  ours: z.boolean(),
  title: z.string().optional(),
  notes: z.string().optional(),
});
export type CalendarEvent = z.infer<typeof CalendarEvent>;

const Failure = z.object({ ok: z.literal(false), error: z.string() });
export type CalendarFailure = z.infer<typeof Failure>;

const Access = z.object({ ok: z.literal(true), access: z.string() });
const Authorized = z.object({ ok: z.literal(true), granted: z.boolean(), access: z.string() });
const Calendars = z.object({
  ok: z.literal(true),
  calendars: z.array(z.object({ name: z.string(), source: z.string() })),
});
const Events = z.object({ ok: z.literal(true), events: z.array(CalendarEvent) });
const OneEvent = z.object({ ok: z.literal(true), event: CalendarEvent });
const Deleted = z.object({ ok: z.literal(true), deleted: z.string() });

let health: CalendarHealth = "down";
let probeTimer: Timer | undefined;

export function startCalendar(): void {
  health = "down";
  void probeCalendar();
  probeTimer = setInterval(() => void probeCalendar(), PROBE_EVERY_MS);
}

export function stopCalendar(): void {
  clearInterval(probeTimer);
}

export function calendarHealth(): CalendarHealth {
  return health;
}

export async function probeCalendar(): Promise<CalendarHealth> {
  const status = await ask({ op: "status" }, Access);
  if (!status.ok) return noteFailure(status);
  if (status.access !== "full_access") return (health = "needs_permission");
  const calendars = await ask({ op: "calendars" }, Calendars);
  if (!calendars.ok) return noteFailure(calendars);
  const lessonCalendars = calendars.calendars.filter(
    (calendar) =>
      calendar.name === LESSON_CALENDAR.name && calendar.source === LESSON_CALENDAR.source,
  );
  return (health = lessonCalendars.length === 1 ? "ok" : "calendar_missing");
}

export function authorizeCalendar() {
  return ask({ op: "authorize" }, Authorized, AUTHORIZE_TIMEOUT_MS);
}

export async function listCalendarEvents(from: string, to: string) {
  return noted(await ask({ op: "list", from, to }, Events));
}

export async function createCalendarEvent(event: {
  title: string;
  start: string;
  end: string;
  notes: string | null;
}) {
  return noted(await ask({ op: "create", ...withoutNulls(event) }, OneEvent));
}

export async function updateCalendarEvent(
  id: string,
  changes: { title: string | null; start: string | null; end: string | null; notes: string | null },
) {
  return noted(await ask({ op: "update", id, ...withoutNulls(changes) }, OneEvent));
}

export async function deleteCalendarEvent(id: string) {
  return noted(await ask({ op: "delete", id }, Deleted));
}

function withoutNulls(fields: Record<string, string | null>): Record<string, string> {
  return Object.fromEntries(
    Object.entries(fields).filter((entry): entry is [string, string] => entry[1] !== null),
  );
}

function noted<T>(reply: T | CalendarFailure): T | CalendarFailure {
  if (reply !== null && typeof reply === "object" && "ok" in reply && reply.ok === false) {
    noteFailure(reply as CalendarFailure);
  }
  return reply;
}

function noteFailure(failure: CalendarFailure): CalendarHealth {
  if (failure.error === "access_not_determined" || failure.error === "access_denied")
    health = "needs_permission";
  else if (failure.error === "calendar_missing" || failure.error === "calendar_ambiguous")
    health = "calendar_missing";
  else if (failure.error === "down") health = "down";
  return health;
}

async function ask<T extends { ok: true }>(
  request: Record<string, unknown>,
  schema: z.ZodType<T>,
  timeoutMs = CALL_TIMEOUT_MS,
): Promise<T | CalendarFailure> {
  let helper;
  try {
    helper = Bun.spawn([config().calendarBin], {
      stdin: "pipe",
      stdout: "pipe",
      stderr: "ignore",
      env: process.env,
    });
  } catch {
    log("calendar_helper_missing");
    return { ok: false, error: "down" };
  }
  const timer = setTimeout(() => helper.kill("SIGKILL"), timeoutMs);
  try {
    helper.stdin.write(`${JSON.stringify(request)}\n`);
    helper.stdin.end();
    const [output] = await Promise.all([new Response(helper.stdout).text(), helper.exited]);
    const line = output.split("\n").find((l) => l.trim().length > 0) ?? "";
    const reply = JSON.parse(line) as unknown;
    const failure = Failure.safeParse(reply);
    if (failure.success) return failure.data;
    const parsed = schema.safeParse(reply);
    if (parsed.success) return parsed.data;
    log("calendar_reply_unreadable", { op: code(String(request.op)) });
    return { ok: false, error: "unreadable_reply" };
  } catch {
    log("calendar_helper_failed", { op: code(String(request.op)) });
    return { ok: false, error: "down" };
  } finally {
    clearTimeout(timer);
  }
}
