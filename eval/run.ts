#!/usr/bin/env bun
import { Database } from "bun:sqlite";
import type { Subprocess } from "bun";
import {
  cpSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  openSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join, relative, resolve } from "node:path";
import { FakeCalendar, LESSON_CALENDAR } from "../dev/fake-calendar.ts";
import { FakeMessages } from "../dev/fake-imsg.ts";
import { until } from "../dev/until.ts";
import { evaluateChecks } from "./checks.ts";
import { REALISTIC_SCENARIOS } from "./realistic-scenarios.ts";
import { startRedisStandIn } from "./redis-standin.ts";
import { SCENARIOS } from "./scenarios.ts";
import { formatChicagoNow } from "./time.ts";
import type {
  EvalRunReport,
  EvalScenario,
  ReasoningEffort,
  RecordedCalendarEvent,
  RecordedEvent,
  RecordedMessage,
  RecordedToolCall,
  RecordedTurn,
  ScenarioResult,
} from "./types.ts";

const REPO_ROOT = resolve(import.meta.dir, "..");
const RUNS_DIR = join(REPO_ROOT, "eval", "runs");
const DEFAULT_SIM_MODEL = "google/gemini-4-neon";
const DEFAULT_CONCURRENCY = 3;
const VALID_EFFORTS = new Set<ReasoningEffort>(["low", "medium", "high", "xhigh"]);
const TURN_TIMEOUT_MS = 120_000;
const STARTUP_TIMEOUT_MS = 20_000;
const DONE_MARKER = "<<<DONE>>>";
const BURST_SPLIT = "||";

type SuiteName = "realistic" | "edge" | "all";

type CliOptions = {
  suite: SuiteName;
  scenarioFilters: string[];
  effort: ReasoningEffort | null;
  concurrency: number;
  simModel: string;
  dryRun: boolean;
};

function parseArgs(argv: string[]): CliOptions {
  let suite: SuiteName = "realistic";
  const scenarioFilters: string[] = [];
  let effort: ReasoningEffort | null = null;
  let concurrency = DEFAULT_CONCURRENCY;
  let simModel = DEFAULT_SIM_MODEL;
  let dryRun = false;

  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i];
    if (arg === "--dry-run") {
      dryRun = true;
    } else if (arg === "--suite") {
      const value = argv[++i];
      if (value !== "realistic" && value !== "edge" && value !== "all") {
        throw new Error("--suite must be one of: realistic, edge, all");
      }
      suite = value;
    } else if (arg === "--scenario" || arg === "-s") {
      const value = argv[++i];
      if (!value) throw new Error("--scenario requires a scenario id");
      scenarioFilters.push(
        ...value
          .split(",")
          .map((s) => s.trim())
          .filter(Boolean),
      );
    } else if (arg === "--effort") {
      const value = argv[++i];
      if (!value || !VALID_EFFORTS.has(value as ReasoningEffort)) {
        throw new Error("--effort must be one of: low, medium, high, xhigh");
      }
      effort = value as ReasoningEffort;
    } else if (arg === "--concurrency") {
      const value = Number(argv[++i]);
      if (!Number.isInteger(value) || value < 1 || value > 16) {
        throw new Error("--concurrency must be an integer between 1 and 16");
      }
      concurrency = value;
    } else if (arg === "--sim-model") {
      const value = argv[++i]?.trim();
      if (!value) throw new Error("--sim-model requires a model slug");
      simModel = value;
    } else if (arg === "--help" || arg === "-h") {
      console.log(
        "usage: bun eval/run.ts [--suite realistic|edge|all] [--scenario id[,id2]] [--effort low|medium|high|xhigh] [--concurrency 3] [--sim-model slug] [--dry-run]",
      );
      process.exit(0);
    } else {
      throw new Error(`Unknown option: ${arg}`);
    }
  }

  return { suite, scenarioFilters, effort, concurrency, simModel, dryRun };
}

