import type { KnowledgeVersion, PromptVersion } from "./types.ts";

/**
 * Loads knowledge/ and prompt/ from disk once per process and names each by a content hash.
 *
 * The hash is the version written on every decision. It is derived from the files, so nobody
 * bumps a number by hand, and CI, Alex's laptop and the Mac Mini agree on the version of the same
 * files. The first time a version is loaded with a data dir configured, its full text is saved
 * to <dataDir>/versions/<version>.json (written to a temp name, then renamed; skipped if it
 * exists). With that, a reply from March can be traced to the exact words it was built from.
 *
 * The service loads once at boot. A knowledge change reaches the Mac by the updater pulling main
 * and restarting the service, so there is one way to load and no reload path to get wrong.
 *
 * Layout, checked at load (a broken layout throws, which fails evals in CI before it can ship):
 *   knowledge/README.md         for people; not sent to the model
 *   knowledge/greetings/en.md   required. The first text when the site language has no file.
 *   knowledge/greetings/<lang>.md
 *   knowledge/<anything>.md     facts, sent to the model in full, sorted by path
 *   prompt/system.md            the instructions
 *   prompt/settings.json        { "model": string, "reasoningEffort": "low" | "medium" | "high" }
 */

export type ModelSettings = { model: string; reasoningEffort: "low" | "medium" | "high" };

export type Knowledge = {
  version: KnowledgeVersion;
  promptVersion: PromptVersion;
  /** Fact files, path relative to knowledge/, in path order. Small enough to send whole. */
  documents: ReadonlyArray<{ path: string; text: string }>;
  /** Language tag to first text. Always has "en". */
  greetings: ReadonlyMap<string, string>;
  systemPrompt: string;
  settings: ModelSettings;
};

let loaded: Knowledge | null = null;

export function knowledge(): Knowledge {
  // if (loaded) return loaded;
  // const root = brainConfig().root;
  // read knowledge/**/*.md and prompt/*, validate the layout above, hash each folder,
  // save both versions under storeConfig().dataDir/versions when a data dir is set
  void loaded;
  throw new Error("not implemented");
}

/** The greeting for a site language: exact tag, then its base ("zh-Hant" -> "zh"), then "en". */
export function greetingFor(k: Knowledge, language: string): { text: string; language: string } {
  void k;
  void language;
  throw new Error("not implemented");
}
