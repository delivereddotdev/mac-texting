import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vite-plus/test";
import { FakeMessages } from "../dev/messages-db.ts";
import { cannedReply, startModelStandIn, type ModelStandIn } from "../dev/openai.ts";
import { until } from "../dev/until.ts";
import type { Lead } from "./conversations/index.ts";
import type { Stoppable } from "./primitives.ts";

type Conversations = typeof import("./conversations/index.ts");

const FAKE_IMSG = join(import.meta.dirname, "..", "dev", "fake-imsg.ts");
const SLOW_PARENT = "+14695550134";
const NEW_PARENT = "+14695550177";

let dir: string;
let fake: FakeMessages;
let model: ModelStandIn;
let releaseModel: () => void;
let c: Conversations;
let running: Stoppable[] = [];

beforeEach(async () => {
  dir = mkdtempSync(join(tmpdir(), "demo-worker-"));
  const held = new Promise<void>((resolve) => (releaseModel = resolve));
  model = await startModelStandIn(async (body) => {
    await held;
    return cannedReply(body);
  });
  vi.stubEnv("TEXTING_DATA_DIR", dir);
  vi.stubEnv("TEXTING_IMSG_BIN", FAKE_IMSG);
  vi.stubEnv("TEXTING_BUSINESS_NUMBER", "+14695550100");
  vi.stubEnv("FAKE_IMSG_DB", join(dir, "messages.jsonl"));
  vi.stubEnv("OPENAI_API_KEY", "sk-test");
  vi.stubEnv("OPENAI_BASE_URL", model.url);
  fake = new FakeMessages(join(dir, "messages.jsonl"));

  vi.resetModules();
  c = await import("./conversations/index.ts");
  c.openConversations();
  const m = await import("./imessage/index.ts");
  const w = await import("./worker.ts");
  running = [m.startMessages()];
  await until("the watch to start", () => m.messagesStatus().watching);
  running.unshift(w.startWorker());
});

afterEach(async () => {
  releaseModel();
  for (const part of running) await part.stop();
  await model.close();
  vi.unstubAllEnvs();
  rmSync(dir, { recursive: true, force: true });
});

function addLead(id: string, phone: string): void {
  c.recordLead({
    id,
    phone,
    language: "en",
    submittedAt: new Date().toISOString(),
    consent: "ok",
  } as Lead);
}

describe("the worker", () => {
  it("greets a new parent while another parent's model call is still running", async () => {
    addLead("lead-slow", SLOW_PARENT);
    await until("the first greeting", () => fake.textsTo(SLOW_PARENT).length === 1);
    fake.parentTexts(SLOW_PARENT, "Is Saturday ok?");
    await until("the parent's text", () =>
      c.nextReport(100).conversations.some((s) => s.transcript.length === 2),
    );
    c.recordCommand({
      id: "cmd-1",
      issuedAt: new Date().toISOString(),
      kind: "take_over",
      phone: SLOW_PARENT,
    } as never);
    c.recordCommand({
      id: "cmd-2",
      issuedAt: new Date().toISOString(),
      kind: "hand_back",
      phone: SLOW_PARENT,
    } as never);
    await until("the model call to start", () => model.requests.length === 1);

    addLead("lead-new", NEW_PARENT);
    await until("the new parent's greeting", () => fake.textsTo(NEW_PARENT).length === 1, 8_000);
    expect(model.requests).toHaveLength(1);
    expect(fake.textsTo(SLOW_PARENT)).toHaveLength(1);
  });
});
