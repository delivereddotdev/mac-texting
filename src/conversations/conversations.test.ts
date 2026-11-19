import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { afterEach, beforeEach, describe, expect, it, vi } from "vite-plus/test";
import { Decision, Trace } from "../brain/index.ts";
import type { DecideWork, Lead, LeadHandle, MessageGuid, SendOutcome, Work } from "./index.ts";

/**
 * Behavior tests for the guarantees that live in conversations. They go through the public
 * verbs only, against a real SQLite file in a temp dir (TEXTING_DATA_DIR), with the clock moved by
 * vi.setSystemTime. "Restart" means opening a fresh module instance on the same file.
 */

type Conversations = typeof import("./index.ts");

const PHONE = "+14695550134";
const HANDLE = PHONE as LeadHandle;
const TRACE = Trace.parse({ knowledge: "k-test", prompt: "p-test", model: null, code: "c-test" });

let dir: string;
let c: Conversations;
let rowid = 5000;
let guids = 0;

async function restart(): Promise<Conversations> {
  vi.resetModules();
  const fresh = await import("./index.ts");
  fresh.openConversations();
  return fresh;
}

beforeEach(async () => {
  dir = mkdtempSync(join(tmpdir(), "demo-conversations-"));
  vi.stubEnv("TEXTING_DATA_DIR", dir);
  vi.useFakeTimers({ toFake: ["Date"] });
  vi.setSystemTime(new Date("2026-11-20T00:30:00Z"));
  c = await restart();
});

afterEach(() => {
  vi.useRealTimers();
  vi.unstubAllEnvs();
  rmSync(dir, { recursive: true, force: true });
});

function advance(seconds: number): void {
  vi.setSystemTime(new Date(Date.now() + seconds * 1000));
}

function iso(offsetSeconds = 0): string {
  return new Date(Date.now() + offsetSeconds * 1000).toISOString();
}

function lead(id: string, phone = PHONE): Lead {
  return {
    id,
    phone,
    language: "en",
    submittedAt: iso(),
    consent: "You agree that Demo Studio can text you.",
  } as Lead;
}

function say(text: string) {
  return {
    ok: true as const,
    decision: Decision.parse({ kind: "say", text, language: "en" }),
    trace: TRACE,
  };
}

function kinds(work: Work[]): string[] {
  return work.map((w) => w.kind);
}

function only<K extends Work["kind"]>(kind: K): Extract<Work, { kind: K }> {
  const found = c.due().filter((w): w is Extract<Work, { kind: K }> => w.kind === kind);
  expect(found).toHaveLength(1);
  return found[0]!;
}

function catchUp(): void {
  for (const w of c.due()) if (w.kind === "catch_up") c.recordCaughtUp(w);
}

function parentTexts(text: string, guid = `parent-${++guids}`, phone = PHONE): MessageGuid {
  c.observeRow(++rowid, {
    handle: phone as LeadHandle,
    guid: guid as MessageGuid,
    at: iso() as never,
    text,
    from: "parent",
    attachments: 0,
  });
  return guid as MessageGuid;
}

function fromOperatorAccount(text: string, viaBusinessNumber: boolean | null = true): MessageGuid {
  const guid = `mine-${++guids}` as MessageGuid;
  c.observeRow(++rowid, {
    handle: HANDLE,
    guid,
    at: iso() as never,
    text,
    from: "this_account",
    viaBusinessNumber,
  });
  return guid;
}

function decideAndSay(text: string): void {
  c.recordDecision(only("decide"), say(text));
}

function sendOnce(outcome: SendOutcome): void {
  const ticket = c.beginSend(only("send"));
  expect(ticket).not.toBeNull();
  c.finishSend(ticket!, outcome);
}

function sent(guid: string | null = null): SendOutcome {
  return { kind: "sent", guid: guid as MessageGuid | null };
}

function conversation() {
  return c.nextReport(100).conversations.find((s) => s.handle === HANDLE)!;
}

function alerts() {
  return c.nextReport(100).attention.map((a) => `${a.level}:${a.what.kind}`);
}

function greeted(): void {
  c.recordLead(lead("lead-1"));
  catchUp();
  decideAndSay("Hi! This is Demo Studio's AI assistant.");
  sendOnce(sent("greeting-guid"));
}

