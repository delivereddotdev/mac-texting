export const EVAL_TIMEZONE = "America/Chicago";

type LocalParts = {
  year: number;
  month: number;
  day: number;
  hour: number;
  minute: number;
  second: number;
  offset: string;
};

export function chicagoParts(date: Date): LocalParts {
  const map = Object.fromEntries(
    new Intl.DateTimeFormat("en-US", {
      timeZone: EVAL_TIMEZONE,
      year: "numeric",
      month: "2-digit",
      day: "2-digit",
      hour: "2-digit",
      minute: "2-digit",
      second: "2-digit",
      hourCycle: "h23",
      timeZoneName: "longOffset",
    })
      .formatToParts(date)
      .map((part) => [part.type, part.value]),
  );
  const rawOffset = String(map.timeZoneName ?? "GMT");
  const offset = rawOffset === "GMT" ? "+00:00" : rawOffset.replace("GMT", "");
  return {
    year: Number(map.year),
    month: Number(map.month),
    day: Number(map.day),
    hour: Number(map.hour),
    minute: Number(map.minute),
    second: Number(map.second),
    offset,
  };
}

function pad2(value: number): string {
  return String(value).padStart(2, "0");
}

export function chicagoDateTime(now: Date, daysOffset: number, hour: number, minute = 0): string {
  const base = chicagoParts(now);
  const targetDayUtc = new Date(
    Date.UTC(base.year, base.month - 1, base.day + daysOffset, 12, 0, 0),
  );
  const year = targetDayUtc.getUTCFullYear();
  const month = targetDayUtc.getUTCMonth() + 1;
  const day = targetDayUtc.getUTCDate();
  const targetWallMs = Date.UTC(year, month - 1, day, hour, minute, 0);
  let guess = targetWallMs + 6 * 3_600_000;
  for (let i = 0; i < 3; i += 1) {
    const p = chicagoParts(new Date(guess));
    const observedWallMs = Date.UTC(p.year, p.month - 1, p.day, p.hour, p.minute, p.second);
    const diff = targetWallMs - observedWallMs;
    if (diff === 0) break;
    guess += diff;
  }
  const resolved = chicagoParts(new Date(guess));
  return `${resolved.year}-${pad2(resolved.month)}-${pad2(resolved.day)}T${pad2(resolved.hour)}:${pad2(resolved.minute)}:00${resolved.offset}`;
}

export function formatChicagoDay(now: Date, daysOffset: number): string {
  const iso = chicagoDateTime(now, daysOffset, 14, 0);
  return new Intl.DateTimeFormat("en-US", {
    timeZone: EVAL_TIMEZONE,
    weekday: "long",
    month: "short",
    day: "numeric",
  }).format(new Date(iso));
}

export function formatChicagoNow(now: Date): string {
  return new Intl.DateTimeFormat("en-US", {
    timeZone: EVAL_TIMEZONE,
    weekday: "long",
    month: "short",
    day: "numeric",
    year: "numeric",
    hour: "numeric",
    minute: "2-digit",
    timeZoneName: "short",
  }).format(now);
}

export function formatChicagoTime(iso: string): string {
  return new Intl.DateTimeFormat("en-US", {
    timeZone: EVAL_TIMEZONE,
    weekday: "short",
    month: "short",
    day: "numeric",
    hour: "numeric",
    minute: "2-digit",
    timeZoneName: "short",
  }).format(new Date(iso));
}

export function describeTooSoonSlot(now: Date): string {
  const threeHoursLater = new Date(now.getTime() + 3 * 3_600_000);
  const parts = chicagoParts(threeHoursLater);
  if (parts.hour >= 13 && parts.hour <= 20) {
    const formatted = new Intl.DateTimeFormat("en-US", {
      timeZone: EVAL_TIMEZONE,
      hour: "numeric",
      minute: "2-digit",
    }).format(threeHoursLater);
    return `today at ${formatted} (about 3 hours from now)`;
  }
  const nowParts = chicagoParts(now);
  if (nowParts.hour < 13) {
    const targetHour = Math.max(13, nowParts.hour + 3);
    const hoursAway = targetHour - nowParts.hour;
    if (hoursAway < 12) {
      return `today at ${targetHour - 12}:00 PM (${hoursAway} hours from now)`;
    }
  }
  return "in 3 hours from right now";
}
