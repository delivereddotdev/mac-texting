export function now(): Date {
  return new Date();
}

export function nowIso(): string {
  return now().toISOString();
}

export function isoAfterSeconds(seconds: number): string {
  return new Date(now().getTime() + seconds * 1000).toISOString();
}
