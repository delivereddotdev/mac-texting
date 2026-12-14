#!/usr/bin/env bun
import type { Subprocess } from "bun";
import { mkdtempSync, openSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { FakeCalendar } from "./fake-calendar.ts";
import { FakeMessages } from "./fake-imsg.ts";
import { startOpenAIStandIn, type OpenAIStandIn } from "./openai.ts";
import { until } from "./until.ts";

const REPO = resolve(import.meta.dir, "..");
const PARENT = "+14695550134";
const GREEN_PARENT = "+14695550177";
const realOpenAI =
  process.argv.includes("--real-openrouter") || process.argv.includes("--real-openai");

const dir = mkdtempSync(join(tmpdir(), "demo-walkthrough-"));
const messages = new FakeMessages(join(dir, "messages.jsonl"));
const calendar = new FakeCalendar(join(dir, "calendar.json"));
const standIn: OpenAIStandIn | null = realOpenAI ? null : startOpenAIStandIn();
const port = 4400 + Math.floor(Math.random() * 500);
const base = `http://127.0.0.1:${port}`;
const serviceLog = join(dir, "service.log");

if (realOpenAI && !process.env.OPENROUTER_API_KEY) {
  console.error("--real-openrouter needs OPENROUTER_API_KEY in the environment of this command.");
  process.exit(2);
}

const env: Record<string, string> = {
  PATH: process.env.PATH ?? "",
  HOME: process.env.HOME ?? "",
  TEXTING_DATA_DIR: join(dir, "data"),
  TEXTING_CONTENT_DIR: REPO,
  TEXTING_IMSG_BIN: join(REPO, "dev/fake-imsg.ts"),
  TEXTING_CALENDAR_BIN: join(REPO, "dev/fake-calendar.ts"),
  TEXTING_PORT: String(port),
  TEXTING_QUIET_SECONDS: "5",
  TEXTING_FIRST_TEXT_DELAY_SECONDS: "0",
  TEXTING_SECRETS_FILE: join(dir, "no-secrets"),
  FAKE_IMSG_DB: messages.file,
  FAKE_CALENDAR_DB: calendar.file,
  ...(standIn === null
    ? { OPENROUTER_API_KEY: process.env.OPENROUTER_API_KEY ?? "" }
    : { OPENROUTER_API_KEY: "sk-stand-in", OPENROUTER_BASE_URL: standIn.url }),
};

let service: Subprocess | null = null;

async function startServe(): Promise<void> {
  const log = openSync(serviceLog, "a");
  service = Bun.spawn(["bun", join(REPO, "src/main.ts"), "serve"], {
    env,
    stdout: log,
    stderr: log,
  });
  await until(
    "the service to answer",
    () =>
      api("GET", "/api/state")
        .then((r) => r.health.messagesRead === "ok")
        .catch(() => false),
    15_000,
  );
}

async function killServe(): Promise<void> {
  service?.kill("SIGKILL");
  await service?.exited;
}

async function api(method: string, path: string, body?: unknown): Promise<any> {
  const response = await fetch(`${base}${path}`, {
    method,
    headers: { "content-type": "application/json" },
    body: body === undefined ? undefined : JSON.stringify(body),
  });
  if (!response.ok) throw new Error(`${method} ${path} answered ${response.status}`);
  return response.json();
}

async function thread(contactId: number): Promise<any> {
  return api("GET", `/api/contacts/${contactId}`);
}

function aiTexts(t: any): any[] {
  return t.timeline.filter((item: any) => item.kind === "message" && item.author === "ai");
}

function step(text: string): void {
  console.log(`ok  ${text}`);
}

function expect(condition: boolean, what: string): void {
  if (!condition) throw new Error(`expected ${what}`);
}

async function parentTexts(contactId: number, text: string, phone = PARENT): Promise<void> {
  const before = (await thread(contactId)).timeline.length;
  messages.parentTexts(phone, text);
  await until(
    "the parent's text to be stored",
    async () => (await thread(contactId)).timeline.length > before,
  );
}

async function main(): Promise<void> {
  console.log(`working folder ${dir}`);
  await startServe();
  step(`serve is up on ${base}`);
  await api("PUT", "/api/reply-mode", { mode: "auto" });
  step("app-wide replies set to auto");

  const added = Bun.spawnSync(
    ["bun", join(REPO, "src/main.ts"), "add-lead", PARENT, "en", "--name", "Dana"],
    { env },
  );
  expect(added.exitCode === 0, "add-lead to succeed");
  const contactId = (await api("GET", "/api/contacts")).contacts[0].id as number;
  await until("both parts of the first message", () => messages.textsTo(PARENT).length === 2);
  step(`add-lead sent the two-part first message: "${messages.textsTo(PARENT).join(" / ")}"`);

  await parentTexts(
    contactId,
    "Hi! I'm Dana. My son Leo is in 3rd grade. What times do you have next week?",
  );
  const reply = await until(
    "the AI's reply",
    () => messages.textsTo(PARENT)[2],
    realOpenAI ? 90_000 : 15_000,
  );
  step(`the parent replied and the AI texted back: "${reply}"`);
  const afterFirstTurn = await thread(contactId);
  step(
    `thread authors: ${afterFirstTurn.timeline
      .filter((i: any) => i.kind === "message")
      .map((i: any) => i.author)
      .join(", ")}`,
  );
  step(`contact fields: ${JSON.stringify(afterFirstTurn.contact.fields)}`);

  if (realOpenAI) {
    await Bun.sleep(2_000);
    const final = await thread(contactId);
    for (const item of final.timeline)
      console.log(
        `    ${item.kind === "message" ? `${item.author}: ${item.text}` : `[${item.event}] ${item.text}`}`,
      );
    return;
  }
  if (standIn === null) return;

  await api("POST", `/api/contacts/${contactId}/take-over`);
  await parentTexts(contactId, "Actually, can Alex call me?");
  await Bun.sleep(7_000);
  expect(messages.textsTo(PARENT).length === 3, "no AI text while Alex holds the thread");
  step("take over: the parent texted and the AI stayed quiet");
  await api("POST", `/api/contacts/${contactId}/hand-back`);
  await until("the AI to answer after hand back", () => messages.textsTo(PARENT).length === 4);
  step("hand back: the AI answered the parent's waiting text");

  messages.planSend("hang");
  standIn.planTurn([{ call: "send_message", args: { text: "Tuesday at 4pm works for us." } }]);
  await parentTexts(contactId, "Is Tuesday at 4 ok?");
  await until(
    "imsg to have the AI's text in hand",
    () => messages.textsTo(PARENT).includes("Tuesday at 4pm works for us."),
    15_000,
  );
  await killServe();
  step("killed the service with SIGKILL while imsg had the AI's text in hand");
  await startServe();
  await Bun.sleep(4_000);
  const afterSendCrash = await thread(contactId);
  const tuesday = messages.textsTo(PARENT).filter((t) => t === "Tuesday at 4pm works for us.");
  expect(tuesday.length === 1, "the parent to get that text exactly once");
  expect(aiTexts(afterSendCrash).length === 3, "no second AI text for the same parent text");
  step(
    `after restart the text is "${aiTexts(afterSendCrash).at(-1).delivery}", sent once, and the turn was repaired without texting again`,
  );

  calendar.setDelay(4_000);
  standIn.planTurn([
    {
      call: "read_calendar",
      args: { from: "2026-11-23T00:00:00-06:00", to: "2026-11-28T00:00:00-06:00" },
    },
    { call: "send_message", args: { text: "This text belongs to the turn that was cut off." } },
  ]);
  standIn.planTurn([
    { call: "send_message", args: { text: "Sorry for the wait! Wednesday at 5pm is open too." } },
  ]);
  await parentTexts(contactId, "Any other times?");
  await until(
    "the turn to be reading the calendar",
    () =>
      standIn.requests.some((r) =>
        r.input.some((i) => i.content?.[0]?.text.includes("Any other times?")),
      ),
    15_000,
  );
  await Bun.sleep(1_000);
  await killServe();
  calendar.setDelay(0);
  step(
    "killed the service with SIGKILL in the middle of a turn, while the calendar was being read",
  );
  await startServe();
  await until("the repaired turn to answer", () => messages.textsTo(PARENT).length === 6, 20_000);
  await Bun.sleep(3_000);
  const texts = messages.textsTo(PARENT);
  expect(texts.length === 6, "exactly one answer to that parent text");
  expect(
    !texts.includes("This text belongs to the turn that was cut off."),
    "the cut-off turn's text never to go out",
  );
  const repairedInput =
    standIn.requests.at(-2)?.input.map((i) => i.content?.[0]?.text ?? i.output ?? "") ?? [];
  expect(
    repairedInput.some((t) => t.includes("Your previous turn was cut off")),
    "the rerun to be told about the cut",
  );
  step(`after restart the turn was repaired and answered once: "${texts.at(-1)}"`);

  messages.planSend("messages_decides_later");
  standIn.planTurn([{ call: "send_message", args: { text: "See you Wednesday!" } }]);
  await parentTexts(contactId, "Wednesday works.");
  await until(
    "imsg to have taken the text",
    () => messages.textsTo(PARENT).includes("See you Wednesday!"),
    15_000,
  );
  await Bun.sleep(3_000);
  expect(
    aiTexts(await thread(contactId)).at(-1).delivery === "sending",
    "the text to wait for Messages to decide",
  );
  await killServe();
  step(
    "killed the service with SIGKILL while it waited for Messages to say whether the text went out",
  );
  await startServe();
  await Bun.sleep(4_000);
  const afterWaitCrash = await thread(contactId);
  expect(
    aiTexts(afterWaitCrash).at(-1).delivery === "in_doubt",
    "the text to be in doubt after the restart",
  );
  expect(
    messages.textsTo(PARENT).filter((t) => t === "See you Wednesday!").length === 1,
    "the parent to get that text exactly once",
  );
  step(
    `after restart that text is "${aiTexts(afterWaitCrash).at(-1).delivery}" and was not sent again`,
  );

  messages.hasNoIMessage(GREEN_PARENT);
  const addedGreen = Bun.spawnSync(
    ["bun", join(REPO, "src/main.ts"), "add-lead", GREEN_PARENT, "en"],
    { env },
  );
  expect(addedGreen.exitCode === 0, "add-lead to succeed for the parent without iMessage");
  const greenId = (await api("GET", "/api/contacts")).contacts.find(
    (c: any) => c.phone === GREEN_PARENT,
  ).id as number;
  await until(
    "the blue first message to the parent without iMessage",
    () => messages.sendsTo(GREEN_PARENT).length === 1,
  );
  await Bun.sleep(1_000);
  await killServe();
  step(
    "killed the service with SIGKILL during the minute it waits for a blue text to show delivered",
  );
  await startServe();
  await Bun.sleep(4_000);
  const afterBlueWaitCrash = await thread(greenId);
  expect(
    afterBlueWaitCrash.timeline.find((i: any) => i.kind === "message").delivery === "in_doubt",
    "the first message to be in doubt",
  );
  expect(messages.sendsTo(GREEN_PARENT).length === 1, "no green copy after the restart");
  step("after restart that first message is in doubt, and no green copy went out");

  messages.planSend("deliver");
  messages.planSend("hang");
  standIn.planTurn([{ call: "send_message", args: { text: "Thursday at 5pm is open." } }]);
  await parentTexts(greenId, "Do you have Thursday?", GREEN_PARENT);
  await until(
    "imsg to have the green text in hand",
    () => messages.sendsTo(GREEN_PARENT).some((s) => s.service === "SMS"),
    15_000,
  );
  await killServe();
  step(
    "killed the service with SIGKILL after blue failed and while imsg had the green copy in hand",
  );
  await startServe();
  await Bun.sleep(4_000);
  const thursday = messages
    .sendsTo(GREEN_PARENT)
    .filter((s) => s.text === "Thursday at 5pm is open.")
    .map((s) => s.service);
  expect(
    JSON.stringify(thursday) === JSON.stringify(["iMessage", "SMS"]),
    "one blue and one green attempt, never a third",
  );
  expect(
    aiTexts(await thread(greenId)).at(-1).delivery === "in_doubt",
    "that text to be in doubt after the restart",
  );
  step(
    `after restart that text is in doubt and went out ${thursday.join(" then ")}, never a third time`,
  );

  const conversation =
    standIn.requests.findLast((r) =>
      r.input.some((i) => i.content?.[0]?.text.includes("Wednesday works.")),
    )?.input ?? [];
  const calls = conversation.filter((i) => i.type === "function_call").length;
  const outputs = conversation.filter((i) => i.type === "function_call_output").length;
  expect(calls === outputs && calls > 0, "every tool call in the conversation to have a result");
  step(`conversation history is usable: ${calls} tool calls, ${outputs} results`);
  step(`texts the parent received: ${messages.textsTo(PARENT).length}`);
}

try {
  await main();
  await killServe();
  rmSync(dir, { recursive: true, force: true });
  console.log("walkthrough passed");
} catch (error) {
  console.error(`walkthrough FAILED: ${error instanceof Error ? error.message : String(error)}`);
  console.error(`service log: ${serviceLog}`);
  process.exitCode = 1;
} finally {
  await killServe();
  await standIn?.stop();
}
