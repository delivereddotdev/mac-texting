import { randomUUID } from "node:crypto";
import { appendFileSync, existsSync, readFileSync, writeFileSync } from "node:fs";

/**
 * A pretend Messages database for the fake imsg (dev/fake-imsg.ts): one JSON line per event,
 * only ever appended, so the fake and a test or script can write to it at once without losing
 * a line. A row's id is 1000 plus its position among the row lines, like a chat.db ROWID.
 *
 *   { "row": {...} }                  a new message, inbound or from Alex's account
 *   { "change": { guid, type, text } } an edit or unsend of an earlier row
 *   { "plan": "<send behavior>" }     how the next send behaves (see SendBehavior)
 *   { "used": <line> }                the fake used the plan on that line
 *   { "database": "ready" | "unavailable" }
 */

export type SendBehavior =
  /** The text goes out and imsg confirms it. The default when no plan is waiting. */
  | "deliver"
  /** The text goes out but imsg cannot confirm it: -32001 may_have_completed. */
  | "deliver_unconfirmed"
  /** imsg proves the text never left: not_started, retry_safe. */
  | "not_started"
  /** The text goes out, then imsg never answers. For killing the service mid-send. */
  | "deliver_then_hang"
  /** The text goes out and imsg says it is still in flight, which blocks its send lane until restart. */
  | "still_in_flight"
  /** The text goes out from a number other than the business number. */
  | "deliver_from_other_number"
  /** The fake imsg process exits instead of answering. */
  | "crash";

export type FakeRow = {
  id: number;
  chat_id: number;
  chat_identifier: string;
  chat_guid: string;
  participants: string[];
  is_group: boolean;
  guid: string;
  sender: string;
  is_from_me: boolean;
  text: string;
  created_at: string;
  destination_caller_id?: string;
  attachments: Array<{ filename: string }>;
};

type NewRow = Omit<FakeRow, "id" | "chat_id" | "chat_identifier" | "chat_guid">;

type Line =
  | { row: NewRow }
  | { change: { guid: string; type: "edited" | "unsent"; text: string; at: string } }
  | { plan: SendBehavior }
  | { used: number }
  | { database: "ready" | "unavailable" };

export type Snapshot = {
  rows: FakeRow[];
  changes: Array<{
    line: number;
    guid: string;
    type: "edited" | "unsent";
    text: string;
    at: string;
  }>;
  plans: Array<{ line: number; behavior: SendBehavior }>;
  databaseReady: boolean;
};

export class FakeMessages {
  readonly file: string;
  /** Alex's business number: the account our texts and Alex's typing come from. */
  readonly account: string;

  constructor(file: string, account = "+14695550100") {
    this.file = file;
    this.account = account;
    if (!existsSync(file)) writeFileSync(file, "");
  }

  parentTexts(from: string, text: string, attachments = 0): string {
    return this.#addRow({
      participants: [from],
      is_group: false,
      sender: from,
      is_from_me: false,
      text,
      attachments: Array.from({ length: attachments }, (_, i) => ({ filename: `photo-${i}.heic` })),
    });
  }

  /** Alex typing on his iPhone in the thread with `to`. */
  operatorTypes(to: string, text: string): string {
    return this.#addRow({
      participants: [to],
      is_group: false,
      sender: this.account,
      is_from_me: true,
      text,
      destination_caller_id: this.account,
      attachments: [],
    });
  }

  /** A message in one of Alex's other chats. */
  otherChat(participants: string[], text: string, isFromMe = false): string {
    return this.#addRow({
      participants,
      is_group: participants.length > 1,
      sender: isFromMe ? this.account : (participants[0] ?? ""),
      is_from_me: isFromMe,
      text,
      attachments: [],
    });
  }

  /** Writes the row our send produced. Used by the fake imsg. */
  sent(to: string, text: string, from = this.account): FakeRow {
    const guid = this.#addRow({
      participants: [to],
      is_group: false,
      sender: from,
      is_from_me: true,
      text,
      destination_caller_id: from,
      attachments: [],
    });
    const row = this.read().rows.find((r) => r.guid === guid);
    if (row === undefined) throw new Error("the sent row vanished");
    return row;
  }

  change(guid: string, type: "edited" | "unsent", text = ""): void {
    this.#append({ change: { guid, type, text, at: new Date().toISOString() } });
  }

  planSend(behavior: SendBehavior): void {
    this.#append({ plan: behavior });
  }

  markUsed(line: number): void {
    this.#append({ used: line });
  }

  setDatabase(ready: boolean): void {
    this.#append({ database: ready ? "ready" : "unavailable" });
  }

  /** Rows sent from Alex's account to `phone`, which is every text the parent received from his number. */
  textsTo(phone: string): string[] {
    return this.read()
      .rows.filter((r) => r.is_from_me && r.participants[0] === phone && !r.is_group)
      .map((r) => r.text);
  }

  read(): Snapshot {
    const lines = readFileSync(this.file, "utf8")
      .split("\n")
      .filter((l) => l.length > 0)
      .map((l) => JSON.parse(l) as Line);
    const rows: FakeRow[] = [];
    const chats = new Map<string, number>();
    const changes: Snapshot["changes"] = [];
    const plans: Snapshot["plans"] = [];
    const used = new Set<number>();
    let databaseReady = true;
    lines.forEach((line, index) => {
      if ("row" in line) {
        const key = line.row.participants.join(",");
        const chatId = chats.get(key) ?? chats.size + 1;
        chats.set(key, chatId);
        const identifier = line.row.is_group ? `chat${chatId}` : (line.row.participants[0] ?? "");
        rows.push({
          ...line.row,
          id: 1000 + rows.length,
          chat_id: chatId,
          chat_identifier: identifier,
          chat_guid: `iMessage;${line.row.is_group ? "+" : "-"};${identifier}`,
        });
      } else if ("change" in line) changes.push({ line: index, ...line.change });
      else if ("plan" in line) plans.push({ line: index, behavior: line.plan });
      else if ("used" in line) used.add(line.used);
      else databaseReady = line.database === "ready";
    });
    return { rows, changes, plans: plans.filter((p) => !used.has(p.line)), databaseReady };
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
