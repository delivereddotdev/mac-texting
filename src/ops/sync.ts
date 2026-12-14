import { existsSync, readFileSync } from "node:fs";
import { aiHealth } from "../agent/index.ts";
import { calendarHealth } from "../calendar/index.ts";
import { nowIso } from "../clock.ts";
import { config } from "../config.ts";
import { alertDelivery, replyMode, type ReplyMode } from "../conversations/index.ts";
import { messagesHealth } from "../imessage/index.ts";
import { websiteHandoff } from "../leads/index.ts";
import { code, log } from "../log.ts";
import { db, inTransaction, readSetting, writeSetting } from "../store/index.ts";

const REQUEST_TIMEOUT_MS = 10_000;
const BATCH_LIMIT = 150;
const STATUS_HEARTBEAT_MS = 60_000;
const BACKOFF_MS = [2_000, 5_000, 15_000, 60_000] as const;

export type OpsSyncConfig = {
  readonly url: string;
  readonly apiKey: string;
};

type OutboxRow = {
  seq: number;
  entity: string;
  entity_id: string;
};

type ContactSnapshotRow = {
  id: number;
  phone: string;
  site_language: string;
  fields: string;
  reply_mode_override: ReplyMode | null;
  held_by_operator: number;
  closed_at: string | null;
  lesson_at: string | null;
  has_calendar_event: number;
  last_activity_at: string;
};

type MessageSnapshotRow = {
  id: number;
  contact_id: number;
  phone: string;
  author: string;
  text: string;
  at: string;
  delivery: string | null;
  route: string | null;
  has_attachments: number;
  failure: string | null;
};

type EventSnapshotRow = {
  id: number;
  contact_id: number;
  phone: string;
  at: string;
  kind: string;
  text: string;
  data: string | null;
};

type CommandResultRow = {
  id: string;
  outcome: string;
  reason: string | null;
  at: string;
};

let inFlight: Promise<boolean> | null = null;
let failureCount = 0;
let nextAllowedAt = 0;
let cachedConfig: OpsSyncConfig | null | undefined = undefined;
let lastStatusKey: string | null = null;
let lastStatusPushedAt = 0;

