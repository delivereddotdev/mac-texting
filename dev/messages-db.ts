import { randomUUID } from "node:crypto";
import { appendFileSync, existsSync, readFileSync, writeFileSync } from "node:fs";

export type SendBehavior =
  | "deliver"
  | "deliver_unconfirmed"
  | "not_started"
  | "deliver_then_hang"
  | "still_in_flight"
  | "deliver_from_other_number"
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
  | { database: "ready" | "unavailable" }
  | { restoredWithRows: number };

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

/** Like a chat.db ROWID: a row's id is this plus its position among the rows. */
const FIRST_ROWID = 1000;

export class FakeMessages {
  readonly file: string;
  readonly businessNumber: string;

  constructor(file: string, businessNumber = "+14695550100") {
    this.file = file;
    this.businessNumber = businessNumber;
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

  operatorTypes(to: string, text: string): string {
    return this.#addRow({
      participants: [to],
      is_group: false,
      sender: this.businessNumber,
      is_from_me: true,
      text,
      destination_caller_id: this.businessNumber,
      attachments: [],
    });
  }

  otherChat(participants: string[], text: string, isFromMe = false): string {
    return this.#addRow({
      participants,
      is_group: participants.length > 1,
      sender: isFromMe ? this.businessNumber : (participants[0] ?? ""),
      is_from_me: isFromMe,
      text,
      attachments: [],
    });
  }

  writeSentRow(to: string, text: string, from = this.businessNumber): FakeRow {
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

  /** Replaces chat.db with a backup that holds only the first `rows` rows, as a restore would. Row ids start over from there. */
  restoreBackup(rows: number): void {
    this.#append({ restoredWithRows: rows });
  }

  setDatabase(ready: boolean): void {
    this.#append({ database: ready ? "ready" : "unavailable" });
  }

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
          id: FIRST_ROWID + rows.length,
          chat_id: chatId,
          chat_identifier: identifier,
          chat_guid: `iMessage;${line.row.is_group ? "+" : "-"};${identifier}`,
        });
      } else if ("change" in line) changes.push({ line: index, ...line.change });
      else if ("plan" in line) plans.push({ line: index, behavior: line.plan });
      else if ("used" in line) used.add(line.used);
      else if ("restoredWithRows" in line) rows.splice(line.restoredWithRows);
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
