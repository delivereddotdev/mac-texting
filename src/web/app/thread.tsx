import { useEffect, useLayoutEffect, useRef, useState, type ReactNode } from "react";
import { useResource, type ReplyMode, type State, type Thread, type TimelineItem } from "./api.ts";
import { Avatar } from "./lists.tsx";
import { back, type Tab } from "./router.tsx";
import { markSeen } from "./seen.ts";
import { clockTime, dayLabel, sameDay } from "./time.ts";
import {
  AUTHOR_NAMES,
  DELIVERY_WORDS,
  GREEN_ROUTE_WORDS,
  REPLY_MODES,
  modeName,
  readablePhone,
} from "./words.ts";

type Message = Extract<TimelineItem, { kind: "message" }>;
type Block =
  | { kind: "day"; key: string; at: string }
  | { kind: "event"; key: string; item: Extract<TimelineItem, { kind: "event" }> }
  | { kind: "group"; key: string; messages: Message[] };

function toBlocks(timeline: TimelineItem[]): Block[] {
  const blocks: Block[] = [];
  let previousAt: string | null = null;
  for (const item of timeline) {
    if (previousAt === null || !sameDay(previousAt, item.at)) {
      blocks.push({ kind: "day", key: `day-${item.kind}-${item.id}`, at: item.at });
    }
    previousAt = item.at;
    const last = blocks.at(-1);
    if (item.kind === "event") blocks.push({ kind: "event", key: `e${item.id}`, item });
    else if (last?.kind === "group" && last.messages[0]!.author === item.author)
      last.messages.push(item);
    else blocks.push({ kind: "group", key: `m${item.id}`, messages: [item] });
  }
  return blocks;
}

function Attachment() {
  return (
    <span className="attachment">
      <svg viewBox="0 0 24 24" aria-hidden="true">
        <path d="M16.5 6.5 8 15a2.1 2.1 0 0 0 3 3l8.5-8.5a4.2 4.2 0 0 0-6-6L5 12a6.4 6.4 0 0 0 9 9l6.5-6.5" />
      </svg>
      Attachment
    </span>
  );
}

function DeliveryLine({ message }: { message: Message }) {
  const trouble =
    message.delivery === null || message.delivery === "sent"
      ? null
      : DELIVERY_WORDS[message.delivery];
  const green = message.route === "sms";
  if (trouble === null && !green) return null;
  return (
    <div className={`delivery ${message.delivery}`}>
      {green && <span className="green-route">{GREEN_ROUTE_WORDS}</span>}
      {green && trouble !== null && " · "}
      {trouble}
    </div>
  );
}

function Group({ messages }: { messages: Message[] }) {
  const author = messages[0]!.author;
  const last = messages.at(-1)!;
  return (
    <div className={`group-msgs ${author}`}>
      {author !== "parent" && <div className={`who ${author}`}>{AUTHOR_NAMES[author]}</div>}
      {messages.map((message) => (
        <div key={message.id} className="bubble-wrap">
          <div className={`bubble ${author}`}>
            {message.hasAttachments && <Attachment />}
            {message.text}
          </div>
          <DeliveryLine message={message} />
        </div>
      ))}
      <div className="stamp">{clockTime(last.at)}</div>
    </div>
  );
}

function Timeline({ timeline }: { timeline: TimelineItem[] }) {
  if (timeline.length === 0) return <p className="empty">Nothing in this thread yet.</p>;
  return (
    <div className="timeline">
      {toBlocks(timeline).map((block) => {
        if (block.kind === "day")
          return (
            <div key={block.key} className="day">
              {dayLabel(block.at)}
            </div>
          );
        if (block.kind === "event") {
          return (
            <p key={block.key} className="event">
              {block.item.text}
              <span className="event-time"> · {clockTime(block.item.at)}</span>
            </p>
          );
        }
        return <Group key={block.key} messages={block.messages} />;
      })}
    </div>
  );
}

type Change = (method: "PUT" | "POST", path: string, body?: unknown) => Promise<void>;

function useAction(change: Change) {
  const [busy, setBusy] = useState(false);
  const [failed, setFailed] = useState(false);
  const run = async (method: "PUT" | "POST", path: string, body?: unknown) => {
    if (busy) return;
    setBusy(true);
    setFailed(false);
    try {
      await change(method, path, body);
    } catch {
      setFailed(true);
    }
    setBusy(false);
  };
  return { busy, failed, run };
}

function ControlBar({ thread, change }: { thread: Thread; change: Change }) {
  const { busy, failed, run } = useAction(change);
  const contact = thread.contact;
  const status = contact.heldByOperator
    ? "You're holding this thread. The AI won't text."
    : `Replies: ${modeName(contact.effectiveReplyMode)}${contact.replyModeOverride ? " (this thread)" : ""}`;
  return (
    <footer className="controlbar">
      <span className="controlbar-text">
        {failed ? "Couldn't reach the Mac Mini. Try again." : status}
      </span>
      <button
        className={contact.heldByOperator ? "pill filled" : "pill"}
        disabled={busy}
        onClick={() =>
          run(
            "POST",
            `/api/contacts/${contact.id}/${contact.heldByOperator ? "hand-back" : "take-over"}`,
          )
        }
      >
        {contact.heldByOperator ? "Hand back" : "Take over"}
      </button>
    </footer>
  );
}

function Section({ title, children, note }: { title: string; children: ReactNode; note?: string }) {
  return (
    <section className="sheet-section">
      <h3 className="caption">{title}</h3>
      <div className="group">{children}</div>
      {note && <p className="footnote">{note}</p>}
    </section>
  );
}

