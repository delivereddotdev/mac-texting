import { readUpstashConfig } from "./queue.ts";

export const CAPACITY_PER_MONTH = 6;

const SLOTS_HASH = "slots";
const SLOTS_TIMEOUT_MS = 8_000;
const MONTH_PATTERN = /^\d{4}-(0[1-9]|1[0-2])$/;

export type OpenSlotsResult =
  | { ok: true; capacityPerMonth: number; slots: Record<string, number> }
  | { ok: true; capacityPerMonth: number; month: string; slotsLeft: number | null }
  | { ok: false; error: "unavailable" };

function parseSlotCount(raw: unknown): number | null {
  if (typeof raw === "number") {
    return Number.isSafeInteger(raw) && raw >= 0 ? raw : null;
  }
  if (typeof raw === "string") {
    const trimmed = raw.trim();
    if (!/^\d+$/.test(trimmed)) return null;
    const count = Number(trimmed);
    return Number.isSafeInteger(count) ? count : null;
  }
  return null;
}

export async function readOpenSlots(month?: string | null): Promise<OpenSlotsResult> {
  const settings = readUpstashConfig();
  if (settings === null) return { ok: false, error: "unavailable" };

  const targetMonth = month?.trim() || null;
  if (targetMonth !== null && !MONTH_PATTERN.test(targetMonth)) {
    return { ok: false, error: "unavailable" };
  }

  const command =
    targetMonth === null ? ["HGETALL", SLOTS_HASH] : ["HGET", SLOTS_HASH, targetMonth];
  try {
    const response = await fetch(settings.url, {
      method: "POST",
      headers: {
        authorization: `Bearer ${settings.token}`,
        accept: "application/json",
        "content-type": "application/json",
      },
      body: JSON.stringify(command),
      signal: AbortSignal.timeout(SLOTS_TIMEOUT_MS),
    });
    if (!response.ok) return { ok: false, error: "unavailable" };

    const body = (await response.json()) as { result?: unknown; error?: unknown };
    if (
      body === null ||
      typeof body !== "object" ||
      Array.isArray(body) ||
      body.error !== undefined
    ) {
      return { ok: false, error: "unavailable" };
    }

    if (targetMonth !== null) {
      if (body.result === null || body.result === undefined) {
        return {
          ok: true,
          capacityPerMonth: CAPACITY_PER_MONTH,
          month: targetMonth,
          slotsLeft: null,
        };
      }
      const slotsLeft = parseSlotCount(body.result);
      if (slotsLeft === null) return { ok: false, error: "unavailable" };
      return { ok: true, capacityPerMonth: CAPACITY_PER_MONTH, month: targetMonth, slotsLeft };
    }

    if (!Array.isArray(body.result) || body.result.length % 2 !== 0) {
      return { ok: false, error: "unavailable" };
    }
    const slots: Record<string, number> = {};
    for (let i = 0; i < body.result.length; i += 2) {
      const field = body.result[i];
      const count = parseSlotCount(body.result[i + 1]);
      if (typeof field !== "string" || !MONTH_PATTERN.test(field) || count === null) {
        return { ok: false, error: "unavailable" };
      }
      slots[field] = count;
    }
    return { ok: true, capacityPerMonth: CAPACITY_PER_MONTH, slots };
  } catch {
    return { ok: false, error: "unavailable" };
  }
}
