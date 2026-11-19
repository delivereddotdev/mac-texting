import { spawn, type ChildProcess } from "node:child_process";
import { closeSync, mkdtempSync, openSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { setTimeout as sleep } from "node:timers/promises";
import { fileURLToPath } from "node:url";
import { FakeMessages } from "./messages-db.ts";
import { startModelStandIn } from "./openai.ts";
import { startDevSite } from "./site.ts";
import { until } from "./until.ts";

/**
 * The whole service, end to end: `node src/main.ts` as a real process, against the dev site,
 * the fake imsg and the OpenAI stand-in. `vp run e2e` runs it; it takes about two minutes,
 * because the service waits 20 s of parent silence before each reply and syncs every 15 s.
 *
 * It proves, in order: a second copy refuses to start; a new lead gets one greeting; a parent's
 * reply gets one answer; a text Alex types silences the AI; "Hand back" brings it back for one
 * answer; killing the service in the middle of a send and starting it again sends nothing twice;
 * the service's log holds no phone number or message text; SIGTERM stops it cleanly.
 */

const REPO = fileURLToPath(new URL("..", import.meta.url));
const PHONE = "+14695550134";
const BUSINESS = "+14695550100";
const SECRET = "e2e-secret";
const GREETING = readFileSync(join(REPO, "knowledge", "greetings", "en.md"), "utf8").trim();

const PARENT_1 = "My son is in 8th grade. Is Saturday morning possible?";
const PARENT_2 = "Great, thanks! What should we have ready?";
const PARENT_3 = "One last thing: is parking easy?";
const ALEX = "Hi, this is Alex. Saturday at 10 works, see you then.";
const REPLIES: Record<string, string> = {
  [PARENT_1]: "Saturday morning works! What's your address, so Alex can come to you?",
  [PARENT_2]: "Just a laptop and a quiet table. Alex brings the rest.",
  [PARENT_3]: "Street parking is fine. See you Saturday!",
};

const dir = mkdtempSync(join(tmpdir(), "demo-e2e-"));
const logFile = join(dir, "service.log");
const fake = new FakeMessages(join(dir, "messages.jsonl"), BUSINESS);
const site = await startDevSite({ secret: SECRET });
const model = await startModelStandIn((body) => {
  const last = body.input.at(-1)?.content ?? "";
  return {
    json: {
      action: "say",
      message: REPLIES[last] ?? `Unexpected question: ${last}`,
      language: "en",
      note_for_operator: null,
      lesson: null,
    },
  };
});

const env = {
  ...process.env,
  TEXTING_SITE_URL: site.url,
  TEXTING_SITE_SECRET: SECRET,
  TEXTING_IMSG_BIN: join(REPO, "dev", "fake-imsg.ts"),
  TEXTING_BUSINESS_NUMBER: BUSINESS,
  OPENAI_API_KEY: "sk-e2e",
  OPENAI_BASE_URL: model.url,
  TEXTING_DATA_DIR: join(dir, "data"),
  FAKE_IMSG_DB: fake.file,
  FAKE_IMSG_ACCOUNT: BUSINESS,
};

function startService(): ChildProcess {
  const out = openSync(logFile, "a");
  const child = spawn(
    process.execPath,
    ["--disable-warning=ExperimentalWarning", join(REPO, "src", "main.ts")],
    {
      env,
      stdio: ["ignore", out, out],
    },
  );
  closeSync(out);
  return child;
}

function exited(child: ChildProcess): Promise<number | null> {
  return child.exitCode !== null
    ? Promise.resolve(child.exitCode)
    : new Promise((resolve) => child.once("exit", resolve));
}

function texts(): string[] {
  return fake.textsTo(PHONE);
}

function thread() {
  return site.state().conversations[PHONE];
}

function check(ok: boolean, what: string): void {
  if (!ok) throw new Error(`check failed: ${what}`);
}

async function step(name: string, run: () => Promise<string>): Promise<void> {
  const started = Date.now();
  const evidence = await run();
  console.log(`ok  ${name} (${Math.round((Date.now() - started) / 1000)} s). ${evidence}`);
}

let service = startService();
let failed = false;
try {
  await step("the service starts and checks in with the site", async () => {
    await until(
      "a heartbeat with the watch running",
      () => site.state().health?.messages.watching,
      30_000,
    );
    return `Health: Messages ${site.state().health?.messages.database}, AI model ${site.state().health?.ai.model}.`;
  });

  await step("a second copy refuses to start while the first runs", async () => {
    const second = spawn(
      process.execPath,
      ["--disable-warning=ExperimentalWarning", join(REPO, "src", "main.ts")],
      {
        env,
        stdio: ["ignore", "ignore", "pipe"],
      },
    );
    let stderr = "";
    second.stderr?.on("data", (chunk) => (stderr += String(chunk)));
    const code = await exited(second);
    check(
      code !== 0 && stderr.includes("already running"),
      "the second copy exits saying another is running",
    );
    return `It exited with code ${code}.`;
  });

  await step("a new lead gets exactly one greeting", async () => {
    site.addLead(PHONE, "en");
    await until("the greeting", () => texts().length === 1, 40_000);
    await until("the site to see the greeting", () => thread()?.greetedAt, 20_000);
    await sleep(3_000);
    check(texts().length === 1 && texts()[0] === GREETING, "one text, the English greeting");
    check(model.requests.length === 0, "the greeting needed no model call");
    return `Sent: "${texts()[0]}"`;
  });

  await step("a parent's reply gets exactly one answer", async () => {
    fake.parentTexts(PHONE, PARENT_1);
    await until("the answer", () => texts().length === 2, 45_000);
    await sleep(3_000);
    check(texts().length === 2 && texts()[1] === REPLIES[PARENT_1], "one answer");
    check(model.requests.length === 1, "one model call");
    return `Sent: "${texts()[1]}"`;
  });

  await step("a text Alex types silences the AI in that thread", async () => {
    fake.operatorTypes(PHONE, ALEX);
    await until(
      "the site to show Alex holding the thread",
      () => thread()?.holder === "operator",
      20_000,
    );
    fake.parentTexts(PHONE, PARENT_2);
    await sleep(25_000);
    check(texts().length === 3 && texts()[2] === ALEX, "nothing after Alex's text");
    check(model.requests.length === 1, "no model call while Alex holds the thread");
    return `Floor: ${thread()?.holder} (${thread()?.why}). The parent's next text waited 25 s unanswered.`;
  });

  await step("Hand back brings the AI back for one answer", async () => {
    site.command({ kind: "hand_back", phone: PHONE });
    await until("the answer after hand back", () => texts().length === 4, 40_000);
    await sleep(3_000);
    check(
      texts().length === 4 && texts()[3] === REPLIES[PARENT_2],
      "one answer to the waiting question",
    );
    check(model.requests.length === 2, "one more model call");
    return `Sent: "${texts()[3]}"`;
  });

  await step("killing the service mid-send and restarting it sends nothing twice", async () => {
    fake.planSend("deliver_then_hang");
    fake.parentTexts(PHONE, PARENT_3);
    await until(
      "the text to leave while imsg hangs",
      () => texts().includes(REPLIES[PARENT_3]!),
      45_000,
    );
    await sleep(300);
    service.kill("SIGKILL");
    await exited(service);
    const before = site.state().lastReportAt;
    service = startService();
    await until(
      "a heartbeat from the new process",
      () => site.state().lastReportAt !== before && site.state().health?.messages.watching,
      30_000,
    );
    await until(
      "the site to show the text as confirmed",
      () => thread()?.messages.some((m) => m.text === REPLIES[PARENT_3] && m.confirmed === true),
      30_000,
    );
    await sleep(25_000);
    const copies = texts().filter((t) => t === REPLIES[PARENT_3]).length;
    check(copies === 1 && texts().length === 5, "the in-flight text exists once");
    check(model.requests.length === 3, "no second decision for that turn");
    check(thread()?.holder === "ai", "no hand-off to Alex was needed");
    return `The text went out once and was confirmed from its echo after the restart.`;
  });

  await step("the service's log holds no phone number or message text", async () => {
    const log = readFileSync(logFile, "utf8");
    for (const secret of [
      PHONE,
      PHONE.slice(2),
      "8th grade",
      "Saturday",
      "Alex brings",
      GREETING.slice(0, 20),
    ]) {
      check(!log.includes(secret), `the log does not contain "${secret}"`);
    }
    return `${log.split("\n").filter((l) => l.startsWith("{")).length} log lines checked.`;
  });

  await step("SIGTERM stops the service cleanly", async () => {
    service.kill("SIGTERM");
    const code = await exited(service);
    check(code === 0, "exit code 0");
    return "Exit code 0.";
  });

  console.log("\nThe thread as the site shows it:");
  for (const m of thread()?.messages ?? []) console.log(`  ${m.from.padEnd(6)} ${m.text}`);
  console.log(`\nAlerts pushed to Alex: ${JSON.stringify(site.state().pushes)}`);
} catch (error) {
  failed = true;
  console.error(`\nFAILED: ${error instanceof Error ? error.message : String(error)}`);
  console.error(`Texts to the parent: ${JSON.stringify(texts())}`);
  console.error(`Service log and data kept in ${dir}`);
} finally {
  if (service.exitCode === null) service.kill("SIGKILL");
  await site.close();
  await model.close();
  if (!failed) rmSync(dir, { recursive: true, force: true });
  process.exitCode = failed ? 1 : 0;
}
