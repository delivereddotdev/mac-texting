#!/usr/bin/env node
import { createInterface } from "node:readline";
import { FakeMessages, type FakeRow, type SendBehavior } from "./messages-db.ts";

/**
 * A fake `imsg rpc` for tests and for running the service by hand without a Mac's Messages.
 * It speaks the JSON-RPC that imsg's docs/rpc.md describes, over stdin and stdout, against the
 * pretend database in FAKE_IMSG_DB (see messages-db.ts). Like imsg, it rejects unknown or
 * mistyped params with -32602, so a request this service shapes wrongly fails here too.
 *
 *   initialize, status, watch.subscribe, watch.unsubscribe, messages.after, send
 */

type Params = Record<string, unknown>;
type Spec = Record<string, "int" | "string" | "bool" | "strings">;

class RpcError extends Error {
  readonly code: number;
  readonly data: unknown;
  constructor(code: number, message: string, data?: unknown) {
    super(message);
    this.code = code;
    this.data = data;
  }
}

const dbFile = process.env.FAKE_IMSG_DB;
if (process.argv[2] !== "rpc" || !dbFile) {
  process.stderr.write("usage: FAKE_IMSG_DB=<file> fake-imsg rpc\n");
  process.exit(2);
}
const db = new FakeMessages(dbFile, process.env.FAKE_IMSG_ACCOUNT);
const OTHER_NUMBER = "+19725550111";

function write(message: object): void {
  process.stdout.write(`${JSON.stringify({ jsonrpc: "2.0", ...message })}\n`);
}

function checkParams(params: Params, spec: Spec, aliases: Record<string, string> = {}): Params {
  const out: Params = {};
  for (const [rawKey, value] of Object.entries(params)) {
    const key = aliases[rawKey] ?? rawKey;
    const type = spec[key];
    const ok =
      (type === "int" && Number.isInteger(value)) ||
      (type === "string" && typeof value === "string") ||
      (type === "bool" && typeof value === "boolean") ||
      (type === "strings" && Array.isArray(value) && value.every((v) => typeof v === "string"));
    if (!ok) throw new RpcError(-32602, `invalid params: ${rawKey}`);
    out[key] = value;
  }
  return out;
}

function statusSnapshot() {
  const ready = db.read().databaseReady;
  return {
    version: "0.0.0-fake",
    protocol_version: 1,
    database: ready
      ? { path: dbFile, ready: true, features: {} }
      : {
          path: dbFile,
          ready: false,
          error: "Full Disk Access is needed to read the Messages database.",
        },
    bridge: { ready: false },
    contacts: { available: false },
  };
}

function toPayload(row: FakeRow, withAttachments: boolean): Record<string, unknown> {
  const payload: Record<string, unknown> = {
    ...row,
    attachments: withAttachments ? row.attachments : [],
  };
  if (!row.is_from_me) delete payload.destination_caller_id;
  return payload;
}

function requireDatabase(): void {
  if (!db.read().databaseReady) {
    throw new RpcError(-32002, "database unavailable", "Messages database is not readable");
  }
}

type Subscription = {
  id: number;
  cursor: number;
  changesAfter: number;
  bufferLimit: number;
  attachments: boolean;
};
const subscriptions = new Map<number, Subscription>();
let nextSubscription = 1;

function pump(): void {
  if (subscriptions.size === 0) return;
  const snap = db.read();
  for (const sub of subscriptions.values()) {
    const fresh = snap.rows.filter((r) => r.id > sub.cursor);
    const batch = fresh.slice(0, sub.bufferLimit);
    for (const row of batch) {
      write({
        method: "message",
        params: { subscription: sub.id, message: toPayload(row, sub.attachments) },
      });
      sub.cursor = row.id;
    }
    if (fresh.length > sub.bufferLimit) {
      write({
        method: "watch.overflow",
        params: {
          subscription: sub.id,
          resume_after_rowid: sub.cursor,
          reason: "buffer_limit_exceeded",
          terminal: true,
        },
      });
      subscriptions.delete(sub.id);
      continue;
    }
    for (const change of snap.changes.filter((c) => c.line > sub.changesAfter)) {
      sub.changesAfter = change.line;
      const row = snap.rows.find((r) => r.guid === change.guid);
      if (row === undefined) continue;
      const at = change.type === "edited" ? { edited_at: change.at } : { unsent_at: change.at };
      write({
        method: "message",
        params: {
          subscription: sub.id,
          message: {
            ...toPayload(row, sub.attachments),
            text: change.text,
            type: change.type,
            ...at,
          },
        },
      });
    }
  }
}
setInterval(pump, 50).unref();

let laneBlocked = false;
let lane: Promise<unknown> = Promise.resolve();

function deliveryError(disposition: string, retrySafe: boolean): RpcError {
  return new RpcError(retrySafe ? -32603 : -32001, `send ${disposition}`, {
    retry_safe: retrySafe,
    disposition,
    transport: "applescript",
    operation: "send",
    detail: "redacted",
  });
}

