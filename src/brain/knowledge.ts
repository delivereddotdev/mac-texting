import { existsSync, mkdirSync, renameSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { z } from "zod";
import { brainConfig } from "../config.ts";
import { contentHash, readTree, type TreeFile } from "../version.ts";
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
 * The service loads once at boot. A knowledge change reaches the Mac by copying the repo and
 * restarting the service, so there is one way to load and no reload path to get wrong.
 *
 * Layout, checked at load (a broken layout throws, which fails evals in CI before it can ship):
 *   knowledge/README.md         for people; not sent to the model
 *   knowledge/greetings/en.md   required. The first text when the site language has no file.
 *   knowledge/greetings/<lang>.md
 *   knowledge/<anything>.md     facts, sent to the model in full, sorted by path
 *   prompt/system.md            the instructions
 *   prompt/settings.json        { "model": string, "reasoningEffort": "low" | "medium" | "high" }
 */

const ModelSettings = z.object({
  model: z.string().min(1),
  reasoningEffort: z.enum(["low", "medium", "high"]),
});
export type ModelSettings = z.infer<typeof ModelSettings>;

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
  if (loaded) return loaded;
  const { root, versionsDir } = brainConfig();
  const knowledgeFiles = readTree(join(root, "knowledge"));
  const promptFiles = readTree(join(root, "prompt"));
  const file = (files: TreeFile[], path: string, folder: string) => {
    const found = files.find((f) => f.path === path);
    if (found === undefined) throw new Error(`${folder}/${path} is missing`);
    return found.text;
  };

  const greetings = new Map<string, string>();
  for (const f of knowledgeFiles) {
    const match = /^greetings\/([^/]+)\.md$/.exec(f.path);
    if (match?.[1] !== undefined) greetings.set(match[1], f.text.trim());
  }
  if (!greetings.get("en")) throw new Error("knowledge/greetings/en.md is missing or empty");

  const version = `k-${contentHash(knowledgeFiles)}` as KnowledgeVersion;
  const promptVersion = `p-${contentHash(promptFiles)}` as PromptVersion;
  if (versionsDir !== null) {
    save(versionsDir, version, knowledgeFiles);
    save(versionsDir, promptVersion, promptFiles);
  }

  loaded = {
    version,
    promptVersion,
    documents: knowledgeFiles.filter(
      (f) => f.path.endsWith(".md") && f.path !== "README.md" && !f.path.startsWith("greetings/"),
    ),
    greetings,
    systemPrompt: file(promptFiles, "system.md", "prompt"),
    settings: ModelSettings.parse(JSON.parse(file(promptFiles, "settings.json", "prompt"))),
  };
  return loaded;
}

function save(dir: string, version: string, files: TreeFile[]): void {
  const target = join(dir, `${version}.json`);
  if (existsSync(target)) return;
  mkdirSync(dir, { recursive: true });
  const temp = `${target}.${process.pid}.tmp`;
  writeFileSync(temp, JSON.stringify({ version, files }, null, 2));
  renameSync(temp, target);
}

/** The greeting for a site language: exact tag, then its base ("zh-Hant" -> "zh"), then "en". */
export function greetingFor(k: Knowledge, language: string): { text: string; language: string } {
  for (const tag of [language, language.split("-")[0] ?? language, "en"]) {
    const text = k.greetings.get(tag);
    if (text !== undefined) return { text, language: tag };
  }
  throw new Error("knowledge/greetings/en.md is missing");
}
