/**
 * `vp run evals`: runs every saved conversation in evals/cases through brain.decide and checks
 * the decision. No Mac, no Messages, no ledger, no site. Needs OPENAI_API_KEY only.
 *
 * CI runs this on every pull request that touches knowledge/, prompt/, src/brain/ or evals/,
 * and main's branch protection requires it. That is the gate: a knowledge or prompt change that
 * breaks a case cannot merge, and the Mac Mini only ever runs main.
 *
 * Output: one line per case ("pass", or "FAIL" with the failed checks and the reply), then the
 * knowledge and prompt versions tested, so the PR shows exactly what was checked.
 * Exit code 1 if any case fails any of its runs.
 */

import { decide } from "../src/brain/index.ts";
import { checkDecision, type EvalCase } from "./checks.ts";

/**
 * for each evals/cases/*.yaml:
 *   c = parse with EvalCase (a bad case file fails the run, it is never skipped)
 *   view = { siteLanguage: c.siteLanguage, now: c.now, messages: c.transcript }
 *   repeat c.runs ?? 3 times:   (a model is not deterministic; all runs must pass)
 *     { decision } = await decide(view)
 *     failures = await checkDecision(c.expect, decision, view)
 * print the summary; process.exitCode = anyFailed ? 1 : 0
 */
export async function runEvals(): Promise<void> {
  void decide;
  void checkDecision;
  void (null as unknown as EvalCase);
  throw new Error("not implemented");
}
