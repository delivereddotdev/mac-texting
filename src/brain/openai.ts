import { z } from "zod";
import { LessonPlan, type Decision } from "./types.ts";
import type { ModelSettings } from "./knowledge.ts";
import type { ModelRequest } from "./prompt.ts";

/**
 * The OpenAI boundary. Private to brain. Uses the Responses API with a strict JSON schema
 * (structured outputs), then parses the reply into a Decision. Strict mode needs every key
 * present, so the wire shape is flat with nulls; toDecision maps it to the union.
 */

const ModelReply = z.object({
  action: z.enum(["say", "ask_operator", "arranged", "stay_quiet"]),
  /** The text for the parent. Required for say and arranged, optional for ask_operator. */
  message: z.string().nullable(),
  /** BCP 47 tag of the language `message` is written in. */
  language: z.string(),
  /** For ask_operator: what Alex needs to know, in English. For stay_quiet: why. */
  note_for_operator: z.string().nullable(),
  lesson: LessonPlan.nullable(),
});

/** One OpenAI client for the process, made on first use from brainConfig().openaiApiKey. */
function client(): unknown {
  throw new Error("not implemented");
}

/**
 * client().responses.create({
 *   model: settings.model,
 *   reasoning: { effort: settings.reasoningEffort },
 *   instructions: request.instructions,
 *   input: request.input,
 *   text: { format: { type: "json_schema", name: "decision", strict: true, schema: z.toJSONSchema(ModelReply) } },
 * })
 * then toDecision(ModelReply.parse(JSON.parse(response.output_text))).
 * Throws on HTTP errors, refusals, and replies that do not make a valid Decision.
 */
export async function callModel(request: ModelRequest, settings: ModelSettings): Promise<Decision> {
  void client;
  void request;
  void settings;
  throw new Error("not implemented");
}

/** say with no message, arranged with no lesson, and the like are errors, not guesses. */
function toDecision(reply: z.infer<typeof ModelReply>): Decision {
  void reply;
  throw new Error("not implemented");
}
void toDecision;
