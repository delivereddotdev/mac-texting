import { describe, expect, test } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { loadConfig } from "../config.ts";
import {
  beginAttempt,
  parsePhone,
  recordLead,
  recordParentText,
  recordSendOutcome,
  replyMode,
  setReplyMode,
  takeOver,
} from "../conversations/index.ts";
import { closeStore, db, openStore } from "../store/index.ts";
import {
  applyQueuedCommand,
  flushOpsSync,
  pendingOutboxCount,
  resetOpsSyncState,
} from "./index.ts";

function withTempMini<T>(
  envPatch: Record<string, string | undefined>,
  run: () => Promise<T>,
): Promise<T> {
  const dir = mkdtempSync(join(tmpdir(), "demo-ops-sync-"));
  const saved: Record<string, string | undefined> = {};
  const defaults: Record<string, string> = {
    TEXTING_DATA_DIR: dir,
    TEXTING_CONTENT_DIR: process.cwd(),
    TEXTING_IMSG_BIN: "/bin/true",
    TEXTING_CALENDAR_BIN: "/bin/true",
    TEXTING_SECRETS_FILE: "/dev/null",
    TEXTING_FIRST_TEXT_DELAY_SECONDS: "0",
    ...envPatch,
  };
  for (const [k, v] of Object.entries(defaults)) {
    saved[k] = process.env[k];
    if (v === undefined) delete process.env[k];
    else process.env[k] = v;
  }
  loadConfig();
  openStore();
  resetOpsSyncState();
  return run().finally(() => {
    resetOpsSyncState();
    closeStore();
    for (const [k, v] of Object.entries(saved)) {
      if (v === undefined) delete process.env[k];
      else process.env[k] = v;
    }
    rmSync(dir, { recursive: true, force: true });
  });
}

