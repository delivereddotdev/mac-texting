import type { AgentInputItem } from "@openai/agents";
import { nowIso } from "../clock.ts";
import type { ContactId } from "../conversations/index.ts";
import { db, inTransaction } from "../store/index.ts";

export type TurnOutcome = "running" | "done" | "failed" | "repaired" | "skipped";

export type TurnRow = { id: number; started_at: string; input_through: number };

export function beginTurn(contactId: ContactId, shownThrough: number): number {
  const result = db().run(
    "INSERT INTO turns (contact_id, started_at, outcome, input_after, input_through, content_hash) VALUES (?, ?, 'running', ?, ?, '')",
    [contactId, nowIso(), shownThrough, shownThrough],
  );
  return Number(result.lastInsertRowid);
}

export function noteTurnContent(turnId: number, contentHash: string): void {
  db().run("UPDATE turns SET content_hash = ? WHERE id = ?", [contentHash, turnId]);
}

export function noteTurnInput(turnId: number, after: number, through: number): void {
  db().run("UPDATE turns SET input_after = ?, input_through = ? WHERE id = ?", [
    after,
    through,
    turnId,
  ]);
}

export function endTurn(
  turnId: number,
  outcome: Exclude<TurnOutcome, "running">,
  error: string | null,
  trace: unknown,
): void {
  db().run("UPDATE turns SET outcome = ?, ended_at = ?, error = ?, trace = ? WHERE id = ?", [
    outcome,
    nowIso(),
    error,
    trace === null ? null : JSON.stringify(trace),
    turnId,
  ]);
}

export function unsettledTurns(contactId: ContactId, currentTurnId: number): TurnRow[] {
  return db()
    .query<TurnRow, [number, number]>(
      "SELECT id, started_at, input_through FROM turns WHERE contact_id = ? AND id != ? AND outcome IN ('running', 'failed') ORDER BY id",
    )
    .all(contactId, currentTurnId);
}

export function markRepaired(turns: TurnRow[]): void {
  for (const turn of turns)
    db().run("UPDATE turns SET outcome = 'repaired' WHERE id = ?", [turn.id]);
}

export function previousTurnStartedAt(contactId: ContactId, currentTurnId: number): string | null {
  const row = db()
    .query<{ started_at: string }, [number, number]>(
      "SELECT started_at FROM turns WHERE contact_id = ? AND id != ? AND outcome != 'skipped' ORDER BY id DESC LIMIT 1",
    )
    .get(contactId, currentTurnId);
  return row?.started_at ?? null;
}

export function latestTurnVerdict(): "done" | "failed" | null {
  const row = db()
    .query<{ outcome: "done" | "failed" }, []>(
      "SELECT outcome FROM turns WHERE outcome IN ('done', 'failed') ORDER BY id DESC LIMIT 1",
    )
    .get();
  return row?.outcome ?? null;
}

export function toolCallStarted(turnId: number, callId: string, name: string, args: unknown): void {
  db().run(
    "INSERT OR IGNORE INTO tool_calls (call_id, turn_id, name, arguments, started_at) VALUES (?, ?, ?, ?, ?)",
    [callId, turnId, name, JSON.stringify(args), nowIso()],
  );
}

export function toolCallFinished(callId: string, output: string): void {
  db().run("UPDATE tool_calls SET output = ?, finished_at = ? WHERE call_id = ?", [
    output,
    nowIso(),
    callId,
  ]);
}

export function recordedToolOutput(callId: string): string | null {
  const row = db()
    .query<{ output: string | null }, [string]>("SELECT output FROM tool_calls WHERE call_id = ?")
    .get(callId);
  return row?.output ?? null;
}

export function conversationItems(contactId: ContactId): AgentInputItem[] {
  return db()
    .query<{ item: string }, [number]>("SELECT item FROM ai_items WHERE contact_id = ? ORDER BY id")
    .all(contactId)
    .map((row) => JSON.parse(row.item) as AgentInputItem);
}

export function appendConversationItems(contactId: ContactId, items: AgentInputItem[]): void {
  if (items.length === 0) return;
  inTransaction(() => {
    for (const item of items) {
      db().run("INSERT INTO ai_items (contact_id, item) VALUES (?, ?)", [
        contactId,
        JSON.stringify(item),
      ]);
    }
  });
}
