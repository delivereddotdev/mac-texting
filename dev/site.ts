import { randomUUID, timingSafeEqual } from "node:crypto";
import { existsSync, readFileSync, renameSync, writeFileSync } from "node:fs";
import { createServer, type IncomingMessage, type ServerResponse } from "node:http";
import type { AddressInfo } from "node:net";
import {
  CONTRACT_VERSION,
  InboxRequest,
  ReportRequest,
  type WireAlert,
  type WireConversation,
  type WireHealth,
} from "../src/site/contract.ts";

/**
 * A stand-in for the website's half of the contract (src/site/contract.ts), so the service can
 * run end to end before the real site exists. It stores leads and Alex's commands, hands them out
 * on /api/texting/inbox until acked, and keeps what /api/texting/report sends: conversations by
 * phone, alerts by id (an urgent one is "pushed" once), and health with its arrival time. It
 * checks every request against the contract's schemas, so a report the real site would reject
 * fails here too.
 *
 *   vp run dev-site -- serve [--port 8787] [--state data/dev-site.json]
 *   vp run dev-site -- add-lead +14695550134 [ko]
 *   vp run dev-site -- pause | resume
 *   vp run dev-site -- take-over +14695550134 | hand-back +14695550134
 *   vp run dev-site -- flag +14695550134 "the price it gave was wrong"
 *   vp run dev-site -- show
 *
 * The secret is TEXTING_SITE_SECRET (default "dev-secret"). The commands reach a running server at
 * DEV_SITE_URL (default http://127.0.0.1:8787).
 */

export type DevSiteState = {
  leads: Array<{ lead: unknown; takenAt: string | null }>;
  commands: Array<{ command: unknown; takenAt: string | null }>;
  conversations: Record<string, WireConversation>;
  alerts: Record<string, WireAlert>;
  /** Texts of urgent alerts, in the order they were pushed to Alex's phone. */
  pushes: string[];
  health: WireHealth | null;
  lastReportAt: string | null;
  storedThroughSeq: number;
};

export type AlexCommand =
  | { kind: "pause" }
  | { kind: "resume" }
  | { kind: "take_over"; phone: string }
  | { kind: "hand_back"; phone: string }
  | { kind: "flag"; phone: string; note: string };

export type DevSite = {
  url: string;
  state(): DevSiteState;
  addLead(phone: string, language?: string): string;
  /** A lead exactly as given, to test what the service does with one it cannot read. */
  addRawLead(lead: unknown): void;
  command(command: AlexCommand): string;
  /** What the site's own every-minute watchdog would push to Alex right now. */
  watchdog(): string[];
  close(): Promise<void>;
};

const CONSENT =
  "By sending your number, you agree that Demo Studio can text you about your free lesson.";

function emptyState(): DevSiteState {
  return {
    leads: [],
    commands: [],
    conversations: {},
    alerts: {},
    pushes: [],
    health: null,
    lastReportAt: null,
    storedThroughSeq: 0,
  };
}

