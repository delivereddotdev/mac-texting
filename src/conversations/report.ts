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
  const changed = [...world.conversations.values()]
    .filter((conv) => conv.updatedSeq > sinceSeq)
    .sort((a, b) => a.updatedSeq - b.updatedSeq);
  const page = changed.slice(0, limit);
  const firstLeftOut = changed[limit];
  const throughSeq = (
    firstLeftOut === undefined ? world.lastSeq : firstLeftOut.updatedSeq - 1
  ) as Seq;
  return {
    conversations: page.map(summarize),
    attention: world.attention.filter((a) => a.seq > sinceSeq && a.seq <= throughSeq),
    status: status(world),
    throughSeq,
  };
}

export function summarize(conv: Conversation): ConversationSummary {
  const pending: ConversationSummary["pending"] = [];
  for (const send of conv.sends.values()) {
    const state =
      send.state.kind === "waiting" || send.state.kind === "retrying"
        ? "waiting"
        : send.state.kind === "sending" || send.state.kind === "unconfirmed"
          ? send.state.kind
          : null;
    if (state !== null) pending.push({ sendId: send.id, text: send.text, state });
  }
  return {
    handle: conv.handle,
    leadIds: conv.leads.map((lead) => lead.id),
    submittedAt: conv.openedAt,
    siteLanguage: conv.siteLanguage,
    firstTextAt: conv.firstTextAt,
    floor: conv.floor,
    lesson: conv.lesson,
    transcript: [...conv.transcript],
    pending,
    flags: [...conv.flags],
    updatedSeq: conv.updatedSeq,
  };
}

export function status(world: World): LedgerStatus {
  let open = 0;
  let needsOperator = 0;
  let oldestUngreeted: LedgerStatus["oldestUngreeted"] = null;
  for (const conv of world.conversations.values()) {
    if (conv.floor.holder === "nobody") continue;
    open += 1;
    if (conv.floor.holder === "operator") needsOperator += 1;
    if (
      conv.firstTextAt === null &&
      (oldestUngreeted === null || conv.openedAt < oldestUngreeted)
    ) {
      oldestUngreeted = conv.openedAt;
    }
  }
  return { pause: world.pause, open, needsOperator, oldestUngreeted };
}
