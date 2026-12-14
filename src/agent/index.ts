import {
  Agent,
  MaxTurnsExceededError,
  OpenAIResponsesModel,
  run,
  type AgentInputItem,
  type Model,
  type ModelRequest,
  type ModelResponse,
  type ModelSettings as SdkModelSettings,
} from "@openai/agents";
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
  turnTexted,
  type ContactId,
} from "../conversations/index.ts";
import { code, log } from "../log.ts";
import { turnInput, turnInstructions } from "./input.ts";
import { connectOpenRouter, openrouter, openrouterCredentials } from "./openrouter.ts";
import { repairConversation } from "./repair.ts";
import { turnTools } from "./tools.ts";
import {
  appendConversationItems,
  beginTurn,
  conversationItems,
  endTurn,
  latestTurnVerdict,
  markRepaired,
  noteTurnContent,
  noteTurnInput,
  previousTurnStartedAt,
  unsettledTurns,
} from "./turns.ts";

export type AiHealth = "ok" | "no_key" | "failing" | "untested";

type ReasoningEffort = NonNullable<SdkModelSettings["reasoning"]>["effort"];

const MAX_MODEL_REQUESTS_PER_TURN = 10;
const RETRY_AFTER_SECONDS = [30, 120];
const MAX_TRIES = RETRY_AFTER_SECONDS.length + 1;
const CHECK_TIMEOUT_MS = 10_000;

class TurnFailure extends Error {
  readonly code: string;
  constructor(failureCode: string) {
    super(failureCode);
    this.code = failureCode;
  }
}

export function startAgent(): void {
  connectOpenRouter();
}

export function aiHealth(): AiHealth {
  if (openrouter() === null) return "no_key";
  const verdict = latestTurnVerdict();
  if (verdict === null) return "untested";
  return verdict === "done" ? "ok" : "failing";
}

export async function checkOpenRouter(): Promise<{
  health: AiHealth;
  model: string;
  detail: string | null;
}> {
  connectOpenRouter();
  const creds = openrouterCredentials();
  const { model } = modelSettings();
  if (creds === null) return { health: "no_key", model, detail: null };
  try {
    const headers = { authorization: `Bearer ${creds.apiKey}` };
    const auth = await fetch(`${creds.baseUrl}/key`, {
      headers,
      signal: AbortSignal.timeout(CHECK_TIMEOUT_MS),
    });
    if (!auth.ok) return { health: "failing", model, detail: `key_${auth.status}` };
    const modelReply = await fetch(`${creds.baseUrl}/model/${model}`, {
      headers,
      signal: AbortSignal.timeout(CHECK_TIMEOUT_MS),
    });
    if (!modelReply.ok) return { health: "failing", model, detail: `model_${modelReply.status}` };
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

function recordingModel(contactId: ContactId, base: Model, initialInput: AgentInputItem[]): Model {
  let inputPersisted = false;
  return {
    supportsPromptModelSelection: base.supportsPromptModelSelection,
    async getResponse(request: ModelRequest): Promise<ModelResponse> {
      const response = await base.getResponse(request);
      if (!inputPersisted) {
        appendConversationItems(contactId, [...initialInput, ...response.output]);
        inputPersisted = true;
      } else {
        appendConversationItems(contactId, [...response.output]);
      }
      return response;
    },
    getStreamedResponse(request: ModelRequest) {
      return base.getStreamedResponse(request);
    },
    getRetryAdvice: base.getRetryAdvice?.bind(base),
  };
}

async function takeTurn(contactId: ContactId): Promise<void> {
  const view = aiView(contactId);
  if (view === null || (!view.dueNow && !view.followUpDueNow)) return;
  if (!view.mayAct) {
    dropDueTurn(contactId, view.dueAt, view.followUpDueAt);
    return;
  }
  const turnId = beginTurn(contactId, view.shownThrough);
  let isFollowUp = false;
  try {
    const client = openrouter();
    if (client === null) throw new TurnFailure("no_key");
    const { instructions, settings, contentHash } = turnInstructions();
    noteTurnContent(turnId, contentHash);

    const unsettled = unsettledTurns(contactId, turnId);
    let alreadyTexted = false;
    let interrupted = false;
    if (unsettled.length > 0) {
      const repair = repairConversation(contactId, unsettled);
      for (const turn of unsettled) {
        if (repair.inputStored.has(turn.id)) {
          markShownToAi(contactId, turn.input_through);
          alreadyTexted ||= turnTexted(turn.id);
          interrupted = true;
        }
      }
      log("turn_repaired", { contact: contactId, turn: turnId, filledCalls: repair.filledCalls });
    }

    const shownThrough = aiView(contactId)?.shownThrough ?? view.shownThrough;
    const messages = messagesNotShownToAi(contactId, shownThrough);
    const handedBack = handedBackSince(contactId, previousTurnStartedAt(contactId, turnId));
    const parentTexted = messages.some((message) => message.author === "parent");
    isFollowUp = !parentTexted && !handedBack && !interrupted && view.followUpDueNow;
    if (!parentTexted && !handedBack && !(interrupted && !alreadyTexted) && !isFollowUp) {
      endTurn(turnId, "skipped", alreadyTexted ? "already_texted" : "nothing_new", null);
      markRepaired(unsettled);
      dropDueTurn(contactId, view.dueAt, view.followUpDueAt);
      return;
    }

    const through = Math.max(shownThrough, ...messages.map((message) => message.id));
    noteTurnInput(turnId, shownThrough, through);
    const input = turnInput({
      turnId,
      messages,
      fields: view.fields,
      previousMessageAt: latestMessageShownToAiAt(contactId, shownThrough),
      handedBack,
      interrupted,
      followUpReason: isFollowUp ? view.followUpReason : null,
    });
    const history = conversationItems(contactId);
    const model = recordingModel(
      contactId,
      new OpenAIResponsesModel(client, settings.model),
      input,
    );
    const agent = new Agent({
      name: "mac-texting",
      instructions,
      model,
      modelSettings: {
        reasoning: { effort: settings.reasoningEffort as ReasoningEffort },
        parallelToolCalls: false,
        store: false,
      },
      tools: turnTools({ contactId, turnId, isFollowUp: !parentTexted && view.followUpDueNow }),
    });
    const result = await run(agent, [...history, ...input], {
      maxTurns: MAX_MODEL_REQUESTS_PER_TURN,
    });
    markShownToAi(contactId, through);
    endTurn(turnId, "done", null, {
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
      items: result.newItems.map((item) => ({ type: item.type, ...item.rawItem })),
    });
    markRepaired(unsettled);
    dropDueTurn(contactId, view.dueAt, view.followUpDueAt);
    log("turn_done", { contact: contactId, turn: turnId, requests: result.state.usage.requests });
  } catch (error) {
    const failure = failureCode(error);
    endTurn(turnId, "failed", failure, null);
    const tries = view.tries + 1;
    log("turn_failed", { contact: contactId, turn: turnId, try: tries, code: code(failure) });
    const retryAfter = RETRY_AFTER_SECONDS[tries - 1];
    if (tries >= MAX_TRIES || retryAfter === undefined)
      giveUpTurn(contactId, view.dueAt, tries, view.followUpDueAt);
    else retryTurnAt(contactId, isoAfterSeconds(retryAfter), isFollowUp);
  }
}

function failureCode(error: unknown): string {
  if (error instanceof TurnFailure) return error.code;
  if (error instanceof APIError) return `openrouter_${error.status ?? "connection"}`;
  if (error instanceof MaxTurnsExceededError) return "max_requests";
  return error instanceof Error ? error.name : "unknown";
}
