import type { Instant } from "./primitives.ts";

/**
 * The service's one clock. Every recorded time and every "have 20 seconds passed" check reads it.
 * Tests move it with Vitest's fake timers (vi.setSystemTime), so no production function takes a
 * `now` argument and no table uses SQLite's own clock.
 */
export function now(): Instant {
  // return new Date().toISOString() as Instant;
  throw new Error("not implemented");
}

export function secondsBetween(earlier: Instant, later: Instant): number {
  void earlier;
  void later;
  throw new Error("not implemented");
}