describe("never texted twice", () => {
  it("the same lead recorded twice gives one greeting", () => {
    c.recordLead(lead("lead-1"));
    c.recordLead(lead("lead-1"));
    catchUp();
    decideAndSay("Hi!");
    expect(kinds(c.due())).toEqual(["send"]);
    sendOnce(sent());
    expect(c.due()).toEqual([]);
    expect(conversation().transcript.map((e) => e.text)).toEqual(["Hi!"]);
  });

  it("a second lead from the same number gives no second greeting and one lead_again alert", () => {
    greeted();
    c.recordLead(lead("lead-2"));
    expect(c.due()).toEqual([]);
    expect(conversation().leadIds).toEqual(["lead-1", "lead-2"]);
    expect(alerts()).toEqual(["info:lead_again"]);
  });

  it("a crash after the attempt is recorded never sends again after restart", async () => {
    c.recordLead(lead("lead-1"));
    catchUp();
    decideAndSay("Hi!");
    expect(c.beginSend(only("send"))).not.toBeNull();

    c = await restart();
    advance(60);
    expect(c.due()).toEqual([]);

    advance(121);
    const handOff = only("hand_to_operator");
    c.handToOperator(handOff);
    c = await restart();
    advance(3600);
    expect(c.due()).toEqual([]);
    expect(conversation().floor).toMatchObject({ holder: "operator", why: "send_unconfirmed" });
    expect(conversation().transcript).toMatchObject([
      { from: "ai", text: "Hi!", confirmed: false },
    ]);
    expect(alerts()).toEqual(["urgent:send_unconfirmed"]);
  });

  it("an unknown outcome is settled by the echo: the send becomes sent and nothing is retried", () => {
    c.recordLead(lead("lead-1"));
    catchUp();
    decideAndSay("Hi!  there");
    sendOnce({ kind: "unknown", detail: "may_have_completed" });
    advance(30);
    expect(c.due()).toEqual([]);

    fromOperatorAccount("Hi! there");
    advance(600);
    expect(c.due()).toEqual([]);
    expect(conversation().floor).toEqual({ holder: "ai" });
    expect(conversation().firstTextAt).not.toBeNull();
    expect(conversation().transcript).toMatchObject([{ from: "ai", confirmed: true }]);
  });

  it("the echo of a text imsg already confirmed is ours, not Alex's", () => {
    greeted();
    c.observeRow(++rowid, {
      handle: HANDLE,
      guid: "greeting-guid" as MessageGuid,
      at: iso() as never,
      text: "Hi! This is Demo Studio's AI assistant.",
      from: "this_account",
      viaBusinessNumber: true,
    });
    expect(conversation().floor).toEqual({ holder: "ai" });
    expect(conversation().transcript.map((e) => e.from)).toEqual(["ai"]);
  });

  it("a parent's text while a send is in flight is answered only once that send settles", () => {
    c.recordLead(lead("lead-1"));
    catchUp();
    decideAndSay("Hi!");
    sendOnce({ kind: "unknown", detail: "may_have_completed" });
    parentTexts("Hello?");
    advance(60);
    expect(c.due()).toEqual([]);
    fromOperatorAccount("Hi!");
    expect(kinds(c.due())).toEqual(["decide"]);
  });

  it("a not_sent outcome is retried with a new attempt, and after the last one Alex is told", () => {
    c.recordLead(lead("lead-1"));
    catchUp();
    decideAndSay("Hi!");
    const notSent: SendOutcome = { kind: "not_sent", retryable: true, detail: "not_started" };
    sendOnce(notSent);
    expect(c.due()).toEqual([]);
    for (const wait of [5, 15, 30, 60, 120]) {
      advance(wait);
      sendOnce(notSent);
    }
    advance(3600);
    expect(c.due()).toEqual([]);
    expect(conversation().floor).toMatchObject({ holder: "operator", why: "send_failed" });
    expect(conversation().transcript).toEqual([]);
    expect(alerts()).toEqual(["urgent:send_failed"]);
  });

  it("a send that never started is not retried once Alex wrote during the attempt", () => {
    greeted();
    parentTexts("Can you do Sunday?");
    advance(20);
    decideAndSay("Sunday works!");
    const ticket = c.beginSend(only("send"))!;
    fromOperatorAccount("Let me check my calendar.");
    c.finishSend(ticket, { kind: "not_sent", retryable: true, detail: "not_started" });
    advance(3600);
    expect(c.due()).toEqual([]);
    expect(c.beginSend({ kind: "send", sendId: ticket.sendId })).toBeNull();
    expect(conversation().pending).toEqual([]);
  });

  it("a send that never started across a pause and resume is re-decided, not retried", () => {
    greeted();
    parentTexts("Can you do Sunday?");
    advance(20);
    decideAndSay("Sunday works!");
    const ticket = c.beginSend(only("send"))!;
    c.recordCommand({ id: "cmd-1", issuedAt: iso(), kind: "pause" } as never);
    c.recordCommand({ id: "cmd-2", issuedAt: iso(), kind: "resume" } as never);
    c.finishSend(ticket, { kind: "not_sent", retryable: true, detail: "not_started" });
    advance(3600);
    expect(kinds(c.due())).toEqual(["decide"]);
    expect(c.beginSend({ kind: "send", sendId: ticket.sendId })).toBeNull();
  });

  it("a not_sent outcome that retrying cannot fix goes to Alex at once", () => {
    c.recordLead(lead("lead-1"));
    catchUp();
    decideAndSay("Hi!");
    sendOnce({ kind: "not_sent", retryable: false, detail: "invalid params" });
    advance(3600);
    expect(c.due()).toEqual([]);
    expect(conversation().floor).toMatchObject({ holder: "operator", why: "send_failed" });
  });

  it("a replayed watch row (same GUID) changes nothing", () => {
    greeted();
    const guid = parentTexts("What does it cost?");
    const before = conversation();
    parentTexts("What does it cost?", guid);
    expect(conversation()).toEqual(before);
  });

  it("a decision for a turn the thread has moved past is recorded and sends nothing", () => {
    greeted();
    parentTexts("Is Saturday ok?");
    advance(20);
    const stale = only("decide");
    parentTexts("Actually, Sunday?");
    c.recordDecision(stale, say("Saturday works!"));
    expect(kinds(c.due())).toEqual([]);
    advance(20);
    expect(only("decide").view.messages.map((m) => m.text)).toContain("Actually, Sunday?");
  });

  it("two copies of the service racing for one send produce one ticket", async () => {
    c.recordLead(lead("lead-1"));
    catchUp();
    decideAndSay("Hi!");
    const work = only("send");
    const other = await restart();
    expect(other.beginSend(work)).not.toBeNull();
    expect(c.beginSend(work)).toBeNull();
  });
});

