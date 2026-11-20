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

function greeting(k: Knowledge, view: ConversationView): Decision {
  const { text, language } = greetingFor(k, view.siteLanguage);
  return Decision.parse({ kind: "say", text, language });
}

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
