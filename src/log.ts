import type { Brand } from "./brand.ts";
import { nowIso } from "./clock.ts";

export type Code = Brand<string, "Code">;

export type LogField = number | boolean | null | Code;

export function log(event: string, fields: Record<string, LogField> = {}): void {
  console.log(JSON.stringify({ at: nowIso(), event, ...fields }));
}

export function code(value: string | number): Code {
  return String(value) as Code;
}
