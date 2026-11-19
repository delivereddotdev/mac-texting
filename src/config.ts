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
  /** Path to the imsg binary. Env TEXTING_IMSG_BIN. Adapter tests point it at a fake imsg script. */
  imsgBin: string;
  /** Alex's business number in E.164. Our texts must leave from it. Env TEXTING_BUSINESS_NUMBER. */
  businessNumber: string;
};

export type BrainConfig = {
  /** Env OPENAI_API_KEY. */
  openaiApiKey: string;
  /** The folder that holds knowledge/ and prompt/. Env TEXTING_ROOT, default the repo root. */
  root: string;
};

export type StoreConfig = {
  /** Where the ledger and the saved knowledge versions live. Env TEXTING_DATA_DIR,
   * default ~/Library/Application Support/mac-texting. */
  dataDir: string;
};

export function siteConfig(): SiteConfig {
  throw new Error("not implemented");
}

export function messagesConfig(): MessagesConfig {
  throw new Error("not implemented");
}

export function brainConfig(): BrainConfig {
  throw new Error("not implemented");
}

export function storeConfig(): StoreConfig {
  throw new Error("not implemented");
}

/** main.ts calls this at boot so a bad setting stops the service at start, not at the first lead. */
export function checkAllConfig(): void {
  // siteConfig(); messagesConfig(); brainConfig(); storeConfig();
  throw new Error("not implemented");
}
