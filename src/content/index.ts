import { existsSync, readdirSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { z } from "zod";
import { config } from "../config.ts";

export type ContentFile = { path: string; text: string; placeholder: boolean };

const PLACEHOLDER_MARKER = "PLACEHOLDER";
const SCRIPT = "prompt/system.md";
const SETTINGS = "prompt/settings.json";
const GREETINGS = "knowledge/greetings";
const FALLBACK_LANGUAGE = "en";
const NEXT_DAY_NUDGES: Record<string, string> = {
  en: "Are you still interested in the free lesson for your child?",
  ko: "안녕하세요! 수업에 대해 더 궁금하신 점이 있으세요?",
  zh: "您好！关于课程，您还有什么想问的吗？",
};

const ModelSettings = z.object({ model: z.string().min(1), reasoningEffort: z.string().min(1) });
export type ModelSettings = z.infer<typeof ModelSettings>;

export function script(): ContentFile {
  return readContentFile(SCRIPT);
}

export function facts(): ContentFile[] {
  const dir = join(config().contentDir, "knowledge");
  return readdirSync(dir, { recursive: true, encoding: "utf8" })
    .map((path) => `knowledge/${path.split("\\").join("/")}`)
    .filter((path) => path.endsWith(".md") && path !== "knowledge/README.md" && !path.startsWith(`${GREETINGS}/`))
    .sort()
    .map(readContentFile);
}

export function modelSettings(): ModelSettings {
  return ModelSettings.parse(JSON.parse(readFileSync(join(config().contentDir, SETTINGS), "utf8")));
}

export function greetingFor(language: string): ContentFile {
  const own = `${GREETINGS}/${language}.md`;
  const usable = /^[a-z]{2,3}(-[a-z0-9]+)?$/i.test(language) && existsSync(join(config().contentDir, own));
  return readContentFile(usable ? own : `${GREETINGS}/${FALLBACK_LANGUAGE}.md`);
}

export function nudgeFor(language: string): string {
  const normalized = language.trim().toLowerCase();
  const base = normalized.split("-")[0] ?? FALLBACK_LANGUAGE;
  return NEXT_DAY_NUDGES[normalized] ?? NEXT_DAY_NUDGES[base] ?? NEXT_DAY_NUDGES[FALLBACK_LANGUAGE]!;
}

export function placeholderFiles(): string[] {
  const greetings = readdirSync(join(config().contentDir, GREETINGS))
    .filter((name) => name.endsWith(".md"))
    .sort()
    .map((name) => readContentFile(`${GREETINGS}/${name}`));
  return [script(), ...facts(), ...greetings].filter((file) => file.placeholder).map((file) => file.path);
}

function readContentFile(path: string): ContentFile {
  const full = join(config().contentDir, path);
  if (!existsSync(full)) throw new Error(`Content file ${path} is missing from ${config().contentDir}.`);
  const raw = readFileSync(full, "utf8");
  const [firstLine = "", ...rest] = raw.split("\n");
  const placeholder = firstLine.includes(PLACEHOLDER_MARKER);
  return { path, text: (placeholder ? rest.join("\n") : raw).trim(), placeholder };
}
