/**
 * iMessage, through one supervised `imsg rpc` child.
 */

import { now } from "../clock.ts";
import { messagesConfig } from "../config.ts";
import {
  catchUpStart,
  leadHandleFor,
  observeChange,
  observeRow,
  restartWatchBefore,
  watchResumePoint,
  type CatchUpWork,
  type SendOutcome,
  type SendTicket,
} from "../conversations/index.ts";
import { code, log, ref } from "../log.ts";
import type { Instant, Stoppable } from "../primitives.ts";
import { ImsgChild } from "./rpc.ts";
import {
  AfterPage,
  blocksSendLane,
  Notification,
  privacyGate,
  readStatus,
  sentRowid,
  toSendOutcome,
} from "./wire.ts";

export type MessagesStatus = {
  child: "running" | "starting" | "down";
  /** imsg `status` database.ready: false means no Full Disk Access or no chat.db. */
  database: "ready" | "unavailable";
  watching: boolean;
  /** imsg blocked its send lane after a still_in_flight send; cleared by restarting the child. */
  sendLane: "open" | "blocked";
  lastStatusAt: Instant | null;
  /** imsg's own redacted error text from `status`, when something is wrong. */
  detail: string | null;
};

const STATUS_EVERY_MS = 60_000;
const RESTART_FIRST_MS = 1_000;
const RESTART_MAX_MS = 60_000;
const SEND_TIMEOUT_MS = 30_000;
const READ_TIMEOUT_MS = 30_000;

let child: ImsgChild | null = null;
let stopping = false;
let restartDelay = RESTART_FIRST_MS;
let restartTimer: NodeJS.Timeout | undefined;
let status: MessagesStatus = {
  child: "down",
  database: "unavailable",
  watching: false,
  sendLane: "open",
  lastStatusAt: null,
  detail: null,
};

/**
 * Starts the child and keeps it alive.
 */
export function startMessages(): Stoppable {
  stopping = false;
  launch();
  const statusTimer = setInterval(() => void refresh(), STATUS_EVERY_MS);
  return {
    async stop() {
      stopping = true;
      clearInterval(statusTimer);
      clearTimeout(restartTimer);
      await child?.stop();
    },
  };
}

function launch(): void {
  status = { ...status, child: "starting", watching: false, sendLane: "open" };
  const imsg = new ImsgChild(messagesConfig().imsgBin, { onNotification, onExit });
  child = imsg;
  imsg.start();
  void imsg.request("initialize", { protocol_version: 1 }, READ_TIMEOUT_MS).then((reply) => {
    if (child !== imsg) return;
    noteStatus(reply);
    if (reply.kind === "result") status = { ...status, child: "running" };
    return subscribe(watchResumePoint());
  });
}

function onExit(): void {
  status = { ...status, child: "down", watching: false };
  log("imsg_exited", { restartInMs: stopping ? null : restartDelay });
  if (stopping) return;
  restartTimer = setTimeout(launch, restartDelay);
  restartDelay = Math.min(restartDelay * 2, RESTART_MAX_MS);
}

async function subscribe(since: number | null): Promise<void> {
  const imsg = child;
  if (imsg === null) return;
  const reply = await imsg.request(
    "watch.subscribe",
    {
      debounce_ms: 500,
      buffer_limit: 1024,
      attachments: true,
      ...(since === null ? {} : { since_rowid: since }),
    },
    READ_TIMEOUT_MS,
  );
  if (child !== imsg) return;
  if (reply.kind === "result") {
    status = { ...status, watching: true };
    restartDelay = RESTART_FIRST_MS;
    log("watch_started", { fromRow: since });
  } else {
    status = { ...status, watching: false };
    log("watch_failed", { code: reply.kind === "error" ? code(reply.code) : code(reply.kind) });
  }
}

async function refresh(): Promise<void> {
  const imsg = child;
  if (imsg === null) return;
  const reply = await imsg.request("status", {}, READ_TIMEOUT_MS);
  if (child !== imsg) return;
  noteStatus(reply);
  if (status.database === "ready" && !status.watching) await subscribe(watchResumePoint());
}

function noteStatus(reply: Parameters<typeof readStatus>[0]): void {
  const read = readStatus(reply);
  if (read === null) return;
  status = {
    ...status,
    database: read.ready ? "ready" : "unavailable",
    detail: read.error,
    lastStatusAt: now(),
  };
}

function onNotification(raw: unknown): void {
  const notification = Notification.safeParse(raw);
  if (!notification.success) return;
  if (notification.data.method === "watch.overflow") {
    status = { ...status, watching: false };
    log("watch_overflow", {});
    void subscribe(notification.data.params.resume_after_rowid);
    return;
  }
  admit(notification.data.params.message);
}

function admit(message: unknown): void {
  const gated = privacyGate(message, leadHandleFor, messagesConfig().businessNumber);
  if (gated.kind === "row") observeRow(gated.rowid, gated.message);
  else if (gated.kind === "change") observeChange(gated.change);
}

/** Without the watch we could not see Alex take over, or the echo, so we never send blind. */
function cannotSeeThreads(): boolean {
  return !status.watching || status.database !== "ready";
}

export async function send(ticket: SendTicket): Promise<SendOutcome> {
  const imsg = child;
  if (imsg === null || cannotSeeThreads()) {
    return { kind: "not_sent", retryable: true, detail: "not_watching" };
  }
  const cursorBefore = watchResumePoint();
  const reply = await imsg.request(
    "send",
    { to: ticket.to, text: ticket.text, service: "auto", region: "US" },
    SEND_TIMEOUT_MS,
  );
  const outcome = toSendOutcome(reply);
  log("send_result", {
    lead: ref(ticket.to),
    attempt: ticket.attempt,
    outcome: code(outcome.kind),
  });
  const rowid = sentRowid(reply);
  const replaced = rowid !== null && cursorBefore !== null && rowid <= cursorBefore;
  if (replaced) {
    restartWatchBefore(rowid);
    log("messages_replaced", {});
  }
  const laneBlocked = blocksSendLane(reply);
  if (child === imsg && (laneBlocked || replaced)) {
    if (laneBlocked) status = { ...status, sendLane: "blocked" };
    restartDelay = RESTART_FIRST_MS;
    void imsg.stop();
  }
  return outcome;
}

export async function catchUp(work: CatchUpWork): Promise<"caught_up" | "try_later"> {
  const imsg = child;
  if (imsg === null || !status.watching) return "try_later";
  let since = catchUpStart(work);
  if (since === null) return "caught_up";
  for (;;) {
    const reply = await imsg.request(
      "messages.after",
      { since_rowid: since, limit: 500, attachments: true },
      READ_TIMEOUT_MS,
    );
    const page = reply.kind === "result" ? AfterPage.safeParse(reply.result) : null;
    if (page === null || !page.success) return "try_later";
    for (const message of page.data.messages) admit(message);
    since = page.data.next_rowid;
    if (!page.data.has_more) return "caught_up";
  }
}

export function messagesStatus(): MessagesStatus {
  return status;
}
