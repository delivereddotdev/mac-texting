import { setTracingDisabled } from "@openai/agents";
import { existsSync, readFileSync } from "node:fs";
import OpenAI from "openai";
import { config } from "../config.ts";

let client: OpenAI | null = null;
let credentials: { apiKey: string; baseUrl: string } | null = null;

export function connectOpenRouter(): void {
  setTracingDisabled(true);
  const apiKey = readApiKey();
  const baseUrl = config().openrouterBaseUrl;
  credentials = apiKey === null ? null : { apiKey, baseUrl };
  client =
    apiKey === null
      ? null
      : new OpenAI({
          apiKey,
          baseURL: baseUrl,
          timeout: 60_000,
          maxRetries: 1,
          defaultHeaders: { "X-Title": "mac-texting" },
        });
}

export function openrouter(): OpenAI | null {
  return client;
}

export function openrouterCredentials(): { apiKey: string; baseUrl: string } | null {
  return credentials;
}

function readApiKey(): string | null {
  const fromEnvironment = process.env.OPENROUTER_API_KEY?.trim();
  if (fromEnvironment) return fromEnvironment;
  const file = config().secretsFile;
  if (!existsSync(file)) return null;
  for (const line of readFileSync(file, "utf8").split("\n")) {
    const match = /^\s*(?:export\s+)?OPENROUTER_API_KEY\s*=\s*(.*)$/.exec(line);
    const value = match?.[1]?.trim().replace(/^(['"])(.*)\1$/, "$2");
    if (value) return value;
  }
  return null;
}