describe("ops sync outbox", () => {
  test("buffers leads, parent texts, and delivery updates while Ops is down and flushes final state on recovery", async () => {
    let opsOnline = false;
    const received: Array<{
      threads: Array<{ phone: string }>;
      messages: Array<{
        miniMessageId: number;
        author: string;
        delivery: string | null;
        route: string | null;
        text: string;
      }>;
      events: Array<{ kind: string }>;
    }> = [];

    const mockOps = Bun.serve({
      hostname: "127.0.0.1",
      port: 0,
      async fetch(request) {
        if (request.headers.get("authorization") !== "Bearer ops-secret") {
          return new Response("unauthorized", { status: 401 });
        }
        if (!opsOnline) return new Response("service unavailable", { status: 503 });
        const body = (await request.json()) as (typeof received)[number];
        received.push(body);
        return Response.json({ ok: true });
      },
    });

    try {
      await withTempMini(
        { TEXTING_OPS_URL: mockOps.url.href.replace(/\/+$/, ""), OPS_API_KEY: "ops-secret" },
        async () => {
          const phone = parsePhone("+14695550191")!;
          const taken = recordLead({
            phone,
            language: "en",
            leadId: "lead-1",
            greeting: "Hi from Demo Studio!",
            attribution: null,
          });
          expect(taken.firstMessage).not.toBeNull();
          const ticket = taken.firstMessage!;
          beginAttempt(ticket, "imessage");
          recordSendOutcome(ticket, { kind: "sent" });
          recordParentText(taken.contactId, {
            guid: "incoming-guid-1",
            text: "Can we meet Thursday?",
            at: "2026-11-30T03:00:00.000Z",
            hasAttachments: false,
          });

          expect(pendingOutboxCount()).toBeGreaterThan(0);
          expect(await flushOpsSync({ force: true })).toBe(false);
          expect(received.length).toBe(0);
          expect(pendingOutboxCount()).toBeGreaterThan(0);

          opsOnline = true;
          expect(await flushOpsSync({ force: true })).toBe(true);
          expect(pendingOutboxCount()).toBe(0);
          expect(received.length).toBe(1);

          const batch = received[0]!;
          expect(batch.threads.some((t) => t.phone === phone)).toBe(true);
          const firstMsg = batch.messages.find((m) => m.miniMessageId === ticket.messageId);
          expect(firstMsg?.delivery).toBe("sent");
          expect(firstMsg?.route).toBe("imessage");
          expect(
            batch.messages.some((m) => m.author === "parent" && m.text === "Can we meet Thursday?"),
          ).toBe(true);
          expect(batch.events.length).toBeGreaterThan(0);
        },
      );
    } finally {
      await mockOps.stop(true);
    }
  });

  test("applies queued commands idempotently, expires stale toggles, and skips malformed payloads", async () => {
    const received: Array<{
      commandResults: Array<{ id: string; outcome: string; reason: string | null }>;
    }> = [];

    const mockOps = Bun.serve({
      hostname: "127.0.0.1",
      port: 0,
      async fetch(request) {
        const body = (await request.json()) as (typeof received)[number];
        received.push(body);
        return Response.json({ ok: true });
      },
    });

    try {
      await withTempMini(
        { TEXTING_OPS_URL: mockOps.url.href.replace(/\/+$/, ""), OPS_API_KEY: "ops-secret" },
        async () => {
          setReplyMode("auto");
          const phone = parsePhone("+14695550192")!;
          const taken = recordLead({
            phone,
            language: "en",
            leadId: "lead-cmd-1",
            greeting: "Hi!",
            attribution: null,
          });
          recordParentText(taken.contactId, {
            guid: "parent-msg-1",
            text: "Hello!",
            at: new Date(Date.now() + 1000).toISOString(),
            hasAttachments: false,
          });
          takeOver(taken.contactId);
          expect(await flushOpsSync({ force: true })).toBe(true);
          received.length = 0;

          const handBackEnvelope = JSON.stringify({
            v: 1,
            id: "cmd-handback-1",
            issuedAt: new Date().toISOString(),
            kind: "set_hold",
            phone,
            held: false,
          });
          expect(await applyQueuedCommand(handBackEnvelope)).toBe("applied");
          const afterFirst = db()
            .query<{ held_by_operator: number; turn_due_at: string | null }, [number]>(
              "SELECT held_by_operator, turn_due_at FROM contacts WHERE id = ?",
            )
            .get(taken.contactId);
          expect(afterFirst?.held_by_operator).toBe(0);
          expect(afterFirst?.turn_due_at).not.toBeNull();

          expect(await applyQueuedCommand(handBackEnvelope)).toBe("duplicate");
          const handedBackEvents = db()
            .query<{ count: number }, [number]>(
              "SELECT COUNT(*) AS count FROM events WHERE contact_id = ? AND kind = 'handed_back'",
            )
            .get(taken.contactId);
          expect(handedBackEvents?.count).toBe(1);

          const staleEnvelope = JSON.stringify({
            v: 1,
            id: "cmd-stale-1",
            issuedAt: new Date(Date.now() - 15 * 60 * 1000).toISOString(),
            kind: "set_hold",
            phone,
            held: true,
          });
          expect(await applyQueuedCommand(staleEnvelope)).toBe("expired");
          const afterStale = db()
            .query<{ held_by_operator: number }, [number]>(
              "SELECT held_by_operator FROM contacts WHERE id = ?",
            )
            .get(taken.contactId);
          expect(afterStale?.held_by_operator).toBe(0);

          expect(await applyQueuedCommand("{not-json")).toBe("malformed");
          expect(await applyQueuedCommand(JSON.stringify({ v: 1, kind: "bogus" }))).toBe(
            "malformed",
          );

          const offEnvelope = JSON.stringify({
            v: 1,
            id: "cmd-off-1",
            issuedAt: new Date().toISOString(),
            kind: "set_global_reply_mode",
            mode: "off",
          });
          expect(await applyQueuedCommand(offEnvelope)).toBe("applied");
          expect(replyMode()).toBe("off");

          expect(await flushOpsSync({ force: true })).toBe(true);
          const settled = received.flatMap((b) => b.commandResults);
          expect(settled.find((r) => r.id === "cmd-handback-1")?.outcome).toBe("applied");
          expect(settled.find((r) => r.id === "cmd-stale-1")?.outcome).toBe("expired");
          expect(settled.find((r) => r.id === "cmd-off-1")?.outcome).toBe("applied");
        },
      );
    } finally {
      await mockOps.stop(true);
    }
  });
});
