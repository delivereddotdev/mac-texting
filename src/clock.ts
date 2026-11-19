import type { Instant } from "./primitives.ts";

export function now(): Instant {
  return new Date().toISOString() as Instant;
}

export function secondsBetween(earlier: Instant, later: Instant): number {
  return (Date.parse(later) - Date.parse(earlier)) / 1000;
}

export function plusSeconds(instant: Instant, seconds: number): Instant {
  return new Date(Date.parse(instant) + seconds * 1000).toISOString() as Instant;
}

export function parseInstant(text: string): Instant {
  const ms = Date.parse(text);
  if (Number.isNaN(ms)) throw new Error("not a time");
  return new Date(ms).toISOString() as Instant;
}
