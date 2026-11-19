import { readFileSync } from "node:fs";
import OpenAI from "openai";
import { zodTextFormat } from "openai/helpers/zod";
import { z } from "zod";
import type { ConversationView, Decision } from "../src/brain/index.ts";

/**
 * The case file format and the checks. A case is a saved conversation (no phone number) plus
 * what a good next move looks like. Written by hand, or started by evals/export.ts from a real
 * conversation Alex flagged.
 */
const Kind = z.enum(["say", "ask_operator", "arranged", "stay_quiet"]);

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
    decision: z.union([Kind, z.array(Kind)]),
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

/** Scripts a language can be told apart by. Any language not listed is left to the judge. */
const SCRIPTS: Record<string, { has: RegExp; lacks?: RegExp }> = {
  zh: {
    has: /\p{Script=Han}/u,
    lacks: /[\p{Script=Hangul}\p{Script=Hiragana}\p{Script=Katakana}]/u,
  },
  ko: { has: /\p{Script=Hangul}/u },
  ja: { has: /[\p{Script=Hiragana}\p{Script=Katakana}]/u },
};

const JudgeSettings = z.object({
  judgeModel: z.string(),
  reasoningEffort: z.enum(["low", "medium", "high"]),
});

const Verdicts = z.object({
  verdicts: z.array(
    z.object({
      statement: z.number().int().describe("The number of the statement being judged."),
      pass: z.boolean(),
      reason: z.string().describe("One short sentence."),
    }),
  ),
});

/**
 * Deterministic checks first (kind, language by Unicode script where it can tell, `never`
 * substrings), then one judge call that grades the reply against each `judge` sentence and
 * returns pass or fail with a reason per sentence. The judge model is set in
 * evals/settings.json, not prompt/, so changing it does not change the prompt version.
 * Returns the list of failures; empty means pass.
 */
export async function checkDecision(
  expect: EvalCase["expect"],
  decision: Decision,
  view: ConversationView,
): Promise<string[]> {
  const failures: string[] = [];
  const allowed = Array.isArray(expect.decision) ? expect.decision : [expect.decision];
  if (!allowed.includes(decision.kind)) {
    failures.push(`decision was ${decision.kind}, expected ${allowed.join(" or ")}`);
  }
  const text = "text" in decision ? decision.text : null;
  const statements = [...expect.judge];
  if (text !== null && expect.language !== undefined) {
    const script = SCRIPTS[expect.language];
    if (script === undefined) {
      statements.push(
        `The reply to the parent is written in the language with tag "${expect.language}".`,
      );
    } else if (!script.has.test(text) || script.lacks?.test(text)) {
      failures.push(`reply is not written in ${expect.language}`);
    }
  }
  for (const banned of expect.never) {
    if (text?.includes(banned)) failures.push(`reply contains "${banned}"`);
  }
  if (statements.length > 0) failures.push(...(await judge(statements, decision, view)));
  return failures;
}

let client: OpenAI | null = null;

async function judge(
  statements: string[],
  decision: Decision,
  view: ConversationView,
): Promise<string[]> {
  const settings = JudgeSettings.parse(
    JSON.parse(readFileSync(new URL("settings.json", import.meta.url), "utf8")),
  );
  client ??= new OpenAI();
  const transcript = view.messages.map((m) => `${m.from}: ${m.text}`).join("\n") || "(nothing yet)";
  const reply = "text" in decision && decision.text !== null ? decision.text : "(no message)";
  const response = await client.responses.parse({
    model: settings.judgeModel,
    reasoning: { effort: settings.reasoningEffort },
    instructions:
      "You grade one move by Demo Studio's texting assistant, which arranges free lessons with parents. For each numbered statement, decide whether the assistant's move satisfies it. Judge only what is written.",
    input: [
      {
        role: "user",
        content: [
          `Conversation so far:\n${transcript}`,
          `The assistant's move: ${decision.kind}`,
          `Its message to the parent: ${reply}`,
          ...("note" in decision ? [`Its note for Alex: ${decision.note}`] : []),
          `Statements:\n${statements.map((s, i) => `${i + 1}. ${s}`).join("\n")}`,
        ].join("\n\n"),
      },
    ],
    text: { format: zodTextFormat(Verdicts, "verdicts") },
    store: false,
  });
  const verdicts = response.output_parsed?.verdicts ?? [];
  return statements.flatMap((statement, i) => {
    const verdict = verdicts.find((v) => v.statement === i + 1);
    if (verdict === undefined) return [`judge gave no verdict on: ${statement}`];
    return verdict.pass ? [] : [`judge: ${statement} (${verdict.reason})`];
  });
}
