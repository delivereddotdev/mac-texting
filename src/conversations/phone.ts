import type { Phone } from "./types.ts";

export function parsePhone(raw: string): Phone | null {
  const trimmed = raw.trim().replace(/^tel:/i, "");
  if (/[a-z@]/i.test(trimmed)) return null;
  const digits = trimmed.replace(/\D/g, "");
  if (trimmed.startsWith("+"))
    return /^[1-9]\d{7,14}$/.test(digits) ? (`+${digits}` as Phone) : null;
  if (digits.length === 10) return `+1${digits}` as Phone;
  if (digits.length === 11 && digits.startsWith("1")) return `+${digits}` as Phone;
  return null;
}

export function phoneForReading(phone: string): string {
  const us = /^\+1(\d{3})(\d{3})(\d{4})$/.exec(phone);
  return us ? `(${us[1]}) ${us[2]}-${us[3]}` : phone;
}
