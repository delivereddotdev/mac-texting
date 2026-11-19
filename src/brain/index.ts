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
import { greetingFor, knowledge, type Knowledge } from "./knowledge.ts";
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
    const result = needsModel(view)
      ? {
          decision: await callModel(buildRequest(view, k), k.settings),
          trace: trace(k.settings.model),
        }
      : { decision: greeting(k, view), trace: trace(null) };
    lastOkAt = now();
    lastError = null;
    return result;
  } catch (error) {
    lastError = error instanceof Error ? error.message : String(error);
    throw error;
  }
}

/**
 * The first text is the 5-minute promise, so it is the template for the site language: Alex's
 * exact words, with no model call to wait on.
 */
function greeting(k: Knowledge, view: ConversationView): Decision {
  const { text, language } = greetingFor(k, view.siteLanguage);
  return Decision.parse({ kind: "say", text, language });
}

/** False for the greeting, which is a template. The worker never makes it wait behind a model call. */
export function needsModel(view: ConversationView): boolean {
  return view.messages.length > 0;
}

export type BrainStatus = {
  knowledge: KnowledgeVersion;
  prompt: PromptVersion;
  model: string;
  lastOkAt: Instant | null;
  lastError: string | null;
};

/** Loads the knowledge and prompt files, so a broken knowledge folder stops the service at boot. */
export function checkKnowledge(): void {
  knowledge();
}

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
