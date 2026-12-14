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
  en: "Do you still have questions about the class?",
  ko: "안녕하세요! 수업에 대해 더 궁금하신 점이 있으세요?",
  zh: "您好！关于课程，您还有什么想问的吗？",
};

const LATIN_NAME_RE = /^[A-Za-z][A-Za-z'’-]*$/;

function displayGreetingName(parentName: string | null | undefined): string | null {
  const cleaned = parentName?.trim().replace(/\s+/g, " ") ?? "";
  if (!cleaned) return null;
  const parts = cleaned.split(" ");
  if (parts.length > 1 && parts.every((part) => LATIN_NAME_RE.test(part))) {
    return parts[0]!;
  }
  return cleaned;
}

function interpolateName(template: string, parentName?: string | null): string {
  if (!template.includes("{{name}}")) return template;
  const name = displayGreetingName(parentName);
  if (name === null) {
    return template
      .replace(/(\bHey|\bHi)\s+\{\{name\}\},/g, "$1,")
      .replace(/\s*\{\{name\}\}\s*/g, " ")
      .trim();
  }
  return template.replaceAll("{{name}}", name);
}

const ModelSettings = z.object({ model: z.string().min(1), reasoningEffort: z.string().min(1) });
export type ModelSettings = z.infer<typeof ModelSettings>;

export function script(): ContentFile {
  return readContentFile(SCRIPT);
}

export function facts(): ContentFile[] {
  const dir = join(config().contentDir, "knowledge");
  return readdirSync(dir, { recursive: true, encoding: "utf8" })
    .map((path) => `knowledge/${path.split("\\").join("/")}`)
    .filter(
      (path) =>
        path.endsWith(".md") && path !== "knowledge/README.md" && !path.startsWith(`${GREETINGS}/`),
    )
    .sort()
    .map(readContentFile);
}

export function modelSettings(): ModelSettings {
  return ModelSettings.parse(JSON.parse(readFileSync(join(config().contentDir, SETTINGS), "utf8")));
}

export function greetingFor(language: string): ContentFile {
  const own = `${GREETINGS}/${language}.md`;
  const usable =
    /^[a-z]{2,3}(-[a-z0-9]+)?$/i.test(language) && existsSync(join(config().contentDir, own));
  return readContentFile(usable ? own : `${GREETINGS}/${FALLBACK_LANGUAGE}.md`);
}

export function greetingMessagesFor(language: string, parentName?: string | null): string[] {
  const raw = greetingFor(language).text;
  return renderGreetingParts(raw, parentName);
}

export function renderGreetingParts(raw: string, parentName?: string | null): string[] {
  return raw
    .split(/\n\s*\n/)
    .map((part) => interpolateName(part.trim(), parentName))
    .filter((part) => part.length > 0);
}

export function nudgeFor(language: string, parentName?: string | null): string {
  const normalized = language.trim().toLowerCase();
  const base = normalized.split("-")[0] ?? FALLBACK_LANGUAGE;
  const template =
    NEXT_DAY_NUDGES[normalized] ?? NEXT_DAY_NUDGES[base] ?? NEXT_DAY_NUDGES[FALLBACK_LANGUAGE]!;
  return interpolateName(template, parentName);
}

export function placeholderFiles(): string[] {
  const greetings = readdirSync(join(config().contentDir, GREETINGS))
    .filter((name) => name.endsWith(".md"))
    .sort()
    .map((name) => readContentFile(`${GREETINGS}/${name}`));
  return [script(), ...facts(), ...greetings]
    .filter((file) => file.placeholder)
    .map((file) => file.path);
}

function readContentFile(path: string): ContentFile {
  const full = join(config().contentDir, path);
  if (!existsSync(full))
    throw new Error(`Content file ${path} is missing from ${config().contentDir}.`);
  const raw = readFileSync(full, "utf8");
  const [firstLine = "", ...rest] = raw.split("\n");
  const placeholder = firstLine.includes(PLACEHOLDER_MARKER);
  return { path, text: (placeholder ? rest.join("\n") : raw).trim(), placeholder };
}
