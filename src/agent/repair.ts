import type OpenAI from "openai";
import { deliveryOfSend } from "../conversations/index.ts";
import { turnTag } from "./input.ts";
import { recordedToolOutput, type TurnRow } from "./turns.ts";

type StoredItem = {
  type: string;
  call_id?: string;
  name?: string;
  role?: string;
  content?: unknown;
};

export async function repairConversation(
  client: OpenAI,
  conversationId: string,
  unsettled: TurnRow[],
): Promise<{ inputStored: Set<number>; filledCalls: number }> {
  const items: StoredItem[] = [];
  for await (const item of client.conversations.items.list(conversationId, { order: "asc", limit: 100 })) {
    items.push(item as StoredItem);
  }
  const answered = new Set(items.flatMap((item) => (item.type === "function_call_output" ? [item.call_id] : [])));
  const open = items.filter((item) => item.type === "function_call" && !answered.has(item.call_id));
  if (open.length > 0) {
    await client.conversations.items.create(conversationId, {
      items: open.map((call) => ({
        type: "function_call_output" as const,
        call_id: String(call.call_id),
        output: outputFromOurRecords(String(call.call_id), String(call.name)),
      })),
    });
  }
  const systemTexts = items.filter((item) => item.type === "message" && item.role === "system").map(textOf);
  const inputStored = new Set(
    unsettled.filter((turn) => systemTexts.some((text) => text.includes(turnTag(turn.id)))).map((turn) => turn.id),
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
      part !== null && typeof part === "object" && "text" in part && typeof part.text === "string" ? part.text : "",
    )
    .join(" ");
}
