import { createHash } from "node:crypto";
import { now } from "./clock.ts";
import type { Brand } from "./primitives.ts";
import type { LeadHandle } from "./conversations/index.ts";

/**
 * Structured log lines on stdout. launchd writes them to a file on the Mac.
 *
 * Guarantee 1 says Alex's other conversations never reach a log. The rule that keeps it is simple
 * enough to follow from this file: no message text, no phone number and no raw imsg payload is
 * ever logged, for leads or anyone else. The field type allows numbers, booleans, conversation
 * refs and fixed codes, and nothing else, so a plain string does not compile.
 */

/** A short, one-way hash of a lead's number. Lets a log line point at a thread without the number. */
export type Ref = Brand<string, "Ref">;

/** A fixed identifier chosen by our code, such as an RPC error code or an event kind. */
export type Code = Brand<string, "Code">;

export type LogField = number | boolean | null | Ref | Code;

export function log(event: string, fields: Record<string, LogField> = {}): void {
  process.stdout.write(`${JSON.stringify({ at: now(), event, ...fields })}\n`);
}

export function ref(handle: LeadHandle): Ref {
  return `r-${createHash("sha256").update(handle).digest("hex").slice(0, 10)}` as Ref;
}

export function code(value: string | number): Code {
  return String(value) as Code;
}
