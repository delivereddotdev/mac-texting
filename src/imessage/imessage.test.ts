import { mkdtempSync, readdirSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vite-plus/test";
import { FakeMessages } from "../../dev/messages-db.ts";
import { until } from "../../dev/until.ts";
import { Decision, Trace } from "../brain/index.ts";
import type { Lead, SendTicket } from "../conversations/index.ts";
import type { Stoppable } from "../primitives.ts";

type Conversations = typeof import("../conversations/index.ts");
type Messages = typeof import("./index.ts");

const FAKE_IMSG = join(import.meta.dirname, "..", "..", "dev", "fake-imsg.ts");
const PHONE = "+14695550134";
const STRANGER = "+12145550199";

let dir: string;
let fake: FakeMessages;
let c: Conversations;
let m: Messages;
let running: Stoppable | null = null;

async function boot(): Promise<void> {
  vi.resetModules();
  c = await import("../conversations/index.ts");
  c.openConversations();
  m = await import("./index.ts");
}

async function start(): Promise<void> {
  running = m.startMessages();
  await until("the watch to start", () => m.messagesStatus().watching);
}

async function stop(): Promise<void> {
  await running?.stop();
  running = null;
}

beforeEach(async () => {
  dir = mkdtempSync(join(tmpdir(), "demo-imessage-"));
  vi.stubEnv("TEXTING_DATA_DIR", dir);
  vi.stubEnv("TEXTING_IMSG_BIN", FAKE_IMSG);
  vi.stubEnv("TEXTING_BUSINESS_NUMBER", "+14695550100");
  vi.stubEnv("FAKE_IMSG_DB", join(dir, "messages.jsonl"));
  fake = new FakeMessages(join(dir, "messages.jsonl"));
  await boot();
});

afterEach(async () => {
  await stop();
  vi.unstubAllEnvs();
  rmSync(dir, { recursive: true, force: true });
});

function addLead(): void {
  c.recordLead({
    id: "lead-1",
    phone: PHONE,
    language: "en",
    submittedAt: new Date().toISOString(),
    consent: "ok",
  } as Lead);
}

function transcript(): string[] {
  const conv = c.nextReport(100).conversations.find((s) => s.handle === PHONE);
  return conv?.transcript.map((e) => `${e.from}: ${e.text}`) ?? [];
}

function floor() {
  return c.nextReport(100).conversations.find((s) => s.handle === PHONE)?.floor;
}

function ticketFor(text: string): SendTicket {
  addLead();
  for (const w of c.due()) if (w.kind === "catch_up") c.recordCaughtUp(w);
  const decide = c.due().find((w) => w.kind === "decide");
  if (decide?.kind !== "decide") throw new Error("expected a decide job");
  c.recordDecision(decide, {
    ok: true,
    decision: Decision.parse({ kind: "say", text, language: "en" }),
    trace: Trace.parse({ knowledge: "k", prompt: "p", model: null, code: "c" }),
  });
  const send = c.due().find((w) => w.kind === "send");
  if (send?.kind !== "send") throw new Error("expected a send job");
  const ticket = c.beginSend(send);
  if (ticket === null) throw new Error("expected a ticket");
  return ticket;
}

function ledgerBytes(): string {
  return readdirSync(dir)
    .filter((f) => f.startsWith("ledger.sqlite"))
    .map((f) => readFileSync(join(dir, f), "latin1"))
    .join("");
}

describe("the privacy gate", () => {
  it("rows from Alex's other chats never reach the ledger; the lead's direct chat does", async () => {
    addLead();
    await start();
    fake.otherChat([STRANGER], "zebra personal text");
    fake.otherChat([PHONE, STRANGER], "zebra group text with the lead in it");
    fake.otherChat([STRANGER], "zebra reply from Alex to a friend", true);
    fake.parentTexts(PHONE, "Saturday works for us");
    const last = fake.read().rows.at(-1)!.id;
    await until("the cursor to pass every row", () => c.watchResumePoint() === last);

    expect(transcript()).toEqual(["parent: Saturday works for us"]);
    expect(ledgerBytes()).toContain("Saturday works for us");
    expect(ledgerBytes()).not.toContain("zebra");
  });
});

describe("surviving restarts", () => {
  it("after a restart the watch resumes from the saved row and misses nothing", async () => {
    addLead();
    await start();
    fake.parentTexts(PHONE, "one");
    await until("the first text", () => transcript().length === 1);
    await stop();

    fake.parentTexts(PHONE, "two");
    await boot();
    await start();
    await until("the text sent while down", () => transcript().length === 2);
    expect(transcript()).toEqual(["parent: one", "parent: two"]);
  });

  it("an overflow resubscribes from imsg's resume point and loses nothing", async () => {
    addLead();
    c.observeRow(999, null);
    for (let i = 0; i < 1100; i += 1) fake.otherChat([STRANGER], `noise ${i}`);
    fake.parentTexts(PHONE, "after the flood");
    const last = fake.read().rows.at(-1)!.id;
    await start();
    await until("every row after the overflow", () => c.watchResumePoint() === last, 20_000);
    expect(transcript()).toEqual(["parent: after the flood"]);
  });

  it("a dead imsg child is restarted and the watch comes back", async () => {
    const ticket = ticketFor("Hi!");
    await start();
    fake.planSend("crash");
    expect(await m.send(ticket)).toEqual({ kind: "unknown", detail: "no_reply_after_write" });
    await until("imsg to be noticed down", () => m.messagesStatus().child === "down");
    await until("the watch to come back", () => m.messagesStatus().watching);
    fake.parentTexts(PHONE, "still there?");
    await until("a text after the restart", () => transcript().includes("parent: still there?"));
  });
});

describe("sending", () => {
  it("a send goes out once, and its echo is recognized as ours", async () => {
    const ticket = ticketFor("Hi! This is Demo Studio's AI assistant.");
    await start();
    const outcome = await m.send(ticket);
    expect(outcome).toMatchObject({ kind: "sent", guid: expect.any(String) });
    c.finishSend(ticket, outcome);
    const last = fake.read().rows.at(-1)!.id;
    await until("the echo", () => c.watchResumePoint() === last);
    expect(fake.textsTo(PHONE)).toEqual(["Hi! This is Demo Studio's AI assistant."]);
    expect(transcript()).toEqual(["ai: Hi! This is Demo Studio's AI assistant."]);
    expect(floor()).toEqual({ holder: "ai" });
  });

  it("imsg's dispositions become the outcomes the rules act on", async () => {
    const ticket = ticketFor("Hi!");
    await start();
    fake.planSend("not_started");
    expect(await m.send(ticket)).toEqual({
      kind: "not_sent",
      retryable: true,
      detail: "not_started",
    });
    fake.planSend("deliver_unconfirmed");
    expect(await m.send(ticket)).toEqual({ kind: "unknown", detail: "may_have_completed" });
    expect(fake.textsTo(PHONE)).toEqual(["Hi!"]);
  });

  it("after a still_in_flight send the child is restarted, which unblocks imsg's send lane", async () => {
    const ticket = ticketFor("Hi!");
    await start();
    fake.planSend("still_in_flight");
    expect(await m.send(ticket)).toEqual({ kind: "unknown", detail: "still_in_flight" });
    await until("imsg to restart", () => m.messagesStatus().child === "down");
    await until("the watch to come back", () => m.messagesStatus().watching);
    expect(await m.send(ticket)).toMatchObject({ kind: "sent" });
  });

  it("it refuses to send while it cannot read the Messages database", async () => {
    const ticket = ticketFor("Hi!");
    fake.setDatabase(false);
    running = m.startMessages();
    await until("imsg's status", () => m.messagesStatus().lastStatusAt);
    expect(m.messagesStatus()).toMatchObject({ database: "unavailable", watching: false });
    expect(await m.send(ticket)).toEqual({
      kind: "not_sent",
      retryable: true,
      detail: "not_watching",
    });
    expect(fake.textsTo(PHONE)).toEqual([]);
  });

  it("Alex editing the AI's text in Messages takes the thread over", async () => {
    const ticket = ticketFor("Hi!");
    await start();
    c.finishSend(ticket, await m.send(ticket));
    const guid = fake.read().rows.at(-1)!.guid;
    fake.change(guid, "edited", "Hi! This is Alex.");
    await until("the floor to pass to Alex", () => floor()?.holder === "operator");
  });
});

describe("a replaced Messages database", () => {
  it("a send whose row is at or below the watch cursor restarts the watch and alerts Alex", async () => {
    await start();
    fake.otherChat([STRANGER], "in the backup");
    const backup = fake.read().rows.length;
    for (let i = 0; i < 5; i += 1) fake.otherChat([STRANGER], `lost in the restore ${i}`);
    const last = fake.read().rows.at(-1)!.id;
    await until("the cursor to pass every row", () => c.watchResumePoint() === last);

    fake.restoreBackup(backup);
    const ticket = ticketFor("Hi!");
    c.finishSend(ticket, await m.send(ticket));
    expect(c.nextReport(100).attention.map((a) => `${a.level}:${a.what.kind}`)).toContain(
      "urgent:messages_replaced",
    );
    fake.parentTexts(PHONE, "after the restore");
    await until("the parent's text after the restore", () =>
      transcript().includes("parent: after the restore"),
    );
  });
});

describe("catching up a new lead", () => {
  it("a parent's text that arrived before their lead is read once the lead is in", async () => {
    await start();
    fake.otherChat([STRANGER], "warm-up");
    fake.parentTexts(PHONE, "Hi, I just signed up");
    const last = fake.read().rows.at(-1)!.id;
    await until("the rows to pass the gate", () => c.watchResumePoint() === last);
    expect(transcript()).toEqual([]);

    addLead();
    const work = c.due().find((w) => w.kind === "catch_up");
    if (work?.kind !== "catch_up") throw new Error("expected a catch-up job");
    expect(await m.catchUp(work)).toBe("caught_up");
    expect(transcript()).toEqual(["parent: Hi, I just signed up"]);
    expect(ledgerBytes()).not.toContain("warm-up");
  });
});
