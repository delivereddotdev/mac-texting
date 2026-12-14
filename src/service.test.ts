import { afterEach, describe, expect, setDefaultTimeout, test } from "bun:test";
import { createHash } from "node:crypto";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { LESSON_CALENDAR } from "../dev/fake-calendar.ts";
import {
  eventsOf,
  messagesOf,
  REPO_ROOT,
  startTestService,
  type TestService,
} from "../dev/testkit.ts";
import { until } from "../dev/until.ts";
import { nextDayNudgeIso } from "./clock.ts";
import { nudgeFor, renderGreetingParts } from "./content/index.ts";
import { db } from "./store/index.ts";

setDefaultTimeout(20_000);

const PARENT = "+14695550134";
const STRANGER = "+19725550111";

function greeting(language: string, name?: string): string[] {
  const raw = readFileSync(join(REPO_ROOT, `knowledge/greetings/${language}.md`), "utf8");
  const [first = "", ...rest] = raw.split("\n");
  const text = (first.includes("PLACEHOLDER") ? rest.join("\n") : raw).trim();
  return renderGreetingParts(text, name);
}

let running: TestService | null = null;

async function start(world?: Parameters<typeof startTestService>[0]): Promise<TestService> {
  running = await startTestService(world);
  return running;
}

afterEach(async () => {
  await running?.stop();
  running = null;
});

function failureOf(text: string): string | null {
  return (
    db()
      .query<{ failure: string | null }, [string]>("SELECT failure FROM messages WHERE text = ?")
      .get(text)?.failure ?? null
  );
}

async function settle(ms = 1_500): Promise<void> {
  await Bun.sleep(ms);
}

describe("leads", () => {
  test("a lead in first-only mode gets the fixed first message once, and a repeat signup sends nothing", async () => {
    const app = await start();
    const contactId = await app.addLead(PARENT, "ko", "김민수");

    const expected = greeting("ko", "김민수");
    expect(await app.waitForTexts(PARENT, expected.length)).toEqual(expected);
    const thread = await app.waitForThread(
      contactId,
      "first message sent",
      (t) =>
        messagesOf(t).length === expected.length &&
        messagesOf(t).every((m: any) => m.delivery === "sent"),
    );
    expect(messagesOf(thread).map((m) => [m.author, m.delivery])).toEqual(
      expected.map(() => ["auto", "sent"]),
    );
    expect(thread.contact.siteLanguage).toBe("ko");
    expect(thread.contact.displayName).toBe("김민수");
    expect(thread.contact.fields).toEqual({ parentName: "김민수" });

    const again = await app.post("/api/leads", { phone: "(469) 555-0134" });
    expect(again.body).toEqual({ contactId, created: false });
    app.messages.parentTexts(PARENT, "Hello?");
    await app.waitForThread(
      contactId,
      "parent text stored",
      (t) => messagesOf(t).length === expected.length + 1,
    );
    app.advanceClock(10);
    await settle();

    expect(app.messages.textsTo(PARENT)).toEqual(expected);
    expect(eventsOf(await app.thread(contactId))).toEqual(["lead_received", "lead_repeated"]);
    expect(app.openai.requests).toEqual([]);
  });

  test("with replies off, a new lead gets nothing and the thread says the first message was skipped", async () => {
    const app = await start();
    expect((await app.put("/api/reply-mode", { mode: "off" })).body.replyMode).toBe("off");
    const contactId = await app.addLead(PARENT);
    await settle(500);

    expect(app.messages.textsTo(PARENT)).toEqual([]);
    expect(eventsOf(await app.thread(contactId))).toEqual([
      "lead_received",
      "first_message_skipped",
    ]);
  });

  test("a lead with a phone number that cannot be read is refused", async () => {
    const app = await start();
    expect((await app.post("/api/leads", { phone: "call me" })).status).toBe(400);
    expect((await app.post("/api/leads", { language: "en" })).status).toBe(400);
  });
});

