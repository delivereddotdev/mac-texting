import { setTracingDisabled } from "@openai/agents";
import { existsSync, readFileSync } from "node:fs";
import OpenAI from "openai";
import { config } from "../config.ts";

let client: OpenAI | null = null;

export function connectOpenAI(): void {
  setTracingDisabled(true);
  const apiKey = readApiKey();
  client = apiKey === null ? null : new OpenAI({ apiKey, baseURL: config().openaiBaseUrl });
}

export function openai(): OpenAI | null {
  return client;
}

function readApiKey(): string | null {
  const fromEnvironment = process.env.OPENAI_API_KEY?.trim();
  if (fromEnvironment) return fromEnvironment;
  const file = config().secretsFile;
  if (!existsSync(file)) return null;
  for (const line of readFileSync(file, "utf8").split("\n")) {
    const match = /^\s*(?:export\s+)?OPENAI_API_KEY\s*=\s*(.*)$/.exec(line);
    const value = match?.[1]?.trim().replace(/^(['"])(.*)\1$/, "$2");
    if (value) return value;
  }
  return null;
}
