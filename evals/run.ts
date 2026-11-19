/**
 * `vp run evals`: runs every saved conversation in evals/cases through brain.decide and checks
 * the decision. No Mac, no Messages, no ledger, no site. Needs OPENAI_API_KEY only.
 * `vp run evals -- ko-price` runs only the cases whose file name contains "ko-price".
 *
 * CI runs this on every pull request (the `evals` job), and main's branch protection should
 * require it. That is the gate: a knowledge or prompt change that breaks a case cannot merge.
 *
 * Output: one line per case ("pass", or "FAIL" with the failed checks and the reply), then the
 * knowledge and prompt versions tested, so the PR shows exactly what was checked.
 * Exit code 1 if any case fails any of its runs.
 */

import { readdirSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { parse } from "yaml";
import { brainStatus, decide, type ConversationView } from "../src/brain/index.ts";
import { toInstant } from "../src/clock.ts";
import type { LanguageTag } from "../src/primitives.ts";
import { checkDecision, EvalCase } from "./checks.ts";

const CASES = fileURLToPath(new URL("cases", import.meta.url));

/** True when every run of every case passed. A case file that does not parse fails the run. */
export async function runEvals(filters: string[] = []): Promise<boolean> {
  const files = readdirSync(CASES)
    .filter((f) => f.endsWith(".yaml") && filters.every((part) => f.includes(part)))
    .sort();
  let allPassed = true;
  for (const file of files) {
    const failures = await runCase(file);
    allPassed &&= failures.length === 0;
    console.log(
      failures.length === 0
        ? `pass  ${file}`
        : `FAIL  ${file}\n${failures.map((f) => `        ${f}`).join("\n")}`,
    );
  }
  const { knowledge, prompt, model } = brainStatus();
  console.log(`\n${files.length} cases. Knowledge ${knowledge}, prompt ${prompt}, model ${model}.`);
  return allPassed;
}

async function runCase(file: string): Promise<string[]> {
  const parsed = EvalCase.safeParse(parse(readFileSync(join(CASES, file), "utf8")));
  if (!parsed.success)
    return [
      `the case file is invalid: ${parsed.error.issues.map((i) => i.path.join(".")).join(", ")}`,
    ];
  const c = parsed.data;
  const view: ConversationView = {
    siteLanguage: c.siteLanguage as LanguageTag,
    now: toInstant(c.now),
    messages: c.transcript.map((m) => ({ ...m, at: toInstant(m.at) })),
  };
  const runs = c.runs ?? 3;
  const failures: string[] = [];
  for (let run = 1; run <= runs; run += 1) {
    try {
      const { decision } = await decide(view);
      const problems = await checkDecision(c.expect, decision, view);
      const reply =
        "text" in decision && decision.text !== null ? decision.text : `(${decision.kind})`;
      if (problems.length > 0)
        failures.push(`run ${run}/${runs}: ${problems.join("; ")}. Reply: ${reply}`);
    } catch (error) {
      failures.push(
        `run ${run}/${runs}: ${error instanceof Error ? error.message : String(error)}`,
      );
    }
  }
  return failures;
}

if (import.meta.main) {
  const filters = process.argv.slice(2).filter((arg) => arg !== "--");
  process.exitCode = (await runEvals(filters)) ? 0 : 1;
}