function readVarFromFile(file: string, name: string): string | null {
  if (!existsSync(file)) return null;
  const pattern = new RegExp(`^\\s*(?:export\\s+)?${name}\\s*=\\s*(.*)$`);
  for (const line of readFileSync(file, "utf8").split("\n")) {
    const match = pattern.exec(line);
    const value = match?.[1]?.trim().replace(/^(['"])(.*)\1$/, "$2");
    if (value) return value;
  }
  return null;
}

export function readOpsSyncConfig(): OpsSyncConfig | null {
  if (cachedConfig !== undefined) return cachedConfig;
  const url = config().opsUrl;
  if (!url) {
    cachedConfig = null;
    return null;
  }
  const apiKey =
    process.env.OPS_API_KEY?.trim() || readVarFromFile(config().secretsFile, "OPS_API_KEY");
  cachedConfig = apiKey ? { url, apiKey } : null;
  return cachedConfig;
}

export function seedOpsOutboxIfNeeded(): void {
  if (readSetting("ops_sync_seeded") === "1") return;
  inTransaction(() => {
    if (readSetting("ops_sync_seeded") === "1") return;
    const conn = db();
    conn.run("INSERT INTO sync_outbox (entity, entity_id) VALUES ('status', 'mini')");
    conn.run(
      "INSERT INTO sync_outbox (entity, entity_id) SELECT 'contact', CAST(id AS TEXT) FROM contacts",
    );
    conn.run(
      "INSERT INTO sync_outbox (entity, entity_id) SELECT 'message', CAST(id AS TEXT) FROM messages",
    );
    conn.run(
      "INSERT INTO sync_outbox (entity, entity_id) SELECT 'event', CAST(id AS TEXT) FROM events",
    );
    writeSetting("ops_sync_seeded", "1");
  });
}

function parseFields(raw: string): Record<string, string> {
  try {
    const parsed: unknown = JSON.parse(raw);
    if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) return {};
    const result: Record<string, string> = {};
    for (const [key, val] of Object.entries(parsed)) {
      if (typeof val === "string") result[key] = val;
    }
    return result;
  } catch {
    return {};
  }
}

function parseEventData(raw: string | null): Record<string, unknown> {
  if (!raw) return {};
  try {
    const parsed: unknown = JSON.parse(raw);
    if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) return {};
    return parsed as Record<string, unknown>;
  } catch {
    return {};
  }
}

function currentStatusSnapshot() {
  const msgHealth = messagesHealth();
  return {
    replyMode: replyMode(),
    health: {
      messagesRead: msgHealth.read,
      messagesSend: msgHealth.send,
      calendar: calendarHealth(),
      ai: aiHealth(),
      websiteHandoff: websiteHandoff(),
      alertDelivery: alertDelivery(),
    },
    syncedAt: nowIso(),
  };
}

function statusFingerprint(status: {
  replyMode: ReplyMode;
  health: Record<string, unknown>;
}): string {
  return JSON.stringify({ replyMode: status.replyMode, health: status.health });
}

function buildBatch(rows: OutboxRow[], maxSeq: number) {
  const conn = db();
  const contactIds = new Set<number>();
  const messageIds = new Set<number>();
  const eventIds = new Set<number>();
  const commandResultIds = new Set<string>();

  for (const row of rows) {
    if (row.entity === "contact") {
      const id = Number(row.entity_id);
      if (Number.isSafeInteger(id) && id > 0) contactIds.add(id);
    } else if (row.entity === "message") {
      const id = Number(row.entity_id);
      if (Number.isSafeInteger(id) && id > 0) messageIds.add(id);
    } else if (row.entity === "event") {
      const id = Number(row.entity_id);
      if (Number.isSafeInteger(id) && id > 0) eventIds.add(id);
    } else if (row.entity === "command_result" && row.entity_id.length > 0) {
      commandResultIds.add(row.entity_id);
    }
  }

  const threads = [...contactIds]
    .map((id) =>
      conn
        .query<ContactSnapshotRow, [number, number, number, number, number]>(
          `SELECT c.id, c.phone, c.site_language, c.fields, c.reply_mode_override,
                  c.held_by_operator, c.closed_at,
                  (SELECT ce.start FROM calendar_events ce
                    WHERE ce.contact_id = ? AND ce.deleted_at IS NULL
                    ORDER BY ce.created_at DESC LIMIT 1) AS lesson_at,
                  EXISTS (SELECT 1 FROM calendar_events ce2 WHERE ce2.contact_id = ?) AS has_calendar_event,
                  max(
                    coalesce((SELECT max(at) FROM messages WHERE contact_id = ?), ''),
                    coalesce((SELECT max(at) FROM events WHERE contact_id = ?), ''),
                    c.created_at
                  ) AS last_activity_at
           FROM contacts c WHERE c.id = ?`,
        )
        .get(id, id, id, id, id),
    )
    .filter((row): row is ContactSnapshotRow => row !== null)
    .map((row) => ({
      miniContactId: row.id,
      phone: row.phone,
      siteLanguage: row.site_language,
      replyModeOverride: row.reply_mode_override,
      heldByOperator: row.held_by_operator === 1,
      closed: row.closed_at !== null,
      aiFields: parseFields(row.fields),
      ...(row.has_calendar_event === 1
        ? { lessonAt: row.lesson_at, lessonSynced: true }
        : { lessonSynced: false }),
      lastActivityAt: row.last_activity_at,
    }));

  const messages = [...messageIds]
    .map((id) =>
      conn
        .query<MessageSnapshotRow, [number]>(
          `SELECT m.id, m.contact_id, c.phone, m.author, m.text, m.at, m.delivery,
                  m.has_attachments, m.failure,
                  (SELECT route FROM send_attempts WHERE message_id = m.id ORDER BY rowid DESC LIMIT 1) AS route
           FROM messages m
           JOIN contacts c ON c.id = m.contact_id
           WHERE m.id = ?`,
        )
        .get(id),
    )
    .filter((row): row is MessageSnapshotRow => row !== null)
    .map((row) => ({
      miniMessageId: row.id,
      miniContactId: row.contact_id,
      phone: row.phone,
      author: row.author,
      text: row.text,
      at: row.at,
      delivery: row.delivery,
      route: row.route,
      hasAttachments: row.has_attachments === 1,
      failure: row.failure,
    }));

  const events = [...eventIds]
    .map((id) =>
      conn
        .query<EventSnapshotRow, [number]>(
          `SELECT e.id, e.contact_id, c.phone, e.at, e.kind, e.text, e.data
           FROM events e
           JOIN contacts c ON c.id = e.contact_id
           WHERE e.id = ?`,
        )
        .get(id),
    )
    .filter((row): row is EventSnapshotRow => row !== null)
    .map((row) => ({
      miniEventId: row.id,
      miniContactId: row.contact_id,
      phone: row.phone,
      at: row.at,
      kind: row.kind,
      text: row.text,
      data: parseEventData(row.data),
    }));

  const status = currentStatusSnapshot();

  const commandResults = [...commandResultIds]
    .map((id) =>
      conn
        .query<CommandResultRow, [string]>(
          "SELECT id, outcome, reason, at FROM applied_commands WHERE id = ?",
        )
        .get(id),
    )
    .filter((row): row is CommandResultRow => row !== null)
    .map((row) => ({
      id: row.id,
      outcome: row.outcome,
      reason: row.reason,
      at: row.at,
    }));

  return {
    v: 1 as const,
    syncSeq: maxSeq,
    status,
    threads,
    messages,
    events,
    commandResults,
  };
}

export async function flushOpsSync(options?: { readonly force?: boolean }): Promise<boolean> {
  const settings = readOpsSyncConfig();
  if (settings === null) return false;
  if (!options?.force && Date.now() < nextAllowedAt) return false;
  if (inFlight !== null) return inFlight;

  seedOpsOutboxIfNeeded();
  let rows = db()
    .query<OutboxRow, [number]>(
      "SELECT seq, entity, entity_id FROM sync_outbox ORDER BY seq ASC LIMIT ?",
    )
    .all(BATCH_LIMIT);

  if (rows.length === 0) {
    const status = currentStatusSnapshot();
    const key = statusFingerprint(status);
    const heartbeatDue = Date.now() - lastStatusPushedAt >= STATUS_HEARTBEAT_MS;
    if (key === lastStatusKey && !heartbeatDue) return true;
    db().run("INSERT INTO sync_outbox (entity, entity_id) VALUES ('status', 'mini')");
    rows = db()
      .query<OutboxRow, [number]>(
        "SELECT seq, entity, entity_id FROM sync_outbox ORDER BY seq ASC LIMIT ?",
      )
      .all(BATCH_LIMIT);
    if (rows.length === 0) return true;
  }

  const task = (async () => {
    try {
      const maxSeq = rows[rows.length - 1]!.seq;
      const batch = buildBatch(rows, maxSeq);

      const response = await fetch(`${settings.url}/api/texting/sync`, {
        method: "POST",
        headers: {
          authorization: `Bearer ${settings.apiKey}`,
          "content-type": "application/json",
        },
        body: JSON.stringify(batch),
        signal: AbortSignal.timeout(REQUEST_TIMEOUT_MS),
      });

      if (!response.ok) {
        failureCount += 1;
        const delay = BACKOFF_MS[Math.min(failureCount - 1, BACKOFF_MS.length - 1)]!;
        nextAllowedAt = Date.now() + delay;
        log("ops_sync_failed", { status: response.status, attempts: failureCount });
        return false;
      }

      db().run("DELETE FROM sync_outbox WHERE seq <= ?", [maxSeq]);
      lastStatusKey = statusFingerprint(batch.status);
      lastStatusPushedAt = Date.now();
      failureCount = 0;
      nextAllowedAt = 0;
      return true;
    } catch (error) {
      failureCount += 1;
      const delay = BACKOFF_MS[Math.min(failureCount - 1, BACKOFF_MS.length - 1)]!;
      nextAllowedAt = Date.now() + delay;
      log("ops_sync_failed", {
        code: code(error instanceof Error ? error.name : "network"),
        attempts: failureCount,
      });
      return false;
    }
  })();

  inFlight = task;
  void task.finally(() => {
    if (inFlight === task) inFlight = null;
  });

  return task;
}

export async function stopOpsSync(): Promise<void> {
  if (inFlight !== null) {
    await inFlight.catch(() => undefined);
  }
}

export function resetOpsSyncState(): void {
  inFlight = null;
  failureCount = 0;
  nextAllowedAt = 0;
  cachedConfig = undefined;
  lastStatusKey = null;
  lastStatusPushedAt = 0;
}

export function pendingOutboxCount(): number {
  const row = db().query<{ count: number }, []>("SELECT COUNT(*) AS count FROM sync_outbox").get();
  return row?.count ?? 0;
}
