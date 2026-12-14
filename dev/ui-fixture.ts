import page from "../src/web/app/index.html";
import type {
  Author,
  ContactSummary,
  Delivery,
  Health,
  ReplyMode,
  Route,
  State,
  Thread,
  TimelineItem,
} from "../src/web/app/api.ts";

const SCENARIOS = ["empty", "busy", "ready"] as const;
type Scenario = (typeof SCENARIOS)[number];

const scenario = (process.argv[2] ?? "busy") as Scenario;
if (!SCENARIOS.includes(scenario)) {
  console.error(`usage: bun dev/ui-fixture.ts [${SCENARIOS.join("|")}]`);
  process.exit(2);
}

const CONTACT_FIELDS = [
  { key: "parentName", label: "Parent's name" },
  { key: "childName", label: "Child's name" },
  { key: "childGrade", label: "Child's grade" },
  { key: "homeAddress", label: "Home address" },
  { key: "notes", label: "Notes" },
];

const NOT_READY: Health = {
  messagesRead: "needs_full_disk_access",
  messagesSend: "needs_permission",
  calendar: "calendar_missing",
  ai: "untested",
  contentIsPlaceholder: true,
  websiteHandoff: "not_configured",
  alertDelivery: "not_built",
};

const READY: Health = {
  messagesRead: "ok",
  messagesSend: "ok",
  calendar: "ok",
  ai: "ok",
  contentIsPlaceholder: false,
  websiteHandoff: "ok",
  alertDelivery: "not_built",
};

type Contact = {
  id: number;
  phone: string;
  siteLanguage: string;
  createdAt: string;
  fields: Record<string, string>;
  replyModeOverride: ReplyMode | null;
  heldByOperator: boolean;
  closed: boolean;
  timeline: TimelineItem[];
};

let appMode: ReplyMode = "first_only";
const health = scenario === "ready" ? READY : NOT_READY;
const contacts: Contact[] = [];
let nextItemId = 1;

const minutesAgo = (minutes: number) => new Date(Date.now() - minutes * 60_000).toISOString();

function formatPhone(phone: string): string {
  const digits = phone.replace(/\D/g, "").slice(-10);
  return `(${digits.slice(0, 3)}) ${digits.slice(3, 6)}-${digits.slice(6)}`;
}

function text(
  at: string,
  author: Author,
  body: string,
  delivery?: Delivery,
  hasAttachments = false,
  route: Route = "imessage",
): TimelineItem {
  const ours = author !== "parent";
  return {
    kind: "message",
    id: nextItemId++,
    at,
    author,
    text: body,
    delivery: ours ? (delivery ?? "sent") : null,
    route: ours && author !== "operator" ? route : null,
    hasAttachments,
  };
}

function event(at: string, kind: string, body: string): TimelineItem {
  return { kind: "event", id: nextItemId++, at, event: kind, text: body };
}

function addContact(
  seed: Omit<Contact, "id" | "siteLanguage" | "replyModeOverride" | "heldByOperator" | "closed"> &
    Partial<Contact>,
) {
  contacts.push({
    id: contacts.length + 1,
    siteLanguage: "en",
    replyModeOverride: null,
    heldByOperator: false,
    closed: false,
    ...seed,
  });
}

