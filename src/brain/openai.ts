import OpenAI from "openai";
import { zodTextFormat } from "openai/helpers/zod";
import { z } from "zod";
import { brainConfig } from "../config.ts";
import { Decision, LessonPlan } from "./types.ts";
import type { ModelSettings } from "./knowledge.ts";
import type { ModelRequest } from "./prompt.ts";

/**
 * The OpenAI boundary. Private to brain. Uses the Responses API with a strict JSON schema
 * (structured outputs), then parses the reply into a Decision. Strict mode needs every key
 * present, so the wire shape is flat with nulls; toDecision maps it to the union.
 */

const ModelReply = z.object({
  action: z
    .enum(["say", "ask_operator", "arranged", "stay_quiet"])
    .describe(
      "say: text the parent. ask_operator: hand the thread to Alex. arranged: the free lesson is agreed. stay_quiet: nothing to say.",
    ),
  message: z
    .string()
    .nullable()
    .describe(
      "The text for the parent. Required for say and arranged, optional for ask_operator, null for stay_quiet.",
    ),
  language: z
    .string()
    .describe("BCP 47 tag of the language `message` is written in, e.g. en, zh, ko."),
  note_for_operator: z
    .string()
    .nullable()
    .describe(
      "For ask_operator: what Alex needs to know, in English. For stay_quiet: why. Otherwise null.",
    ),
  lesson: LessonPlan.nullable().describe(
    "For arranged: the agreed lesson, in English. Otherwise null.",
  ),
});
type ModelReply = z.infer<typeof ModelReply>;

let openai: OpenAI | null = null;

/** One OpenAI client for the process, made on first use. */
function client(): OpenAI {
  const { openaiApiKey, openaiBaseUrl } = brainConfig();
  openai ??= new OpenAI({ apiKey: openaiApiKey, baseURL: openaiBaseUrl, timeout: 60_000 });
  return openai;
}

/** Throws on HTTP errors, refusals, and replies that do not make a valid Decision. */
export async function callModel(request: ModelRequest, settings: ModelSettings): Promise<Decision> {
  const response = await client().responses.parse({
    model: settings.model,
    reasoning: { effort: settings.reasoningEffort },
    instructions: request.instructions,
    input: request.input.map((m) => ({ role: m.role, content: m.content })),
    text: { format: zodTextFormat(ModelReply, "decision") },
    store: false,
  });
  if (response.output_parsed === null) {
    throw new Error(`the model gave no decision (response status ${response.status ?? "unknown"})`);
  }
  return toDecision(response.output_parsed);
}

/** say with no message, arranged with no lesson, and the like are errors, not guesses. */
function toDecision(reply: ModelReply): Decision {
  const { language } = reply;
  switch (reply.action) {
    case "say":
      return Decision.parse({ kind: "say", text: reply.message, language });
    case "ask_operator":
      return Decision.parse({
        kind: "ask_operator",
        note: reply.note_for_operator,
        text: reply.message,
        language,
      });
    case "arranged":
      return Decision.parse({
        kind: "arranged",
        lesson: reply.lesson,
        text: reply.message,
        language,
      });
    case "stay_quiet":
      return Decision.parse({ kind: "stay_quiet", reason: reply.note_for_operator ?? "" });
  }
}
