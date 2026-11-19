/**
 * The brain: what to say next in one conversation.
 *
 * decide(view) is the whole interface. It knows nothing of Messages, the ledger or the site, so
 * the same call runs live in the worker and offline in evals against saved conversations.
 * It does call OpenAI, because the model is the thing a knowledge or prompt change is tested on.
 */

import type { Instant } from "../primitives.ts";
import type {
  ConversationView,
  Decision,
  KnowledgeVersion,
  PromptVersion,
  Trace,
} from "./types.ts";

export { Decision, LessonPlan, Trace } from "./types.ts";
export type { ConversationView, KnowledgeVersion, PromptVersion } from "./types.ts";

/**
 * const k = knowledge()
 * if view.messages is empty:
 *   the greeting. { kind: "say", ...greetingFor(k, view.siteLanguage) }, trace.model = null.
 *   No model call: the first text is the 5-minute promise, so it must not wait on OpenAI,
 *   and its exact words are Alex's.
 * else:
 *   decision = await callModel(buildRequest(view, k), k.settings)
 *   trace.model = k.settings.model
 * trace = { knowledge: k.version, prompt: k.promptVersion, model, code: <git commit> }
 * Throws when the model fails; the worker records that and the rules back off and retry.
 */
export async function decide(
  view: ConversationView,
): Promise<{ decision: Decision; trace: Trace }> {
  void view;
  throw new Error("not implemented");
}

export type BrainStatus = {
  knowledge: KnowledgeVersion;
  prompt: PromptVersion;
  model: string;
  lastOkAt: Instant | null;
  lastError: string | null;
};

/** For the site's health block. lastOkAt and lastError are kept in memory by decide(). */
export function brainStatus(): BrainStatus {
  throw new Error("not implemented");
}
