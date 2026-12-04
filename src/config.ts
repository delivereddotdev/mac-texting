import { homedir } from "node:os";
import { join } from "node:path";
import { z } from "zod";

const required = z.string().trim().min(1, "is missing");

const timezone = z
  .string()
  .trim()
  .min(1)
  .refine((zone) => Intl.supportedValuesOf("timeZone").includes(zone) || zone === "UTC", "is not a known time zone");

const port = z.coerce.number().int().min(0).max(65535);
const quietSeconds = z.coerce.number().int().min(1).max(600);
const firstTextDelaySeconds = z.coerce.number().int().min(0).max(3600);
const followUpSeconds = z.coerce.number().int().min(1).max(3600);

const Environment = z.object({
  TEXTING_DATA_DIR: required,
  TEXTING_CONTENT_DIR: required,
  TEXTING_IMSG_BIN: required,
  TEXTING_CALENDAR_BIN: required,
  TEXTING_PORT: port.default(4317),
  TEXTING_TIMEZONE: timezone.default("America/Chicago"),
  TEXTING_QUIET_SECONDS: quietSeconds.default(45),
  TEXTING_FIRST_TEXT_DELAY_SECONDS: firstTextDelaySeconds.default(150),
  TEXTING_FOLLOW_UP_SECONDS: followUpSeconds.default(150),
  TEXTING_SECRETS_FILE: required.default(join(homedir(), ".secrets")),
  TEXTING_LEADS_ENV_FILE: required.optional(),
  OPENROUTER_BASE_URL: z.url().optional(),
  META_CAPI_BASE_URL: z.url().optional(),
  META_PIXEL_ID: required.optional(),
  TEXTING_OPS_URL: z.url().optional(),
});

export type Config = {
  dataDir: string;
  contentDir: string;
  imsgBin: string;
  calendarBin: string;
  port: number;
  timezone: string;
  quietSeconds: number;
  firstTextDelaySeconds: number;
  followUpSeconds: number;
  secretsFile: string;
  leadsEnvFile: string | undefined;
  openrouterBaseUrl: string;
  metaCapiBaseUrl: string;
  metaPixelId: string;
  opsUrl: string | undefined;
};

let loaded: Config | null = null;

export function loadConfig(): Config {
  const present = Object.fromEntries(
    Object.keys(Environment.shape).flatMap((name) => {
      const value = process.env[name];
      return value === undefined || value === "" ? [] : [[name, value]];
    }),
  );
  const parsed = Environment.safeParse(present);
  if (!parsed.success) {
    const issue = parsed.error.issues[0];
    const name = String(issue?.path[0] ?? "a setting");
    const problem = issue?.code === "invalid_type" ? "is missing" : (issue?.message ?? "is invalid");
    throw new Error(`Setting ${name} ${problem}.`);
  }
  const env = parsed.data;
  loaded = {
    dataDir: env.TEXTING_DATA_DIR,
    contentDir: env.TEXTING_CONTENT_DIR,
    imsgBin: env.TEXTING_IMSG_BIN,
    calendarBin: env.TEXTING_CALENDAR_BIN,
    port: env.TEXTING_PORT,
    timezone: env.TEXTING_TIMEZONE,
    quietSeconds: env.TEXTING_QUIET_SECONDS,
    firstTextDelaySeconds: env.TEXTING_FIRST_TEXT_DELAY_SECONDS,
    followUpSeconds: env.TEXTING_FOLLOW_UP_SECONDS,
    secretsFile: env.TEXTING_SECRETS_FILE,
    leadsEnvFile: env.TEXTING_LEADS_ENV_FILE,
    openrouterBaseUrl: (env.OPENROUTER_BASE_URL ?? "https://openrouter.ai/api/v1").replace(/\/+$/, ""),
    metaCapiBaseUrl: (env.META_CAPI_BASE_URL ?? "https://graph.facebook.com/v22.0").replace(/\/+$/, ""),
    metaPixelId: env.META_PIXEL_ID ?? "123456789",
    opsUrl: env.TEXTING_OPS_URL ? env.TEXTING_OPS_URL.replace(/\/+$/, "") : undefined,
  };
  return loaded;
}

export function config(): Config {
  return loaded ?? loadConfig();
}

export function servicePort(): number {
  const parsed = port.default(4317).safeParse(process.env.TEXTING_PORT || undefined);
  if (!parsed.success) throw new Error("Setting TEXTING_PORT is not a port number.");
  return parsed.data;
}
