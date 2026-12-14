#!/usr/bin/env bun
import { randomUUID } from "node:crypto";
import { appendFileSync, existsSync, readFileSync, writeFileSync } from "node:fs";
import { createInterface } from "node:readline";

export type SendBehavior =
  | "deliver"
  | "undelivered"
  | "fails"
  | "messages_decides_later"
  | "held"
  | "blocked"
  | "may_have_completed"
  | "still_in_flight"
  | "hang"
  | "hang_unsent"
  | "crash";

export type Service = "iMessage" | "SMS";

type NewRow = {
  service: Service;
  participants: string[];
  is_group: boolean;
  sender: string;
  is_from_me: boolean;
  text: string;
  attachments: { filename: string }[];
  guid: string;
  created_at: string;
};

export type FakeRow = NewRow & {
  id: number;
  chat_id: number;
  chat_identifier: string;
  chat_guid: string;
};

export type MessagesState = "pending" | "sent" | "delivered" | "failed";

const SERVICE_OF_ROUTE: Record<string, Service> = { imessage: "iMessage", sms: "SMS" };
const NO_IMESSAGE_HERE = 22;
const SMS_NOT_DELIVERED = 4;

type Line =
  | { row: NewRow }
  | { plan: SendBehavior }
  | { used: number }
  | { release: true }
  | { ownNumber: string }
  | { noIMessage: string }
  | { guid: string; state: MessagesState }
  | { database: "ready" | "unavailable" };

type Snapshot = {
  rows: FakeRow[];
  plans: { line: number; behavior: SendBehavior }[];
  releases: number[];
  ownNumbers: string[];
  noIMessage: string[];
  states: Map<string, MessagesState>;
  databaseReady: boolean;
};

const FIRST_ROWID = 41_000;
const THIS_ACCOUNT = "+14155550180";

export class FakeMessages {
  readonly file: string;

  constructor(file: string) {
    this.file = file;
    if (!existsSync(file)) writeFileSync(file, "");
  }

