/**
 * The brain: what to say next in one conversation.
 *
 * decide(view) is the whole interface. It knows nothing of Messages, the ledger or the site, so
 * the same call runs live in the worker and offline in evals against saved conversations.
 * It does call OpenAI, because the model is the thing a knowledge or prompt change is tested on.
 */

import { now } from "../clock.ts";
import type { Instant } from "../primitives.ts";
import { codeVersion } from "../version.ts";
import { greetingFor, knowledge } from "./knowledge.ts";
import { callModel } from "./openai.ts";
import { buildRequest } from "./prompt.ts";
import {
  Decision,
  type ConversationView,
  type KnowledgeVersion,
  type PromptVersion,
  type Trace,
} from "./types.ts";

export { Decision, LessonPlan, Trace } from "./types.ts";
export type { ConversationView, KnowledgeVersion, PromptVersion } from "./types.ts";

let lastOkAt: Instant | null = null;
let lastError: string | null = null;

/**
 * With no messages yet, the answer is the greeting template for the site language, with no
 * model call: the first text is the 5-minute promise, so it must not wait on OpenAI, and its
 * exact words are Alex's. Otherwise the model decides. Throws when the model fails; the worker
 * records that and the rules back off and retry.
 */
export async function decide(
  view: ConversationView,
): Promise<{ decision: Decision; trace: Trace }> {
  try {
    const k = knowledge();
    const trace = (model: string | null): Trace => ({
      knowledge: k.version,
      prompt: k.promptVersion,
      model,
      code: codeVersion(),
    });
    let result: { decision: Decision; trace: Trace };
    if (view.messages.length === 0) {
      const greeting = greetingFor(k, view.siteLanguage);
      result = {
        decision: Decision.parse({ kind: "say", text: greeting.text, language: greeting.language }),
        trace: trace(null),
      };
    } else {
      result = {
        decision: await callModel(buildRequest(view, k), k.settings),
        trace: trace(k.settings.model),
      };
    }
    lastOkAt = now();
    lastError = null;
    return result;
  } catch (error) {
    lastError = error instanceof Error ? error.message : String(error);
    throw error;
  }
}

export type BrainStatus = {
  knowledge: KnowledgeVersion;
  prompt: PromptVersion;
  model: string;
  lastOkAt: Instant | null;
  lastError: string | null;
};

/** For the site's health block. Loads the knowledge, so a broken knowledge folder fails at boot. */
export function brainStatus(): BrainStatus {
  const k = knowledge();
  return {
    knowledge: k.version,
    prompt: k.promptVersion,
    model: k.settings.model,
    lastOkAt,
    lastError,
  };
}
