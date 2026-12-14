import { createHash } from "node:crypto";
import { existsSync, readFileSync } from "node:fs";
import { now } from "../clock.ts";
import { config } from "../config.ts";
import {
  contactMetaProfile,
  contactMetaProfileByPhone,
  hasMetaEventSent,
  parsePhone,
  recordMetaEvent,
  type ContactId,
  type LeadAttribution,
  type Phone,
} from "../conversations/index.ts";
import { code, log } from "../log.ts";

const REQUEST_TIMEOUT_MS = 10_000;

export type ActionSource = "website" | "physical_store";

export type MetaSettings = {
  pixelId: string;
  accessToken: string;
  baseUrl: string;
};

export type MetaSendResult =
  | { ok: true; skipped?: boolean; eventId: string; eventsReceived?: number }
  | {
      ok: false;
      reason: "not_configured" | "contact_not_found" | "request_failed";
      status?: number;
      error?: string;
    };

export type PurchaseInput = {
  phone: string;
  value: number;
  currency?: string;
  email?: string;
  eventId?: string;
  testEventCode?: string;
};

export type PurchaseResult =
  | {
      ok: true;
      eventId: string;
      eventsReceived: number | null;
      matchedContact: boolean;
      hadAttribution: boolean;
    }
  | {
      ok: false;
      reason:
        | "invalid_phone"
        | "invalid_value"
        | "invalid_currency"
        | "not_configured"
        | "request_failed";
      status?: number;
      error?: string;
    };