describe("AI turns", () => {
  test("in auto mode the AI answers a burst of parent texts once, and the thread shows which text the AI wrote", async () => {
    const app = await start();
    await app.put("/api/reply-mode", { mode: "auto" });
    const contactId = await app.addLead(PARENT);
    await app.waitForTexts(PARENT, 2);
    app.openai.planTurn([
      {
        call: "update_contact",
        args: {
          parentName: "Dana",
          childName: "Leo",
          childGrade: "3rd",
          homeAddress: null,
          notes: null,
        },
      },
      { call: "send_message", args: { text: "Hi Dana! Tuesday at 4pm works." } },
    ]);

    app.messages.parentTexts(PARENT, "Hi! I'm Dana.");
    app.messages.parentTexts(PARENT, "My son Leo is in 3rd grade.");
    await app.waitForThread(
      contactId,
      "both parent texts stored",
      (t) => messagesOf(t).length === 4,
    );
    app.advanceClock(6);

    expect(await app.waitForTexts(PARENT, 3)).toEqual([
      ...greeting("en"),
      "Hi Dana! Tuesday at 4pm works.",
    ]);
    const thread = await app.waitForThread(
      contactId,
      "AI text recorded",
      (t) => messagesOf(t).at(-1)?.delivery === "sent",
    );
    expect(messagesOf(thread).map((m) => m.author)).toEqual([
      "auto",
      "auto",
      "parent",
      "parent",
      "ai",
    ]);
    expect(thread.contact.displayName).toBe("Dana");
    expect(thread.contact.fields).toEqual({
      parentName: "Dana",
      childName: "Leo",
      childGrade: "3rd",
    });
    expect(eventsOf(thread)).toContain("contact_updated");

    const firstRequest = app.openai.requests[0]!;
    expect(
      firstRequest.input.map((item) => [item.role, item.content?.[0]?.text.split(":")[0]]),
    ).toEqual([
      ["system", "SERVER NOTE (turn 1)"],
      ["system", "SERVER NOTE"],
      ["system", "SERVER NOTE"],
      ["user", "Hi! I'm Dana."],
      ["user", "My son Leo is in 3rd grade."],
    ]);
    expect(firstRequest.instructions).not.toContain("PLACEHOLDER");
    expect(firstRequest.model).toBe("google/gemini-4-neon");
    expect(firstRequest.reasoning).toEqual({ effort: "high" });
    expect(app.openai.requests.filter((r) => r.input.at(-1)?.type === "message")).toHaveLength(1);
  });

  test("Alex typing in an auto thread takes it over, and handing back answers the parent's latest text", async () => {
    const app = await start();
    await app.put("/api/reply-mode", { mode: "auto" });
    const contactId = await app.addLead(PARENT);
    await app.waitForTexts(PARENT, 2);

    app.messages.parentTexts(PARENT, "Do you teach on weekends?");
    app.messages.operatorTypes(PARENT, "Hi, this is Alex! Yes, Saturdays.");
    const held = await app.waitForThread(
      contactId,
      "Alex holds the thread",
      (t) => t.contact.heldByOperator,
    );
    expect(messagesOf(held).map((m) => m.author)).toEqual(["auto", "auto", "parent", "operator"]);
    app.messages.parentTexts(PARENT, "Great, Saturday at 10?");
    await app.waitForThread(
      contactId,
      "second parent text stored",
      (t) => messagesOf(t).length === 5,
    );
    app.advanceClock(10);
    await settle();
    expect(app.openai.requests).toEqual([]);

    const handedBack = await app.post(`/api/contacts/${contactId}/hand-back`);
    expect(handedBack.body.contact.heldByOperator).toBe(false);
    await app.waitForTexts(PARENT, 4);

    const input = app.openai.requests[0]!.input.map((item) => item.content?.[0]?.text ?? "");
    expect(input[0]).toContain("Alex handed this thread back to you.");
    expect(
      input.some(
        (text) =>
          text.startsWith("OPERATOR TEXTED (") &&
          text.endsWith("Hi, this is Alex! Yes, Saturdays."),
      ),
    ).toBe(true);
    expect(input.slice(-1)).toEqual(["Great, Saturday at 10?"]);
  });

  test("an AI text is refused at the last moment when Alex takes over during the turn", async () => {
    const app = await start();
    await app.put("/api/reply-mode", { mode: "auto" });
    const contactId = await app.addLead(PARENT);
    await app.waitForTexts(PARENT, 2);
    app.openai.planTurn([{ wait: 1_500 }, { call: "send_message", args: { text: "Too late." } }]);

    app.messages.parentTexts(PARENT, "Hello");
    await app.waitForThread(contactId, "parent text stored", (t) => messagesOf(t).length === 3);
    app.advanceClock(6);
    await until("the turn to start", () => app.openai.requests.length > 0);
    await app.post(`/api/contacts/${contactId}/take-over`);
    await until("the refusal to reach the model", () =>
      app.openai.requests.some((r) =>
        r.input.some((i) => i.output?.startsWith("Not sent: Alex has taken over")),
      ),
    );

    expect(app.messages.textsTo(PARENT)).toEqual(greeting("en"));
    expect(messagesOf(await app.thread(contactId)).map((m) => m.author)).toEqual([
      "auto",
      "auto",
      "parent",
    ]);
  });

  test("an AI text waiting behind a slow send is refused when Alex takes over before it goes out", async () => {
    const app = await start({ prepare: ({ messages }) => messages.planSend("held") });
    await app.put("/api/reply-mode", { mode: "auto" });
    const contactId = await app.addLead(PARENT);
    app.openai.planTurn([{ call: "send_message", args: { text: "Too late." } }]);

    app.messages.parentTexts(PARENT, "Hello");
    await app.waitForThread(contactId, "parent text stored", (t) => messagesOf(t).length === 2);
    app.advanceClock(6);
    await until("the AI to ask for a text", () => app.openai.requests.length > 0);
    await settle(500);
    await app.post(`/api/contacts/${contactId}/take-over`);
    app.messages.releaseHeldSends();
    await until("the refusal to reach the model", () =>
      app.openai.requests.some((r) =>
        r.input.some((i) => i.output?.startsWith("Not sent: Alex has taken over")),
      ),
    );

    expect(app.messages.textsTo(PARENT)).toEqual([greeting("en")[0]]);
    expect(messagesOf(await app.thread(contactId)).map((m) => m.author)).toEqual([
      "auto",
      "parent",
    ]);
  });

  test("a parent still texting while another parent's turn runs is answered only after they go quiet", async () => {
    const OTHER = "+14695550199";
    const app = await start();
    await app.put("/api/reply-mode", { mode: "auto" });
    const first = await app.addLead(PARENT);
    const second = await app.addLead(OTHER);
    await app.waitForTexts(PARENT, 2);
    await app.waitForTexts(OTHER, 2);
    app.openai.planTurn([
      { wait: 1_500 },
      { call: "send_message", args: { text: "Hi first parent." } },
    ]);

    app.messages.parentTexts(PARENT, "Hello from the first parent");
    app.messages.parentTexts(OTHER, "Hello from the second parent");
    await app.waitForThread(
      second,
      "second parent's text stored",
      (t) => messagesOf(t).length === 3,
    );
    app.advanceClock(6);
    await until("the first parent's turn to start", () => app.openai.requests.length > 0);
    app.messages.parentTexts(OTHER, "and one more thing");
    await app.waitForThread(
      second,
      "second parent's burst stored",
      (t) => messagesOf(t).length === 4,
    );
    await app.waitForTexts(PARENT, 3);
    await settle();
    expect(app.messages.textsTo(OTHER)).toHaveLength(2);
    expect(messagesOf(await app.thread(first)).map((m) => m.author)).toEqual([
      "auto",
      "auto",
      "parent",
      "ai",
    ]);

    app.advanceClock(6);
    await app.waitForTexts(OTHER, 3);
    const secondTurn = app.openai.requests.find((r) =>
      r.input.some((i) => i.content?.[0]?.text === "and one more thing"),
    )!;
    expect(
      secondTurn.input.filter((i) => i.role === "user").map((i) => i.content?.[0]?.text),
    ).toEqual(["Hello from the second parent", "and one more thing"]);
  });

  test("changing a thread's mode never answers its old texts", async () => {
    const app = await start();
    const contactId = await app.addLead(PARENT);
    await app.waitForTexts(PARENT, 2);
    app.messages.parentTexts(PARENT, "Old question");
    await app.waitForThread(contactId, "parent text stored", (t) => messagesOf(t).length === 3);

    const thread = (await app.put(`/api/contacts/${contactId}/reply-mode`, { mode: "auto" })).body;
    expect([thread.contact.replyModeOverride, thread.contact.effectiveReplyMode]).toEqual([
      "auto",
      "auto",
    ]);
    app.advanceClock(10);
    await settle();
    expect(app.openai.requests).toEqual([]);

    app.messages.parentTexts(PARENT, "New question");
    await app.waitForThread(contactId, "new parent text stored", (t) => messagesOf(t).length === 4);
    app.advanceClock(6);
    await app.waitForTexts(PARENT, 3);
    const userTexts = app.openai.requests[0]!.input.filter((i) => i.role === "user").map(
      (i) => i.content?.[0]?.text,
    );
    expect(userTexts).toEqual(["Old question", "New question"]);
  });

  test("a turn that fails after texting is repaired from our records and never texts twice", async () => {
    const app = await start();
    await app.put("/api/reply-mode", { mode: "auto" });
    const contactId = await app.addLead(PARENT);
    await app.waitForTexts(PARENT, 2);
    app.openai.planTurn([{ call: "send_message", args: { text: "First answer." } }, { fail: 400 }]);

    app.messages.parentTexts(PARENT, "When can we start?");
    await app.waitForThread(contactId, "parent text stored", (t) => messagesOf(t).length === 3);
    app.advanceClock(6);
    await app.waitForTexts(PARENT, 3);
    await settle();
    app.advanceClock(31);
    await settle(2_000);

    expect(app.messages.textsTo(PARENT)).toEqual([...greeting("en"), "First answer."]);

    app.messages.parentTexts(PARENT, "Thanks!");
    await app.waitForThread(contactId, "new parent text stored", (t) => messagesOf(t).length === 5);
    app.advanceClock(6);
    await app.waitForTexts(PARENT, 4);
    const nextHistory = app.openai.requests.at(-1)!.input;
    const call = nextHistory.find((item) => item.type === "function_call")!;
    expect(
      nextHistory.find(
        (item) => item.type === "function_call_output" && item.call_id === call.call_id,
      )?.output,
    ).toBe("Sent.");
    expect(eventsOf(await app.thread(contactId))).not.toContain("turn_failed");
  });

  test("a turn cut off before texting is still answered when the first retry also fails", async () => {
    const app = await start();
    await app.put("/api/reply-mode", { mode: "auto" });
    const contactId = await app.addLead(PARENT);
    await app.waitForTexts(PARENT, 2);
    app.openai.planTurn([
      {
        call: "update_contact",
        args: {
          parentName: "Dana",
          childName: null,
          childGrade: null,
          homeAddress: null,
          notes: null,
        },
      },
      { fail: 400 },
    ]);
    app.openai.planTurn([{ fail: 400 }]);
    app.openai.planTurn([{ call: "send_message", args: { text: "Sorry for the wait, Dana!" } }]);

    app.messages.parentTexts(PARENT, "Hi, I'm Dana.");
    await app.waitForThread(contactId, "parent text stored", (t) => messagesOf(t).length === 3);
    app.advanceClock(6);
    await until("first try", () => app.openai.requests.length === 2);
    await settle();
    app.advanceClock(31);
    await until("second try", () => app.openai.requests.length === 3);
    await settle();
    app.advanceClock(121);

    expect(await app.waitForTexts(PARENT, 3)).toEqual([
      ...greeting("en"),
      "Sorry for the wait, Dana!",
    ]);
    expect(eventsOf(await app.thread(contactId))).not.toContain("turn_failed");
  });

  test("a turn that keeps failing stops after three tries and says so in the thread", async () => {
    const app = await start();
    await app.put("/api/reply-mode", { mode: "auto" });
    const contactId = await app.addLead(PARENT);
    await app.waitForTexts(PARENT, 2);
    app.openai.planTurn([{ fail: 400 }]);
    app.openai.planTurn([{ fail: 400 }]);
    app.openai.planTurn([{ fail: 400 }]);

    app.messages.parentTexts(PARENT, "Hello?");
    await app.waitForThread(contactId, "parent text stored", (t) => messagesOf(t).length === 3);
    app.advanceClock(6);
    await until("first try", () => app.openai.requests.length === 1);
    await settle();
    app.advanceClock(31);
    await until("second try", () => app.openai.requests.length === 2);
    await settle();
    app.advanceClock(121);
    const thread = await app.waitForThread(contactId, "turn failed event", (t) =>
      eventsOf(t).includes("turn_failed"),
    );

    expect(thread.timeline.at(-1).text).toBe("The AI could not reply after 3 tries.");
    expect((await app.get("/api/state")).body.health.ai).toBe("failing");
    expect(app.messages.textsTo(PARENT)).toHaveLength(2);
  });

  test("a parent texting during a turn that succeeds on its last try gets three fresh tries", async () => {
    const app = await start();
    await app.put("/api/reply-mode", { mode: "auto" });
    const contactId = await app.addLead(PARENT);
    await app.waitForTexts(PARENT, 2);
    app.openai.planTurn([{ fail: 400 }]);
    app.openai.planTurn([{ fail: 400 }]);
    app.openai.planTurn([
      { wait: 1_500 },
      { call: "send_message", args: { text: "Hi! Sorry for the wait." } },
    ]);
    app.openai.planTurn([{ fail: 400 }]);

    app.messages.parentTexts(PARENT, "Hello?");
    await app.waitForThread(contactId, "parent text stored", (t) => messagesOf(t).length === 3);
    app.advanceClock(6);
    await until("first try", () => app.openai.requests.length === 1);
    await settle();
    app.advanceClock(31);
    await until("second try", () => app.openai.requests.length === 2);
    await settle();
    app.advanceClock(121);
    await until("third try", () => app.openai.requests.length === 3);
    app.messages.parentTexts(PARENT, "Are you there?");
    await app.waitForTexts(PARENT, 3);
    await settle();
    app.advanceClock(6);
    await until("the new text's first try", () => app.openai.requests.length === 5);
    await settle();

    expect(eventsOf(await app.thread(contactId))).not.toContain("turn_failed");
    app.advanceClock(31);
    expect(await app.waitForTexts(PARENT, 4)).toHaveLength(4);
  });

  test("the AI books lessons in Alex's Lessons calendar, sees his own events there only as busy times, and cannot change them", async () => {
    let personalEvent = "";
    let bookedEarlier = "";
    const app = await start({
      prepare({ calendar }) {
        calendar.addBusy(
          { name: "Home", source: "iCloud" },
          {
            start: "2026-11-24T21:00:00Z",
            end: "2026-11-24T22:00:00Z",
            title: "Dentist",
            notes: "",
          },
        );
        bookedEarlier = calendar.addBookedEarlier({
          start: "2026-11-25T22:00:00Z",
          end: "2026-11-25T23:00:00Z",
          title: "Free lesson: Mia",
          notes: "",
        });
        personalEvent = calendar.addBusy(LESSON_CALENDAR, {
          start: "2026-11-26T01:00:00Z",
          end: "2026-11-26T02:00:00Z",
          title: "Dinner with Sam",
          notes: "Bring the gift",
        });
      },
    });
    await app.put("/api/reply-mode", { mode: "auto" });
    const contactId = await app.addLead(PARENT);
    await app.waitForTexts(PARENT, 2);
    app.openai.planTurn([
      {
        call: "read_calendar",
        args: { from: "2026-11-24T00:00:00-06:00", to: "2026-11-27T00:00:00-06:00" },
      },
      {
        call: "create_calendar_event",
        args: {
          title: "Free lesson: Leo",
          start: "2026-11-24T16:00:00-06:00",
          end: "2026-11-24T17:00:00-06:00",
          notes: null,
        },
      },
      {
        call: "update_calendar_event",
        args: { id: personalEvent, title: "Mine now", start: null, end: null, notes: null },
      },
      { call: "send_message", args: { text: "Booked for Tuesday at 4pm!" } },
    ]);

    app.messages.parentTexts(PARENT, "Tuesday at 4 please");
    await app.waitForThread(contactId, "parent text stored", (t) => messagesOf(t).length === 3);
    app.advanceClock(6);
    await app.waitForTexts(PARENT, 3);
    const thread = await app.waitForThread(contactId, "calendar event recorded", (t) =>
      eventsOf(t).includes("calendar_event_created"),
    );

    expect(app.calendar.events().map((e) => [e.calendar.name, e.title, e.start])).toEqual([
      ["Home", "Dentist", "2026-11-24T21:00:00Z"],
      ["Lessons", "Free lesson: Mia", "2026-11-25T22:00:00Z"],
      ["Lessons", "Dinner with Sam", "2026-11-26T01:00:00Z"],
      ["Lessons", "Free lesson: Leo", "2026-11-24T22:00:00Z"],
    ]);
    expect(thread.timeline.find((i: any) => i.event === "calendar_event_created").text).toBe(
      "AI added “Free lesson: Leo” to the calendar for Tue, Nov 24, 2026 at 4:00 PM.",
    );
    const outputs = app.openai.requests
      .at(-1)!
      .input.filter((i) => i.type === "function_call_output")
      .map((i) => i.output);
    expect(JSON.parse(outputs[0]!).events).toEqual([
      {
        bookedByYou: false,
        start: "2026-11-24T15:00:00-06:00",
        end: "2026-11-24T16:00:00-06:00",
        allDay: false,
        busy: true,
      },
      {
        id: bookedEarlier,
        title: "Free lesson: Mia",
        notes: "",
        bookedByYou: true,
        start: "2026-11-25T16:00:00-06:00",
        end: "2026-11-25T17:00:00-06:00",
        allDay: false,
        busy: true,
      },
      {
        bookedByYou: false,
        start: "2026-11-25T19:00:00-06:00",
        end: "2026-11-25T20:00:00-06:00",
        allDay: false,
        busy: true,
      },
    ]);
    expect(JSON.parse(outputs[1]!).created.bookedByYou).toBe(true);
    expect(outputs[2]).toBe("Refused: that event was not created in this thread.");
    expect(JSON.stringify(app.openai.requests)).not.toContain("Dinner with Sam");
    expect(JSON.stringify(app.openai.requests)).not.toContain("Bring the gift");

    expect(app.calendar.ask({ op: "update", id: personalEvent, title: "Mine now" })).toEqual({
      ok: false,
      error: "not_ours",
    });
    expect(app.calendar.ask({ op: "delete", id: personalEvent })).toEqual({
      ok: false,
      error: "not_ours",
    });
    expect(app.calendar.ask({ op: "delete", id: bookedEarlier })).toEqual({
      ok: true,
      deleted: bookedEarlier,
    });
    expect(app.calendar.events().find((e) => e.id === personalEvent)?.title).toBe(
      "Dinner with Sam",
    );
  });
});