function InfoSheet(props: {
  thread: Thread;
  state: State | undefined;
  change: Change;
  close: () => void;
}) {
  const { thread, state, change, close } = props;
  const { busy, failed, run } = useAction(change);
  const contact = thread.contact;
  const fields = state?.contactFields ?? [];
  const choices: { value: ReplyMode | null; name: string }[] = [
    {
      value: null,
      name: state ? `Same as everyone (${modeName(state.replyMode)})` : "Same as everyone",
    },
    ...REPLY_MODES.map((entry) => ({ value: entry.mode, name: entry.name })),
  ];

  return (
    <div className="sheet-backdrop" onClick={close}>
      <div
        className="sheet"
        role="dialog"
        aria-label="Contact details"
        onClick={(event) => event.stopPropagation()}
      >
        <div className="sheet-head">
          <span />
          <strong>Details</strong>
          <button className="textbutton bold" onClick={close}>
            Done
          </button>
        </div>
        <div className="sheet-body">
          <div className="sheet-who">
            <Avatar name={contact.displayName} size={64} />
            <p className="sheet-name">{contact.displayName}</p>
            <p className="muted">{readablePhone(contact.phone)}</p>
          </div>

          <Section title="What we know" note="The AI fills these in as the conversation goes.">
            {fields.map((field) => (
              <div key={field.key} className="kv">
                <span className="kv-label">{field.label}</span>
                <span className={contact.fields[field.key] ? "kv-value" : "kv-value muted"}>
                  {contact.fields[field.key] || "Not known yet"}
                </span>
              </div>
            ))}
          </Section>

          <Section
            title="Replies in this thread"
            note={failed ? "Couldn't reach the Mac Mini. Try again." : undefined}
          >
            {choices.map((choice) => {
              const on = contact.replyModeOverride === choice.value;
              return (
                <button
                  key={choice.name}
                  className="choice"
                  role="radio"
                  aria-checked={on}
                  disabled={busy}
                  onClick={() =>
                    !on &&
                    run("PUT", `/api/contacts/${contact.id}/reply-mode`, { mode: choice.value })
                  }
                >
                  <span>{choice.name}</span>
                  {on && (
                    <svg className="check" viewBox="0 0 16 13" aria-hidden="true">
                      <path d="m1.5 7 4.5 4.5 8.5-10" />
                    </svg>
                  )}
                </button>
              );
            })}
          </Section>

          <Section
            title="Deal"
            note={
              contact.closed
                ? "Closed threads only show under Contacts."
                : "Open threads show on Home."
            }
          >
            <button
              className={contact.closed ? "choice action" : "choice action danger"}
              disabled={busy}
              onClick={() =>
                run("PUT", `/api/contacts/${contact.id}/closed`, { closed: !contact.closed })
              }
            >
              {contact.closed ? "Reopen" : "Mark as closed"}
            </button>
          </Section>

          <Section title="About">
            <div className="kv">
              <span className="kv-label">Signed up</span>
              <span className="kv-value">
                {dayLabel(contact.createdAt)}, {clockTime(contact.createdAt)}
              </span>
            </div>
            <div className="kv">
              <span className="kv-label">Website language</span>
              <span className="kv-value">{contact.siteLanguage}</span>
            </div>
          </Section>
        </div>
      </div>
    </div>
  );
}

function useStickToBottom(count: number) {
  const seenCount = useRef(0);
  useLayoutEffect(() => {
    if (count === 0) return;
    const nearBottom = window.innerHeight + window.scrollY >= document.body.scrollHeight - 160;
    if (seenCount.current === 0 || (count > seenCount.current && nearBottom)) {
      window.scrollTo(0, document.body.scrollHeight);
    }
    seenCount.current = count;
  }, [count]);
}

export function ThreadScreen({
  id,
  from,
  state,
}: {
  id: number;
  from: Tab;
  state: State | undefined;
}) {
  const thread = useResource<Thread>(`/api/contacts/${id}`);
  const [info, setInfo] = useState(false);
  const data = thread.data;
  useStickToBottom(data?.timeline.length ?? 0);

  useEffect(() => {
    if (data) markSeen(data.contact.id, data.contact.lastActivityAt);
  }, [data]);

  const contact = data?.contact;
  const subtitle = !contact
    ? ""
    : [
        contact.closed ? "Closed" : null,
        contact.heldByOperator
          ? "You're holding"
          : `Replies: ${modeName(contact.effectiveReplyMode)}`,
      ]
        .filter(Boolean)
        .join(" · ");

  return (
    <main className="screen threaded">
      <header className="navbar">
        <button className="textbutton back" onClick={() => back(from)}>
          <svg viewBox="0 0 12 20" aria-hidden="true">
            <path d="M10 2 2 10l8 8" />
          </svg>
          {from === "home" ? "Home" : "Contacts"}
        </button>
        <div className="navtitle">
          <strong>{contact?.displayName ?? ""}</strong>
          <span>{subtitle}</span>
        </div>
        <button className="textbutton" onClick={() => setInfo(true)} disabled={!data}>
          Details
        </button>
      </header>
      {thread.failing && (
        <p className="offline">Can't reach the Mac Mini. Showing what loaded last.</p>
      )}
      {thread.missing && !data && <p className="empty">This contact doesn't exist.</p>}
      {data && <Timeline timeline={data.timeline} />}
      {data && <ControlBar thread={data} change={thread.change} />}
      {data && info && (
        <InfoSheet
          thread={data}
          state={state}
          change={thread.change}
          close={() => setInfo(false)}
        />
      )}
    </main>
  );
}
