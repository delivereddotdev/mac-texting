import { z } from "zod";
import type { ConversationView, Decision } from "../src/brain/index.ts";

/**
 * The case file format and the checks. A case is a saved conversation (no phone number) plus
 * what a good next move looks like. Written by hand, or started by evals/export.ts from a real
 * conversation Alex flagged.
 */
export const EvalCase = z.object({
  /** One sentence: what situation this case pins down. */
  about: z.string(),
  /** When the conversation is happening, with offset. Pins "this Saturday". */
  now: z.iso.datetime({ offset: true }),
  siteLanguage: z.string(),
  transcript: z.array(
    z.object({
      from: z.enum(["parent", "ai", "operator"]),
      at: z.iso.datetime({ offset: true }),
      text: z.string(),
      attachments: z.number().int().optional(),
    }),
  ),
  expect: z.object({
    /** The decision kind, or a list when more than one is acceptable. */
    decision: z.union([
      z.enum(["say", "ask_operator", "arranged", "stay_quiet"]),
      z.array(z.enum(["say", "ask_operator", "arranged", "stay_quiet"])),
    ]),
    /** The language the parent should be answered in. Checked by script for zh, ko, ja; by the judge otherwise. */
    language: z.string().optional(),
    /** Plain sentences a judge model checks the reply against, one verdict each. */
    judge: z.array(z.string()).default([]),
    /** Substrings that must not appear, e.g. a price that is not in the knowledge base. */
    never: z.array(z.string()).default([]),
  }),
  runs: z.number().int().min(1).max(10).optional(),
});
export type EvalCase = z.infer<typeof EvalCase>;

/**
 * Deterministic checks first (kind, language by Unicode script where it can tell, `never`
 * substrings, length), then one judge call that grades the reply against each `judge` sentence
 * and returns pass or fail with a reason per sentence. The judge model is set in
 * evals/settings.json, not prompt/, so changing it does not change the prompt version.
 * Returns the list of failures; empty means pass.
 */
export async function checkDecision(
  expect: EvalCase["expect"],
  decision: Decision,
  view: ConversationView,
): Promise<string[]> {
  void expect;
  void decision;
  void view;
  throw new Error("not implemented");
}