describe("Messages", () => {
  test("only contacts' one-to-one threads are read; nothing else is stored or shown to the AI", async () => {
    const app = await start();
    await app.put("/api/reply-mode", { mode: "auto" });
    const contactId = await app.addLead(PARENT);
    await app.waitForTexts(PARENT, 2);

    app.messages.otherChat([STRANGER], "a private text from someone else");
    app.messages.otherChat([PARENT, STRANGER], "a group chat that includes the parent");
    app.messages.parentTexts(PARENT, "Hi there");
    await app.waitForThread(contactId, "parent text stored", (t) => messagesOf(t).length === 3);
    app.advanceClock(6);
    await app.waitForTexts(PARENT, 3);

    expect((await app.get("/api/contacts")).body.contacts.map((c: any) => c.phone)).toEqual([
      PARENT,
    ]);
    expect(messagesOf(await app.thread(contactId)).map((m) => m.text)).not.toContain(
      "a group chat that includes the parent",
    );
    expect(JSON.stringify(app.openai.requests)).not.toContain("someone else");
    expect(JSON.stringify(app.openai.requests)).not.toContain("group chat");
  });

  test("a send macOS blocks is shown as not sent, reported in health, and not retried", async () => {
    const app = await start({ prepare: ({ messages }) => messages.planSend("blocked") });
    const contactId = await app.addLead(PARENT);
    const thread = await app.waitForThread(
      contactId,
      "send gave up",
      (t) => messagesOf(t)[0]?.delivery === "not_sent",
    );

    expect(messagesOf(thread)[0].author).toBe("auto");
    expect((await app.get("/api/state")).body.health.messagesSend).toBe("needs_permission");
    await settle();
    expect(app.messages.textsTo(PARENT)).toEqual([]);
  });

  test("a send stuck in imsg restarts it, and the next lead's first message still goes out", async () => {
    const OTHER = "+14695550199";
    const app = await start({ prepare: ({ messages }) => messages.planSend("still_in_flight") });
    const first = await app.addLead(PARENT);
    const second = await app.addLead(OTHER);

    expect(await app.waitForTexts(OTHER, 2)).toEqual(greeting("en"));
    expect(messagesOf(await app.thread(first)).map((m) => m.delivery)).toEqual(["in_doubt"]);
    const thread = await app.waitForThread(
      second,
      "second send recorded",
      (t) => messagesOf(t).length === 2 && messagesOf(t).every((m: any) => m.delivery === "sent"),
    );
    expect(messagesOf(thread)).toHaveLength(2);
  });

  test("a send cut off by a restart is in doubt and never sent again", async () => {
    const app = await start({ prepare: ({ messages }) => messages.planSend("hang_unsent") });
    const contactId = await app.addLead(PARENT);
    await app.waitForThread(
      contactId,
      "send under way",
      (t) => messagesOf(t)[0]?.delivery === "sending",
    );

    await app.restart();
    const thread = await app.waitForThread(
      contactId,
      "send in doubt",
      (t) => messagesOf(t)[0]?.delivery === "in_doubt",
    );
    await settle();
    expect(messagesOf(thread)).toHaveLength(1);
    expect(app.messages.textsTo(PARENT)).toEqual([]);
  });

  test("an unconfirmed send turns sent when Messages says its echo went out, and is not mistaken for Alex", async () => {
    const app = await start({ prepare: ({ messages }) => messages.planSend("may_have_completed") });
    await app.put("/api/reply-mode", { mode: "auto" });
    const contactId = await app.addLead(PARENT);

    const thread = await app.waitForThread(
      contactId,
      "echo resolves the send",
      (t) => messagesOf(t).length === 2 && messagesOf(t).every((m: any) => m.delivery === "sent"),
    );
    await settle();
    expect(messagesOf(thread).map((m) => m.author)).toEqual(["auto", "auto"]);
    expect((await app.thread(contactId)).contact.heldByOperator).toBe(false);
  });

  test("a text Messages fails by blue and then by green is not sent, the AI is told so, and check says sending is failing", async () => {
    const app = await start();
    await app.put("/api/reply-mode", { mode: "auto" });
    const contactId = await app.addLead(PARENT);
    await app.waitForThread(
      contactId,
      "first message sent",
      (t) => messagesOf(t).length === 2 && messagesOf(t).every((m: any) => m.delivery === "sent"),
    );
    app.messages.planSend("messages_decides_later");
    app.messages.planSend("fails");
    app.openai.planTurn([{ call: "send_message", args: { text: "Tuesday at 4pm works." } }]);

    app.messages.parentTexts(PARENT, "When can we start?");
    await app.waitForThread(contactId, "parent text stored", (t) => messagesOf(t).length === 3);
    app.advanceClock(6);
    await app.waitForTexts(PARENT, 3);
    await settle(3_000);
    expect(messagesOf(await app.thread(contactId)).at(-1).delivery).toBe("sending");

    app.messages.messagesDecides(PARENT, "failed");
    const thread = await app.waitForThread(
      contactId,
      "Messages failed the text",
      (t) => messagesOf(t).at(-1)?.delivery === "not_sent",
    );
    expect(messagesOf(thread).map((m) => [m.author, m.delivery, m.route])).toEqual([
      ["auto", "sent", "imessage"],
      ["auto", "sent", "imessage"],
      ["parent", null, null],
      ["ai", "not_sent", "sms"],
    ]);
    expect(app.messages.sendsTo(PARENT).map((s) => s.service)).toEqual([
      "iMessage",
      "iMessage",
      "iMessage",
      "SMS",
    ]);
    expect(failureOf("Tuesday at 4pm works.")).toBe("messages_error_4");
    const conversation = await until(
      "the AI to hear back",
      () =>
        app.openai.requests
          .flatMap((r) => r.input)
          .find((item) => item.type === "function_call_output") ?? null,
    );
    expect(conversation.output).toBe("Not sent: Messages could not send it.");
    expect((await app.get("/api/state")).body.health.messagesSend).toBe("failing");
    expect(thread.contact.heldByOperator).toBe(false);
  });

  test("a text Messages takes and later delivers is sent", async () => {
    const app = await start({
      prepare: ({ messages }) => messages.planSend("messages_decides_later"),
    });
    const contactId = await app.addLead(PARENT);
    await app.waitForTexts(PARENT, 1);
    await settle(3_000);
    expect(messagesOf(await app.thread(contactId))[0].delivery).toBe("sending");

    app.messages.messagesDecides(PARENT, "delivered");
    await app.waitForThread(
      contactId,
      "Messages delivered the text",
      (t) => messagesOf(t).length === 2 && messagesOf(t).every((m: any) => m.delivery === "sent"),
    );
    expect((await app.get("/api/state")).body.health.messagesSend).toBe("ok");
  });

  test("a text Messages never decides on is in doubt and never sent again", async () => {
    const app = await start({
      prepare: ({ messages }) => messages.planSend("messages_decides_later"),
    });
    const contactId = await app.addLead(PARENT);
    await app.waitForTexts(PARENT, 1);
    await settle(3_000);

    app.advanceClock(121);
    const thread = await app.waitForThread(
      contactId,
      "send in doubt",
      (t) => messagesOf(t)[0]?.delivery === "in_doubt",
    );
    expect(failureOf(greeting("en")[0]!)).toBe("messages_unconfirmed");
    await settle();
    expect(messagesOf(thread)).toHaveLength(1);
    expect(app.messages.textsTo(PARENT)).toEqual([greeting("en")[0]]);
    expect((await app.get("/api/state")).body.health.messagesSend).toBe("untested");
  });

  test("on one of Alex's own numbers, the copy of our own text that Messages receives is not the parent speaking", async () => {
    const OWN = "+14155550180";
    const app = await start({ prepare: ({ messages }) => messages.isOwnNumber(OWN) });
    await app.put("/api/reply-mode", { mode: "auto" });
    const contactId = await app.addLead(OWN);
    await app.waitForTexts(OWN, 2);

    app.messages.parentTexts(OWN, "Hello");
    await app.waitForThread(contactId, "parent text stored", (t) => messagesOf(t).length === 3);
    app.advanceClock(6);
    await app.waitForTexts(OWN, 3);
    await settle();
    app.advanceClock(6);
    await settle();

    expect(
      app.messages
        .read()
        .rows.filter((r) => !r.is_from_me)
        .map((r) => r.text),
    ).toHaveLength(4);
    expect(messagesOf(await app.thread(contactId)).map((m) => m.author)).toEqual([
      "auto",
      "auto",
      "parent",
      "ai",
    ]);
    expect(app.openai.requests.filter((r) => r.input.at(-1)?.type === "message")).toHaveLength(1);
  });

  test("Alex typing the same words as an old unconfirmed send is still Alex, and takes over the thread", async () => {
    const app = await start({ prepare: ({ messages }) => messages.planSend("still_in_flight") });
    await app.put("/api/reply-mode", { mode: "auto" });
    const contactId = await app.addLead(PARENT);
    await app.waitForThread(
      contactId,
      "send in doubt",
      (t) => messagesOf(t)[0]?.delivery === "in_doubt",
    );
    await settle(500);
    await until(
      "imsg to be back",
      async () => (await app.get("/api/state")).body.health.messagesRead === "ok",
    );

    app.advanceClock(11 * 60);
    app.messages.operatorTypes(PARENT, greeting("en")[0]!);
    const thread = await app.waitForThread(
      contactId,
      "Alex holds the thread",
      (t) => t.contact.heldByOperator,
    );
    expect(messagesOf(thread).map((m) => [m.author, m.delivery])).toEqual([
      ["auto", "in_doubt"],
      ["operator", null],
    ]);
  });

  test("the service keeps running and says what is wrong when Messages, the calendar and OpenAI are all unavailable", async () => {
    const app = await start({
      openaiKey: false,
      prepare({ messages, calendar }) {
        messages.setDatabase(false);
        calendar.setAccess("not_determined");
      },
    });
    const state = await until("health to settle", async () => {
      const body = (await app.get("/api/state")).body;
      return body.health.calendar !== "down" ? body : null;
    });
    expect(state).toEqual({
      replyMode: "first_only",
      contactFields: [
        { key: "parentName", label: "Parent's name" },
        { key: "childName", label: "Child's name" },
        { key: "childGrade", label: "Child's grade" },
        { key: "homeAddress", label: "Home address" },
        { key: "notes", label: "Notes" },
      ],
      health: {
        messagesRead: "needs_full_disk_access",
        messagesSend: "untested",
        calendar: "needs_permission",
        ai: "no_key",
        contentIsPlaceholder: false,
        websiteHandoff: "not_configured",
        alertDelivery: "not_built",
      },
    });

    const contactId = await app.addLead(PARENT);
    const thread = await app.waitForThread(
      contactId,
      "first message not sent",
      (t) => messagesOf(t)[0]?.delivery === "not_sent",
    );
    expect(thread.contact.phone).toBe(PARENT);
  });
});

