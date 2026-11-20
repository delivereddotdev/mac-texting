import { now } from "../clock.ts";
import { config } from "../config.ts";
import {
  attachGuid,
  guidOfSend,
  recordOwnAccountText,
  recordParentText,
  recordSendOutcome,
  type SendOutcome,
  type SendTicket,
} from "../conversations/index.ts";
import { code, log } from "../log.ts";
import { readSetting, writeSetting } from "../store/index.ts";
import { ImsgChild, type RpcReply } from "./rpc.ts";
import { DATABASE_UNAVAILABLE, Notification, databaseReady, judgeSend, judgeSendStatus, privacyGate } from "./wire.ts";

export type MessagesReadHealth = "ok" | "needs_full_disk_access" | "down";
export type MessagesSendHealth = "ok" | "needs_permission" | "failing" | "untested";

const SEND_HEALTHS: readonly MessagesSendHealth[] = ["ok", "needs_permission", "failing"];

const STATUS_EVERY_MS = 30_000;
const READ_TIMEOUT_MS = 20_000;
const SEND_TIMEOUT_MS = 300_000;
const RESTART_FIRST_MS = 1_000;
const RESTART_MAX_MS = 60_000;
const SEND_WAITS_FOR_IMSG_MS = RESTART_MAX_MS + READ_TIMEOUT_MS;
const ASK_MESSAGES_EVERY_MS = 2_000;
const MESSAGES_DECIDES_WITHIN_MS = 120_000;

let child: ImsgChild | null = null;
let running = false;
let readHealth: MessagesReadHealth = "down";
let watching = false;
let restartDelay = RESTART_FIRST_MS;
let restartTimer: Timer | undefined;
let statusTimer: Timer | undefined;
let sendLane: Promise<unknown> = Promise.resolve();

export function startMessages(): void {
  running = true;
  readHealth = "down";
  restartDelay = RESTART_FIRST_MS;
  launch();
  statusTimer = setInterval(() => void refresh(), STATUS_EVERY_MS);
}

export async function stopMessages(): Promise<void> {
  running = false;
  clearInterval(statusTimer);
  clearTimeout(restartTimer);
  await child?.stop();
  await sendLane;
  child = null;
}

export function messagesHealth(): { read: MessagesReadHealth; send: MessagesSendHealth } {
  const send = SEND_HEALTHS.find((health) => health === readSetting("messages_send")) ?? "untested";
  return { read: readHealth, send };
}

export type SendClaim<Declined> = { ticket: SendTicket } | { declined: Declined };

export function send<Declined>(claim: () => SendClaim<Declined>): Promise<SendOutcome | { declined: Declined }> {
  const result = sendLane.then(async () => {
    await waitUntilWatching();
    const claimed = claim();
    return "ticket" in claimed ? sendNow(claimed.ticket) : claimed;
  });
  sendLane = result.catch(() => undefined);
  return result;
}

export async function probeMessagesRead(): Promise<MessagesReadHealth> {
  const probe = new ImsgChild(config().imsgBin, { onNotification: () => {}, onExit: () => {} });
  if (!probe.start()) return "down";
  const reply = await probe.request("status", {}, READ_TIMEOUT_MS);
  await probe.stop();
  return readHealthFrom(reply);
}

function launch(): void {
  watching = false;
  const imsg = new ImsgChild(config().imsgBin, {
    onNotification: (notification) => {
      if (child === imsg) onNotification(notification);
    },
    onExit: () => {
      if (child === imsg) onExit();
    },
  });
  child = imsg;
  if (!imsg.start()) {
    readHealth = "down";
    log("imsg_start_failed");
    child = null;
    scheduleRestart();
    return;
  }
  void imsg.request("initialize", { protocol_version: 1 }, READ_TIMEOUT_MS).then((reply) => {
    if (child !== imsg) return;
    const health = readHealthFrom(reply);
    if (health === "ok") return subscribe(imsg, storedCursor());
    readHealth = health;
  });
}

function onExit(): void {
  child = null;
  watching = false;
  readHealth = "down";
  log("imsg_exited", { restartInMs: running ? restartDelay : null });
  if (running) scheduleRestart();
}

function scheduleRestart(): void {
  if (!running) return;
  restartTimer = setTimeout(launch, restartDelay);
  restartDelay = Math.min(restartDelay * 2, RESTART_MAX_MS);
}

async function refresh(): Promise<void> {
  const imsg = child;
  if (imsg === null) return;
  const reply = await imsg.request("status", {}, READ_TIMEOUT_MS);
  if (child !== imsg) return;
  const health = readHealthFrom(reply);
  if (health !== "ok") {
    readHealth = health;
    watching = false;
    return;
  }
  if (!watching) await subscribe(imsg, storedCursor());
}

