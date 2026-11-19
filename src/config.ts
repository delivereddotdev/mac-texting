import { fileURLToPath } from "node:url";
import { z } from "zod";

/**
 * Settings from the environment. On the Mac, the launchd plist sets them. In CI, only the eval
 * settings exist. Each section is parsed once, the first time it is asked for, and a missing or
 * malformed value throws a message naming the variable. Evals ask only for brainConfig, so they
 * run without the site secret or imsg.
 */

export type SiteConfig = {
  /** The website's base URL, e.g. https://example.com. Env TEXTING_SITE_URL. */
  url: URL;
  /** Shared secret, sent as a bearer token on both endpoints. Env TEXTING_SITE_SECRET. */
  secret: string;
};

export type MessagesConfig = {
  /** Path to the imsg binary. Env TEXTING_IMSG_BIN. Tests and the dev setup point it at dev/fake-imsg.ts. */
  imsgBin: string;
  /** Alex's business number in E.164. Our texts must leave from it. Env TEXTING_BUSINESS_NUMBER. */
  businessNumber: string;
};

export type BrainConfig = {
  /** Env OPENAI_API_KEY. */
  openaiApiKey: string;
  /** Env OPENAI_BASE_URL. Unset in production; tests and the dev setup point it at a local stand-in. */
  openaiBaseUrl: string | undefined;
  /** The folder that holds knowledge/ and prompt/. Env TEXTING_ROOT, default the repo root. */
  root: string;
  /** Where the full text of each knowledge and prompt version is kept: <TEXTING_DATA_DIR>/versions, or null when no data dir is set (evals). */
  versionsDir: string | null;
};

export type StoreConfig = {
  /** Where the ledger, the service lock and the saved knowledge versions live. Env TEXTING_DATA_DIR. */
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

/** main.ts calls this at boot so a bad setting stops the service at start, not at the first lead. */
export function checkAllConfig(): void {
  siteConfig();
  messagesConfig();
  brainConfig();
  storeConfig();
}
