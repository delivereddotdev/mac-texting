import { useCallback, useEffect, useState } from "react";

export type ReplyMode = "auto" | "first_only" | "off";
export type Author = "parent" | "ai" | "auto" | "operator";
export type Delivery = "sending" | "sent" | "not_sent" | "in_doubt";

export type ContactField = { key: string; label: string };

export type Health = {
  messagesRead: "ok" | "needs_full_disk_access" | "down";
  messagesSend: "ok" | "needs_permission" | "untested";
  calendar: "ok" | "needs_permission" | "calendar_missing" | "down";
  ai: "ok" | "no_key" | "failing" | "untested";
  contentIsPlaceholder: boolean;
  websiteHandoff: "not_built";
  alertDelivery: "not_built";
};

export type State = {
  replyMode: ReplyMode;
  contactFields: ContactField[];
  health: Health;
};

export type ContactSummary = {
  id: number;
  phone: string;
  displayName: string;
  fields: Record<string, string>;
  lastActivityAt: string;
  preview: { author: Author; text: string } | null;
  effectiveReplyMode: ReplyMode;
  replyModeOverride: ReplyMode | null;
  heldByOperator: boolean;
  closed: boolean;
};

export type TimelineItem =
  | {
      kind: "message";
      id: number;
      at: string;
      author: Author;
      text: string;
      delivery: Delivery | null;
      hasAttachments: boolean;
    }
  | { kind: "event"; id: number; at: string; event: string; text: string };

export type Thread = {
  contact: ContactSummary & { siteLanguage: string; createdAt: string };
  timeline: TimelineItem[];
};

const POLL_MS = 4000;
const cache = new Map<string, unknown>();

async function request<T>(method: string, path: string, body?: unknown): Promise<T> {
  const response = await fetch(path, {
    method,
    headers: body === undefined ? undefined : { "content-type": "application/json" },
    body: body === undefined ? undefined : JSON.stringify(body),
  });
  if (!response.ok) throw new Error(`${method} ${path} ${response.status}`);
  return (await response.json()) as T;
}

export type Resource<T> = {
  data: T | undefined;
  failing: boolean;
  missing: boolean;
  change: (method: "PUT" | "POST", path: string, body?: unknown) => Promise<void>;
};

export function useResource<T>(path: string): Resource<T> {
  const [data, setData] = useState<T | undefined>(() => cache.get(path) as T | undefined);
  const [failing, setFailing] = useState(false);
  const [missing, setMissing] = useState(false);

  const keep = useCallback(
    (next: T) => {
      cache.set(path, next);
      setData(next);
      setFailing(false);
    },
    [path],
  );

  useEffect(() => {
    setData(cache.get(path) as T | undefined);
    let stopped = false;
    const load = async () => {
      if (document.visibilityState === "hidden") return;
      try {
        const response = await fetch(path);
        if (stopped) return;
        if (response.status === 404) {
          setMissing(true);
          return;
        }
        if (!response.ok) throw new Error(String(response.status));
        keep((await response.json()) as T);
      } catch {
        if (!stopped) setFailing(true);
      }
    };
    load();
    const timer = setInterval(load, POLL_MS);
    document.addEventListener("visibilitychange", load);
    window.addEventListener("focus", load);
    return () => {
      stopped = true;
      clearInterval(timer);
      document.removeEventListener("visibilitychange", load);
      window.removeEventListener("focus", load);
    };
  }, [path, keep]);

  const change = useCallback(
    async (method: "PUT" | "POST", target: string, body?: unknown) => {
      keep(await request<T>(method, target, body));
    },
    [keep],
  );

  return { data, failing, missing, change };
}