  parentTexts(from: string, text: string, attachments = 0): string {
    return this.#addRow({
      service: "iMessage",
      participants: [from],
      is_group: false,
      sender: from,
      is_from_me: false,
      text,
      attachments: Array.from({ length: attachments }, (_, i) => ({ filename: `photo-${i}.heic` })),
    });
  }

  operatorTypes(to: string, text: string): string {
    return this.#addThisAccountRow(to, text);
  }

  isOwnNumber(phone: string): void {
    this.#append({ ownNumber: phone });
  }

  hasNoIMessage(phone: string): void {
    this.#append({ noIMessage: phone });
  }

  otherChat(participants: string[], text: string): string {
    return this.#addRow({
      service: "iMessage",
      participants,
      is_group: participants.length > 1,
      sender: participants[0] ?? "",
      is_from_me: false,
      text,
      attachments: [],
    });
  }

  writeSentRow(to: string, text: string, service: Service): FakeRow {
    const state = this.#whatMessagesWouldSay(to, service);
    const guid = this.#addThisAccountRow(to, text, service);
    const row = this.read().rows.find((r) => r.guid === guid);
    if (row === undefined) throw new Error("the sent row vanished");
    this.decide(guid, state);
    return row;
  }

  #whatMessagesWouldSay(to: string, service: Service): MessagesState {
    const before = this.read();
    if (service === "SMS") return "sent";
    if (!before.noIMessage.includes(to)) return "delivered";
    const earlierBlue = before.rows.some(
      (r) => r.is_from_me && r.participants[0] === to && r.service === "iMessage",
    );
    return earlierBlue ? "failed" : "sent";
  }

  messagesDecides(to: string, state: "delivered" | "failed"): void {
    const sent = this.read().rows.findLast((r) => r.is_from_me && r.participants[0] === to);
    if (sent === undefined) throw new Error("no text was sent there");
    this.#append({ guid: sent.guid, state });
  }

  planSend(behavior: SendBehavior): void {
    this.#append({ plan: behavior });
  }

  releaseHeldSends(): void {
    this.#append({ release: true });
  }

  markUsed(line: number): void {
    this.#append({ used: line });
  }

  setDatabase(ready: boolean): void {
    this.#append({ database: ready ? "ready" : "unavailable" });
  }

  textsTo(phone: string): string[] {
    return this.sendsTo(phone).map((r) => r.text);
  }

  sendsTo(phone: string): { service: Service; text: string }[] {
    return this.read()
      .rows.filter((r) => r.is_from_me && !r.is_group && r.participants[0] === phone)
      .map((r) => ({ service: r.service, text: r.text }));
  }

  read(): Snapshot {
    const lines = readFileSync(this.file, "utf8")
      .split("\n")
      .filter((l) => l.length > 0)
      .map((l) => JSON.parse(l) as Line);
    const rows: FakeRow[] = [];
    const chats = new Map<string, number>();
    const plans: Snapshot["plans"] = [];
    const used = new Set<number>();
    const releases: number[] = [];
    const ownNumbers: string[] = [];
    const noIMessage: string[] = [];
    const states = new Map<string, MessagesState>();
    let databaseReady = true;
    lines.forEach((line, index) => {
      if ("row" in line) {
        const key = line.row.participants.join(",");
        const chatId = chats.get(key) ?? chats.size + 1;
        chats.set(key, chatId);
        const identifier = line.row.is_group ? `chat${chatId}` : (line.row.participants[0] ?? "");
        rows.push({
          ...line.row,
          id: FIRST_ROWID + rows.length,
          chat_id: chatId,
          chat_identifier: identifier,
          chat_guid: `any;${line.row.is_group ? "+" : "-"};${identifier}`,
        });
      } else if ("plan" in line) plans.push({ line: index, behavior: line.plan });
      else if ("used" in line) used.add(line.used);
      else if ("release" in line) releases.push(index);
      else if ("ownNumber" in line) ownNumbers.push(line.ownNumber);
      else if ("noIMessage" in line) noIMessage.push(line.noIMessage);
      else if ("state" in line) states.set(line.guid, line.state);
      else databaseReady = line.database === "ready";
    });
    return {
      rows,
      plans: plans.filter((p) => !used.has(p.line)),
      releases,
      ownNumbers,
      noIMessage,
      states,
      databaseReady,
    };
  }

  decide(guid: string, state: MessagesState): void {
    this.#append({ guid, state });
  }

  #addThisAccountRow(to: string, text: string, service: Service = "iMessage"): string {
    const guid = this.#addRow({
      service,
      participants: [to],
      is_group: false,
      sender: THIS_ACCOUNT,
      is_from_me: true,
      text,
      attachments: [],
    });
    if (this.read().ownNumbers.includes(to)) {
      this.#addRow({
        service,
        participants: [to],
        is_group: false,
        sender: to,
        is_from_me: false,
        text,
        attachments: [],
      });
    }
    return guid;
  }

  #addRow(row: Omit<NewRow, "guid" | "created_at">): string {
    const guid = randomUUID().toUpperCase();
    this.#append({ row: { ...row, guid, created_at: new Date().toISOString() } });
    return guid;
  }

  #append(line: Line): void {
    appendFileSync(this.file, `${JSON.stringify(line)}\n`);
  }
}

class RpcError extends Error {
  readonly code: number;
  readonly data: unknown;
  constructor(code: number, message: string, data?: unknown) {
    super(message);
    this.code = code;
    this.data = data;
  }
}