function readVarFromFile(file: string, name: string): string | null {
  if (!existsSync(file)) return null;
  const pattern = new RegExp(`^\\s*(?:export\\s+)?${name}\\s*=\\s*(.*)$`);
  for (const line of readFileSync(file, "utf8").split("\n")) {
    const match = pattern.exec(line);
    const value = match?.[1]?.trim().replace(/^(['"])(.*)\1$/, "$2");
    if (value) return value;
  }
  return null;
}

function readSecret(name: string): string | null {
  const fromEnv = process.env[name]?.trim();
  if (fromEnv) return fromEnv;
  return readVarFromFile(config().secretsFile, name);
}

export function readMetaConfig(): MetaSettings | null {
  const accessToken = readSecret("META_CAPI_ACCESS_TOKEN");
  if (accessToken === null) return null;
  const pixelId = readSecret("META_PIXEL_ID");
  if (!pixelId) return null;
  return {
    pixelId,
    accessToken,
    baseUrl: config().metaCapiBaseUrl,
  };
}

function sha256(value: string): string {
  return createHash("sha256").update(value).digest("hex");
}

function normalizeNamePart(value: string): string {
  return value
    .trim()
    .toLowerCase()
    .replace(/[^a-z\p{L}]/gu, "");
}

function buildUserData(input: {
  phone: Phone;
  parentName?: string;
  email?: string;
  attribution: LeadAttribution | null;
}): Record<string, unknown> {
  const userData: Record<string, unknown> = {};
  const digits = input.phone.replace(/\D/g, "");
  if (digits.length > 0) {
    userData.ph = [sha256(digits)];
    if (digits.length === 11 && digits.startsWith("1")) {
      userData.country = [sha256("us")];
    }
  }
  const trimmedName = input.parentName?.trim();
  if (trimmedName) {
    const parts = trimmedName.split(/\s+/);
    const first = normalizeNamePart(parts[0] ?? "");
    if (first) userData.fn = [sha256(first)];
    if (parts.length >= 2) {
      const last = normalizeNamePart(parts.at(-1) ?? "");
      if (last) userData.ln = [sha256(last)];
    }
  }
  const normalizedEmail = input.email?.trim().toLowerCase();
  if (normalizedEmail) {
    userData.em = [sha256(normalizedEmail)];
  }
  const attribution = input.attribution;
  if (attribution?.fbp) userData.fbp = attribution.fbp;
  if (attribution?.fbc) userData.fbc = attribution.fbc;
  if (attribution?.clientIp) userData.client_ip_address = attribution.clientIp;
  if (attribution?.userAgent) userData.client_user_agent = attribution.userAgent;
  return userData;
}

function resolveActionSource(attribution: LeadAttribution | null): ActionSource {
  return attribution?.userAgent ? "website" : "physical_store";
}

async function postMetaEvent(
  settings: MetaSettings,
  input: {
    eventName: "Lead" | "Schedule" | "Purchase";
    eventId: string;
    phone: Phone;
    parentName?: string;
    email?: string;
    attribution: LeadAttribution | null;
    customData?: Record<string, unknown>;
    testEventCode?: string;
  },
): Promise<
  | { ok: true; eventsReceived: number | null; actionSource: ActionSource }
  | { ok: false; status?: number; error: string }
> {
  const actionSource = resolveActionSource(input.attribution);
  const event: Record<string, unknown> = {
    event_name: input.eventName,
    event_time: Math.floor(now().getTime() / 1000),
    event_id: input.eventId,
    action_source: actionSource,
    user_data: buildUserData({
      phone: input.phone,
      parentName: input.parentName,
      email: input.email,
      attribution: input.attribution,
    }),
  };
  if (input.attribution?.landingUrl) {
    event.event_source_url = input.attribution.landingUrl;
  }
  if (input.customData !== undefined) {
    event.custom_data = input.customData;
  }
  const payload: Record<string, unknown> = {
    data: [event],
    access_token: settings.accessToken,
  };
  if (input.testEventCode) {
    payload.test_event_code = input.testEventCode;
  }
  try {
    const response = await fetch(
      `${settings.baseUrl}/${encodeURIComponent(settings.pixelId)}/events`,
      {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify(payload),
        signal: AbortSignal.timeout(REQUEST_TIMEOUT_MS),
      },
    );
    const body = (await response.json().catch(() => null)) as {
      events_received?: unknown;
      error?: { message?: unknown };
    } | null;
    if (!response.ok) {
      const message =
        typeof body?.error?.message === "string" ? body.error.message : `HTTP ${response.status}`;
      return { ok: false, status: response.status, error: message };
    }
    const eventsReceived = typeof body?.events_received === "number" ? body.events_received : null;
    return { ok: true, eventsReceived, actionSource };
  } catch (error) {
    return { ok: false, error: error instanceof Error ? error.message : "network_error" };
  }
}

export async function sendLeadForContact(contactId: ContactId): Promise<MetaSendResult> {
  const profile = contactMetaProfile(contactId);
  if (profile === null) {
    return { ok: false, reason: "contact_not_found" };
  }
  const eventId = profile.attribution?.eventId?.trim() || `lead:contact:${contactId}`;
  if (hasMetaEventSent(contactId, "Lead")) {
    return { ok: true, skipped: true, eventId };
  }
  const settings = readMetaConfig();
  if (settings === null) {
    log("meta_event_skipped", {
      contact: contactId,
      eventName: code("Lead"),
      reason: code("not_configured"),
    });
    return { ok: false, reason: "not_configured" };
  }
  const outcome = await postMetaEvent(settings, {
    eventName: "Lead",
    eventId,
    phone: profile.phone,
    parentName: profile.fields.parentName,
    attribution: profile.attribution,
  });
  if (outcome.ok) {
    log("meta_event_sent", {
      contact: contactId,
      eventName: code("Lead"),
      hadAttribution: profile.attribution !== null,
      eventsReceived: outcome.eventsReceived,
    });
    recordMetaEvent(contactId, true, "Sent Meta Lead event.", {
      eventName: "Lead",
      eventId,
      eventsReceived: outcome.eventsReceived,
    });
    return {
      ok: true,
      eventId,
      ...(outcome.eventsReceived === null ? {} : { eventsReceived: outcome.eventsReceived }),
    };
  }
  log("meta_event_failed", {
    contact: contactId,
    eventName: code("Lead"),
    status: outcome.status ?? null,
  });
  recordMetaEvent(contactId, false, "Could not send Meta Lead event.", {
    eventName: "Lead",
    eventId,
    status: outcome.status ?? null,
  });
  return { ok: false, reason: "request_failed", status: outcome.status, error: outcome.error };
}

export async function sendScheduleForContact(contactId: ContactId): Promise<MetaSendResult> {
  const eventId = `schedule:contact:${contactId}`;
  if (hasMetaEventSent(contactId, "Schedule")) {
    return { ok: true, skipped: true, eventId };
  }
  const profile = contactMetaProfile(contactId);
  if (profile === null) {
    return { ok: false, reason: "contact_not_found" };
  }
  const settings = readMetaConfig();
  if (settings === null) {
    log("meta_event_skipped", {
      contact: contactId,
      eventName: code("Schedule"),
      reason: code("not_configured"),
    });
    return { ok: false, reason: "not_configured" };
  }
  const outcome = await postMetaEvent(settings, {
    eventName: "Schedule",
    eventId,
    phone: profile.phone,
    parentName: profile.fields.parentName,
    attribution: profile.attribution,
  });
  if (outcome.ok) {
    log("meta_event_sent", {
      contact: contactId,
      eventName: code("Schedule"),
      hadAttribution: profile.attribution !== null,
      eventsReceived: outcome.eventsReceived,
    });
    recordMetaEvent(contactId, true, "Sent Meta Schedule event.", {
      eventName: "Schedule",
      eventId,
      eventsReceived: outcome.eventsReceived,
    });
    return {
      ok: true,
      eventId,
      ...(outcome.eventsReceived === null ? {} : { eventsReceived: outcome.eventsReceived }),
    };
  }
  log("meta_event_failed", {
    contact: contactId,
    eventName: code("Schedule"),
    status: outcome.status ?? null,
  });
  recordMetaEvent(contactId, false, "Could not send Meta Schedule event.", {
    eventName: "Schedule",
    eventId,
    status: outcome.status ?? null,
  });
  return { ok: false, reason: "request_failed", status: outcome.status, error: outcome.error };
}

export async function sendPurchaseEvent(input: PurchaseInput): Promise<PurchaseResult> {
  const phone = parsePhone(input.phone);
  if (phone === null) return { ok: false, reason: "invalid_phone" };
  if (!Number.isFinite(input.value) || input.value <= 0)
    return { ok: false, reason: "invalid_value" };
  const currency = (input.currency ?? "USD").trim().toUpperCase();
  if (!/^[A-Z]{3}$/.test(currency)) return { ok: false, reason: "invalid_currency" };
  const settings = readMetaConfig();
  if (settings === null) return { ok: false, reason: "not_configured" };

  const profile = contactMetaProfileByPhone(phone);
  const eventId = input.eventId?.trim() || `purchase:${crypto.randomUUID()}`;
  const outcome = await postMetaEvent(settings, {
    eventName: "Purchase",
    eventId,
    phone,
    parentName: profile?.fields.parentName,
    email: input.email,
    attribution: profile?.attribution ?? null,
    customData: { value: input.value, currency },
    testEventCode: input.testEventCode?.trim() || undefined,
  });
  if (outcome.ok) {
    log("meta_event_sent", {
      contact: profile?.contactId ?? null,
      eventName: code("Purchase"),
      hadAttribution: profile?.attribution !== null && profile !== null,
      eventsReceived: outcome.eventsReceived,
    });
    if (profile !== null && !input.testEventCode?.trim()) {
      recordMetaEvent(
        profile.contactId,
        true,
        `Sent Meta Purchase event (${input.value} ${currency}).`,
        {
          eventName: "Purchase",
          eventId,
          value: input.value,
          currency,
          eventsReceived: outcome.eventsReceived,
        },
      );
    }
    return {
      ok: true,
      eventId,
      eventsReceived: outcome.eventsReceived,
      matchedContact: profile !== null,
      hadAttribution: profile !== null && profile.attribution !== null,
    };
  }
  log("meta_event_failed", {
    contact: profile?.contactId ?? null,
    eventName: code("Purchase"),
    status: outcome.status ?? null,
  });
  if (profile !== null && !input.testEventCode?.trim()) {
    recordMetaEvent(
      profile.contactId,
      false,
      `Could not send Meta Purchase event (${input.value} ${currency}).`,
      {
        eventName: "Purchase",
        eventId,
        status: outcome.status ?? null,
      },
    );
  }
  return { ok: false, reason: "request_failed", status: outcome.status, error: outcome.error };
}

export async function probeMetaCapi(): Promise<{
  health: "ok" | "not_configured" | "failing";
  detail: string | null;
}> {
  const settings = readMetaConfig();
  if (settings === null) {
    return { health: "not_configured", detail: "missing META_CAPI_ACCESS_TOKEN or META_PIXEL_ID" };
  }
  try {
    const response = await fetch(
      `${settings.baseUrl}/${encodeURIComponent(settings.pixelId)}/events`,
      {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ data: [], access_token: settings.accessToken }),
        signal: AbortSignal.timeout(REQUEST_TIMEOUT_MS),
      },
    );
    const body = (await response.json().catch(() => null)) as {
      error?: { message?: unknown; code?: unknown };
    } | null;
    const message =
      typeof body?.error?.message === "string" ? body.error.message : `HTTP ${response.status}`;
    if (response.ok || (response.status === 400 && message.includes("data must be non-empty"))) {
      return { health: "ok", detail: null };
    }
    return { health: "failing", detail: message };
  } catch (error) {
    return { health: "failing", detail: error instanceof Error ? error.message : "network error" };
  }
}