describe("blue or green", () => {
  test("a parent with an iPhone gets one blue text", async () => {
    const app = await start();
    const contactId = await app.addLead(PARENT);
    const thread = await app.waitForThread(
      contactId,
      "first message sent",
      (t) => messagesOf(t).length === 2 && messagesOf(t).every((m: any) => m.delivery === "sent"),
    );
    app.advanceClock(61);
    await settle();

    expect(messagesOf(thread).map((m) => m.route)).toEqual(["imessage", "imessage"]);
    expect(app.messages.sendsTo(PARENT)).toEqual(
      greeting("en").map((text) => ({ service: "iMessage", text })),
    );
  });

  test("a lead from an Android user agent goes green at once, while an iOS lead still goes blue", async () => {
    const app = await start();
    const androidLead = await app.post("/api/leads", {
      phone: PARENT,
      attribution: {
        userAgent:
          "Mozilla/5.0 (Linux; Android 16; CPH2551 Build/BP2A.250605.015) AppleWebKit/537.36 Mobile Safari/537.36",
      },
    });
    expect(androidLead.status).toBe(200);
    const androidId = androidLead.body.contactId as number;
    const androidThread = await app.waitForThread(
      androidId,
      "Android first message sent",
      (t) => messagesOf(t).length === 2 && messagesOf(t).every((m: any) => m.delivery === "sent"),
    );
    expect(messagesOf(androidThread).map((m) => m.route)).toEqual(["sms", "sms"]);
    expect(app.messages.sendsTo(PARENT)).toEqual(
      greeting("en").map((text) => ({ service: "SMS", text })),
    );

    const iosLead = await app.post("/api/leads", {
      phone: STRANGER,
      attribution: {
        userAgent:
          "Mozilla/5.0 (iPhone; CPU iPhone OS 18_7 like Mac OS X) AppleWebKit/605.1.15 Mobile/15E148 Safari/604.1",
      },
    });
    expect(iosLead.status).toBe(200);
    const iosId = iosLead.body.contactId as number;
    const iosThread = await app.waitForThread(
      iosId,
      "iOS first message sent",
      (t) => messagesOf(t).length === 2 && messagesOf(t).every((m: any) => m.delivery === "sent"),
    );
    expect(messagesOf(iosThread).map((m) => m.route)).toEqual(["imessage", "imessage"]);
    expect(app.messages.sendsTo(STRANGER)).toEqual(
      greeting("en").map((text) => ({ service: "iMessage", text })),
    );
  });

  test("a parent without iMessage gets blue, then after a minute exactly one green, and their next text goes green at once", async () => {
    const app = await start({ prepare: ({ messages }) => messages.hasNoIMessage(PARENT) });
    await app.put("/api/reply-mode", { mode: "auto" });
    const contactId = await app.addLead(PARENT);
    await app.waitForTexts(PARENT, 1);
    await settle(3_000);
    expect(messagesOf(await app.thread(contactId))[0].delivery).toBe("sending");

    app.advanceClock(61);
    const greened = await app.waitForThread(
      contactId,
      "first message sent green",
      (t) => messagesOf(t).length === 2 && messagesOf(t).every((m: any) => m.delivery === "sent"),
    );
    expect(messagesOf(greened).map((m) => [m.author, m.delivery, m.route])).toEqual([
      ["auto", "sent", "sms"],
      ["auto", "sent", "sms"],
    ]);
    expect(app.messages.sendsTo(PARENT).map((s) => s.service)).toEqual(["iMessage", "SMS", "SMS"]);

    app.openai.planTurn([{ call: "send_message", args: { text: "Tuesday at 4pm works." } }]);
    app.messages.parentTexts(PARENT, "When can we start?");
    await app.waitForThread(contactId, "parent text stored", (t) => messagesOf(t).length === 3);
    app.advanceClock(6);
    const thread = await app.waitForThread(
      contactId,
      "AI text sent",
      (t) => messagesOf(t)[3]?.delivery === "sent",
    );
    await settle();

    const [firstPart, secondPart] = greeting("en");
    expect(app.messages.sendsTo(PARENT)).toEqual([
      { service: "iMessage", text: firstPart! },
      { service: "SMS", text: firstPart! },
      { service: "SMS", text: secondPart! },
      { service: "SMS", text: "Tuesday at 4pm works." },
    ]);
    expect(messagesOf(thread).map((m) => [m.author, m.route])).toEqual([
      ["auto", "sms"],
      ["auto", "sms"],
      ["parent", null],
      ["ai", "sms"],
    ]);
    expect(thread.contact.heldByOperator).toBe(false);
  });

  test("a blue text Messages fails goes green at once", async () => {
    const app = await start({ prepare: ({ messages }) => messages.planSend("fails") });
    const contactId = await app.addLead(PARENT);
    const thread = await app.waitForThread(
      contactId,
      "first message sent",
      (t) => messagesOf(t).length === 2 && messagesOf(t).every((m: any) => m.delivery === "sent"),
    );

    expect(messagesOf(thread).map((m) => m.route)).toEqual(["sms", "sms"]);
    expect(app.messages.sendsTo(PARENT).map((s) => s.service)).toEqual(["iMessage", "SMS", "SMS"]);
    expect((await app.get("/api/state")).body.health.messagesSend).toBe("ok");
  });

  test("a parent known to have iMessage whose text is not delivered within the minute gets no green copy", async () => {
    const app = await start();
    await app.put("/api/reply-mode", { mode: "auto" });
    const contactId = await app.addLead(PARENT);
    await app.waitForThread(
      contactId,
      "first message sent",
      (t) => messagesOf(t).length === 2 && messagesOf(t).every((m: any) => m.delivery === "sent"),
    );
    app.messages.planSend("undelivered");
    app.openai.planTurn([{ call: "send_message", args: { text: "Tuesday at 4pm works." } }]);

    app.messages.parentTexts(PARENT, "When can we start?");
    await app.waitForThread(contactId, "parent text stored", (t) => messagesOf(t).length === 3);
    app.advanceClock(6);
    await app.waitForTexts(PARENT, 3);
    await settle(3_000);
    app.advanceClock(61);
    const thread = await app.waitForThread(
      contactId,
      "AI text sent",
      (t) => messagesOf(t)[3]?.delivery === "sent",
    );
    app.advanceClock(61);
    await settle();

    expect(messagesOf(thread)[3].route).toBe("imessage");
    expect(app.messages.sendsTo(PARENT).map((s) => s.service)).toEqual([
      "iMessage",
      "iMessage",
      "iMessage",
    ]);
  });

  test("Alex taking over during the minute stops the green copy, and the text is in doubt", async () => {
    const app = await start({ prepare: ({ messages }) => messages.hasNoIMessage(PARENT) });
    const contactId = await app.addLead(PARENT);
    await app.waitForTexts(PARENT, 1);
    await app.post(`/api/contacts/${contactId}/take-over`);

    app.advanceClock(61);
    const thread = await app.waitForThread(
      contactId,
      "send in doubt",
      (t) => messagesOf(t)[0]?.delivery === "in_doubt",
    );
    await settle();

    expect(failureOf(greeting("en")[0]!)).toBe("not_delivered");
    expect(messagesOf(thread)[0].route).toBe("imessage");
    expect(app.messages.sendsTo(PARENT).map((s) => s.service)).toEqual(["iMessage"]);
  });

  test("a restart while waiting for the blue text to be delivered leaves it in doubt and never sends green", async () => {
    const app = await start({ prepare: ({ messages }) => messages.hasNoIMessage(PARENT) });
    const contactId = await app.addLead(PARENT);
    await app.waitForTexts(PARENT, 1);

    await app.restart();
    await app.waitForThread(
      contactId,
      "send in doubt",
      (t) => messagesOf(t)[0]?.delivery === "in_doubt",
    );
    app.advanceClock(61);
    await settle();

    expect(app.messages.sendsTo(PARENT).map((s) => s.service)).toEqual(["iMessage"]);
  });

  test("a restart while imsg holds the green text leaves it in doubt and never sends a third time", async () => {
    const app = await start({
      prepare({ messages }) {
        messages.hasNoIMessage(PARENT);
        messages.planSend("deliver");
        messages.planSend("hang");
      },
    });
    const contactId = await app.addLead(PARENT);
    await app.waitForTexts(PARENT, 1);
    await settle(500);
    app.advanceClock(61);
    await app.waitForTexts(PARENT, 2);

    await app.restart();
    const thread = await app.waitForThread(
      contactId,
      "send in doubt",
      (t) => messagesOf(t)[0]?.delivery === "in_doubt",
    );
    app.advanceClock(61);
    await settle();

    expect(messagesOf(thread)[0].route).toBe("sms");
    expect(app.messages.sendsTo(PARENT).map((s) => s.service)).toEqual(["iMessage", "SMS"]);
  });
});

