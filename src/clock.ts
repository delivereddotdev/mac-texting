export function now(): Date {
  return new Date();
}

export function nowIso(): string {
  return now().toISOString();
}

export function isoAfterSeconds(seconds: number): string {
  return new Date(now().getTime() + seconds * 1000).toISOString();
}

function localParts(
  ms: number,
  timeZone: string,
): { year: number; month: number; day: number; hour: number; minute: number } {
  const parts = Object.fromEntries(
    new Intl.DateTimeFormat("en-US", {
      timeZone,
      year: "numeric",
      month: "2-digit",
      day: "2-digit",
      hour: "2-digit",
      minute: "2-digit",
      hourCycle: "h23",
    })
      .formatToParts(new Date(ms))
      .map((part) => [part.type, part.value]),
  );
  return {
    year: Number(parts.year),
    month: Number(parts.month),
    day: Number(parts.day),
    hour: Number(parts.hour),
    minute: Number(parts.minute),
  };
}

function zonedWallClockToIso(
  year: number,
  month: number,
  day: number,
  hour: number,
  minute: number,
  timeZone: string,
): string {
  let guessMs = Date.UTC(year, month - 1, day, hour, minute, 0);
  const targetWallMs = Date.UTC(year, month - 1, day, hour, minute, 0);
  for (let pass = 0; pass < 2; pass += 1) {
    const actual = localParts(guessMs, timeZone);
    const actualWallMs = Date.UTC(
      actual.year,
      actual.month - 1,
      actual.day,
      actual.hour,
      actual.minute,
      0,
    );
    guessMs += targetWallMs - actualWallMs;
  }
  return new Date(guessMs).toISOString();
}

export function nextDayNudgeIso(fromIso: string, timeZone: string): string {
  const start = localParts(Date.parse(fromIso), timeZone);
  const nextDate = new Date(Date.UTC(start.year, start.month - 1, start.day + 1));
  const nextYear = nextDate.getUTCFullYear();
  const nextMonth = nextDate.getUTCMonth() + 1;
  const nextDay = nextDate.getUTCDate();
  if (start.hour < 12) {
    return zonedWallClockToIso(nextYear, nextMonth, nextDay, 17, 0, timeZone);
  }
  const nextIsSunday = nextDate.getUTCDay() === 0;
  return zonedWallClockToIso(nextYear, nextMonth, nextDay, nextIsSunday ? 12 : 10, 30, timeZone);
}
