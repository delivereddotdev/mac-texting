import { useState } from "react";
import { useResource, type ContactSummary, type Health, type Resource, type State } from "./api.ts";
import { Link, type Tab } from "./router.tsx";
import { movedSinceSeen } from "./seen.ts";
import { listTime } from "./time.ts";
import { AUTHOR_NAMES, REPLY_MODES, healthProblems, modeName } from "./words.ts";

export function Avatar({ name, size }: { name: string; size: number }) {
  const letters = name
    .split(/\s+/)
    .filter((word) => /^\p{L}/u.test(word))
    .slice(0, 2)
    .map((word) => word[0]!.toUpperCase())
    .join("");
  return (
    <span
      className="avatar"
      style={{ width: size, height: size, fontSize: size * 0.4 }}
      aria-hidden="true"
    >
      {letters || (
        <svg viewBox="0 0 24 24">
          <circle cx="12" cy="9" r="4" />
          <path d="M4.5 20c0-3.7 3.4-6 7.5-6s7.5 2.3 7.5 6z" />
        </svg>
      )}
    </span>
  );
}

function Tags({ contact, showClosed }: { contact: ContactSummary; showClosed: boolean }) {
  const tags: { text: string; tone: string }[] = [];
  if (contact.heldByOperator) tags.push({ text: "You're holding", tone: "operator" });
  if (contact.replyModeOverride)
    tags.push({ text: `Replies: ${modeName(contact.replyModeOverride)}`, tone: "plain" });
  if (showClosed && contact.closed) tags.push({ text: "Closed", tone: "plain" });
  if (tags.length === 0) return null;
  return (
    <span className="tags">
      {tags.map((tag) => (
        <span key={tag.text} className={`tag ${tag.tone}`}>
          {tag.text}
        </span>
      ))}
    </span>
  );
}

function ContactRow({ contact, from }: { contact: ContactSummary; from: Tab }) {
  const moved = movedSinceSeen(contact.id, contact.lastActivityAt);
  const preview = contact.preview;
  return (
    <li>
      <Link to={`/contacts/${contact.id}`} from={from} className="row">
        <span
          className={moved ? "dot" : "dot off"}
          aria-label={moved ? "New activity" : undefined}
        />
        <Avatar name={contact.displayName} size={44} />
        <span className="row-body">
          <span className="row-top">
            <span className={moved ? "row-name strong" : "row-name"}>{contact.displayName}</span>
            <span className="row-time">{listTime(contact.lastActivityAt)}</span>
            <svg className="chev" viewBox="0 0 8 14" aria-hidden="true">
              <path d="m1 1 6 6-6 6" />
            </svg>
          </span>
          <span className="row-preview">
            {preview === null ? (
              <span className="muted">No texts yet</span>
            ) : (
              <>
                {preview.author !== "parent" && (
                  <span className={`by ${preview.author}`}>{AUTHOR_NAMES[preview.author]}: </span>
                )}
                {preview.text}
              </>
            )}
          </span>
          <Tags contact={contact} showClosed={from === "contacts"} />
        </span>
      </Link>
    </li>
  );
}

function ContactList({ contacts, from }: { contacts: ContactSummary[]; from: Tab }) {
  return (
    <ul className="list">
      {contacts.map((contact) => (
        <ContactRow key={contact.id} contact={contact} from={from} />
      ))}
    </ul>
  );
}

function Offline({ visible }: { visible: boolean }) {
  if (!visible) return null;
  return <p className="offline">Can't reach the Mac Mini. Showing what loaded last.</p>;
}

function problemItem(problem: { title: string; detail: string }) {
  return (
    <li key={problem.title}>
      <strong>{problem.title}</strong>
      <span>{problem.detail}</span>
    </li>
  );
}