describe("Alex takes over", () => {
  it("an is_from_me row that matches no send of ours hands the floor to Alex", () => {
    greeted();
    parentTexts("Can you do Sunday?");
    fromOperatorAccount("Let me check my calendar.");
    advance(60);
    expect(c.due()).toEqual([]);
    expect(conversation().floor).toMatchObject({ holder: "operator", why: "operator_wrote" });
    expect(conversation().transcript.map((e) => e.from)).toEqual(["ai", "parent", "operator"]);
    expect(alerts()).toEqual(["info:operator_took_over"]);
  });

  it("Alex typing the AI's earlier words days later is Alex, not an echo", () => {
    c.recordLead(lead("lead-1"));
    catchUp();
    decideAndSay("See you Saturday!");
    sendOnce(sent());
    advance(3 * 24 * 3600);
    fromOperatorAccount("See you Saturday!");
    expect(conversation().floor).toMatchObject({ holder: "operator", why: "operator_wrote" });
    expect(conversation().transcript.map((e) => e.from)).toEqual(["ai", "operator"]);
  });

  it("a planned reply is cancelled when Alex writes before it goes out", () => {
    greeted();
    parentTexts("Can you do Sunday?");
    advance(20);
    decideAndSay("Sunday works!");
    const planned = only("send");
    fromOperatorAccount("Sunday is tricky, let me check.");
    expect(c.due()).toEqual([]);
    expect(c.beginSend(planned)).toBeNull();
    expect(conversation().pending).toEqual([]);
  });

  it("hand_back answers the parent's unanswered message once, and only once", () => {
    greeted();
    parentTexts("Can you do Sunday?");
    c.recordCommand({ id: "cmd-1", issuedAt: iso(), kind: "take_over", phone: PHONE } as never);
    advance(60);
    expect(c.due()).toEqual([]);

    c.recordCommand({ id: "cmd-2", issuedAt: iso(), kind: "hand_back", phone: PHONE } as never);
    decideAndSay("Sunday works!");
    sendOnce(sent());
    c.recordCommand({ id: "cmd-2", issuedAt: iso(), kind: "hand_back", phone: PHONE } as never);
    c.recordCommand({ id: "cmd-3", issuedAt: iso(), kind: "hand_back", phone: PHONE } as never);
    advance(600);
    expect(c.due()).toEqual([]);
  });

  it("hand_back after Alex answered waits for the parent's next message", () => {
    greeted();
    parentTexts("Can you do Sunday?");
    fromOperatorAccount("Sunday at 10 works.");
    c.recordCommand({ id: "cmd-1", issuedAt: iso(), kind: "hand_back", phone: PHONE } as never);
    advance(600);
    expect(c.due()).toEqual([]);
    expect(conversation().floor).toEqual({ holder: "ai" });
    parentTexts("Great, see you then");
    advance(20);
    expect(kinds(c.due())).toEqual(["decide"]);
  });

  it("pause cancels planned texts; resume re-decides from the current thread, not the old plan", () => {
    greeted();
    parentTexts("Is Saturday ok?");
    advance(20);
    const inFlight = only("decide");
    c.recordCommand({ id: "cmd-1", issuedAt: iso(), kind: "pause" } as never);
    c.recordDecision(inFlight, say("Saturday works!"));
    advance(600);
    expect(c.due()).toEqual([]);

    c.recordCommand({ id: "cmd-2", issuedAt: iso(), kind: "resume" } as never);
    const fresh = only("decide");
    expect(fresh.turn).not.toBe(inFlight.turn);
    c.recordDecision(fresh, say("Yes, Saturday at 10?"));
    sendOnce(sent());
    expect(conversation().transcript.map((e) => e.text)).toContain("Yes, Saturday at 10?");
    expect(conversation().transcript.map((e) => e.text)).not.toContain("Saturday works!");
  });

  it("pause stops a planned text from starting", () => {
    c.recordLead(lead("lead-1"));
    catchUp();
    decideAndSay("Hi!");
    const planned = only("send");
    c.recordCommand({ id: "cmd-1", issuedAt: iso(), kind: "pause" } as never);
    expect(c.due()).toEqual([]);
    expect(c.beginSend(planned)).toBeNull();
    expect(c.nextReport(1).status.pause).toMatchObject({ by: "operator" });

    c.recordCommand({ id: "cmd-2", issuedAt: iso(), kind: "resume" } as never);
    expect(kinds(c.due())).toEqual(["decide"]);
    expect(c.beginSend(planned)).toBeNull();
  });

  it("an echo from a number other than the business number pauses everything", () => {
    c.recordLead(lead("lead-1"));
    catchUp();
    decideAndSay("Hi!");
    sendOnce({ kind: "unknown", detail: "may_have_completed" });
    fromOperatorAccount("Hi!", false);
    expect(c.nextReport(1).status.pause).toMatchObject({ by: "service", why: "wrong_number" });
    expect(alerts()).toEqual(["urgent:wrong_number_paused"]);
    parentTexts("hello?");
    advance(600);
    expect(c.due()).toEqual([]);
  });

  it("an edit or unsend of the AI's own text is Alex stepping in; other edits are ignored", () => {
    greeted();
    parentTexts("Can you do Sunday?");
    c.observeChange({
      handle: HANDLE,
      guid: "parent-x" as MessageGuid,
      at: iso() as never,
      change: "edited",
    });
    advance(20);
    expect(kinds(c.due())).toEqual(["decide"]);
    c.observeChange({
      handle: HANDLE,
      guid: "greeting-guid" as MessageGuid,
      at: iso() as never,
      change: "unsent",
    });
    expect(c.due()).toEqual([]);
    expect(conversation().floor).toMatchObject({ holder: "operator", why: "operator_wrote" });
  });
});

