import { Agent, MaxTurnsExceededError, OpenAIResponsesModel, run, type RunResult } from "@openai/agents";
import { APIError } from "openai";
import { isoAfterSeconds } from "../clock.ts";
import { modelSettings } from "../content/index.ts";
import {
  aiView,
  dropDueTurn,
  dueTurns,
  giveUpTurn,
  handedBackSince,
  latestMessageShownToAiAt,
  markShownToAi,
  messagesNotShownToAi,
  retryTurnAt,
  saveConversationId,
  turnTexted,
  type ContactId,
} from "../conversations/index.ts";
import { code, log } from "../log.ts";
import { turnInput, turnInstructions } from "./input.ts";
import { connectOpenAI, openai } from "./openai.ts";
import { repairConversation } from "./repair.ts";
import { turnTools } from "./tools.ts";
import {
  beginTurn,
  endTurn,
  latestTurnVerdict,
  markRepaired,
  noteTurnContent,
  noteTurnInput,
  previousTurnStartedAt,
  unsettledTurns,
} from "./turns.ts";

export type AiHealth = "ok" | "no_key" | "failing" | "untested";

const MAX_MODEL_REQUESTS_PER_TURN = 10;
const RETRY_AFTER_SECONDS = [30, 120];
const MAX_TRIES = RETRY_AFTER_SECONDS.length + 1;

class TurnFailure extends Error {
  readonly code: string;
  constructor(failureCode: string) {
    super(failureCode);
    this.code = failureCode;
  }
}

export function startAgent(): void {
  connectOpenAI();
}

export function aiHealth(): AiHealth {
  if (openai() === null) return "no_key";
  const verdict = latestTurnVerdict();
  if (verdict === null) return "untested";
  return verdict === "done" ? "ok" : "failing";
}

export async function checkOpenAI(): Promise<{ health: AiHealth; model: string; detail: string | null }> {
  connectOpenAI();
  const client = openai();
  const { model } = modelSettings();
  if (client === null) return { health: "no_key", model, detail: null };
  try {
    await client.models.retrieve(model);
    return { health: "ok", model, detail: null };
  } catch (error) {
    return { health: "failing", model, detail: failureCode(error) };
  }
}

let working: Promise<void> | null = null;

export function takeDueTurns(): Promise<void> {
  working ??= takeEachDueTurn().finally(() => {
    working = null;
  });
  return working;
}

async function takeEachDueTurn(): Promise<void> {
  try {
    for (const contactId of dueTurns()) {
      try {
        await takeTurn(contactId);
      } catch (error) {
        log("turn_crashed", { contact: contactId, code: code(failureCode(error)) });
      }
    }
  } catch (error) {
    log("due_turns_unreadable", { code: code(failureCode(error)) });
  }
}

export function turnInFlight(): Promise<void> {
  return working ?? Promise.resolve();
}

async function takeTurn(contactId: ContactId): Promise<void> {
  const view = aiView(contactId);
  if (view === null) return;
  if (!view.mayAct) {
    dropDueTurn(contactId, view.dueAt);
    return;
  }
  const turnId = beginTurn(contactId, view.shownThrough);
  try {
    const client = openai();
    if (client === null) throw new TurnFailure("no_key");
    const { instructions, settings, contentHash } = turnInstructions();
    noteTurnContent(turnId, contentHash);
    const conversationId = view.conversationId ?? (await startConversation(contactId));

    const unsettled = unsettledTurns(contactId, turnId);
    let alreadyTexted = false;
    let interrupted = false;
    if (unsettled.length > 0) {
      const repair = await repairConversation(client, conversationId, unsettled);
      for (const turn of unsettled) {
        if (repair.inputStored.has(turn.id)) {
          markShownToAi(contactId, turn.input_through);
          alreadyTexted ||= turnTexted(turn.id);
          interrupted = true;
        }
        markRepaired(turn.id);
      }
      log("turn_repaired", { contact: contactId, turn: turnId, filledCalls: repair.filledCalls });
    }

    const shownThrough = aiView(contactId)?.shownThrough ?? view.shownThrough;
    const messages = messagesNotShownToAi(contactId, shownThrough);
    const handedBack = handedBackSince(contactId, previousTurnStartedAt(contactId, turnId));
    const parentTexted = messages.some((message) => message.author === "parent");
    if (!parentTexted && !handedBack && !(interrupted && !alreadyTexted)) {
      endTurn(turnId, "skipped", alreadyTexted ? "already_texted" : "nothing_new", null);
      dropDueTurn(contactId, view.dueAt);
      return;
    }

    const through = Math.max(shownThrough, ...messages.map((message) => message.id));
    noteTurnInput(turnId, shownThrough, through);
    const agent = new Agent({
      name: "mac-texting",
      instructions,
      model: new OpenAIResponsesModel(client, settings.model),
      modelSettings: {
        reasoning: { effort: settings.reasoningEffort as "medium" },
        parallelToolCalls: false,
      },
      tools: turnTools({ contactId, turnId }),
    });
    const input = turnInput({
      turnId,
      messages,
      fields: view.fields,
      previousMessageAt: latestMessageShownToAiAt(contactId, shownThrough),
      handedBack,
      interrupted,
    });
    const result = await run(agent, input, { conversationId, maxTurns: MAX_MODEL_REQUESTS_PER_TURN });
    markShownToAi(contactId, through);
    endTurn(turnId, "done", null, traceOf(result));
    dropDueTurn(contactId, view.dueAt);
    log("turn_done", { contact: contactId, turn: turnId, requests: result.state.usage.requests });
  } catch (error) {
    const failure = failureCode(error);
    endTurn(turnId, "failed", failure, null);
    const tries = view.tries + 1;
    log("turn_failed", { contact: contactId, turn: turnId, try: tries, code: code(failure) });
    const retryAfter = RETRY_AFTER_SECONDS[tries - 1];
    if (tries >= MAX_TRIES || retryAfter === undefined) giveUpTurn(contactId, view.dueAt, tries);
    else retryTurnAt(contactId, isoAfterSeconds(retryAfter));
  }
}

async function startConversation(contactId: ContactId): Promise<string> {
  const client = openai();
  if (client === null) throw new TurnFailure("no_key");
  const conversation = await client.conversations.create({ metadata: { contact: String(contactId) } });
  saveConversationId(contactId, conversation.id);
  return conversation.id;
}

function failureCode(error: unknown): string {
  if (error instanceof TurnFailure) return error.code;
  if (error instanceof APIError) return `openai_${error.status ?? "connection"}`;
  if (error instanceof MaxTurnsExceededError) return "max_requests";
  return error instanceof Error ? error.name : "unknown";
}

function traceOf(result: RunResult<unknown, Agent>) {
  return {
    finalOutput: result.finalOutput ?? null,
    lastResponseId: result.lastResponseId ?? null,
    responses: result.rawResponses.map((response) => ({
      id: response.responseId ?? null,
      inputTokens: response.usage.inputTokens,
      outputTokens: response.usage.outputTokens,
    })),
    usage: {
      requests: result.state.usage.requests,
      inputTokens: result.state.usage.inputTokens,
      outputTokens: result.state.usage.outputTokens,
    },
    items: result.newItems.map((item) => {
      const raw = item.rawItem as { name?: unknown; arguments?: unknown; callId?: unknown; output?: unknown };
      return { type: item.type, name: raw.name ?? null, callId: raw.callId ?? null, arguments: raw.arguments ?? null, output: raw.output ?? null };
    }),
  };
}
