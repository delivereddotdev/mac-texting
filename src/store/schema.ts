export const SCHEMA = `
  PRAGMA journal_mode = WAL;
  PRAGMA synchronous = FULL;
  PRAGMA busy_timeout = 5000;
  PRAGMA foreign_keys = ON;

  CREATE TABLE IF NOT EXISTS settings (
    key   TEXT PRIMARY KEY,
    value TEXT NOT NULL
  );

  CREATE TABLE IF NOT EXISTS contacts (
    id                     INTEGER PRIMARY KEY,
    phone                  TEXT NOT NULL UNIQUE,
    site_language          TEXT NOT NULL,
    created_at             TEXT NOT NULL,
    fields                 TEXT NOT NULL DEFAULT '{}',
    reply_mode_override    TEXT,
    held_by_operator            INTEGER NOT NULL DEFAULT 0,
    closed_at              TEXT,
    openai_conversation_id TEXT,
    shown_to_ai_through    INTEGER NOT NULL DEFAULT 0,
    turn_due_at            TEXT,
    turn_tries             INTEGER NOT NULL DEFAULT 0,
    first_message_due_at   TEXT,
    attribution            TEXT
  );

  CREATE TABLE IF NOT EXISTS messages (
    id              INTEGER PRIMARY KEY,
    contact_id      INTEGER NOT NULL REFERENCES contacts (id),
    author          TEXT NOT NULL,
    text            TEXT NOT NULL,
    at              TEXT NOT NULL,
    guid            TEXT UNIQUE,
    has_attachments INTEGER NOT NULL DEFAULT 0,
    send_key        TEXT UNIQUE,
    delivery        TEXT,
    failure         TEXT,
    turn_id         INTEGER
  );
  CREATE INDEX IF NOT EXISTS messages_by_contact ON messages (contact_id, id);

  CREATE TABLE IF NOT EXISTS send_attempts (
    message_id INTEGER NOT NULL REFERENCES messages (id),
    route      TEXT NOT NULL,
    at         TEXT NOT NULL,
    guid       TEXT UNIQUE,
    heard      TEXT,
    PRIMARY KEY (message_id, route)
  );

  CREATE TABLE IF NOT EXISTS events (
    id         INTEGER PRIMARY KEY,
    contact_id INTEGER NOT NULL REFERENCES contacts (id),
    at         TEXT NOT NULL,
    kind       TEXT NOT NULL,
    text       TEXT NOT NULL,
    data       TEXT
  );
  CREATE INDEX IF NOT EXISTS events_by_contact ON events (contact_id, id);

  CREATE TABLE IF NOT EXISTS calendar_events (
    event_id    TEXT PRIMARY KEY,
    contact_id  INTEGER NOT NULL REFERENCES contacts (id),
    external_id TEXT,
    start       TEXT NOT NULL,
    created_at  TEXT NOT NULL,
    deleted_at  TEXT
  );

  CREATE TABLE IF NOT EXISTS turns (
    id            INTEGER PRIMARY KEY,
    contact_id    INTEGER NOT NULL REFERENCES contacts (id),
    started_at    TEXT NOT NULL,
    ended_at      TEXT,
    outcome       TEXT NOT NULL,
    input_after   INTEGER NOT NULL,
    input_through INTEGER NOT NULL,
    error         TEXT,
    content_hash  TEXT NOT NULL,
    trace         TEXT
  );
  CREATE INDEX IF NOT EXISTS turns_by_contact ON turns (contact_id, id);

  CREATE TABLE IF NOT EXISTS tool_calls (
    call_id     TEXT PRIMARY KEY,
    turn_id     INTEGER NOT NULL REFERENCES turns (id),
    name        TEXT NOT NULL,
    arguments   TEXT NOT NULL,
    output      TEXT,
    started_at  TEXT NOT NULL,
    finished_at TEXT
  );

  CREATE TABLE IF NOT EXISTS ai_items (
    id         INTEGER PRIMARY KEY,
    contact_id INTEGER NOT NULL REFERENCES contacts (id),
    item       TEXT NOT NULL
  );
  CREATE INDEX IF NOT EXISTS ai_items_by_contact ON ai_items (contact_id, id);
`;
