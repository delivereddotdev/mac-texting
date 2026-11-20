import type { Knowledge } from "./knowledge.ts";
import type { ConversationView } from "./types.ts";

export type ModelRequest = {
  instructions: string;
  input: ReadonlyArray<{ role: "user" | "assistant"; content: string }>;
};

const CENTRAL_TIME = new Intl.DateTimeFormat("en-US", {
  timeZone: "America/Chicago",
  weekday: "long",
  month: "short",
  day: "numeric",
  year: "numeric",
  hour: "numeric",
  minute: "2-digit",
});

function spokenTime(instant: string): string {
  const part = (type: Intl.DateTimeFormatPartTypes) =>
    CENTRAL_TIME.formatToParts(new Date(instant)).find((p) => p.type === type)?.value ?? "";
  return `${part("weekday")}, ${part("month")} ${part("day")}, ${part("year")}, ${part("hour")}:${part("minute")} ${part("dayPeriod")}`;
}

export function buildRequest(view: ConversationView, k: Knowledge): ModelRequest {
  const instructions = [
    k.systemPrompt.trim(),
    "# What Demo Studio knows",
    ...k.documents.map((d) => `## ${d.path}\n\n${d.text.trim()}`),
    "# Right now",
    `It is ${spokenTime(view.now)} in Chicago (US Central time).`,
    "# Language",
    `The parent picked "${view.siteLanguage}" on the website. Reply in the language of the parent's latest message; before they write, use the site language.`,
  ].join("\n\n");

  const input = view.messages.map((m) => {
    if (m.from === "parent") {
      const files = m.attachments ? ` [sent ${m.attachments} photos or files]` : "";
      return { role: "user" as const, content: `${m.text}${files}` };
    }
    if (m.from === "operator") {
      return {
        role: "assistant" as const,
        content: `(Alex, the owner, wrote this himself) ${m.text}`,
      };
    }
    return { role: "assistant" as const, content: m.text };
  });

  return { instructions, input };
}