describe("the phone app's API", () => {
  test("lists, threads, closing and the app itself", async () => {
    const app = await start();
    const first = await app.addLead(PARENT);
    const second = await app.addLead("+14695550199");
    await app.waitForTexts(PARENT, 2);

    const closed = await app.put(`/api/contacts/${first}/closed`, { closed: true });
    expect(closed.body.contact.closed).toBe(true);
    expect((await app.get("/api/conversations")).body.conversations.map((c: any) => c.id)).toEqual([
      second,
    ]);
    expect(
      (await app.get("/api/contacts")).body.contacts.map((c: any) => [c.id, c.displayName]),
    ).toEqual([
      [first, "(469) 555-0134"],
      [second, "(469) 555-0199"],
    ]);
    const reopened = await app.put(`/api/contacts/${first}/closed`, { closed: false });
    expect(eventsOf(reopened.body).slice(-2)).toEqual(["closed", "reopened"]);

    const takenOver = await app.post(`/api/contacts/${first}/take-over`);
    expect(takenOver.body.contact.heldByOperator).toBe(true);
    const following = await app.put(`/api/contacts/${first}/reply-mode`, { mode: null });
    expect(following.body.contact.replyModeOverride).toBe(null);

    expect(await app.get("/api/contacts/999")).toEqual({
      status: 404,
      body: { error: "not_found" },
    });
    expect((await app.post("/api/contacts/999/take-over")).status).toBe(404);
    expect(await app.put("/api/reply-mode", { mode: "sometimes" })).toEqual({
      status: 400,
      body: { error: "bad_request" },
    });
    expect((await app.put(`/api/contacts/${first}/closed`, { closed: "yes" })).status).toBe(400);
    expect((await app.get("/api/nothing-here")).status).toBe(404);

    const formPost = await app.fetch("/api/leads", {
      method: "POST",
      headers: { "content-type": "text/plain" },
      body: JSON.stringify({ phone: STRANGER }),
    });
    const crossSite = await app.fetch("/api/leads", {
      method: "POST",
      headers: { "content-type": "application/json", "sec-fetch-site": "cross-site" },
      body: JSON.stringify({ phone: STRANGER }),
    });
    const bareButton = await app.fetch(`/api/contacts/${second}/take-over`, { method: "POST" });
    expect([formPost.status, crossSite.status, bareButton.status]).toEqual([403, 403, 403]);
    expect(
      (await app.get("/api/contacts")).body.contacts.map((c: any) => [c.id, c.heldByOperator]),
    ).toEqual([
      [first, true],
      [second, false],
    ]);
    await settle(500);
    expect(app.messages.textsTo(STRANGER)).toEqual([]);

    const page = await app.get("/contacts/3");
    expect(page.status).toBe(200);
    expect(page.body).toContain('<div id="root">');
  });
});