function seedBusy() {
  addContact({
    phone: "+14695550134",
    createdAt: minutesAgo(60 * 26),
    fields: {
      parentName: "Mina Park",
      childName: "Ellie",
      childGrade: "3rd",
      notes: "Prefers weekday afternoons",
    },
    replyModeOverride: "auto",
    timeline: [
      event(minutesAgo(60 * 26), "lead_received", "Signed up on the website (English)."),
      text(
        minutesAgo(60 * 26 - 1),
        "auto",
        "Hi! This is Demo Studio. Thanks for signing up for a free trial lesson. When would be a good time for your child?",
      ),
      text(
        minutesAgo(60 * 25),
        "parent",
        "Hi! Ellie is in 3rd grade. Do you have anything Tuesday after school?",
      ),
      event(minutesAgo(60 * 25 - 1), "reply_mode_changed", "Replies for this thread set to Auto."),
      text(minutesAgo(60 * 24), "parent", "Around 4pm would be ideal"),
      event(minutesAgo(60 * 24 - 1), "field_changed", "AI saved Child's grade: 3rd."),
      text(
        minutesAgo(60 * 24 - 1),
        "ai",
        "Great, thanks Mina! Tuesday at 4:00 PM is open. Shall I book Ellie's free lesson then?",
      ),
      text(minutesAgo(60 * 24 - 2), "ai", "It's 45 minutes at the studio on Main Street."),
      text(minutesAgo(60 * 23), "parent", "Yes please! Is there parking?"),
      text(
        minutesAgo(60 * 23 - 1),
        "ai",
        "Booked: Tuesday 4:00 PM. There's free parking behind the building.",
      ),
      event(
        minutesAgo(60 * 23 - 1),
        "calendar_created",
        "AI added “Trial lesson: Ellie” to the calendar for Tue 4:00 PM.",
      ),
      text(minutesAgo(60 * 5), "parent", "Can my younger son come watch? He's 5", undefined, true),
      text(minutesAgo(60 * 5 - 1), "operator", "Of course, he's welcome. See you Tuesday!"),
      event(minutesAgo(60 * 5 - 1), "operator_took_over", "You took over by texting."),
      event(minutesAgo(60 * 4), "operator_handed_back", "You handed back to the AI."),
      text(minutesAgo(30), "parent", "Thank you!! One more question, what should she bring?"),
      text(
        minutesAgo(29),
        "ai",
        "Just comfortable clothes and a water bottle. We provide everything else.",
        "in_doubt",
      ),
      event(
        minutesAgo(29),
        "alerted_operator",
        "AI flagged this for you: parent asked about a sibling discount.",
      ),
    ],
  });
  addContact({
    phone: "+12145550188",
    createdAt: minutesAgo(60 * 3),
    fields: { parentName: "Daniel Kim", childName: "Noah" },
    heldByOperator: true,
    timeline: [
      event(minutesAgo(60 * 3), "lead_received", "Signed up on the website (Korean)."),
      text(
        minutesAgo(60 * 3 - 1),
        "auto",
        "안녕하세요! Demo Studio입니다. 무료 체험 레슨 신청 감사합니다.",
        undefined,
        false,
        "sms",
      ),
      text(minutesAgo(60 * 2), "parent", "네 안녕하세요. 토요일 오전도 가능한가요?"),
      text(minutesAgo(12), "operator", "네 가능합니다! 토요일 10시 어떠세요?"),
      event(minutesAgo(12), "operator_took_over", "You took over by texting."),
      text(minutesAgo(4), "parent", "좋아요 감사합니다"),
    ],
    siteLanguage: "ko",
  });
  addContact({
    phone: "+19725550142",
    createdAt: minutesAgo(50),
    fields: {},
    replyModeOverride: "off",
    timeline: [
      event(minutesAgo(50), "lead_received", "Signed up on the website (English)."),
      text(
        minutesAgo(49),
        "auto",
        "Hi! This is Demo Studio. Thanks for signing up for a free trial lesson.",
        "not_sent",
      ),
      event(minutesAgo(40), "reply_mode_changed", "Replies for this thread set to Off."),
      text(minutesAgo(8), "parent", "hello? is this the piano place"),
    ],
  });
  const quiet: [string, Record<string, string>, number, Author, string][] = [
    [
      "+14695550111",
      { parentName: "Sarah Lopez", childName: "Mateo" },
      95,
      "parent",
      "Perfect, see you then",
    ],
    [
      "+14695550122",
      { parentName: "Priya Raman" },
      60 * 7,
      "auto",
      "Hi! This is Demo Studio. Thanks for signing up for a free trial lesson.",
    ],
    [
      "+12145550199",
      { parentName: "Jonathan Alexander Whitfield-Brennan", childGrade: "Kindergarten" },
      60 * 30,
      "parent",
      "Sorry we've been traveling, can we look at dates next month instead? I'll text again when we're back home.",
    ],
    [
      "+19725550177",
      {},
      60 * 24 * 3,
      "auto",
      "Hi! This is Demo Studio. Thanks for signing up for a free trial lesson.",
    ],
    [
      "+14695550155",
      { parentName: "Grace Liu", childName: "Ava", childGrade: "5th" },
      60 * 24 * 9,
      "operator",
      "No problem at all, take care!",
    ],
  ];
  for (const [phone, fields, ago, author, body] of quiet) {
    addContact({
      phone,
      createdAt: minutesAgo(ago + 30),
      fields,
      timeline: [
        event(minutesAgo(ago + 30), "lead_received", "Signed up on the website (English)."),
        ...(author === "auto"
          ? []
          : [
              text(
                minutesAgo(ago + 29),
                "auto",
                "Hi! This is Demo Studio. Thanks for signing up for a free trial lesson.",
              ),
            ]),
        text(minutesAgo(ago), author, body),
      ],
    });
  }
  addContact({
    phone: "+14695550166",
    createdAt: minutesAgo(60 * 24 * 12),
    fields: { parentName: "Tom Becker", childName: "Lena", childGrade: "2nd" },
    closed: true,
    timeline: [
      event(minutesAgo(60 * 24 * 12), "lead_received", "Signed up on the website (English)."),
      text(
        minutesAgo(60 * 24 * 12 - 1),
        "auto",
        "Hi! This is Demo Studio. Thanks for signing up for a free trial lesson.",
      ),
      text(minutesAgo(60 * 24 * 11), "parent", "Booked, thanks!"),
      event(minutesAgo(60 * 24 * 10), "closed", "Deal closed."),
    ],
  });
}

