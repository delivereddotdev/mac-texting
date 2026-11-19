import type { Knowledge } from "./knowledge.ts";
import type { ConversationView } from "./types.ts";

/** The request the model sees, before any SDK types. Pure, so unit tests can read it without a network. */
export type ModelRequest = {
  instructions: string;
  input: ReadonlyArray<{ role: "user" | "assistant"; content: string }>;
};

/**
 * instructions =
 *   prompt/system.md
 *   + "# What Demo Studio knows" + each knowledge document under its path as a heading
 *   + "# Right now" + view.now in America/Chicago, with the weekday ("Wednesday, Nov 19, 6:40 pm")
 *   + "# Language" + "The parent picked <siteLanguage> on the website. Reply in the language of
 *     the parent's latest message; before they write, use the site language."
 *
 * input = view.messages in order:
 *   parent -> user       (with "[sent N photos or files]" appended when attachments > 0)
 *   ai     -> assistant
 *   operator    -> assistant, prefixed "(Alex, the owner, wrote this himself)"
 *
 * The knowledge base is a few kilobytes, so it goes in whole. No retrieval step means an eval
 * sees exactly what the live model sees.
 */
export function buildRequest(view: ConversationView, k: Knowledge): ModelRequest {
  void view;
  void k;
  throw new Error("not implemented");
}