async function subscribe(imsg: ImsgChild, since: number | null): Promise<void> {
  const reply = await imsg.request(
    "watch.subscribe",
    { debounce_ms: 500, buffer_limit: 1024, attachments: true, ...(since === null ? {} : { since_rowid: since }) },
    READ_TIMEOUT_MS,
  );
  if (child !== imsg) return;
  if (reply.kind === "result") {
    watching = true;
    readHealth = "ok";
    restartDelay = RESTART_FIRST_MS;
    log("watch_started", { fromRow: since });
    return;
  }
  watching = false;
  readHealth = reply.kind === "error" && reply.code === DATABASE_UNAVAILABLE ? "needs_full_disk_access" : "down";
  log("watch_failed", { code: code(reply.kind === "error" ? reply.code : reply.kind) });
}

function readHealthFrom(reply: RpcReply): MessagesReadHealth {
  const ready = databaseReady(reply);
  if (ready === null) return "down";
  return ready ? "ok" : "needs_full_disk_access";
}

function onNotification(raw: unknown): void {
  const notification = Notification.safeParse(raw);
  if (!notification.success) return;
  if (notification.data.method === "watch.overflow") {
    watching = false;
    log("watch_overflow");
    const imsg = child;
    if (imsg !== null) void subscribe(imsg, notification.data.params.resume_after_rowid);
    return;
  }
  const gated = privacyGate(notification.data.params.message);
  if (gated.kind === "unreadable") return;
  if (gated.kind === "contact") {
    if (gated.fromMe) recordOwnAccountText(gated.contactId, gated.row);
    else recordParentText(gated.contactId, gated.row);
  }
  advanceCursor(gated.rowid);
}

function storedCursor(): number | null {
  const stored = readSetting("imsg_cursor");
  return stored === null ? null : Number(stored);
}

function advanceCursor(rowid: number): void {
  const current = storedCursor();
  if (current === null || rowid > current) writeSetting("imsg_cursor", String(rowid));
}

function watchingMessages(): boolean {
  return child !== null && readHealth === "ok" && watching;
}

async function waitUntilWatching(): Promise<void> {
  const started = performance.now();
  while (
    running &&
    !watchingMessages() &&
    readHealth !== "needs_full_disk_access" &&
    performance.now() - started < SEND_WAITS_FOR_IMSG_MS
  ) {
    await Bun.sleep(100);
  }
}

async function sendNow(ticket: SendTicket): Promise<SendOutcome> {
  const imsg = child;
  let outcome: SendOutcome;
  let restartImsg = false;
  if (imsg === null || !watchingMessages()) {
    outcome = { kind: "not_sent", failure: "cannot_read_messages" };
  } else {
    const reply = await imsg.request(
      "send",
      { to: ticket.to, text: ticket.text, service: "imessage", region: "US" },
      SEND_TIMEOUT_MS,
    );
    const verdict = judgeSend(reply);
    restartImsg = verdict.restartImsg;
    if (verdict.permission !== null) writeSetting("messages_send", verdict.permission);
    if (verdict.guid !== null) attachGuid(ticket.messageId, verdict.guid);
    outcome = verdict.askMessages
      ? await outcomeFromMessages(ticket, verdict.ifMessagesNeverAnswers)
      : verdict.ifMessagesNeverAnswers;
  }
  recordSendOutcome(ticket, outcome);
  log("send_finished", {
    message: ticket.messageId,
    contact: ticket.contactId,
    outcome: code(outcome.kind),
    failure: outcome.kind === "sent" ? null : code(outcome.failure),
  });
  if (restartImsg && imsg !== null && child === imsg) await imsg.stop();
  return outcome;
}

async function outcomeFromMessages(ticket: SendTicket, ifNeverAnswers: SendOutcome): Promise<SendOutcome> {
  const giveUpAt = now().getTime() + MESSAGES_DECIDES_WITHIN_MS;
  while (running) {
    const guid = guidOfSend(ticket);
    const imsg = child;
    if (guid !== null && imsg !== null) {
      const says = judgeSendStatus(await imsg.request("message.send_status", { guid }, READ_TIMEOUT_MS));
      if (says.kind === "went_out") {
        writeSetting("messages_send", "ok");
        return { kind: "sent", guid };
      }
      if (says.kind === "failed") {
        writeSetting("messages_send", "failing");
        return { kind: "not_sent", failure: says.failure };
      }
    }
    if (now().getTime() >= giveUpAt) break;
    await Bun.sleep(ASK_MESSAGES_EVERY_MS);
  }
  return ifNeverAnswers;
}
