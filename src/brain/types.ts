import { z } from "zod";
import type { Brand, Instant, LanguageTag } from "../primitives.ts";

/**
 * The brain's contract. The zod schemas are the one definition of each shape: the TypeScript
 * types are inferred from them, the ledger parses stored decisions with them, and the model's
 * output is checked against them.
 */

/** "k-" + the first 12 hex of a sha256 over knowledge/ (sorted paths and contents). */
export type KnowledgeVersion = Brand<string, "KnowledgeVersion">;
/** "p-" + the first 12 hex of a sha256 over prompt/ (system.md and settings.json). */
export type PromptVersion = Brand<string, "PromptVersion">;

const Language = z
  .string()
  .min(2)
  .max(35)
  .transform((s) => s as LanguageTag);
/** One iMessage. The model is told to keep it short; this is the hard stop. */
const Text = z.string().trim().min(1).max(700);

export const LessonPlan = z.object({
  /** The day and time agreed, written in English for Alex, e.g. "Sat Nov 22, 10:00 am". */
  when: z.string().min(1),
  /** Address or neighborhood, as the parent gave it. */
  where: z.string(),
  /** The child's name, age or grade, whatever the parent shared. */
  child: z.string(),
  notes: z.string(),
});
export type LessonPlan = z.infer<typeof LessonPlan>;

/**
 * What the brain decided for one turn.
 *   say         text the parent
 *   ask_operator     the AI is unsure; hand the thread to Alex, optionally telling the parent he'll answer
 *   arranged    a free lesson is agreed; send the confirmation and stop
 *   stay_quiet  nothing to say (the parent wrote "thanks!")
 */
export const Decision = z.discriminatedUnion("kind", [
  z.object({ kind: z.literal("say"), text: Text, language: Language }),
  z.object({
    kind: z.literal("ask_operator"),
    note: z.string().min(1),
    text: Text.nullable(),
    language: Language,
  }),
  z.object({ kind: z.literal("arranged"), lesson: LessonPlan, text: Text, language: Language }),
  z.object({ kind: z.literal("stay_quiet"), reason: z.string() }),
]);
export type Decision = z.infer<typeof Decision>;

/** Written on every decision, so any text can be traced to the exact words that produced it. */
export const Trace = z.object({
  knowledge: z.string().transform((s) => s as KnowledgeVersion),
  prompt: z.string().transform((s) => s as PromptVersion),
  /** The OpenAI model id, or null for the greeting, which is a template from knowledge/greetings. */
  model: z.string().nullable(),
  /** The git commit of the running service. */
  code: z.string(),
});
export type Trace = z.infer<typeof Trace>;

/**
 * Everything the brain may know about a conversation. Built by conversations at runtime and by
 * evals from a saved case, so the two cannot drift. No phone number, no ledger seq, no imsg ids.
 */
export type ConversationView = {
  /** The language the parent had picked on the website. Used until the parent writes. */
  siteLanguage: LanguageTag;
  /**
   * When the conversation is happening. A domain input, not plumbing: "this Saturday" depends on
   * it. The worker passes the app clock; an eval passes the date the case was saved.
   */
  now: Instant;
  messages: ReadonlyArray<{
    from: "parent" | "ai" | "operator";
    text: string;
    at: Instant;
    /** Photos or files the parent sent with this message. The model sees only the count. */
    attachments?: number;
  }>;
};