if (scenario !== "empty") seedBusy();

function displayName(contact: Contact): string {
  return contact.fields.parentName || formatPhone(contact.phone);
}

function summary(contact: Contact): ContactSummary {
  const last = contact.timeline.at(-1);
  const lastMessage = contact.timeline.findLast((item) => item.kind === "message");
  return {
    id: contact.id,
    phone: contact.phone,
    displayName: displayName(contact),
    fields: contact.fields,
    lastActivityAt: last?.at ?? contact.createdAt,
    preview:
      lastMessage?.kind === "message"
        ? { author: lastMessage.author, text: lastMessage.text }
        : null,
    effectiveReplyMode: contact.replyModeOverride ?? appMode,
    replyModeOverride: contact.replyModeOverride,
    heldByOperator: contact.heldByOperator,
    closed: contact.closed,
  };
}

function thread(contact: Contact): Thread {
  return {
    contact: {
      ...summary(contact),
      siteLanguage: contact.siteLanguage,
      createdAt: contact.createdAt,
    },
    timeline: contact.timeline,
  };
}

const state = (): State => ({ replyMode: appMode, contactFields: CONTACT_FIELDS, health });
const notFound = () => Response.json({ error: "not_found" }, { status: 404 });
const badRequest = () => Response.json({ error: "bad_request" }, { status: 400 });
const isMode = (value: unknown): value is ReplyMode =>
  value === "auto" || value === "first_only" || value === "off";
const modeWords: Record<ReplyMode, string> = { auto: "Auto", first_only: "First only", off: "Off" };

async function readJson(request: Request): Promise<Record<string, unknown> | null> {
  try {
    const body = await request.json();
    return body && typeof body === "object" ? (body as Record<string, unknown>) : null;
  } catch {
    return null;
  }
}

function withContact(
  handler: (contact: Contact, request: Request) => Response | Promise<Response>,
) {
  return (request: Bun.BunRequest<"/api/contacts/:id">) => {
    const contact = contacts.find((entry) => entry.id === Number(request.params.id));
    return contact ? handler(contact, request) : notFound();
  };
}

