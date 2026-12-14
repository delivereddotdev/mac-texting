import { setSystemTime } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { startService } from "../src/service.ts";
import { FakeCalendar } from "./fake-calendar.ts";
import { FakeMessages } from "./fake-imsg.ts";
import { startOpenAIStandIn } from "./openai.ts";
import { until } from "./until.ts";

export const REPO_ROOT = resolve(import.meta.dir, "..");

export type Reply = { status: number; body: any };

export type TestService = Awaited<ReturnType<typeof startTestService>>;

export async function startTestService(
  world: {
    openaiKey?: boolean;
    meta?: { baseUrl: string; accessToken: string; pixelId?: string };
    prepare?(fakes: { messages: FakeMessages; calendar: FakeCalendar }): void;
  } = {},
) {
  setSystemTime(new Date());
  const dir = mkdtempSync(join(tmpdir(), "demo-test-"));
  const messages = new FakeMessages(join(dir, "messages.jsonl"));
  const calendar = new FakeCalendar(join(dir, "calendar.json"));
  world.prepare?.({ messages, calendar });
  const openai = startOpenAIStandIn();
  Object.assign(process.env, {
    TEXTING_DATA_DIR: join(dir, "data"),
    TEXTING_CONTENT_DIR: REPO_ROOT,
    TEXTING_IMSG_BIN: join(REPO_ROOT, "dev/fake-imsg.ts"),
    TEXTING_CALENDAR_BIN: join(REPO_ROOT, "dev/fake-calendar.ts"),
    TEXTING_PORT: "0",
    TEXTING_TIMEZONE: "America/Chicago",
    TEXTING_QUIET_SECONDS: "5",
    TEXTING_FIRST_TEXT_DELAY_SECONDS: "0",
    TEXTING_SECRETS_FILE: join(dir, "no-secrets"),
    FAKE_IMSG_DB: messages.file,
    FAKE_CALENDAR_DB: calendar.file,
    FAKE_IMSG_BLOCKED_MS: "300",
    OPENROUTER_BASE_URL: openai.url,
    OPENROUTER_API_KEY: "sk-test",
  });
  delete process.env.UPSTASH_REDIS_REST_URL;
  delete process.env.UPSTASH_REDIS_REST_TOKEN;
  delete process.env.KV_REST_API_URL;
  delete process.env.KV_REST_API_TOKEN;
  delete process.env.TEXTING_LEADS_ENV_FILE;
  delete process.env.META_CAPI_ACCESS_TOKEN;
  delete process.env.META_CAPI_BASE_URL;
  delete process.env.META_PIXEL_ID;
  delete process.env.TEXTING_OPS_URL;
  delete process.env.OPS_API_KEY;
  if (world.meta) {
    process.env.META_CAPI_BASE_URL = world.meta.baseUrl;
    process.env.META_CAPI_ACCESS_TOKEN = world.meta.accessToken;
    if (world.meta.pixelId) process.env.META_PIXEL_ID = world.meta.pixelId;
  }
  if (world.openaiKey === false) delete process.env.OPENROUTER_API_KEY;

  let service = await startService();

  const call = async (method: string, path: string, body?: unknown): Promise<Reply> => {
    const response = await fetch(new URL(path, service.url), {
      method,
      headers: method === "GET" ? {} : { "content-type": "application/json" },
      body: body === undefined ? undefined : JSON.stringify(body),
    });
    const text = await response.text();
    return {
      status: response.status,
      body: response.headers.get("content-type")?.includes("json") ? JSON.parse(text) : text,
    };
  };

  const kit = {
    messages,
    calendar,
    openai,
    fetch: (path: string, init: RequestInit) => fetch(new URL(path, service.url), init),
    get: (path: string) => call("GET", path),
    post: (path: string, body?: unknown) => call("POST", path, body),
    put: (path: string, body: unknown) => call("PUT", path, body),
    thread: async (contactId: number) => (await call("GET", `/api/contacts/${contactId}`)).body,
    async addLead(phone: string, language?: string, name?: string): Promise<number> {
      const reply = await call("POST", "/api/leads", {
        phone,
        ...(language === undefined ? {} : { language }),
        ...(name === undefined ? {} : { name }),
      });
      if (reply.status !== 200) throw new Error(`lead refused: ${reply.status}`);
      return reply.body.contactId as number;
    },
    async waitForThread(contactId: number, what: string, check: (thread: any) => boolean) {
      return until(what, async () => {
        const thread = await kit.thread(contactId);
        return check(thread) ? thread : null;
      });
    },
    async waitForTexts(phone: string, count: number): Promise<string[]> {
      return until(`${count} texts to the parent`, () => {
        const texts = messages.textsTo(phone);
        return texts.length >= count ? texts : null;
      });
    },
    advanceClock(seconds: number): void {
      setSystemTime(new Date(Date.now() + seconds * 1000));
    },
    async restart(): Promise<void> {
      await service.stop();
      service = await startService();
    },
    async stop(): Promise<void> {
      await service.stop();
      await openai.stop();
      setSystemTime();
      rmSync(dir, { recursive: true, force: true });
    },
  };
  try {
    await until("Messages to be readable or reported", async () => {
      const state = (await call("GET", "/api/state")).body;
      return state.health.messagesRead !== "down";
    });
  } catch (error) {
    await kit.stop();
    throw error;
  }
  return kit;
}

export function messagesOf(thread: any): any[] {
  return thread.timeline.filter((item: any) => item.kind === "message");
}

export function eventsOf(thread: any): string[] {
  return thread.timeline
    .filter((item: any) => item.kind === "event")
    .map((item: any) => item.event);
}