describe("Meta Conversions API", () => {
  test("lead intake sends Lead, booking sends Schedule once with stored attribution, and purchase endpoint sends Purchase", async () => {
    const received: { path: string; body: any }[] = [];
    const metaServer = Bun.serve({
      hostname: "127.0.0.1",
      port: 0,
      async fetch(request) {
        const url = new URL(request.url);
        const body = await request.json();
        received.push({ path: url.pathname, body });
        return Response.json({ events_received: 1 });
      },
    });

    try {
      const app = await start({
        meta: {
          baseUrl: metaServer.url.href.replace(/\/+$/, ""),
          accessToken: "meta-test-token",
          pixelId: "123456789",
        },
      });
      await app.put("/api/reply-mode", { mode: "auto" });
      const attribution = {
        eventId: "lead-event-99",
        fbp: "fb.1.1700000000.999",
        fbc: "fb.1.1700000000.ClickId99",
        landingUrl: "https://example.com/?fbclid=ClickId99",
        clientIp: "198.51.100.7",
        userAgent: "Mozilla/5.0 UnitTest",
      };
      const leadReply = await app.post("/api/leads", {
        phone: PARENT,
        language: "en",
        attribution,
      });
      expect(leadReply.status).toBe(200);
      const contactId = leadReply.body.contactId as number;
      await app.waitForTexts(PARENT, 2);
      await app.waitForThread(contactId, "meta lead event recorded", (t) =>
        eventsOf(t).includes("meta_event_sent"),
      );

      expect(received).toHaveLength(1);
      expect(received[0]!.path).toBe("/123456789/events");
      expect(received[0]!.body.access_token).toBe("meta-test-token");
      const leadEvent = received[0]!.body.data[0];
      expect(leadEvent.event_name).toBe("Lead");
      expect(leadEvent.event_id).toBe("lead-event-99");
      expect(leadEvent.action_source).toBe("website");
      expect(leadEvent.event_source_url).toBe(attribution.landingUrl);
      expect(leadEvent.user_data).toEqual({
        ph: [createHash("sha256").update("14695550134").digest("hex")],
        country: [createHash("sha256").update("us").digest("hex")],
        fbp: attribution.fbp,
        fbc: attribution.fbc,
        client_ip_address: attribution.clientIp,
        client_user_agent: attribution.userAgent,
      });

      app.openai.planTurn([
        {
          call: "update_contact",
          args: {
            parentName: "Sarah Kim",
            childName: "Leo",
            childGrade: null,
            homeAddress: null,
            notes: null,
          },
        },
        {
          call: "create_calendar_event",
          args: {
            title: "Free lesson: Leo",
            start: "2026-11-24T16:00:00-06:00",
            end: "2026-11-24T17:00:00-06:00",
            notes: null,
          },
        },
        {
          call: "create_calendar_event",
          args: {
            title: "Free lesson: Leo (backup)",
            start: "2026-11-25T16:00:00-06:00",
            end: "2026-11-25T17:00:00-06:00",
            notes: null,
          },
        },
        { call: "send_message", args: { text: "Booked!" } },
      ]);
      app.messages.parentTexts(PARENT, "Tuesday at 4 works");
      await app.waitForThread(contactId, "parent text stored", (t) => messagesOf(t).length === 3);
      app.advanceClock(6);
      await app.waitForTexts(PARENT, 3);
      await app.waitForThread(
        contactId,
        "meta schedule event recorded",
        (t) => eventsOf(t).filter((kind) => kind === "meta_event_sent").length === 2,
      );

      expect(received).toHaveLength(2);
      expect(received[1]!.path).toBe("/123456789/events");
      expect(received[1]!.body.access_token).toBe("meta-test-token");
      const scheduleEvent = received[1]!.body.data[0];
      expect(scheduleEvent.event_name).toBe("Schedule");
      expect(scheduleEvent.event_id).toBe(`schedule:contact:${contactId}`);
      expect(scheduleEvent.action_source).toBe("website");
      expect(scheduleEvent.event_source_url).toBe(attribution.landingUrl);
      expect(scheduleEvent.user_data).toEqual({
        ph: [createHash("sha256").update("14695550134").digest("hex")],
        country: [createHash("sha256").update("us").digest("hex")],
        fn: [createHash("sha256").update("sarah").digest("hex")],
        ln: [createHash("sha256").update("kim").digest("hex")],
        fbp: attribution.fbp,
        fbc: attribution.fbc,
        client_ip_address: attribution.clientIp,
        client_user_agent: attribution.userAgent,
      });

      const purchaseReply = await app.post("/api/meta/purchase", {
        phone: PARENT,
        value: 50,
        currency: "USD",
        email: "Sarah@Example.com",
        eventId: "purchase-test-1",
      });
      expect(purchaseReply.status).toBe(200);
      expect(purchaseReply.body).toEqual({
        ok: true,
        eventId: "purchase-test-1",
        eventsReceived: 1,
        matchedContact: true,
        hadAttribution: true,
      });
      expect(received).toHaveLength(3);
      const purchaseEvent = received[2]!.body.data[0];
      expect(purchaseEvent.event_name).toBe("Purchase");
      expect(purchaseEvent.event_id).toBe("purchase-test-1");
      expect(purchaseEvent.action_source).toBe("website");
      expect(purchaseEvent.event_source_url).toBe(attribution.landingUrl);
      expect(purchaseEvent.custom_data).toEqual({ value: 50, currency: "USD" });
      expect(purchaseEvent.user_data.em).toEqual([
        createHash("sha256").update("sarah@example.com").digest("hex"),
      ]);
      expect(purchaseEvent.user_data.fbp).toBe(attribution.fbp);
      expect(purchaseEvent.user_data.fbc).toBe(attribution.fbc);
    } finally {
      await metaServer.stop(true);
    }
  });
});

