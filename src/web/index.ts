import { z } from "zod";
import { aiHealth, type AiHealth } from "../agent/index.ts";
import { calendarHealth, type CalendarHealth } from "../calendar/index.ts";
import { config } from "../config.ts";
import { placeholderFiles } from "../content/index.ts";
import {
  alertDelivery,
  CONTACT_FIELDS,
  getThread,
  handBack,
  listActiveConversations,
  listContacts,
  REPLY_MODES,
  replyMode,
  setClosed,
  setContactReplyMode,
  setReplyMode,
  takeOver,
  type ReplyMode,
  type Thread,
} from "../conversations/index.ts";
import {
  messagesHealth,
  type MessagesReadHealth,
  type MessagesSendHealth,
} from "../imessage/index.ts";
import { takeLead, websiteHandoff, type WebsiteHandoffHealth } from "../leads/index.ts";
import { code, log } from "../log.ts";
import { sendPurchaseEvent } from "../meta/index.ts";
import app from "./app/index.html";

export type {
  Author,
  ContactSummary,
  Delivery,
  ReplyMode,
  Route,
  Thread,
  TimelineItem,
} from "../conversations/index.ts";

export type State = {
  replyMode: ReplyMode;
  contactFields: { key: string; label: string }[];
  health: {
    messagesRead: MessagesReadHealth;
    messagesSend: MessagesSendHealth;
    calendar: CalendarHealth;
    ai: AiHealth;
    contentIsPlaceholder: boolean;
    websiteHandoff: WebsiteHandoffHealth;
    alertDelivery: "not_built";
  };
};

const Mode = z.enum(REPLY_MODES);
const AppReplyModeBody = z.object({ mode: Mode });
const ContactReplyModeBody = z.object({ mode: Mode.nullable() });
const ClosedBody = z.object({ closed: z.boolean() });
const UtmBody = z.object({
  source: z.string().max(200).optional(),
  medium: z.string().max(200).optional(),
  campaign: z.string().max(200).optional(),
  term: z.string().max(200).optional(),
  content: z.string().max(200).optional(),
});
const AttributionBody = z.object({
  eventId: z.string().max(200).optional(),
  fbp: z.string().max(1024).optional(),
  fbc: z.string().max(1024).optional(),
  fbclid: z.string().max(1024).optional(),
  utm: UtmBody.optional(),
  landingUrl: z.string().max(2048).optional(),
  clientIp: z.string().max(200).optional(),
  userAgent: z.string().max(512).optional(),
});
const LeadBody = z.object({
  phone: z.string().min(1),
  language: z.string().min(1).max(16).optional(),
  id: z.string().min(1).max(200).optional(),
  name: z.string().max(200).optional(),
  attribution: AttributionBody.optional(),
});
const PurchaseBody = z.object({
  phone: z.string().min(1),
  value: z.number().positive(),
  currency: z.string().min(3).max(3).optional(),
  email: z.string().min(3).max(254).optional(),
  eventId: z.string().min(1).max(200).optional(),
  testEventCode: z.string().min(1).max(64).optional(),
});

export function startWeb(): { url: URL; stop(): Promise<void> } {
  const server = Bun.serve({
    hostname: "127.0.0.1",
    port: config().port,
    routes: {
      "/api/state": { GET: () => Response.json(state()) },
      "/api/reply-mode": {
        PUT: fromTheApp(async (request) => {
          const body = await parseBody(request, AppReplyModeBody);
          if (body === null) return badRequest();
          setReplyMode(body.mode);
          return Response.json(state());
        }),
      },
      "/api/conversations": {
        GET: () => Response.json({ conversations: listActiveConversations() }),
      },
      "/api/contacts": { GET: () => Response.json({ contacts: listContacts() }) },
      "/api/contacts/:id": { GET: (request) => threadResponse(withId(request, getThread)) },
      "/api/contacts/:id/take-over": {
        POST: fromTheApp((request) => threadResponse(withId(request, takeOver))),
      },
      "/api/contacts/:id/hand-back": {
        POST: fromTheApp((request) => threadResponse(withId(request, handBack))),
      },
      "/api/contacts/:id/reply-mode": {
        PUT: fromTheApp(async (request) => {
          const body = await parseBody(request, ContactReplyModeBody);
          if (body === null) return badRequest();
          return threadResponse(withId(request, (id) => setContactReplyMode(id, body.mode)));
        }),
      },
      "/api/contacts/:id/closed": {
        PUT: fromTheApp(async (request) => {
          const body = await parseBody(request, ClosedBody);
          if (body === null) return badRequest();
          return threadResponse(withId(request, (id) => setClosed(id, body.closed)));
        }),
      },
      "/api/leads": {
        POST: fromTheApp(async (request) => {
          const body = await parseBody(request, LeadBody);
          const taken = body === null ? null : takeLead(body);
          return taken === null ? badRequest() : Response.json(taken);
        }),
      },
      "/api/meta/purchase": {
        POST: fromTheApp(async (request) => {
          const body = await parseBody(request, PurchaseBody);
          if (body === null) return badRequest();
          const result = await sendPurchaseEvent(body);
          if (result.ok) return Response.json(result);
          const status =
            result.reason === "invalid_phone" ||
            result.reason === "invalid_value" ||
            result.reason === "invalid_currency"
              ? 400
              : 503;
          return Response.json(result, { status });
        }),
      },
      "/api/*": () => notFound(),
      "/*": app,
    },
    fetch: () => notFound(),
    error: (error) => {
      log("http_error", { code: code(error.name) });
      return Response.json({ error: "internal" }, { status: 500 });
    },
  });
  return { url: server.url, stop: () => server.stop(true) };
}

function state(): State {
  const messages = messagesHealth();
  return {
    replyMode: replyMode(),
    contactFields: CONTACT_FIELDS.map(({ key, label }) => ({ key, label })),
    health: {
      messagesRead: messages.read,
      messagesSend: messages.send,
      calendar: calendarHealth(),
      ai: aiHealth(),
      contentIsPlaceholder: contentIsPlaceholder(),
      websiteHandoff: websiteHandoff(),
      alertDelivery: alertDelivery(),
    },
  };
}

function contentIsPlaceholder(): boolean {
  try {
    return placeholderFiles().length > 0;
  } catch {
    return true;
  }
}

function withId(
  request: { params: { id: string } },
  act: (id: number) => Thread | null,
): Thread | null {
  const id = Number(request.params.id);
  return Number.isSafeInteger(id) && id > 0 ? act(id) : null;
}

function threadResponse(thread: Thread | null): Response {
  return thread === null ? notFound() : Response.json(thread);
}

function fromTheApp<R extends Request>(handle: (request: R) => Response | Promise<Response>) {
  return (request: R): Response | Promise<Response> => {
    const site = request.headers.get("sec-fetch-site");
    const json =
      request.headers.get("content-type")?.split(";")[0]?.trim().toLowerCase() ===
      "application/json";
    return json && (site === null || site === "same-origin") ? handle(request) : forbidden();
  };
}

async function parseBody<T>(request: Request, schema: z.ZodType<T>): Promise<T | null> {
  try {
    const parsed = schema.safeParse(await request.json());
    return parsed.success ? parsed.data : null;
  } catch {
    return null;
  }
}

function notFound(): Response {
  return Response.json({ error: "not_found" }, { status: 404 });
}

function forbidden(): Response {
  return Response.json({ error: "forbidden" }, { status: 403 });
}

function badRequest(): Response {
  return Response.json({ error: "bad_request" }, { status: 400 });
}
