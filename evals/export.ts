/**
 * `vp run export-case -- +14695550134` on the Mac Mini, or `-- --flagged` for every
 * conversation Alex flagged on the admin page.
 *
 * Writes evals/cases/<date>-<slug>.yaml from the ledger: the transcript up to the flagged moment
 * (or the end), siteLanguage, now, and an `expect` block holding Alex's note as a comment and
 * TODO values. The phone number is never written. An agent then fills in `expect`, fixes the
 * knowledge or prompt, and opens a PR; CI runs the new case with all the others.
 */

import { openConversations, transcriptFor } from "../src/conversations/index.ts";

export async function exportCase(args: string[]): Promise<void> {
  void openConversations;
  void transcriptFor;
  void args;
  throw new Error("not implemented");
}