const server = Bun.serve({
  hostname: "127.0.0.1",
  port: Number(process.env.UI_FIXTURE_PORT ?? 4318),
  development: process.env.NODE_ENV !== "production",
  routes: {
    "/api/state": { GET: () => Response.json(state()) },
    "/api/reply-mode": {
      PUT: async (request) => {
        const body = await readJson(request);
        if (!isMode(body?.mode)) return badRequest();
        appMode = body.mode;
        return Response.json(state());
      },
    },
    "/api/conversations": {
      GET: () =>
        Response.json({
          conversations: contacts
            .filter((contact) => !contact.closed)
            .map(summary)
            .sort((a, b) => b.lastActivityAt.localeCompare(a.lastActivityAt)),
        }),
    },
    "/api/contacts": {
      GET: () =>
        Response.json({
          contacts: contacts
            .map(summary)
            .sort((a, b) => a.displayName.localeCompare(b.displayName)),
        }),
    },
    "/api/contacts/:id": { GET: withContact((contact) => Response.json(thread(contact))) },
    "/api/contacts/:id/take-over": {
      POST: withContact((contact) => {
        if (!contact.heldByOperator)
          contact.timeline.push(event(minutesAgo(0), "operator_took_over", "You took over."));
        contact.heldByOperator = true;
        return Response.json(thread(contact));
      }),
    },
    "/api/contacts/:id/hand-back": {
      POST: withContact((contact) => {
        if (contact.heldByOperator)
          contact.timeline.push(
            event(minutesAgo(0), "operator_handed_back", "You handed back to the AI."),
          );
        contact.heldByOperator = false;
        return Response.json(thread(contact));
      }),
    },
    "/api/contacts/:id/reply-mode": {
      PUT: withContact(async (contact, request) => {
        const body = await readJson(request);
        if (!body || !(body.mode === null || isMode(body.mode))) return badRequest();
        contact.replyModeOverride = body.mode;
        contact.timeline.push(
          event(
            minutesAgo(0),
            "reply_mode_changed",
            body.mode === null
              ? "Replies for this thread follow the app setting again."
              : `Replies for this thread set to ${modeWords[body.mode]}.`,
          ),
        );
        return Response.json(thread(contact));
      }),
    },
    "/api/contacts/:id/closed": {
      PUT: withContact(async (contact, request) => {
        const body = await readJson(request);
        if (typeof body?.closed !== "boolean") return badRequest();
        if (contact.closed !== body.closed) {
          contact.timeline.push(
            event(
              minutesAgo(0),
              body.closed ? "closed" : "reopened",
              body.closed ? "Deal closed." : "Deal reopened.",
            ),
          );
        }
        contact.closed = body.closed;
        return Response.json(thread(contact));
      }),
    },
    "/api/leads": {
      POST: async (request) => {
        const body = await readJson(request);
        if (typeof body?.phone !== "string" || !/^\+\d{8,15}$/.test(body.phone))
          return badRequest();
        const known = contacts.find((contact) => contact.phone === body.phone);
        if (known) {
          known.timeline.push(
            event(minutesAgo(0), "lead_repeated", "Signed up on the website again."),
          );
          return Response.json({ contactId: known.id, created: false });
        }
        const language = typeof body.language === "string" ? body.language : "en";
        const now = minutesAgo(0);
        addContact({
          phone: body.phone,
          siteLanguage: language,
          createdAt: now,
          fields: {},
          timeline: [event(now, "lead_received", "Signed up on the website.")],
        });
        const created = contacts.at(-1)!;
        created.timeline.push(
          appMode === "off"
            ? event(now, "first_message_skipped", "First message skipped because replies are Off.")
            : text(
                now,
                "auto",
                "Hi! This is Demo Studio. Thanks for signing up for a free trial lesson.",
              ),
        );
        return Response.json({ contactId: created.id, created: true });
      },
    },
    "/api/*": notFound,
    "/*": page,
  },
});

console.log(`ui fixture (${scenario}) on ${server.url.href}`);