function readOpenRouterApiKey(): string | null {
  const fromEnv = process.env.OPENROUTER_API_KEY?.trim();
  if (fromEnv) return fromEnv;
  const secretsFile = process.env.TEXTING_SECRETS_FILE?.trim() || "/dev/null";
  if (!existsSync(secretsFile)) return null;
  for (const line of readFileSync(secretsFile, "utf8").split("\n")) {
    const match = /^\s*(?:export\s+)?OPENROUTER_API_KEY\s*=\s*(.*)$/.exec(line);
    const value = match?.[1]?.trim().replace(/^(['"])(.*)\1$/, "$2");
    if (value) return value;
  }
  return null;
}

function openRouterBaseUrl(): string {
  return (process.env.OPENROUTER_BASE_URL?.trim() || "https://openrouter.ai/api/v1").replace(
    /\/+$/,
    "",
  );
}

function readRepoSettings(effortOverride: ReasoningEffort | null): {
  model: string;
  reasoningEffort: string;
} {
  const raw = JSON.parse(readFileSync(join(REPO_ROOT, "prompt", "settings.json"), "utf8")) as {
    model: string;
    reasoningEffort: string;
  };
  return {
    model: raw.model,
    reasoningEffort: effortOverride ?? raw.reasoningEffort,
  };
}

function prepareContentDir(targetDir: string, effortOverride: ReasoningEffort | null): void {
  cpSync(join(REPO_ROOT, "prompt"), join(targetDir, "prompt"), { recursive: true });
  cpSync(join(REPO_ROOT, "knowledge"), join(targetDir, "knowledge"), { recursive: true });
  if (effortOverride !== null) {
    const settingsPath = join(targetDir, "prompt", "settings.json");
    const parsed = JSON.parse(readFileSync(settingsPath, "utf8")) as Record<string, unknown>;
    parsed.reasoningEffort = effortOverride;
    writeFileSync(settingsPath, `${JSON.stringify(parsed, null, 2)}\n`);
  }
}

function selectScenarios(suite: SuiteName, filters: string[]): EvalScenario[] {
  const all = [...REALISTIC_SCENARIOS, ...SCENARIOS];
  if (filters.length > 0) {
    const byId = new Map(all.map((s) => [s.id, s]));
    const selected: EvalScenario[] = [];
    for (const id of filters) {
      const found = byId.get(id);
      if (!found) {
        throw new Error(`Unknown scenario "${id}". Available: ${all.map((s) => s.id).join(", ")}`);
      }
      if (!selected.includes(found)) selected.push(found);
    }
    return selected;
  }
  if (suite === "realistic") return REALISTIC_SCENARIOS;
  if (suite === "edge") return SCENARIOS;
  return all;
}

const SALES_LETTER_CONTEXT = "You signed up to ask about a programming class for your child.";

async function generateParentReply(params: {
  apiKey: string;
  baseUrl: string;
  simModel: string;
  persona: string;
  now: Date;
  messages: RecordedMessage[];
}): Promise<string> {
  const systemPrompt = [
    "You are method-acting a real parent in Chicago texting Alex on iMessage right after clicking his ad, reading his sales letter, and entering your phone number.",
    `Current date and time in Chicago, IL (Central Time): ${formatChicagoNow(params.now)}.`,
    "",
    SALES_LETTER_CONTEXT,
    "",
    "YOUR CHARACTER (live inside this person's head, moment, emotion, and self-interest — do NOT act like a compliant demo script):",
    params.persona,
    "",
    "How to stay 100% real:",
    "- You are NOT trying to help Alex succeed or move cleanly down a checklist. Act purely in your own family's interest, driven by what you were just doing, your mood, your worries, and what you actually want out of this text exchange.",
    "- Because you just read his page and chose to sign up, you have real questions, hesitations, or context on your mind. Don't just go 'Hi' -> '10th' -> 'ok' like a robot unless that genuinely fits your personality in that moment. On the other hand, don't write paragraphs or dump your kid's name, grade, schedule, and address all at once either.",
    "- Guard personal details (home address, kid's name) until you actually feel comfortable and Alex asks.",
    "- React authentically to HOW Alex texts you. If he feels pushy, scripted, evasive, or brushes past your concern, push back or cool off. If he feels sharp, grounded, warm, and honest, relax and open up.",
    "- Keep texts looking like real iMessage/SMS messages: usually 1 to 3 natural sentences or fragments, casual punctuation, real spoken phrasing. If you naturally want to send 2 quick back-to-back texts (like sending a quick thought and immediately adding a follow-up), separate them with || (at most 2 parts).",
    "- Write ONLY the raw text message(s) — no quotes, no stage directions, no markdown, never break character.",
    `- Only when the conversation has reached a natural stopping point for you (e.g. you booked and have nothing left to ask, you decided to check with your spouse/kid and Alex acknowledged, or Alex said he'll call/get back to you), reply with ONLY ${DONE_MARKER}.`,
  ].join("\n");

  const chatMessages: { role: "system" | "user" | "assistant"; content: string }[] = [
    { role: "system", content: systemPrompt },
  ];

  for (const msg of params.messages) {
    const role: "user" | "assistant" = msg.author === "parent" ? "assistant" : "user";
    const last = chatMessages.at(-1);
    if (last && last.role === role) {
      last.content = `${last.content}\n${msg.text}`;
    } else {
      chatMessages.push({ role, content: msg.text });
    }
  }

  const response = await fetch(`${params.baseUrl}/chat/completions`, {
    method: "POST",
    headers: {
      authorization: `Bearer ${params.apiKey}`,
      "content-type": "application/json",
      "X-Title": "mac-texting-eval-sim",
    },
    body: JSON.stringify({
      model: params.simModel,
      messages: chatMessages,
      reasoning: { effort: "medium" },
      temperature: 0.9,
    }),
    signal: AbortSignal.timeout(60_000),
  });

  if (!response.ok) {
    const body = await response.text();
    throw new Error(`Parent simulator failed (${response.status}): ${body.slice(0, 300)}`);
  }

  const data = (await response.json()) as {
    choices?: { message?: { content?: string | { text?: string }[] } }[];
  };
  const raw = data.choices?.[0]?.message?.content;
  const text =
    typeof raw === "string"
      ? raw
      : Array.isArray(raw)
        ? raw.map((part) => part.text ?? "").join("")
        : "";
  const trimmed = text.trim();
  if (!trimmed) throw new Error("Parent simulator returned an empty reply");
  return trimmed;
}

type DbTurnState = {
  completedCount: number;
  failedCount: number;
  runningCount: number;
  turnDueAt: string | null;
  heldByOperator: boolean;
  parentMsgCount: number;
  aiMsgCount: number;
  latestError: string | null;
};

function readDbTurnState(sqlitePath: string, contactId: number): DbTurnState {
  const db = new Database(sqlitePath, { readonly: true });
  try {
    const turns = db
      .query<{ outcome: string; error: string | null }, [number]>(
        "SELECT outcome, error FROM turns WHERE contact_id = ? ORDER BY id",
      )
      .all(contactId);
    const contact = db
      .query<{ turn_due_at: string | null; held_by_operator: number }, [number]>(
        "SELECT turn_due_at, held_by_operator FROM contacts WHERE id = ?",
      )
      .get(contactId);
    const parentRow = db
      .query<{ cnt: number }, [number]>(
        "SELECT count(*) AS cnt FROM messages WHERE contact_id = ? AND author = 'parent'",
      )
      .get(contactId);
    const aiRow = db
      .query<{ cnt: number }, [number]>(
        "SELECT count(*) AS cnt FROM messages WHERE contact_id = ? AND author = 'ai'",
      )
      .get(contactId);
    const failed = turns.filter((t) => t.outcome === "failed");
    return {
      completedCount: turns.filter((t) => t.outcome !== "running").length,
      failedCount: failed.length,
      runningCount: turns.filter((t) => t.outcome === "running").length,
      turnDueAt: contact?.turn_due_at ?? null,
      heldByOperator: contact?.held_by_operator === 1,
      parentMsgCount: parentRow?.cnt ?? 0,
      aiMsgCount: aiRow?.cnt ?? 0,
      latestError: failed.at(-1)?.error ?? null,
    };
  } finally {
    db.close();
  }
}

function readDbSnapshot(
  sqlitePath: string,
  contactId: number,
): {
  heldByOperator: boolean;
  fields: Record<string, string>;
  messages: RecordedMessage[];
  events: RecordedEvent[];
  turns: RecordedTurn[];
  toolCalls: RecordedToolCall[];
} {
  const db = new Database(sqlitePath, { readonly: true });
  try {
    const contact = db
      .query<{ held_by_operator: number; fields: string }, [number]>(
        "SELECT held_by_operator, fields FROM contacts WHERE id = ?",
      )
      .get(contactId);

    const msgRows = db
      .query<
        {
          id: number;
          at: string;
          author: RecordedMessage["author"];
          text: string;
          delivery: string | null;
          turn_id: number | null;
          route: string | null;
        },
        [number]
      >(
        `SELECT m.id, m.at, m.author, m.text, m.delivery, m.turn_id,
                (SELECT sa.route FROM send_attempts sa WHERE sa.message_id = m.id ORDER BY sa.rowid DESC LIMIT 1) AS route
         FROM messages m
         WHERE m.contact_id = ?
         ORDER BY m.id`,
      )
      .all(contactId);

    const eventRows = db
      .query<{ id: number; at: string; kind: string; text: string }, [number]>(
        "SELECT id, at, kind, text FROM events WHERE contact_id = ? ORDER BY id",
      )
      .all(contactId);

    const turnRows = db
      .query<
        {
          id: number;
          started_at: string;
          ended_at: string | null;
          outcome: string;
          error: string | null;
          trace: string | null;
        },
        [number]
      >(
        "SELECT id, started_at, ended_at, outcome, error, trace FROM turns WHERE contact_id = ? ORDER BY id",
      )
      .all(contactId);

    const toolRows = db
      .query<
        {
          turn_id: number;
          call_id: string;
          name: string;
          arguments: string;
          output: string | null;
          started_at: string;
          finished_at: string | null;
        },
        [number]
      >(
        `SELECT tc.turn_id, tc.call_id, tc.name, tc.arguments, tc.output, tc.started_at, tc.finished_at
         FROM tool_calls tc
         JOIN turns t ON t.id = tc.turn_id
         WHERE t.contact_id = ?
         ORDER BY tc.rowid`,
      )
      .all(contactId);

    const turns: RecordedTurn[] = turnRows.map((row) => {
      let requests = 0;
      let inputTokens = 0;
      let outputTokens = 0;
      if (row.trace) {
        try {
          const parsed = JSON.parse(row.trace) as {
            usage?: { requests?: number; inputTokens?: number; outputTokens?: number };
          };
          requests = parsed.usage?.requests ?? 0;
          inputTokens = parsed.usage?.inputTokens ?? 0;
          outputTokens = parsed.usage?.outputTokens ?? 0;
        } catch {
          requests = 0;
        }
      }
      const durationMs =
        row.ended_at !== null
          ? Math.max(0, Date.parse(row.ended_at) - Date.parse(row.started_at))
          : null;
      return {
        id: row.id,
        startedAt: row.started_at,
        endedAt: row.ended_at,
        outcome: row.outcome,
        error: row.error,
        requests,
        inputTokens,
        outputTokens,
        durationMs,
      };
    });

    const toolCalls: RecordedToolCall[] = toolRows.map((row) => {
      let parsedArgs: unknown = row.arguments;
      try {
        parsedArgs = JSON.parse(row.arguments);
      } catch {
        parsedArgs = row.arguments;
      }
      return {
        turnId: row.turn_id,
        callId: row.call_id,
        name: row.name,
        arguments: parsedArgs,
        output: row.output,
        startedAt: row.started_at,
        finishedAt: row.finished_at,
      };
    });

    return {
      heldByOperator: contact?.held_by_operator === 1,
      fields: contact?.fields ? (JSON.parse(contact.fields) as Record<string, string>) : {},
      messages: msgRows.map((m) => ({
        id: m.id,
        at: m.at,
        author: m.author,
        text: m.text,
        delivery: m.delivery,
        route: m.route,
        turnId: m.turn_id,
      })),
      events: eventRows.map((e) => ({
        id: e.id,
        at: e.at,
        event: e.kind,
        text: e.text,
      })),
      turns,
      toolCalls,
    };
  } finally {
    db.close();
  }
}

function readStartedPort(logPath: string): number | null {
  if (!existsSync(logPath)) return null;
  for (const line of readFileSync(logPath, "utf8").split("\n")) {
    if (!line.trim()) continue;
    try {
      const parsed = JSON.parse(line) as { event?: string; port?: number };
      if (
        parsed.event === "service_started" &&
        typeof parsed.port === "number" &&
        parsed.port > 0
      ) {
        return parsed.port;
      }
    } catch {
      continue;
    }
  }
  return null;
}

async function stopProcess(proc: Subprocess | null): Promise<void> {
  if (proc === null) return;
  try {
    proc.kill("SIGTERM");
  } catch {
    return;
  }
  const exited = await Promise.race([
    proc.exited.then(() => true),
    Bun.sleep(4_000).then(() => false),
  ]);
  if (!exited) {
    try {
      proc.kill("SIGKILL");
      await proc.exited;
    } catch {
      return;
    }
  }
}

async function runScenario(
  scenario: EvalScenario,
  options: { apiKey: string; baseUrl: string; simModel: string; effort: ReasoningEffort | null },
): Promise<ScenarioResult> {
  const startedDate = new Date();
  const startedAt = startedDate.toISOString();
  const startedPerf = performance.now();
  const dir = mkdtempSync(join(tmpdir(), `demo-eval-${scenario.id}-`));
  const messages = new FakeMessages(join(dir, "messages.jsonl"));
  const calendar = new FakeCalendar(join(dir, "calendar.json"));
  const contentDir = join(dir, "content");
  const dataDir = join(dir, "data");
  const sqlitePath = join(dataDir, "app.sqlite");
  const serviceLog = join(dir, "service.log");
  const redis = startRedisStandIn(scenario.slots);
  let proc: Subprocess | null = null;

  const seededIds = new Set<string>();
  for (const ev of scenario.buildBusyEvents(startedDate)) {
    const id = ev.bookedEarlier
      ? calendar.addBookedEarlier({
          start: ev.start,
          end: ev.end,
          title: ev.title,
          notes: ev.notes,
        })
      : calendar.addBusy(
          ev.calendar === "Lessons" ? LESSON_CALENDAR : { name: "Home", source: "iCloud" },
          { start: ev.start, end: ev.end, title: ev.title, notes: ev.notes },
        );
    seededIds.add(id);
  }

  prepareContentDir(contentDir, options.effort);
  const persona = scenario.buildParentPersona(startedDate);

  let contactId: number | null = null;
  let stopReason: ScenarioResult["stopReason"] = "max_turns";
  let runError: string | null = null;

  try {
    const env: Record<string, string> = {
      PATH: process.env.PATH ?? "",
      HOME: process.env.HOME ?? "",
      TEXTING_DATA_DIR: dataDir,
      TEXTING_CONTENT_DIR: contentDir,
      TEXTING_IMSG_BIN: join(REPO_ROOT, "dev", "fake-imsg.ts"),
      TEXTING_CALENDAR_BIN: join(REPO_ROOT, "dev", "fake-calendar.ts"),
      TEXTING_PORT: "0",
      TEXTING_TIMEZONE: "America/Chicago",
      TEXTING_QUIET_SECONDS: "3",
      TEXTING_FIRST_TEXT_DELAY_SECONDS: "0",
      TEXTING_SECRETS_FILE: join(dir, "no-secrets"),
      FAKE_IMSG_DB: messages.file,
      FAKE_CALENDAR_DB: calendar.file,
      UPSTASH_REDIS_REST_URL: redis.url,
      UPSTASH_REDIS_REST_TOKEN: redis.token,
      OPENROUTER_API_KEY: options.apiKey,
      ...(process.env.OPENROUTER_BASE_URL
        ? { OPENROUTER_BASE_URL: process.env.OPENROUTER_BASE_URL }
        : {}),
    };

    const logFd = openSync(serviceLog, "a");
    proc = Bun.spawn(["bun", join(REPO_ROOT, "src", "main.ts"), "serve"], {
      env,
      stdout: logFd,
      stderr: logFd,
    });

    const port = await until(
      `${scenario.id}: service port`,
      () => {
        if (proc?.exitCode !== null && proc?.exitCode !== undefined) {
          throw new Error(
            `Service exited early (${proc.exitCode}): ${readFileSync(serviceLog, "utf8").slice(-400)}`,
          );
        }
        return readStartedPort(serviceLog);
      },
      STARTUP_TIMEOUT_MS,
    );

    const base = `http://127.0.0.1:${port}`;
    const api = async (method: string, path: string, body?: unknown): Promise<any> => {
      const response = await fetch(`${base}${path}`, {
        method,
        headers: { "content-type": "application/json" },
        body: body === undefined ? undefined : JSON.stringify(body),
      });
      if (!response.ok) throw new Error(`${method} ${path} answered ${response.status}`);
      return response.json();
    };

    await until(
      `${scenario.id}: messages health`,
      () =>
        api("GET", "/api/state")
          .then((s) => s.health.messagesRead === "ok")
          .catch(() => false),
      STARTUP_TIMEOUT_MS,
    );

    await api("PUT", "/api/reply-mode", { mode: "auto" });
    const lead = await api("POST", "/api/leads", {
      phone: scenario.phone,
      language: scenario.language,
    });
    contactId = lead.contactId as number;

    await until(
      `${scenario.id}: first greeting sent`,
      async () => {
        const thread = await api("GET", `/api/contacts/${contactId}`);
        return thread.timeline.some(
          (item: any) =>
            item.kind === "message" && item.author === "auto" && item.delivery === "sent",
        );
      },
      15_000,
    );

    for (let turnIndex = 0; turnIndex < scenario.maxTurns; turnIndex += 1) {
      let toSend: string[] = [];

      if (turnIndex === 0 && scenario.parentBurst && scenario.parentBurst.length > 0) {
        toSend = scenario.parentBurst;
      } else if (turnIndex === 0 && scenario.openingMessage) {
        toSend = [scenario.openingMessage];
      } else {
        const snap = readDbSnapshot(sqlitePath, contactId);
        const reply = await generateParentReply({
          apiKey: options.apiKey,
          baseUrl: options.baseUrl,
          simModel: options.simModel,
          persona,
          now: new Date(),
          messages: snap.messages,
        });
        if (reply.includes(DONE_MARKER)) {
          const cleaned = reply.replaceAll(DONE_MARKER, "").trim();
          if (cleaned.length > 0 && turnIndex === 0) {
            toSend = cleaned
              .split(BURST_SPLIT)
              .map((part) => part.trim())
              .filter(Boolean)
              .slice(0, 2);
          } else {
            stopReason = "parent_done";
            break;
          }
        } else {
          toSend = reply
            .split(BURST_SPLIT)
            .map((part) => part.trim())
            .filter(Boolean)
            .slice(0, 2);
        }
      }

      const beforeState = readDbTurnState(sqlitePath, contactId);
      const expectedParentCount = beforeState.parentMsgCount + toSend.length;

      for (let i = 0; i < toSend.length; i += 1) {
        messages.parentTexts(scenario.phone, toSend[i]!);
        if (i + 1 < toSend.length) await Bun.sleep(150);
      }

      await until(
        `${scenario.id}: parent text stored`,
        () => readDbTurnState(sqlitePath, contactId!).parentMsgCount >= expectedParentCount,
        10_000,
      );

      const afterTurn = await until(
        `${scenario.id}: AI turn ${turnIndex + 1} completion`,
        () => {
          const st = readDbTurnState(sqlitePath, contactId!);
          if (st.failedCount > beforeState.failedCount) return st;
          if (st.completedCount > beforeState.completedCount && st.runningCount === 0) {
            if (st.turnDueAt === null || st.heldByOperator) return st;
          }
          return null;
        },
        TURN_TIMEOUT_MS,
      );

      if (afterTurn.failedCount > beforeState.failedCount) {
        stopReason = "error";
        runError = `AI turn failed: ${afterTurn.latestError ?? "unknown"}`;
        break;
      }

      if (afterTurn.heldByOperator) {
        stopReason = "held_by_operator";
        break;
      }

      if (afterTurn.aiMsgCount === beforeState.aiMsgCount) {
        stopReason = "bot_silent";
        break;
      }
    }
  } catch (error) {
    stopReason = "error";
    runError = error instanceof Error ? error.message : String(error);
  } finally {
    await stopProcess(proc);
    await redis.stop();
  }

  const finishedAt = new Date().toISOString();
  const durationMs = Math.round(performance.now() - startedPerf);

  const snapshot =
    contactId !== null && existsSync(sqlitePath)
      ? readDbSnapshot(sqlitePath, contactId)
      : {
          heldByOperator: false,
          fields: {},
          messages: [],
          events: [],
          turns: [],
          toolCalls: [],
        };

  const calendarEvents: RecordedCalendarEvent[] = calendar.events().map((ev) => ({
    id: ev.id,
    calendar: ev.calendar.name,
    start: ev.start,
    end: ev.end,
    title: ev.title,
    notes: ev.notes,
    ours: ev.url === "mac-texting://lesson" && ev.calendar.name === LESSON_CALENDAR.name,
    seeded: seededIds.has(ev.id),
  }));

  rmSync(dir, { recursive: true, force: true });

  const checks = evaluateChecks({
    scenario,
    startedAt,
    stopReason,
    error: runError,
    heldByOperator: snapshot.heldByOperator,
    fields: snapshot.fields,
    messages: snapshot.messages,
    events: snapshot.events,
    turns: snapshot.turns,
    toolCalls: snapshot.toolCalls,
    calendarEvents,
  });

  const usage = snapshot.turns.reduce(
    (acc, t) => ({
      requests: acc.requests + t.requests,
      inputTokens: acc.inputTokens + t.inputTokens,
      outputTokens: acc.outputTokens + t.outputTokens,
    }),
    { requests: 0, inputTokens: 0, outputTokens: 0 },
  );

  return {
    id: scenario.id,
    title: scenario.title,
    language: scenario.language,
    phone: scenario.phone,
    startedAt,
    finishedAt,
    durationMs,
    stopReason,
    error: runError,
    heldByOperator: snapshot.heldByOperator,
    fields: snapshot.fields,
    messages: snapshot.messages,
    events: snapshot.events,
    turns: snapshot.turns,
    toolCalls: snapshot.toolCalls,
    calendarEvents,
    usage,
    checks,
    passed: checks.every((c) => c.passed),
  };
}

async function runDryCheck(
  scenarios: EvalScenario[],
  effort: ReasoningEffort | null,
  simModel: string,
): Promise<void> {
  const now = new Date();
  const seenIds = new Set<string>();
  const seenPhones = new Set<string>();

  for (const s of scenarios) {
    if (seenIds.has(s.id)) throw new Error(`Duplicate scenario id: ${s.id}`);
    if (seenPhones.has(s.phone)) throw new Error(`Duplicate scenario phone: ${s.phone}`);
    seenIds.add(s.id);
    seenPhones.add(s.phone);
    if (!s.buildParentPersona(now).trim()) throw new Error(`Empty parentPersona in ${s.id}`);
    if (s.maxTurns < 1) throw new Error(`Invalid maxTurns in ${s.id}`);
    for (const ev of s.buildBusyEvents(now)) {
      if (Number.isNaN(Date.parse(ev.start)) || Number.isNaN(Date.parse(ev.end))) {
        throw new Error(`Invalid busy event timestamp in ${s.id}`);
      }
      if (Date.parse(ev.end) <= Date.parse(ev.start)) {
        throw new Error(`Busy event end <= start in ${s.id}`);
      }
    }
  }

  const redis = startRedisStandIn({ "2026-12": "4", "2027-01": "6" });
  try {
    const auth = { authorization: `Bearer ${redis.token}`, "content-type": "application/json" };
    const ping = (await (
      await fetch(redis.url, { method: "POST", headers: auth, body: JSON.stringify(["PING"]) })
    ).json()) as {
      result?: unknown;
    };
    if (ping.result !== "PONG") throw new Error("Redis stand-in PING failed");
    const slots = (await (
      await fetch(redis.url, {
        method: "POST",
        headers: auth,
        body: JSON.stringify(["HGETALL", "slots"]),
      })
    ).json()) as { result?: unknown };
    if (!Array.isArray(slots.result) || slots.result.length !== 4)
      throw new Error("Redis stand-in HGETALL failed");
  } finally {
    await redis.stop();
  }

  const tmpDir = mkdtempSync(join(tmpdir(), "demo-eval-dry-"));
  try {
    prepareContentDir(join(tmpDir, "content"), effort);
    const patched = JSON.parse(
      readFileSync(join(tmpDir, "content", "prompt", "settings.json"), "utf8"),
    ) as {
      model: string;
      reasoningEffort: string;
    };
    if (effort !== null && patched.reasoningEffort !== effort) {
      throw new Error("Effort override did not update temp settings.json");
    }
    const msgs = new FakeMessages(join(tmpDir, "messages.jsonl"));
    const cal = new FakeCalendar(join(tmpDir, "calendar.json"));
    msgs.parentTexts("+14695550199", "ping");
    cal.addBusy(LESSON_CALENDAR, {
      start: "2026-12-01T14:00:00-06:00",
      end: "2026-12-01T15:00:00-06:00",
      title: "Dry check",
      notes: "",
    });
    const sampleChecks = evaluateChecks({
      scenario: scenarios[0]!,
      startedAt: now.toISOString(),
      stopReason: "parent_done",
      error: null,
      heldByOperator: false,
      fields: {},
      messages: [],
      events: [],
      turns: [],
      toolCalls: [],
      calendarEvents: [],
    });
    if (sampleChecks.length === 0) throw new Error("evaluateChecks returned empty results");
  } finally {
    rmSync(tmpDir, { recursive: true, force: true });
  }

  const settings = readRepoSettings(effort);
  console.log(`dry-run ok: ${scenarios.length} scenario(s) validated`);
  console.log(`bot: ${settings.model} (effort: ${settings.reasoningEffort}) | sim: ${simModel}`);
  for (const s of scenarios) {
    const busyCount = s.buildBusyEvents(now).length;
    console.log(
      `  [${s.language}] ${s.id.padEnd(26)} ${s.title} (maxTurns=${s.maxTurns}, busy=${busyCount})`,
    );
  }
}

async function runWithConcurrency<T, R>(
  items: T[],
  limit: number,
  work: (item: T) => Promise<R>,
): Promise<R[]> {
  const results: R[] = [];
  let cursor = 0;
  const workers = Array.from({ length: Math.min(limit, items.length) }, async () => {
    while (cursor < items.length) {
      const index = cursor;
      cursor += 1;
      results[index] = await work(items[index]!);
    }
  });
  await Promise.all(workers);
  return results;
}

function formatDuration(ms: number): string {
  return `${(ms / 1000).toFixed(1)}s`;
}

function makeRunId(date: Date, suite: SuiteName, effort: string): string {
  const stamp = date
    .toISOString()
    .replace(/\.\d{3}Z$/, "Z")
    .replace(/:/g, "-");
  return `${stamp}-${suite}-${effort}`;
}

async function main(): Promise<void> {
  const options = parseArgs(process.argv.slice(2));
  const scenarios = selectScenarios(options.suite, options.scenarioFilters);

  if (options.dryRun) {
    await runDryCheck(scenarios, options.effort, options.simModel);
    return;
  }

  const apiKey = readOpenRouterApiKey();
  if (!apiKey) {
    console.error("Missing OPENROUTER_API_KEY in environment or TEXTING_SECRETS_FILE");
    process.exit(2);
  }

  const settings = readRepoSettings(options.effort);
  const runStarted = new Date();
  const runId = makeRunId(runStarted, options.suite, settings.reasoningEffort);
  const baseUrl = openRouterBaseUrl();

  console.log(
    `Starting eval ${runId}: ${scenarios.length} scenario(s), model=${settings.model}, effort=${settings.reasoningEffort}, sim=${options.simModel}, concurrency=${options.concurrency}`,
  );

  const results = await runWithConcurrency(scenarios, options.concurrency, async (scenario) => {
    const result = await runScenario(scenario, {
      apiKey,
      baseUrl,
      simModel: options.simModel,
      effort: options.effort,
    });
    const status = result.passed ? "PASS" : "FAIL";
    const failedNames = result.checks.filter((c) => !c.passed).map((c) => c.name);
    const note = failedNames.length > 0 ? ` (${failedNames.join(", ")})` : "";
    console.log(
      `  ${status}  ${result.id.padEnd(26)} ${formatDuration(result.durationMs).padStart(6)}  turns=${result.turns.length}  stop=${result.stopReason}${note}`,
    );
    return result;
  });

  const finishedAt = new Date().toISOString();
  const totalPassed = results.filter((r) => r.passed).length;
  const totalFailed = results.length - totalPassed;
  const totalDurationMs = results.reduce((sum, r) => sum + r.durationMs, 0);
  const totalInputTokens = results.reduce((sum, r) => sum + r.usage.inputTokens, 0);
  const totalOutputTokens = results.reduce((sum, r) => sum + r.usage.outputTokens, 0);

  const report: EvalRunReport = {
    runId,
    startedAt: runStarted.toISOString(),
    finishedAt,
    model: settings.model,
    reasoningEffort: settings.reasoningEffort,
    simModel: options.simModel,
    scenarioIds: scenarios.map((s) => s.id),
    summary: {
      total: results.length,
      passed: totalPassed,
      failed: totalFailed,
      totalDurationMs,
      totalInputTokens,
      totalOutputTokens,
    },
    scenarios: results,
    reviews: {},
  };

  mkdirSync(RUNS_DIR, { recursive: true });
  const outPath = join(RUNS_DIR, `${runId}.json`);
  writeFileSync(outPath, `${JSON.stringify(report, null, 2)}\n`);

  console.log("");
  console.log("SUMMARY");
  console.log("-".repeat(86));
  console.log(
    `${"STATUS".padEnd(6)} ${"SCENARIO".padEnd(26)} ${"LANG".padEnd(4)} ${"TIME".padStart(6)} ${"TOKENS".padStart(12)}  FAILED CHECKS`,
  );
  console.log("-".repeat(86));
  for (const r of results) {
    const failed = r.checks
      .filter((c) => !c.passed)
      .map((c) => c.name)
      .join(", ");
    const tokens = `${r.usage.inputTokens}/${r.usage.outputTokens}`;
    console.log(
      `${(r.passed ? "PASS" : "FAIL").padEnd(6)} ${r.id.padEnd(26)} ${r.language.padEnd(4)} ${formatDuration(r.durationMs).padStart(6)} ${tokens.padStart(12)}  ${failed || "-"}`,
    );
  }
  console.log("-".repeat(86));
  console.log(
    `Passed ${totalPassed}/${results.length} | Tokens in=${totalInputTokens} out=${totalOutputTokens} | Wall ${formatDuration(Date.now() - runStarted.getTime())}`,
  );
  console.log(`Review in browser: bun eval/review.ts ${relative(REPO_ROOT, outPath)}`);
}

try {
  await main();
} catch (error) {
  console.error(error instanceof Error ? error.message : String(error));
  process.exit(1);
}