function serveRpc(db: FakeMessages): void {
  const blockedMs = Number(process.env.FAKE_IMSG_BLOCKED_MS ?? 1_500);
  const subscriptions = new Map<number, { cursor: number }>();
  let nextSubscription = 1;
  let sendLane: Promise<unknown> = Promise.resolve();

  const write = (message: object) =>
    process.stdout.write(`${JSON.stringify({ jsonrpc: "2.0", ...message })}\n`);

  const unavailable = () =>
    new RpcError(-32002, "Database unavailable", {
      retryable: true,
      path: db.file,
      detail:
        "The configured Messages database could not be opened read-only. Verify the path and grant Full Disk Access to the supervising process, then retry.",
    });

  const status = () => {
    const ready = db.read().databaseReady;
    return {
      version: "0.21.1-fake",
      protocol_version: 1,
      database: ready
        ? { ready: true, path: db.file, features: {} }
        : {
            ready: false,
            path: db.file,
            error: "The configured Messages database could not be opened read-only.",
          },
      contacts: { available: false },
      bridge: { ready: false },
    };
  };

  const payload = (row: FakeRow) => {
    const base = {
      id: row.id,
      guid: row.guid,
      chat_id: row.chat_id,
      chat_guid: row.chat_guid,
      chat_identifier: row.chat_identifier,
      chat_name: "",
      participants: row.participants,
      is_group: row.is_group,
      is_from_me: row.is_from_me,
      sender: row.sender,
      text: row.text,
      created_at: row.created_at,
      attachments: row.attachments,
      reactions: [],
    };
    return row.is_from_me ? base : { ...base, is_read: false };
  };

  setInterval(() => {
    if (subscriptions.size === 0) return;
    const snapshot = db.read();
    if (!snapshot.databaseReady) return;
    for (const [id, subscription] of subscriptions) {
      for (const row of snapshot.rows.filter((r) => r.id > subscription.cursor)) {
        write({ method: "message", params: { subscription: id, message: payload(row) } });
        subscription.cursor = row.id;
      }
    }
  }, 50);

  const sendStatus = (params: Record<string, unknown>) => {
    const checked_at = new Date().toISOString();
    const snapshot = db.read();
    const row = snapshot.rows.find((r) => r.is_from_me && r.guid === params.guid);
    if (row === undefined)
      return {
        ok: true,
        guid: params.guid,
        send_state: "pending",
        service: null,
        status_fields: null,
        checked_at,
      };
    const state = snapshot.states.get(row.guid) ?? "sent";
    return {
      ok: true,
      guid: row.guid,
      send_state: state,
      service: row.service,
      checked_at,
      status_fields: {
        error:
          state !== "failed" ? 0 : row.service === "SMS" ? SMS_NOT_DELIVERED : NO_IMESSAGE_HERE,
        is_sent: state === "sent" || state === "delivered",
        is_delivered: state === "delivered",
        is_finished: state !== "pending",
        is_prepared: false,
        is_delayed: false,
        date_delivered: null,
        date_read: null,
        was_downgraded: false,
        is_pending_satellite_send: false,
      },
    };
  };

  const dispatchFailed = () =>
    new RpcError(-32603, "Delivery failed before dispatch", {
      retry_safe: true,
      operation: "send",
      disposition: "not_started",
      transport: "applescript",
      detail: "Messages automation failed with AppleScript error -1712.",
    });

  const send = async (params: Record<string, unknown>) => {
    const { to, text } = params;
    if (typeof to !== "string" || typeof text !== "string")
      throw new RpcError(-32602, "Invalid params", "send needs to and text");
    const service = SERVICE_OF_ROUTE[String(params.service)];
    if (service === undefined)
      throw new RpcError(
        -32602,
        "Invalid params",
        "this stand-in takes only service imessage or sms",
      );
    const snapshot = db.read();
    const plan = snapshot.plans[0];
    if (plan !== undefined) db.markUsed(plan.line);
    switch (plan?.behavior ?? "deliver") {
      case "held": {
        const heldSince = plan?.line ?? 0;
        while (!db.read().releases.some((line) => line > heldSince)) await Bun.sleep(50);
        const row = db.writeSentRow(to, text, service);
        return { ok: true, transport: "applescript", id: row.id, guid: row.guid };
      }
      case "messages_decides_later": {
        const row = db.writeSentRow(to, text, service);
        db.decide(row.guid, "pending");
        return { ok: true, transport: "applescript", id: row.id, guid: row.guid };
      }
      case "undelivered":
      case "fails": {
        const row = db.writeSentRow(to, text, service);
        db.decide(row.guid, plan?.behavior === "fails" ? "failed" : "sent");
        return { ok: true, transport: "applescript", id: row.id, guid: row.guid };
      }
      case "deliver": {
        const row = db.writeSentRow(to, text, service);
        return snapshot.databaseReady
          ? { ok: true, transport: "applescript", id: row.id, guid: row.guid }
          : { ok: true };
      }
      case "blocked":
        await Bun.sleep(blockedMs);
        throw dispatchFailed();
      case "may_have_completed":
        db.writeSentRow(to, text, service);
        throw new RpcError(-32001, "Delivery not confirmed", {
          retry_safe: false,
          operation: "send",
          disposition: "may_have_completed",
          transport: "applescript",
        });
      case "still_in_flight":
        throw new RpcError(-32001, "Delivery still in flight", {
          retry_safe: false,
          operation: "send",
          disposition: "still_in_flight",
          transport: "applescript",
        });
      case "hang":
        db.writeSentRow(to, text, service);
        return new Promise(() => {});
      case "hang_unsent":
        return new Promise(() => {});
      case "crash":
        process.exit(1);
    }
  };

  const handle = async (method: string, params: Record<string, unknown>): Promise<unknown> => {
    switch (method) {
      case "initialize":
        if (params.protocol_version !== undefined && params.protocol_version !== 1) {
          throw new RpcError(
            -32602,
            "Invalid params",
            `unsupported protocol_version ${params.protocol_version}; supported version is 1`,
          );
        }
        return status();
      case "status":
        return status();
      case "watch.subscribe": {
        const snapshot = db.read();
        if (!snapshot.databaseReady) throw unavailable();
        const since = params.since_rowid;
        const tail = snapshot.rows.at(-1)?.id ?? FIRST_ROWID - 1;
        const id = nextSubscription++;
        subscriptions.set(id, { cursor: typeof since === "number" ? since : tail });
        return { subscription: id, buffer_limit: params.buffer_limit ?? 256 };
      }
      case "message.send_status":
        return sendStatus(params);
      case "watch.unsubscribe":
        subscriptions.delete(Number(params.subscription));
        return { ok: true };
      case "send": {
        const result = sendLane.then(() => send(params));
        sendLane = result.catch(() => undefined);
        return result;
      }
      default:
        throw new RpcError(-32601, "Method not found", method);
    }
  };

  createInterface({ input: process.stdin })
    .on("line", (line) => {
      let request: { id?: unknown; method?: unknown; params?: unknown };
      try {
        request = JSON.parse(line) as typeof request;
      } catch {
        write({ id: null, error: { code: -32700, message: "Parse error" } });
        return;
      }
      const { id, method } = request;
      const params = (request.params ?? {}) as Record<string, unknown>;
      if (typeof method !== "string") return;
      handle(method, params).then(
        (result) => id !== undefined && write({ id, result }),
        (error: unknown) => {
          if (id === undefined) return;
          const e = error instanceof RpcError ? error : new RpcError(-32603, "Internal error");
          write({ id, error: { code: e.code, message: e.message, data: e.data } });
        },
      );
    })
    .on("close", () => void sendLane.then(() => process.exit(0)));
}

if (import.meta.main) {
  const file = process.env.FAKE_IMSG_DB;
  const [command, phone, text] = process.argv.slice(2);
  const usage =
    "usage: FAKE_IMSG_DB=<file> fake-imsg.ts rpc | parent <phone> <text> | operator <phone> <text>\n";
  if (!file) {
    process.stderr.write(usage);
    process.exit(2);
  }
  const messages = new FakeMessages(file);
  if (command === "rpc") {
    serveRpc(messages);
    const parent = process.ppid;
    setInterval(() => process.ppid !== parent && process.exit(0), 250);
  } else if (command === "parent" && phone && text) {
    messages.parentTexts(phone, text);
  } else if (command === "operator" && phone && text) {
    messages.operatorTypes(phone, text);
  } else {
    process.stderr.write(usage);
    process.exit(2);
  }
}
