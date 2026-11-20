#!/usr/bin/env bun
import { existsSync, readFileSync, writeFileSync } from "node:fs";

type Access = "not_determined" | "denied" | "restricted" | "full_access" | "write_only";

type StoredEvent = {
  id: string;
  calendar: string;
  start: string;
  end: string;
  allDay: boolean;
  title: string;
  notes: string;
};

type State = { access: Access; calendars: string[]; events: StoredEvent[]; nextId: number; delayMs: number };

const LESSON_CALENDAR = "Demo Studio";

export class FakeCalendar {
  readonly file: string;

  constructor(file: string) {
    this.file = file;
    if (!existsSync(file)) this.write({ access: "full_access", calendars: [LESSON_CALENDAR, "Home"], events: [], nextId: 1, delayMs: 0 });
  }

  read(): State {
    return JSON.parse(readFileSync(this.file, "utf8")) as State;
  }

  write(state: State): void {
    writeFileSync(this.file, JSON.stringify(state, null, 1));
  }

  setAccess(access: Access): void {
    this.write({ ...this.read(), access });
  }

  setCalendars(calendars: string[]): void {
    this.write({ ...this.read(), calendars });
  }

  setDelay(delayMs: number): void {
    this.write({ ...this.read(), delayMs });
  }

  addBusy(calendar: string, start: string, end: string, title: string): string {
    const state = this.read();
    const id = `EV-${state.nextId}`;
    this.write({
      ...state,
      nextId: state.nextId + 1,
      events: [...state.events, { id, calendar, start, end, allDay: false, title, notes: "" }],
    });
    return id;
  }

  events(): StoredEvent[] {
    return this.read().events;
  }
}

class Failure extends Error {
  readonly exitCode: number;
  constructor(code: string, exitCode = 1) {
    super(code);
    this.exitCode = exitCode;
  }
}

function shape(event: StoredEvent) {
  const ours = event.calendar === LESSON_CALENDAR;
  return {
    id: event.id,
    externalId: `X-${event.id}`,
    calendar: event.calendar,
    start: event.start,
    end: event.end,
    allDay: event.allDay,
    availability: "busy",
    recurring: false,
    occurrenceStart: event.start,
    ...(ours ? { title: event.title, notes: event.notes } : {}),
  };
}

function isoField(body: Record<string, unknown>, key: string): string {
  const value = body[key];
  if (typeof value !== "string" || Number.isNaN(Date.parse(value))) throw new Failure(`bad_input:${key}`);
  return new Date(value).toISOString().replace(/\.\d{3}Z$/, "Z");
}

function answer(calendar: FakeCalendar, body: Record<string, unknown>): Record<string, unknown> {
  const state = calendar.read();
  const allowed = () => {
    if (state.access === "not_determined") throw new Failure("access_not_determined");
    if (state.access !== "full_access") throw new Failure("access_denied");
  };
  const lessonCalendar = () => {
    const count = state.calendars.filter((name) => name === LESSON_CALENDAR).length;
    if (count === 0) throw new Failure("calendar_missing");
    if (count > 1) throw new Failure("calendar_ambiguous");
  };
  const ours = (id: unknown) => {
    const event = state.events.find((e) => e.id === id);
    if (event === undefined) throw new Failure("not_found");
    if (event.calendar !== LESSON_CALENDAR) throw new Failure("not_ours");
    return event;
  };
  switch (body.op) {
    case "status":
      return { access: state.access };
    case "authorize":
      calendar.write({ ...state, access: "full_access" });
      return { granted: true, access: "full_access" };
    case "calendars":
      allowed();
      return { calendars: state.calendars.map((name) => ({ name, source: "iCloud", sourceType: "calDAV", writable: true })) };
    case "list": {
      allowed();
      const from = isoField(body, "from");
      const to = isoField(body, "to");
      return { events: state.events.filter((e) => e.end > from && e.start < to).map(shape) };
    }
    case "create": {
      allowed();
      lessonCalendar();
      if (typeof body.title !== "string") throw new Failure("bad_input:title");
      const event: StoredEvent = {
        id: `EV-${state.nextId}`,
        calendar: LESSON_CALENDAR,
        start: isoField(body, "start"),
        end: isoField(body, "end"),
        allDay: false,
        title: body.title,
        notes: typeof body.notes === "string" ? body.notes : "",
      };
      calendar.write({ ...state, nextId: state.nextId + 1, events: [...state.events, event] });
      return { event: shape(event) };
    }
    case "update": {
      allowed();
      const event = ours(body.id);
      const changed: StoredEvent = {
        ...event,
        ...(typeof body.title === "string" ? { title: body.title } : {}),
        ...(body.start === undefined ? {} : { start: isoField(body, "start") }),
        ...(body.end === undefined ? {} : { end: isoField(body, "end") }),
        ...(typeof body.notes === "string" ? { notes: body.notes } : {}),
      };
      calendar.write({ ...state, events: state.events.map((e) => (e.id === event.id ? changed : e)) });
      return { event: shape(changed) };
    }
    case "delete": {
      allowed();
      const event = ours(body.id);
      calendar.write({ ...state, events: state.events.filter((e) => e.id !== event.id) });
      return { deleted: event.id };
    }
    default:
      throw new Failure("bad_input:op", 2);
  }
}

if (import.meta.main) {
  const file = process.env.FAKE_CALENDAR_DB;
  if (!file) {
    process.stderr.write("usage: FAKE_CALENDAR_DB=<file> fake-calendar.ts < request.json\n");
    process.exit(2);
  }
  const calendar = new FakeCalendar(file);
  const input = await new Response(Bun.stdin.stream()).text();
  await Bun.sleep(calendar.read().delayMs);
  try {
    let body: Record<string, unknown>;
    try {
      body = JSON.parse(input) as Record<string, unknown>;
    } catch {
      throw new Failure("bad_input:json", 2);
    }
    process.stdout.write(`${JSON.stringify({ ok: true, ...answer(calendar, body) })}\n`);
  } catch (error) {
    const failure = error instanceof Failure ? error : new Failure("eventkit");
    process.stdout.write(`${JSON.stringify({ ok: false, error: failure.message })}\n`);
    process.exitCode = failure.exitCode;
  }
}
