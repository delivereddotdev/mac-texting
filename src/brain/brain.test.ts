import { cpSync, mkdtempSync, readdirSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vite-plus/test";
import { startModelStandIn, type ModelStandIn, type StandInReply } from "../../dev/openai.ts";
import type { ConversationView } from "./index.ts";

type Brain = typeof import("./index.ts");

const REPO = join(import.meta.dirname, "..", "..");
let root: string;
let data: string;
let model: ModelStandIn;
let replies: StandInReply[];

async function brain(): Promise<Brain> {
  vi.resetModules();
  return import("./index.ts");
}

function view(overrides: Partial<ConversationView> = {}): ConversationView {
  return {
    siteLanguage: "ko",
    now: "2026-11-20T00:40:00.000Z",
    messages: [],
    ...overrides,
  } as ConversationView;
}

const PRICE_QUESTION = view({
  messages: [
    {
      from: "ai",
      text: "안녕하세요! Demo Studio의 AI 어시스턴트입니다.",
      at: "2026-11-20T00:31:05.000Z",
    },
    {
      from: "parent",
      text: "8학년이에요. 수업료가 얼마예요?",
      at: "2026-11-20T00:39:30.000Z",
      attachments: 2,
    },
    { from: "operator", text: "I'll call you tonight.", at: "2026-11-20T00:39:50.000Z" },
  ],
} as unknown as Partial<ConversationView>);

beforeEach(async () => {
  root = mkdtempSync(join(tmpdir(), "demo-brain-root-"));
  data = mkdtempSync(join(tmpdir(), "demo-brain-data-"));
  cpSync(join(REPO, "knowledge"), join(root, "knowledge"), { recursive: true });
  cpSync(join(REPO, "prompt"), join(root, "prompt"), { recursive: true });
  replies = [];
  model = await startModelStandIn(() => replies.shift() ?? { status: 500 });
  vi.stubEnv("TEXTING_ROOT", root);
  vi.stubEnv("TEXTING_DATA_DIR", data);
  vi.stubEnv("OPENAI_API_KEY", "sk-test");
  vi.stubEnv("OPENAI_BASE_URL", model.url);
});

afterEach(async () => {
  vi.unstubAllEnvs();
  await model.close();
  rmSync(root, { recursive: true, force: true });
  rmSync(data, { recursive: true, force: true });
});

describe("the greeting", () => {
  it("is the site language's template, with no model call", async () => {
    const { decide } = await brain();
    const { decision, trace } = await decide(view());
    expect(decision).toEqual({
      kind: "say",
      text: "안녕하세요! Demo Studio의 AI 어시스턴트입니다. Alex 선생님의 무료 수업을 신청해 주셔서 감사합니다. 자녀분이 몇 학년인가요? 댁에서 한 시간 수업하기 좋은 요일도 알려주세요.",
      language: "ko",
    });
    expect(trace).toMatchObject({ model: null });
    expect(trace.knowledge).toMatch(/^k-[0-9a-f]{12}$/);
    expect(trace.prompt).toMatch(/^p-[0-9a-f]{12}$/);
    expect(trace.code).toMatch(/^c-[0-9a-f]{12}$/);
    expect(model.requests).toEqual([]);
  });

  it("falls back from a regional tag to its base language, and from an unknown one to English", async () => {
    const { decide } = await brain();
    const zh = await decide(view({ siteLanguage: "zh-Hant" as never }));
    const es = await decide(view({ siteLanguage: "es" as never }));
    expect(zh.decision).toMatchObject({ language: "zh" });
    expect(es.decision).toMatchObject({ language: "en", text: expect.stringMatching(/^Hi!/) });
  });
});

describe("a reply from the model", () => {
  it("sends the whole knowledge base, the local time and the transcript, and returns the parsed decision", async () => {
    replies.push({
      json: {
        action: "say",
        message: "첫 수업은 무료입니다. 어느 요일이 좋으세요?",
        language: "ko",
        note_for_operator: null,
        lesson: null,
      },
    });
    const { decide } = await brain();
    const { decision, trace } = await decide(PRICE_QUESTION);

    expect(decision).toEqual({
      kind: "say",
      text: "첫 수업은 무료입니다. 어느 요일이 좋으세요?",
      language: "ko",
    });
    expect(trace.model).toBe("gpt-6.2-sol");
    const [request] = model.requests;
    expect(request?.model).toBe("gpt-6.2-sol");
    expect(request?.store).toBe(false);
    expect(request?.text.format.name).toBe("decision");
    expect(request?.instructions).toContain("You are Demo Studio's AI assistant.");
    expect(request?.instructions).toContain("## business.md");
    expect(request?.instructions).toContain("Do not quote prices by text.");
    expect(request?.instructions).not.toContain("# What the texting AI knows");
    expect(request?.instructions).toContain("Thursday, Nov 19, 2026, 6:40 PM");
    expect(request?.instructions).toContain('The parent picked "ko"');
    expect(request?.input).toEqual([
      { role: "assistant", content: "안녕하세요! Demo Studio의 AI 어시스턴트입니다." },
      { role: "user", content: "8학년이에요. 수업료가 얼마예요? [sent 2 photos or files]" },
      { role: "assistant", content: "(Alex, the owner, wrote this himself) I'll call you tonight." },
    ]);
  });

  it("maps ask_operator and arranged to their decisions", async () => {
    const lesson = { when: "Sat Nov 22, 10:00 am", where: "Springfield", child: "8th grade", notes: "" };
    replies.push(
      {
        json: {
          action: "ask_operator",
          message: "Alex will confirm.",
          language: "en",
          note_for_operator: "Sunday in Rockford",
          lesson: null,
        },
      },
      {
        json: {
          action: "arranged",
          message: "See you Saturday!",
          language: "en",
          note_for_operator: null,
          lesson,
        },
      },
    );
    const { decide } = await brain();
    expect((await decide(PRICE_QUESTION)).decision).toEqual({
      kind: "ask_operator",
      note: "Sunday in Rockford",
      text: "Alex will confirm.",
      language: "en",
    });
    expect((await decide(PRICE_QUESTION)).decision).toEqual({
      kind: "arranged",
      lesson,
      text: "See you Saturday!",
      language: "en",
    });
  });

  it("a reply that does not make a valid decision is an error, not a guess", async () => {
    replies.push({
      json: { action: "say", message: null, language: "ko", note_for_operator: null, lesson: null },
    });
    const { decide, brainStatus } = await brain();
    await expect(decide(PRICE_QUESTION)).rejects.toThrow();
    expect(brainStatus().lastError).not.toBeNull();
  });

  it("a failing API is an error, and the next good reply clears it", async () => {
    replies.push(
      { status: 400 },
      {
        json: {
          action: "stay_quiet",
          message: null,
          language: "ko",
          note_for_operator: "said thanks",
          lesson: null,
        },
      },
    );
    const { decide, brainStatus } = await brain();
    await expect(decide(PRICE_QUESTION)).rejects.toThrow();
    expect(brainStatus().lastError).not.toBeNull();
    expect((await decide(PRICE_QUESTION)).decision).toEqual({
      kind: "stay_quiet",
      reason: "said thanks",
    });
    expect(brainStatus()).toMatchObject({ lastError: null, model: "gpt-6.2-sol" });
  });
});

describe("knowledge versions", () => {
  it("change with any knowledge file, and the full text of each version is saved once", async () => {
    const before = await (await brain()).decide(view());
    writeFileSync(join(root, "knowledge", "faq.md"), "# Questions parents ask\n\nNew answer.\n");
    const after = await (await brain()).decide(view());
    expect(after.trace.knowledge).not.toBe(before.trace.knowledge);
    expect(after.trace.prompt).toBe(before.trace.prompt);
    expect(readdirSync(join(data, "versions")).sort()).toEqual(
      [
        `${before.trace.knowledge}.json`,
        `${after.trace.knowledge}.json`,
        `${before.trace.prompt}.json`,
      ].sort(),
    );
  });

  it("a knowledge folder without the English greeting fails to load", async () => {
    rmSync(join(root, "knowledge", "greetings", "en.md"));
    const { decide } = await brain();
    await expect(decide(view())).rejects.toThrow("greetings/en.md");
  });
});