describe("only leads", () => {
  it("observeRow with no message moves only the cursor; the events table stays empty", () => {
    c.observeRow(9001, null);
    c.observeRow(9002, null);
    expect(c.watchResumePoint()).toBe(9002);
    const db = new DatabaseSync(join(dir, "ledger.sqlite"));
    expect(db.prepare("SELECT count(*) AS n FROM events").get()).toEqual({ n: 0 });
    db.close();
  });

  it("a message from a number that is not a lead is not stored", () => {
    greeted();
    parentTexts("hi", "stranger-1", "+12145550199");
    expect(c.nextReport(100).conversations.map((s) => s.handle)).toEqual([HANDLE]);
    expect(conversation().transcript).toHaveLength(1);
  });

  it("a lead's messages from before the lead was submitted are not stored", () => {
    c.recordLead(lead("lead-1"));
    catchUp();
    c.observeRow(++rowid, {
      handle: HANDLE,
      guid: "old" as MessageGuid,
      at: iso(-3600) as never,
      text: "an old personal text",
      from: "parent",
      attachments: 0,
    });
    parentTexts("I just signed up");
    expect(conversation().transcript.map((e) => e.text)).toEqual(["I just signed up"]);
  });
});

describe("a new lead's chat is read from just before the lead", () => {
  it("the greeting waits for the catch-up, which starts at the watch cursor from before the lead", () => {
    c.observeRow(7000, null);
    advance(120);
    c.observeRow(7100, null);
    advance(30);
    c.recordLead(lead("lead-1"));
    const work = only("catch_up");
    expect(c.catchUpStart(work)).toBe(6999);
    expect(kinds(c.due())).toEqual(["catch_up"]);
    c.recordCaughtUp(work);
    expect(kinds(c.due())).toEqual(["decide"]);
  });

  it("a parent's text found by the catch-up is answered instead of a bare greeting", () => {
    c.recordLead(lead("lead-1"));
    parentTexts("Hi, I just filled in your form");
    catchUp();
    expect(c.due()).toEqual([]);
    advance(20);
    expect(only("decide").view.messages.map((m) => m.text)).toEqual([
      "Hi, I just filled in your form",
    ]);
  });
});

