import type { AgentInputItem } from "@openai/agents";
import { deliveryOfSend, type ContactId } from "../conversations/index.ts";
import { turnTag } from "./input.ts";
import {
  appendConversationItems,
  conversationItems,
  recordedToolOutput,
  type TurnRow,
} from "./turns.ts";

type StoredItem = {
  type?: string;
  callId?: string;
  call_id?: string;
  name?: string;
  role?: string;
  content?: unknown;
};

export function repairConversation(
  contactId: ContactId,
  unsettled: TurnRow[],
): { inputStored: Set<number>; filledCalls: number } {
  const items = conversationItems(contactId) as StoredItem[];
  const answered = new Set(
    items.flatMap((item) => {
      if (item.type !== "function_call_result" && item.type !== "function_call_output") return [];
      const id = item.callId ?? item.call_id;
      return id === undefined ? [] : [id];
    }),
  );
  const open = items.filter((item) => {
    if (item.type !== "function_call") return false;
    const id = item.callId ?? item.call_id;
    return id !== undefined && !answered.has(id);
  });
  if (open.length > 0) {
    const fills: AgentInputItem[] = open.map((call) => {
      const callId = String(call.callId ?? call.call_id);
      const name = String(call.name ?? "");
      return {
        type: "function_call_result",
        name,
        callId,
        status: "completed",
        output: { type: "text", text: outputFromOurRecords(callId, name) },
      };
    });
    appendConversationItems(contactId, fills);
  }
  const systemTexts = items.filter((item) => item.role === "system").map(textOf);
  const inputStored = new Set(
    unsettled
      .filter((turn) => systemTexts.some((text) => text.includes(turnTag(turn.id))))
      .map((turn) => turn.id),
  );
  return { inputStored, filledCalls: open.length };
}

function outputFromOurRecords(callId: string, name: string): string {
  const recorded = recordedToolOutput(callId);
  if (recorded !== null) return recorded;
  if (name !== "send_message") return "Interrupted by a restart. The result is unknown.";
  const delivery = deliveryOfSend(callId);
  if (delivery === "sent") return "Sent.";
  if (delivery === "sending" || delivery === "in_doubt") {
    return "In doubt: the service restarted while this text was being sent. It may have reached the parent. Do not send it again.";
  }
  return "Not sent: the service restarted before it went out.";
}

function textOf(item: StoredItem): string {
  if (typeof item.content === "string") return item.content;
  if (!Array.isArray(item.content)) return "";
  return item.content
    .map((part: unknown) =>
      part !== null && typeof part === "object" && "text" in part && typeof part.text === "string"
        ? part.text
        : "",
    )
    .join(" ");
}