export async function startDevSite(options: {
  secret: string;
  port?: number;
  stateFile?: string;
}): Promise<DevSite> {
  const { secret, stateFile } = options;
  let state: DevSiteState =
    stateFile && existsSync(stateFile)
      ? (JSON.parse(readFileSync(stateFile, "utf8")) as DevSiteState)
      : emptyState();
  const save = () => {
    if (!stateFile) return;
    writeFileSync(`${stateFile}.tmp`, JSON.stringify(state, null, 2));
    renameSync(`${stateFile}.tmp`, stateFile);
  };

  const site = {
    addLead(phone: string, language = "en"): string {
      const id = `lead-${randomUUID()}`;
      site.addRawLead({
        id,
        phone,
        language,
        submittedAt: new Date().toISOString(),
        consent: CONSENT,
      });
      return id;
    },
    addRawLead(lead: unknown): void {
      state.leads.push({ lead, takenAt: null });
      save();
    },
    command(command: AlexCommand): string {
      const id = `cmd-${randomUUID()}`;
      state.commands.push({
        command: { id, issuedAt: new Date().toISOString(), ...command },
        takenAt: null,
      });
      save();
      return id;
    },
    watchdog(): string[] {
      const nowMs = Date.now();
      const minutes = (iso: string) => Math.floor((nowMs - Date.parse(iso)) / 60_000);
      const pushes: string[] = [];
      if (state.lastReportAt === null || minutes(state.lastReportAt) >= 3) {
        pushes.push(
          state.lastReportAt === null
            ? "Mac Mini has never checked in."
            : `Mac Mini hasn't checked in for ${minutes(state.lastReportAt)} min.`,
        );
      }
      for (const { lead } of state.leads) {
        const l = lead as { phone?: string; submittedAt?: string };
        if (typeof l.phone !== "string" || typeof l.submittedAt !== "string") continue;
        const greeted = state.conversations[l.phone]?.greetedAt ?? null;
        if (greeted === null && minutes(l.submittedAt) >= 4) {
          pushes.push(
            `No text yet to ${l.phone}, ${minutes(l.submittedAt)} min since sign-up. Text them yourself?`,
          );
        }
      }
      return pushes;
    },
  };

  const server = createServer(async (req, res) => {
    try {
      await route(req, res);
    } catch {
      reply(res, 500, { error: "stand-in error" });
    }
  });

  async function route(req: IncomingMessage, res: ServerResponse): Promise<void> {
    const body = req.method === "POST" ? await readJson(req) : null;
    if (req.url === "/api/texting/inbox" || req.url === "/api/texting/report") {
      if (!authorized(req, secret)) return reply(res, 401, { error: "unauthorized" });
      if ((body as { contract?: unknown } | null)?.contract !== CONTRACT_VERSION) {
        return reply(res, 409, { error: "unknown contract version" });
      }
    }
    switch (`${req.method} ${req.url}`) {
      case "POST /api/texting/inbox": {
        const request = InboxRequest.safeParse(body);
        if (!request.success) return reply(res, 400, { error: request.error.issues });
        const takenAt = new Date().toISOString();
        const idOf = (item: unknown) => (item as { id?: unknown }).id;
        for (const l of state.leads)
          if (request.data.ackLeads.includes(idOf(l.lead) as string)) l.takenAt ??= takenAt;
        for (const c of state.commands) {
          if (request.data.ackCommands.includes(idOf(c.command) as string)) c.takenAt ??= takenAt;
        }
        save();
        return reply(res, 200, {
          contract: CONTRACT_VERSION,
          leads: state.leads
            .filter((l) => l.takenAt === null)
            .slice(0, 50)
            .map((l) => l.lead),
          commands: state.commands
            .filter((c) => c.takenAt === null)
            .slice(0, 50)
            .map((c) => c.command),
        });
      }
      case "POST /api/texting/report": {
        const request = ReportRequest.safeParse(body);
        if (!request.success) return reply(res, 400, { error: request.error.issues });
        const report = request.data;
        for (const conversation of report.conversations)
          state.conversations[conversation.phone] = conversation;
        for (const alert of report.alerts) {
          if (state.alerts[alert.id]) continue;
          state.alerts[alert.id] = alert;
          if (alert.level === "urgent") state.pushes.push(alert.text);
        }
        state.health = report.health;
        state.lastReportAt = new Date().toISOString();
        state.storedThroughSeq = Math.max(state.storedThroughSeq, report.throughSeq);
        save();
        return reply(res, 200, { contract: CONTRACT_VERSION, storedThroughSeq: report.throughSeq });
      }
      case "POST /dev/leads": {
        const { phone, language } = body as { phone: string; language?: string };
        return reply(res, 200, { id: site.addLead(phone, language) });
      }
      case "POST /dev/commands":
        return reply(res, 200, { id: site.command(body as AlexCommand) });
      case "GET /dev/state":
        return reply(res, 200, { ...state, watchdog: site.watchdog() });
      default:
        return reply(res, 404, { error: "not found" });
    }
  }

  await new Promise<void>((resolve) => server.listen(options.port ?? 0, "127.0.0.1", resolve));
  const { port } = server.address() as AddressInfo;
  return {
    url: `http://127.0.0.1:${port}`,
    state: () => structuredClone(state),
    ...site,
    close: () =>
      new Promise((resolve) => {
        server.closeAllConnections();
        server.close(() => resolve());
      }),
  };
}

function authorized(req: IncomingMessage, secret: string): boolean {
  const given = Buffer.from(req.headers.authorization ?? "");
  const wanted = Buffer.from(`Bearer ${secret}`);
  return given.length === wanted.length && timingSafeEqual(given, wanted);
}

function reply(res: ServerResponse, status: number, body: unknown): void {
  res.writeHead(status, { "content-type": "application/json" });
  res.end(JSON.stringify(body));
}

async function readJson(req: IncomingMessage): Promise<unknown> {
  let text = "";
  for await (const chunk of req) text += String(chunk);
  return text.length === 0 ? null : JSON.parse(text);
}

async function cli(args: string[]): Promise<void> {
  const [command, first, second] = args;
  const flag = (name: string) => {
    const at = args.indexOf(name);
    return at === -1 ? undefined : args[at + 1];
  };
  const base = process.env.DEV_SITE_URL ?? "http://127.0.0.1:8787";
  const call = async (path: string, body?: unknown) => {
    const response = await fetch(`${base}${path}`, {
      method: body === undefined ? "GET" : "POST",
      headers: { "content-type": "application/json" },
      body: body === undefined ? undefined : JSON.stringify(body),
    });
    console.log(JSON.stringify(await response.json(), null, 2));
  };
  switch (command) {
    case "serve": {
      const site = await startDevSite({
        secret: process.env.TEXTING_SITE_SECRET ?? "dev-secret",
        port: Number(flag("--port") ?? 8787),
        stateFile: flag("--state") ?? "data/dev-site.json",
      });
      console.log(`dev site on ${site.url}. Set TEXTING_SITE_URL to it.`);
      return;
    }
    case "add-lead":
      return call("/dev/leads", { phone: first, language: second ?? "en" });
    case "pause":
    case "resume":
      return call("/dev/commands", { kind: command });
    case "take-over":
    case "hand-back":
      return call("/dev/commands", { kind: command.replace("-", "_"), phone: first });
    case "flag":
      return call("/dev/commands", { kind: "flag", phone: first, note: second ?? "" });
    case "show":
      return call("/dev/state");
    default:
      console.log(
        "usage: dev-site serve | add-lead <phone> [lang] | pause | resume | take-over <phone> | hand-back <phone> | flag <phone> <note> | show",
      );
      process.exitCode = 2;
  }
}

if (import.meta.main) await cli(process.argv.slice(2).filter((arg) => arg !== "--"));