async function send(params: Params): Promise<unknown> {
  const p = checkParams(
    params,
    {
      to: "string",
      text: "string",
      file: "string",
      service: "string",
      region: "string",
      allow_sms_fallback: "bool",
      transport: "string",
      chat_id: "int",
      chat_identifier: "string",
      chat_guid: "string",
    },
    { allowSMSFallback: "allow_sms_fallback" },
  );
  if (typeof p.to !== "string" || typeof p.text !== "string") {
    throw new RpcError(-32602, "invalid params: this fake supports direct text sends only");
  }
  if (p.service !== undefined && !["imessage", "sms", "auto"].includes(p.service as string)) {
    throw new RpcError(-32602, "invalid params: service");
  }
  if (laneBlocked) {
    throw new RpcError(-32004, "mutation lane blocked", {
      retry_safe: true,
      disposition: "not_started",
      transport: "applescript",
      operation: "send",
      detail: "an earlier send is still in flight",
    });
  }
  const snap = db.read();
  const plan = snap.plans[0];
  const behavior: SendBehavior = plan?.behavior ?? "deliver";
  if (plan) db.markUsed(plan.line);
  const to = p.to;
  const text = p.text;
  switch (behavior) {
    case "deliver": {
      const row = db.sent(to, text);
      return snap.databaseReady
        ? { ok: true, transport: "applescript", id: row.id, guid: row.guid }
        : { ok: true, transport: "applescript" };
    }
    case "deliver_from_other_number": {
      const row = db.sent(to, text, OTHER_NUMBER);
      return { ok: true, transport: "applescript", id: row.id, guid: row.guid };
    }
    case "deliver_unconfirmed":
      db.sent(to, text);
      throw deliveryError("may_have_completed", false);
    case "not_started":
      throw deliveryError("not_started", true);
    case "still_in_flight":
      db.sent(to, text);
      laneBlocked = true;
      throw deliveryError("still_in_flight", false);
    case "deliver_then_hang":
      db.sent(to, text);
      return new Promise(() => {});
    case "crash":
      process.exit(1);
  }
}

async function handle(method: string, params: Params): Promise<unknown> {
  switch (method) {
    case "initialize": {
      const p = checkParams(params, { protocol_version: "int" });
      if (p.protocol_version !== undefined && p.protocol_version !== 1) {
        throw new RpcError(-32602, "invalid params: protocol_version");
      }
      return statusSnapshot();
    }
    case "status":
      checkParams(params, {});
      return statusSnapshot();
    case "watch.subscribe": {
      const p = checkParams(
        params,
        {
          chat_id: "int",
          since_rowid: "int",
          participants: "strings",
          start: "string",
          end: "string",
          attachments: "bool",
          include_reactions: "bool",
          debounce_ms: "int",
          buffer_limit: "int",
        },
        { debounceMs: "debounce_ms", bufferLimit: "buffer_limit" },
      );
      const bufferLimit = (p.buffer_limit as number | undefined) ?? 256;
      if (bufferLimit < 1 || bufferLimit > 4096)
        throw new RpcError(-32602, "invalid params: buffer_limit");
      if (p.chat_id !== undefined || p.participants !== undefined) {
        throw new RpcError(-32602, "invalid params: this fake watches all chats only");
      }
      requireDatabase();
      const snap = db.read();
      const since = (p.since_rowid as number | undefined) ?? 0;
      const tail = snap.rows.at(-1)?.id ?? 0;
      const sub: Subscription = {
        id: nextSubscription++,
        cursor: since === 0 ? tail : since === -1 ? 0 : since,
        changesAfter: Math.max(
          -1,
          ...snap.changes.map((c) => c.line),
          ...snap.plans.map((pl) => pl.line),
        ),
        bufferLimit,
        attachments: p.attachments === true,
      };
      subscriptions.set(sub.id, sub);
      return { subscription: sub.id, buffer_limit: bufferLimit };
    }
    case "watch.unsubscribe": {
      const p = checkParams(params, { subscription: "int" });
      subscriptions.delete(p.subscription as number);
      return { ok: true };
    }
    case "messages.after": {
      const p = checkParams(params, {
        since_rowid: "int",
        chat_id: "int",
        limit: "int",
        attachments: "bool",
        convert_attachments: "bool",
        include_reactions: "bool",
      });
      const since = p.since_rowid;
      if (typeof since !== "number" || since < 0)
        throw new RpcError(-32602, "invalid params: since_rowid");
      const limit = (p.limit as number | undefined) ?? 100;
      if (limit < 1 || limit > 500) throw new RpcError(-32602, "invalid params: limit");
      requireDatabase();
      const rows = db.read().rows.filter((r) => r.id > since);
      const page = rows.slice(0, limit);
      return {
        messages: page.map((r) => toPayload(r, p.attachments === true)),
        next_rowid: page.at(-1)?.id ?? since,
        has_more: rows.length > limit,
      };
    }
    case "send": {
      const result = lane.then(() => send(params));
      lane = result.catch(() => undefined);
      return result;
    }
    default:
      throw new RpcError(-32601, "method not found");
  }
}

const input = createInterface({ input: process.stdin });
input.on("line", (line) => {
  let request: { id?: unknown; method?: unknown; params?: unknown };
  try {
    request = JSON.parse(line) as typeof request;
  } catch {
    write({ id: null, error: { code: -32700, message: "parse error" } });
    return;
  }
  const { id, method } = request;
  const params = request.params ?? {};
  if (
    typeof method !== "string" ||
    typeof params !== "object" ||
    Array.isArray(params) ||
    params === null
  ) {
    if (id !== undefined) write({ id, error: { code: -32600, message: "invalid request" } });
    return;
  }
  handle(method, params as Params).then(
    (result) => {
      if (id !== undefined) write({ id, result });
    },
    (error: unknown) => {
      if (id === undefined) return;
      const e = error instanceof RpcError ? error : new RpcError(-32603, "internal error");
      write({ id, error: { code: e.code, message: e.message, data: e.data } });
    },
  );
});
input.on("close", () => process.exit(0));
