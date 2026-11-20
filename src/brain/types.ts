import { z } from "zod";
import type { Brand, Instant, LanguageTag } from "../primitives.ts";

export type KnowledgeVersion = Brand<string, "KnowledgeVersion">;

export type PromptVersion = Brand<string, "PromptVersion">;

const Language = z
  .string()
  .min(2)
  .max(35)
  .transform((s) => s as LanguageTag);

const Text = z.string().trim().min(1).max(700);

export const LessonPlan = z.object({
  when: z.string().min(1),

  where: z.string(),

  child: z.string(),
  notes: z.string(),
});
export type LessonPlan = z.infer<typeof LessonPlan>;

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

export const Trace = z.object({
  knowledge: z.string().transform((s) => s as KnowledgeVersion),
  prompt: z.string().transform((s) => s as PromptVersion),

  model: z.string().nullable(),

  code: z.string(),
});
export type Trace = z.infer<typeof Trace>;

export type ConversationView = {
  siteLanguage: LanguageTag;

  now: Instant;
  messages: ReadonlyArray<{
    from: "parent" | "ai" | "operator";
    text: string;
    at: Instant;

    attachments?: number;
  }>;
};
