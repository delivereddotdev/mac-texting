import type { Author, Delivery, Health, ReplyMode } from "./api.ts";

export const REPLY_MODES: { mode: ReplyMode; name: string; meaning: string }[] = [
  {
    mode: "auto",
    name: "Auto",
    meaning: "The AI answers parents until a consult or free lesson is set.",
  },
  {
    mode: "first_only",
    name: "First only",
    meaning: "New signups get the fixed first message. Nothing after that.",
  },
  { mode: "off", name: "Off", meaning: "Nothing is sent to anyone." },
];

export function modeName(mode: ReplyMode): string {
  return REPLY_MODES.find((entry) => entry.mode === mode)!.name;
}

export function readablePhone(phone: string): string {
  const us = /^\+1(\d{3})(\d{3})(\d{4})$/.exec(phone);
  return us ? `(${us[1]}) ${us[2]}-${us[3]}` : phone;
}

export const AUTHOR_NAMES: Record<Exclude<Author, "parent">, string> = {
  ai: "AI",
  auto: "First message",
  operator: "You",
};

export const GREEN_ROUTE_WORDS = "Green text";

export const DELIVERY_WORDS: Record<Exclude<Delivery, "sent">, string> = {
  sending: "Sending…",
  not_sent: "Not sent",
  in_doubt: "May not have sent",
};

type Problem = { title: string; detail: string };

const HEALTH_WORDS: { [K in keyof Health]: Partial<Record<string, Problem | "not_a_problem">> } = {
  messagesRead: {
    needs_full_disk_access: {
      title: "Can't read texts",
      detail:
        "On the Mac Mini, add ~/mac-texting/bin/mac-texting under System Settings, Privacy & Security, Full Disk Access.",
    },
    down: {
      title: "Can't read texts",
      detail: "Reading Messages on the Mac Mini stopped working.",
    },
  },
  messagesSend: {
    needs_permission: {
      title: "Can't send texts",
      detail:
        "macOS blocked a text. On the Mac Mini, click Allow on the Messages prompt, or turn on Messages for mac-texting under Privacy & Security, Automation.",
    },
    failing: {
      title: "Texts not going out",
      detail:
        "Messages on the Mac Mini took the last text, then failed to send it. Open Messages there to see the red Not Delivered mark.",
    },
    untested: {
      title: "Sending not tried yet",
      detail:
        "The first text brings up a Messages prompt on the Mac Mini. Someone there has to click Allow.",
    },
  },
  calendar: {
    needs_permission: {
      title: "No calendar access",
      detail:
        "At the Mac Mini, have an agent run authorize-calendar, then click Allow Full Access on the prompt.",
    },
    calendar_missing: {
      title: "Calendar not found",
      detail: "The Mac Mini cannot find the iCloud calendar named “Lessons”.",
    },
    down: {
      title: "Calendar not working",
      detail: "The calendar helper on the Mac Mini stopped working.",
    },
  },
  ai: {
    no_key: { title: "AI has no key", detail: "The OpenRouter key is missing on the Mac Mini." },
    failing: { title: "AI failing", detail: "Recent AI replies failed." },
    untested: "not_a_problem",
  },
  contentIsPlaceholder: {
    true: {
      title: "Script and facts are placeholders",
      detail: "The AI is using draft text until you add the real script and facts.",
    },
  },
  websiteHandoff: {
    not_configured: {
      title: "Website signups not configured",
      detail: "Upstash Redis credentials are missing on the Mac Mini.",
    },
    failing: {
      title: "Website signups failing",
      detail: "The Mac Mini cannot reach the website lead queue.",
    },
    untested: "not_a_problem",
  },
  alertDelivery: {
    not_built: {
      title: "Alerts don't reach you",
      detail: "When the AI flags something, it only shows in the thread.",
    },
  },
};

const NOT_BUILT_YET: (keyof Health)[] = ["alertDelivery"];

function problemsWhere(health: Health, keep: (key: keyof Health) => boolean): Problem[] {
  return (Object.keys(HEALTH_WORDS) as (keyof Health)[]).filter(keep).flatMap((key) => {
    const value = String(health[key]);
    const words = HEALTH_WORDS[key][value];
    if (value === "ok" || value === "false" || words === "not_a_problem") return [];
    return [words ?? { title: key, detail: value }];
  });
}

export function healthProblems(health: Health): { needsWork: Problem[]; notBuilt: Problem[] } {
  return {
    needsWork: problemsWhere(health, (key) => !NOT_BUILT_YET.includes(key)),
    notBuilt: problemsWhere(health, (key) => NOT_BUILT_YET.includes(key)),
  };
}
