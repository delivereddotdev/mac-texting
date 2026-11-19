/**
 * `vp run export-case -- +14695550134` on the Mac Mini, or `-- --flagged` for every
 * conversation Alex flagged on the admin page. `--out <dir>` writes somewhere other than
 * evals/cases.
 *
 * Writes evals/cases/<date>-flag-<id>.yaml from the ledger: the transcript up to the flagged
 * moment (or the end), siteLanguage, now, and an `expect` block of TODO values with Alex's note
 * as a comment. The TODOs do not parse as a case, so the evals fail until an agent fills them
 * in. The phone number is never written. The agent then fixes the knowledge or prompt and opens
 * a PR; CI runs the new case with all the others.
 */

import { createHash } from "node:crypto";
import { existsSync, mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { Document } from "yaml";
import { flaggedPhones, openConversations, transcriptFor } from "../src/conversations/index.ts";

/** Returns the paths written. A case already exported is left as it is. */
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
      const doc = new Document({
        about: "TODO: one sentence on what this case pins down.",
        now: flag.at,
        siteLanguage,
        transcript: transcript
          .filter((entry) => entry.at <= flag.at)
          .map((entry) => ({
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

if (import.meta.main) {
  for (const file of exportCase(process.argv.slice(2).filter((arg) => arg !== "--"))) {
    console.log(`wrote ${file}`);
  }
}