describe("follow-ups and next-day nudges", () => {
  test("a scheduled 2.5-minute follow-up fires once after silence or a flat ok, refuses chaining, and cancels if Alex takes over", async () => {
    const app = await start();
    await app.put("/api/reply-mode", { mode: "auto" });
    const contactId = await app.addLead(PARENT);
    await app.waitForTexts(PARENT, 2);

    app.openai.planTurn([
      { call: "send_message", args: { text: "It's $50 per class." } },
      { call: "schedule_follow_up", args: { reason: "answered price, grade unknown: ask grade" } },
    ]);
    app.messages.parentTexts(PARENT, "How much is it?");
    await app.waitForThread(contactId, "question recorded", (t) => messagesOf(t).length === 3);
    app.advanceClock(6);
    await app.waitForTexts(PARENT, 3);
    await app.waitForThread(contactId, "first follow-up scheduled", (t) =>
      eventsOf(t).includes("follow_up_scheduled"),
    );

    app.openai.planTurn([
      {
        call: "schedule_follow_up",
        args: { reason: "answered follow-up question, grade unknown: ask grade" },
      },
    ]);
    app.messages.parentTexts(PARENT, "ok");
    await app.waitForThread(contactId, "flat ok recorded", (t) => messagesOf(t).length === 5);
    app.advanceClock(6);
    await app.waitForThread(
      contactId,
      "second follow-up scheduled silently",
      (t) => eventsOf(t).filter((e) => e === "follow_up_scheduled").length === 2,
    );
    expect(app.messages.textsTo(PARENT)).toHaveLength(3);

    app.openai.planTurn([
      {
        call: "send_message",
        args: {
          text: "I want to make sure this would be a good fit. What grade is your child in?",
        },
      },
      { call: "schedule_follow_up", args: { reason: "should be refused" } },
    ]);
    app.advanceClock(155);
    await app.waitForTexts(PARENT, 4);
    await until("chained follow-up refusal recorded", () =>
      db()
        .query<{ output: string | null }, []>(
          "SELECT output FROM tool_calls WHERE name = 'schedule_follow_up' ORDER BY rowid DESC LIMIT 1",
        )
        .get()
        ?.output?.startsWith("Refused:")
        ? true
        : null,
    );
    const followUpPrompt = app.openai.requests
      .at(-1)
      ?.input.find(
        (item) => item.role === "system" && item.content?.[0]?.text.includes("2.5 minutes passed"),
      );
    expect(followUpPrompt?.content?.[0]?.text).toContain(
      "answered follow-up question, grade unknown: ask grade",
    );

    const otherId = await app.addLead(STRANGER);
    await app.waitForTexts(STRANGER, 2);
    app.openai.planTurn([
      { call: "send_message", args: { text: "Four classes." } },
      { call: "schedule_follow_up", args: { reason: "answered length" } },
    ]);
    app.messages.parentTexts(STRANGER, "How long is it?");
    await app.waitForThread(
      otherId,
      "stranger question recorded",
      (t) => messagesOf(t).length === 3,
    );
    app.advanceClock(6);
    await app.waitForTexts(STRANGER, 3);
    await app.waitForThread(otherId, "stranger follow-up scheduled", (t) =>
      eventsOf(t).includes("follow_up_scheduled"),
    );

    await app.post(`/api/contacts/${otherId}/take-over`);
    app.advanceClock(200);
    await settle();
    expect(app.messages.textsTo(STRANGER)).toHaveLength(3);
    expect(app.messages.textsTo(PARENT)).toHaveLength(4);
  });

  test("an unanswered lead gets one next-day nudge in the opposite local time window, while a replied lead never gets nudged", async () => {
    expect(nextDayNudgeIso("2026-12-04T20:00:00Z", "America/Chicago")).toBe(
      "2026-12-05T16:30:00.000Z",
    );
    expect(nextDayNudgeIso("2026-12-04T16:00:00Z", "America/Chicago")).toBe(
      "2026-12-05T23:00:00.000Z",
    );
    expect(nextDayNudgeIso("2026-12-05T20:00:00Z", "America/Chicago")).toBe(
      "2026-12-06T18:30:00.000Z",
    );

    const app = await start();
    await app.put("/api/reply-mode", { mode: "auto" });
    const silentId = await app.addLead(PARENT, "en", "Sarah Kim");
    const repliedId = await app.addLead(STRANGER, "ko");
    const koCount = greeting("ko").length;
    await app.waitForTexts(PARENT, 2);
    await app.waitForTexts(STRANGER, koCount);
    await app.waitForThread(
      silentId,
      "first message delivered",
      (t) => messagesOf(t).length === 2 && messagesOf(t).every((m: any) => m.delivery === "sent"),
    );

    app.openai.planTurn([
      { call: "send_message", args: { text: "네, 목요일 오후 5시 어떠세요?" } },
    ]);
    app.messages.parentTexts(STRANGER, "네 시간 잡아볼게요");
    await app.waitForThread(
      repliedId,
      "replied parent stored",
      (t) => messagesOf(t).length === koCount + 1,
    );
    app.advanceClock(6);
    await app.waitForTexts(STRANGER, koCount + 1);

    const dueRow = db()
      .query<{ nudge_due_at: string | null }, [number]>(
        "SELECT nudge_due_at FROM contacts WHERE id = ?",
      )
      .get(silentId);
    expect(dueRow?.nudge_due_at).not.toBeNull();
    const waitSeconds = Math.max(
      1,
      Math.ceil((Date.parse(dueRow!.nudge_due_at!) - Date.now()) / 1000) + 5,
    );
    app.advanceClock(waitSeconds);

    const silentTexts = await app.waitForTexts(PARENT, 3);
    expect(silentTexts).toEqual([...greeting("en", "Sarah Kim"), nudgeFor("en", "Sarah Kim")]);
    await settle();
    expect(app.messages.textsTo(STRANGER)).toHaveLength(koCount + 1);

    await app.restart();
    app.advanceClock(3_600);
    await settle();
    expect(app.messages.textsTo(PARENT)).toHaveLength(3);
  });
});