describe("the parent's pace", () => {
  it("two parent texts 10 s apart get one reply, 20 s after the second", () => {
    greeted();
    parentTexts("Hi");
    advance(10);
    parentTexts("Is Saturday ok?");
    advance(19);
    expect(c.due()).toEqual([]);
    advance(1);
    const work: DecideWork = only("decide");
    expect(work.view.messages.map((m) => m.text)).toEqual([
      "Hi! This is Demo Studio's AI assistant.",
      "Hi",
      "Is Saturday ok?",
    ]);
  });

  it("STOP ends the conversation and nothing more is ever planned", () => {
    greeted();
    parentTexts("STOP");
    parentTexts("hello?");
    c.recordCommand({ id: "cmd-1", issuedAt: iso(), kind: "hand_back", phone: PHONE } as never);
    c.recordCommand({ id: "cmd-2", issuedAt: iso(), kind: "resume" } as never);
    advance(3600);
    expect(c.due()).toEqual([]);
    expect(conversation().floor).toMatchObject({ holder: "nobody", why: "opted_out" });
    expect(alerts()).toEqual(["info:opted_out", "info:hand_back_refused"]);
  });
});

describe("the model failing", () => {
  it("failed decisions back off 10, 30 and 90 s, then Alex is told", () => {
    greeted();
    parentTexts("Is Saturday ok?");
    advance(20);
    const fail = { ok: false as const, error: "model unavailable" };
    c.recordDecision(only("decide"), fail);
    for (const wait of [10, 30, 90]) {
      advance(wait - 1);
      expect(c.due()).toEqual([]);
      advance(1);
      c.recordDecision(only("decide"), fail);
    }
    advance(3600);
    expect(c.due()).toEqual([]);
    expect(conversation().floor).toMatchObject({ holder: "operator", why: "ai_unavailable" });
    expect(alerts()).toEqual(["urgent:ai_unavailable"]);
  });
});

describe("decisions that end the AI's turn", () => {
  it("ask_operator sends the holding text once and gives Alex the floor with an urgent alert", () => {
    greeted();
    parentTexts("We live in Rockford. Sunday?");
    advance(20);
    c.recordDecision(only("decide"), {
      ok: true,
      decision: Decision.parse({
        kind: "ask_operator",
        note: "Wants Sunday in Rockford",
        text: "Alex will confirm shortly.",
        language: "en",
      }),
      trace: TRACE,
    });
    sendOnce(sent());
    expect(conversation().floor).toMatchObject({
      holder: "operator",
      why: "ai_asked",
      note: "Wants Sunday in Rockford",
    });
    expect(alerts()).toEqual(["urgent:ai_asked"]);
    parentTexts("Thanks");
    advance(60);
    expect(c.due()).toEqual([]);
  });
});

describe("reports to the site", () => {
  it("a backlog goes up in pages, and an unconfirmed page is sent again", () => {
    for (let i = 0; i < 25; i += 1) c.recordLead(lead(`lead-${i}`, `+1469555${String(1000 + i)}`));
    const first = c.nextReport(20);
    expect(first.conversations).toHaveLength(20);
    expect(c.nextReport(20)).toEqual(first);
    c.markReported(first.throughSeq);
    const second = c.nextReport(20);
    expect(second.conversations).toHaveLength(5);
    c.markReported(second.throughSeq);
    expect(c.nextReport(20).conversations).toEqual([]);
    expect(c.nextReport(20).status.oldestUngreeted).not.toBeNull();
  });

  it("the report cursor survives a restart and never moves backward", async () => {
    greeted();
    const page = c.nextReport(20);
    c.markReported(page.throughSeq);
    c.markReported(1 as never);
    c = await restart();
    expect(c.nextReport(20).conversations).toEqual([]);
  });
});
