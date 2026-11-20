import { fileURLToPath } from "node:url";
import { z } from "zod";

export type SiteConfig = {
  url: URL;

  secret: string;
};

export type MessagesConfig = {
  imsgBin: string;

  businessNumber: string;
};

export type BrainConfig = {
  openaiApiKey: string;
  openaiBaseUrl: string | undefined;

  root: string;
  versionsDir: string | null;
};

export type StoreConfig = {
  dataDir: string;
};

const REPO_ROOT = fileURLToPath(new URL("..", import.meta.url));

const nonEmpty = z.string().trim().min(1);
const e164 = z
  .string()
  .regex(/^\+[1-9]\d{7,14}$/, "must be a phone number in E.164, like +14695550100");

function read<T>(name: string, schema: z.ZodType<T>): T {
  const result = schema.safeParse(process.env[name]);
  if (!result.success) {
    throw new Error(`Setting ${name} is missing or invalid: ${result.error.issues[0]?.message}`);
  }
  return result.data;
}

function once<T>(load: () => T): () => T {
  let value: T | undefined;
  return () => (value ??= load());
}

export const siteConfig = once((): SiteConfig => ({
  url: read(
    "TEXTING_SITE_URL",
    z.url().transform((s) => new URL(s)),
  ),
  secret: read("TEXTING_SITE_SECRET", nonEmpty),
}));

export const messagesConfig = once((): MessagesConfig => ({
  imsgBin: read("TEXTING_IMSG_BIN", nonEmpty),
  businessNumber: read("TEXTING_BUSINESS_NUMBER", e164),
}));

export const brainConfig = once((): BrainConfig => ({
  openaiApiKey: read("OPENAI_API_KEY", nonEmpty),
  openaiBaseUrl: read("OPENAI_BASE_URL", z.url().optional()),
  root: read("TEXTING_ROOT", nonEmpty.optional()) ?? REPO_ROOT,
  versionsDir: process.env.TEXTING_DATA_DIR ? `${process.env.TEXTING_DATA_DIR}/versions` : null,
}));

export const storeConfig = once((): StoreConfig => ({
  dataDir: read("TEXTING_DATA_DIR", nonEmpty),
}));

export function checkAllConfig(): void {
  siteConfig();
  messagesConfig();
  brainConfig();
  storeConfig();
}