function NotReady({ health }: { health: Health }) {
  const [open, setOpen] = useState(false);
  const { needsWork, notBuilt } = healthProblems(health);
  if (needsWork.length + notBuilt.length === 0) return null;
  const urgent = needsWork.length > 0;
  const title = urgent
    ? needsWork.length === 1
      ? "1 thing isn't ready"
      : `${needsWork.length} things aren't ready`
    : notBuilt.length === 1
      ? "1 thing isn't built yet"
      : `${notBuilt.length} things aren't built yet`;
  return (
    <section className={urgent ? "group notready" : "group notready quiet"}>
      <button className="notready-head" onClick={() => setOpen(!open)} aria-expanded={open}>
        {urgent && (
          <span className="warn" aria-hidden="true">
            !
          </span>
        )}
        <span className="notready-title">{title}</span>
        <svg className={open ? "chev down" : "chev"} viewBox="0 0 8 14" aria-hidden="true">
          <path d="m1 1 6 6-6 6" />
        </svg>
      </button>
      {open && (
        <ul className="problems">
          {needsWork.map(problemItem)}
          {urgent && notBuilt.length > 0 && <li className="problems-label">Not built yet</li>}
          {notBuilt.map(problemItem)}
        </ul>
      )}
    </section>
  );
}

function AppReplyMode({ state }: { state: Resource<State> }) {
  const [saving, setSaving] = useState(false);
  const [failed, setFailed] = useState(false);
  const current = state.data?.replyMode;
  const choose = async (mode: string) => {
    if (mode === current || saving) return;
    setSaving(true);
    setFailed(false);
    try {
      await state.change("PUT", "/api/reply-mode", { mode });
    } catch {
      setFailed(true);
    }
    setSaving(false);
  };
  return (
    <section className="replies">
      <h2 className="caption">Replies for everyone</h2>
      <div
        className={saving ? "segmented busy" : "segmented"}
        role="radiogroup"
        aria-label="Replies for everyone"
      >
        {REPLY_MODES.map((entry) => (
          <button
            key={entry.mode}
            role="radio"
            aria-checked={entry.mode === current}
            className={entry.mode === current ? "seg on" : "seg"}
            onClick={() => choose(entry.mode)}
            disabled={current === undefined}
          >
            {entry.name}
          </button>
        ))}
      </div>
      <p className="footnote">
        {failed
          ? "Couldn't change it. The Mac Mini didn't answer."
          : (REPLY_MODES.find((entry) => entry.mode === current)?.meaning ?? " ")}
      </p>
    </section>
  );
}

function Header({ title }: { title: string }) {
  return (
    <header className="largetitle">
      <h1>{title}</h1>
    </header>
  );
}

export function HomeScreen({ state }: { state: Resource<State> }) {
  const list = useResource<{ conversations: ContactSummary[] }>("/api/conversations");
  const conversations = list.data?.conversations;
  return (
    <main className="screen tabbed">
      <Header title="Home" />
      <Offline visible={list.failing || state.failing} />
      {state.data && <NotReady health={state.data.health} />}
      <AppReplyMode state={state} />
      <h2 className="caption">Open conversations</h2>
      {conversations === undefined ? null : conversations.length === 0 ? (
        <div className="empty">
          <p className="empty-title">No open conversations</p>
          <p>When a parent signs up on the website, their thread shows up here.</p>
        </div>
      ) : (
        <ContactList contacts={conversations} from="home" />
      )}
    </main>
  );
}

export function ContactsScreen() {
  const list = useResource<{ contacts: ContactSummary[] }>("/api/contacts");
  const contacts = list.data?.contacts;
  return (
    <main className="screen tabbed">
      <Header title="Contacts" />
      <Offline visible={list.failing} />
      {contacts === undefined ? null : contacts.length === 0 ? (
        <div className="empty">
          <p className="empty-title">No contacts yet</p>
          <p>Every parent who signs up is listed here, including closed ones.</p>
        </div>
      ) : (
        <ContactList contacts={contacts} from="contacts" />
      )}
    </main>
  );
}
