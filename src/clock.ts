import type { Instant } from "./primitives.ts";

/**
 * The service's one clock. Every recorded time and every "have 20 seconds passed" check reads it.
 * Tests move it with vi.setSystemTime, so no production function takes a `now` argument and no
 * table uses SQLite's own clock.
 */
export function now(): Instant {
  return new Date().toISOString() as Instant;
}

export function secondsBetween(earlier: Instant, later: Instant): number {
  return (Date.parse(later) - Date.parse(earlier)) / 1000;
}

export function plusSeconds(instant: Instant, seconds: number): Instant {
  return new Date(Date.parse(instant) + seconds * 1000).toISOString() as Instant;
}

/** A time from outside (the site, Messages), with any offset, as an Instant. Throws on garbage. */
export function toInstant(text: string): Instant {
  const ms = Date.parse(text);
  if (Number.isNaN(ms)) throw new Error("not a time");
  return new Date(ms).toISOString() as Instant;
}
