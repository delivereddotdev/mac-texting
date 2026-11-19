import type { Conversation, World } from "./rules.ts";
import type { ConversationSummary, LedgerStatus, Report, Seq } from "./types.ts";

/**
 * What the site gets. Domain types only; site/contract.ts turns them into JSON.
 *
 * A report is "every conversation whose updatedSeq is past the site's confirmed seq, plus every
 * attention item past it", oldest first, at most `limit` conversations. throughSeq is the highest
 * seq the page fully covers, so a long backlog after an outage goes up in several pages and a
 * lost response just means the same page is sent again. The site replaces conversations by
 * number and ignores attention ids it already has, so repeats are harmless.
 */
export function buildReport(world: World, sinceSeq: Seq, limit: number): Report {
  void world;
  void sinceSeq;
  void limit;
  throw new Error("not implemented");
}

export function summarize(conv: Conversation): ConversationSummary {
  void conv;
  throw new Error("not implemented");
}

export function status(world: World): LedgerStatus {
  void world;
  throw new Error("not implemented");
}
