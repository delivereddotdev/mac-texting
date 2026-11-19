import { createHash } from "node:crypto";
import { existsSync, mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { Document } from "yaml";
import {
  flaggedPhones,
  openConversations,
  transcriptFor,
  type TranscriptEntry,
} from "../src/conversations/index.ts";

export function exportCase(args: string[]): string[] {
  const outAt = args.indexOf("--out");
  const out =
    outAt === -1 ? fileURLToPath(new URL("cases", import.meta.url)) : (args[outAt + 1] ?? ".");
  openConversations();
  const phones = args.includes("--flagged")
    ? flaggedPhones()
    : args.filter((a) => a.startsWith("+"));
  const written: string[] = [];
  for (const phone of phones) {
    const conversation = transcriptFor(phone);
    if (conversation === null)
      throw new Error("No conversation with that number in this Mac's ledger.");
    const { transcript, flags, siteLanguage, openedAt } = conversation;
    const moments =
      flags.length > 0 ? flags : [{ at: transcript.at(-1)?.at ?? openedAt, note: "" }];
    for (const flag of moments) {
      const id = createHash("sha256").update(`${phone}|${flag.at}`).digest("hex").slice(0, 8);
      const file = join(out, `${flag.at.slice(0, 10)}-flag-${id}.yaml`);
      if (existsSync(file)) continue;
      const turn = turnBefore(transcript, flag.at);
      const doc = new Document({
        about: "TODO: one sentence on what this case pins down.",
        now: turn.now,
        siteLanguage,
        transcript: turn.transcript.map((entry) => ({
          from: entry.from,
          at: entry.at,
          text: entry.text,
          ...(entry.from === "parent" && entry.attachments > 0
            ? { attachments: entry.attachments }
            : {}),
        })),
        expect: { decision: "TODO", language: siteLanguage, judge: ["TODO"] },
      });
      doc.commentBefore = flag.note ? ` Alex's note: ${flag.note}` : " Exported without a note.";
      mkdirSync(out, { recursive: true });
      writeFileSync(file, doc.toString());
      written.push(file);
    }
  }
  return written;
}

/**
 * The turn that produced the AI's last reply at or before `at`: the transcript up to the parent's
 * message that reply answered, and the time the reply was made. With no AI reply yet, everything
 * up to `at`.
 */
function turnBefore(
  transcript: TranscriptEntry[],
  at: string,
): { now: string; transcript: TranscriptEntry[] } {
  const upToFlag = transcript.filter((entry) => entry.at <= at);
  const reply = upToFlag.findLastIndex((entry) => entry.from === "ai");
  if (reply === -1) return { now: at, transcript: upToFlag };
  const asked = upToFlag.slice(0, reply);
  const lastParent = asked.findLastIndex((entry) => entry.from === "parent");
  return { now: upToFlag[reply]!.at, transcript: asked.slice(0, lastParent + 1) };
}

if (import.meta.main) {
  for (const file of exportCase(process.argv.slice(2).filter((arg) => arg !== "--"))) {
    console.log(`wrote ${file}`);
  }
}
