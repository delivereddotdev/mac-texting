import { beforeEach, describe, it, vi } from "vite-plus/test";

/**
 * Behavior tests for the guarantees that live in conversations. They go through the public
 * verbs only, against a real SQLite file in a temp dir (TEXTING_DATA_DIR), with the clock moved by
 * vi.setSystemTime. "Restart" means opening a fresh module instance on the same file.
 * No mocks: if the ledger or the fold were rewritten, these would still describe the behavior.
 */

beforeEach(() => {
  // fresh temp TEXTING_DATA_DIR; vi.resetModules(); openConversations()
  vi.useFakeTimers();
});

describe("never texted twice", () => {
  it.todo("the same lead recorded twice gives one greeting");
  it.todo("a second lead from the same number gives no second greeting and one lead_again alert");

  it.todo("a crash after the attempt is recorded never sends again after restart");

  it.todo(
    "an unknown outcome is settled by the echo: the send becomes sent and nothing is retried",
  );
  it.todo("a not_sent outcome is retried with a new attempt, and after the last one Alex is told");
  it.todo("a replayed watch row (same GUID) changes nothing");
  it.todo("a decision for a turn the thread has moved past is recorded and sends nothing");
});

describe("Alex takes over", () => {
  it.todo("an is_from_me row that matches no send of ours hands the floor to Alex");
  it.todo("a planned reply is cancelled when Alex writes before it goes out");
  it.todo("hand_back answers the parent's unanswered message once, and only once");
  it.todo("hand_back after Alex answered waits for the parent's next message");
  it.todo(
    "pause cancels planned texts; resume re-decides from the current thread, not the old plan",
  );
  it.todo("an echo from a number other than the business number pauses everything");
});

describe("only leads", () => {
  it.todo("observeRow with no message moves only the cursor; the events table stays empty");
  it.todo("a lead's messages from before the lead was submitted are not stored");
});

describe("the parent's pace", () => {
  it.todo("two parent texts 10 s apart get one reply, 20 s after the second");
  it.todo("STOP ends the conversation and nothing more is ever planned");
});
