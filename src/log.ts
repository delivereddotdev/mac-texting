import { createHash } from "node:crypto";
import { now } from "./clock.ts";
import type { Brand } from "./primitives.ts";
import type { LeadHandle } from "./conversations/index.ts";

export type Ref = Brand<string, "Ref">;

export type Code = Brand<string, "Code">;

export type LogField = number | boolean | null | Ref | Code;

export function log(event: string, fields: Record<string, LogField> = {}): void {
  console.log(JSON.stringify({ at: now(), event, ...fields }));
}

export function ref(handle: LeadHandle): Ref {
  return `r-${createHash("sha256").update(handle).digest("hex").slice(0, 10)}` as Ref;
}

export function code(value: string | number): Code {
  return String(value) as Code;
}
