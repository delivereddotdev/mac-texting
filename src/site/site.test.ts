import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vite-plus/test";
import { startDevSite, type DevSite } from "../../dev/site.ts";
import { Decision, Trace } from "../brain/index.ts";

/**
 * site.syncOnce against the dev site (dev/site.ts): a real HTTP server that implements the
 * website's half of the contract and validates every request against contract.ts.
 */

type Conversations = typeof import("../conversations/index.ts");
type Site = typeof import("./index.ts");

const PHONE = "+14695550134";
const SECRET = "test-secret";

let dir: string;
let site: DevSite;
let c: Conversations;
let s: Site;

beforeEach(async () => {
  dir = mkdtempSync(join(tmpdir(), "demo-site-"));
  site = await startDevSite({ secret: SECRET });
  vi.stubEnv("TEXTING_DATA_DIR", dir);
  vi.stubEnv("TEXTING_SITE_URL", site.url);
  vi.stubEnv("TEXTING_SITE_SECRET", SECRET);
  vi.stubEnv("OPENAI_API_KEY", "sk-test");
  vi.resetModules();
  c = await import("../conversations/index.ts");
  c.openConversations();
  s = await import("./index.ts");
});

afterEach(async () => {
  vi.unstubAllEnvs();
  await site.close();
  rmSync(dir, { recursive: true, force: true });
});

describe("leads and commands in", () => {
  it("a lead on the site is recorded once, reported back, and acked on the next call", async () => {
    site.addLead(PHONE, "ko");
    await s.syncOnce();
    expect(site.state().conversations[PHONE]).toMatchObject({
      siteLanguage: "ko",
      holder: "ai",
      greetedAt: null,
      messages: [],
    });
    expect(site.state().leads[0]?.takenAt).toBeNull();
    await s.syncOnce();
    expect(site.state().leads[0]?.takenAt).not.toBeNull();
    expect(site.state().conversations[PHONE]?.leadIds).toHaveLength(1);
  });

  it("Alex's pause and resume reach the service and show in its health", async () => {
    site.command({ kind: "pause" });
    await s.syncOnce();
    expect(site.state().health?.paused).toMatchObject({ by: "operator", why: "operator_paused" });
    site.command({ kind: "resume" });
    await s.syncOnce();
    await s.syncOnce();
    expect(site.state().health?.paused).toBeNull();
    expect(site.state().commands.every((cmd) => cmd.takenAt !== null)).toBe(true);
  });

  it("a lead the service cannot read is acked and raised to Alex once, and the rest still come in", async () => {
    site.addRawLead({
      id: "bad-1",
      phone: "469-555-0134",
      language: "en",
      submittedAt: "yesterday",
      consent: "",
    });
    site.addLead(PHONE);
    await s.syncOnce();
    await s.syncOnce();
    expect(Object.keys(site.state().conversations)).toEqual([PHONE]);
    expect(site.state().leads.every((l) => l.takenAt !== null)).toBe(true);
    expect(site.state().pushes).toHaveLength(1);
    expect(site.state().pushes[0]).toContain("bad-1");
    expect(site.state().pushes[0]).not.toContain("469-555-0134");
  });

  it("a wrong secret stores nothing", async () => {
    vi.stubEnv("TEXTING_SITE_SECRET", "wrong");
    vi.resetModules();
    c = await import("../conversations/index.ts");
    c.openConversations();
    s = await import("./index.ts");
    site.addLead(PHONE);
    await expect(s.syncOnce()).rejects.toThrow("401");
    expect(c.nextReport(20).conversations).toEqual([]);
    expect(site.state().lastReportAt).toBeNull();
  });
});

describe("reports out", () => {
  it("the report carries each message labeled with its trace, and an urgent alert is pushed once", async () => {
    site.addLead(PHONE);
    await s.syncOnce();
    for (const w of c.due()) if (w.kind === "catch_up") c.recordCaughtUp(w);
    const decide = c.due().find((w) => w.kind === "decide");
    if (decide?.kind !== "decide") throw new Error("expected a decide job");
    c.recordDecision(decide, {
      ok: true,
      decision: Decision.parse({
        kind: "ask_operator",
        note: "asks about Sunday lessons in Rockford",
        text: "Alex will confirm shortly.",
        language: "en",
      }),
      trace: Trace.parse({ knowledge: "k-1", prompt: "p-1", model: "gpt-6.2-sol", code: "c-1" }),
    });
    const send = c.due().find((w) => w.kind === "send");
    if (send?.kind !== "send") throw new Error("expected a send job");
    c.finishSend(c.beginSend(send)!, { kind: "sent", guid: null });
    await s.syncOnce();
    await s.syncOnce();

    expect(site.state().conversations[PHONE]).toMatchObject({
      holder: "operator",
      why: "ai_asked",
      note: "asks about Sunday lessons in Rockford",
      messages: [
        {
          from: "ai",
          text: "Alex will confirm shortly.",
          confirmed: true,
          trace: { knowledge: "k-1", prompt: "p-1", model: "gpt-6.2-sol", code: "c-1" },
        },
      ],
    });
    expect(site.state().conversations[PHONE]?.greetedAt).not.toBeNull();
    expect(site.state().pushes).toEqual([
      "AI needs you with +1 469-555-0134: asks about Sunday lessons in Rockford",
    ]);
  });

  it("every sync is a heartbeat with health, even when nothing changed", async () => {
    await s.syncOnce();
    const first = site.state().lastReportAt;
    await new Promise((resolve) => setTimeout(resolve, 5));
    await s.syncOnce();
    expect(site.state().lastReportAt).not.toBe(first);
    expect(site.state().health).toMatchObject({
      code: expect.stringMatching(/^c-/),
      messages: { child: "down", watching: false },
      ai: { model: "gpt-6.2-sol", knowledge: expect.stringMatching(/^k-/) },
      counts: { open: 0, needsOperator: 0 },
    });
    expect(site.watchdog()).toEqual([]);
  });

  it("a backlog goes up in pages of 20", async () => {
    for (let i = 0; i < 25; i += 1) site.addLead(`+1469555${1000 + i}`);
    await s.syncOnce();
    expect(Object.keys(site.state().conversations)).toHaveLength(20);
    await s.syncOnce();
    expect(Object.keys(site.state().conversations)).toHaveLength(25);
  });
});
