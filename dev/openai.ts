export type ModelStep = { call: string; args: Record<string, unknown> } | { fail: number } | { wait: number };

export type StoredItem = {
  type: "message" | "function_call" | "function_call_output";
  id: string;
  role?: "user" | "system" | "assistant";
  content?: { type: string; text: string }[];
  call_id?: string;
  name?: string;
  arguments?: string;
  output?: string;
  status?: string;
};

export type SeenRequest = { conversation: string | null; instructions: string; input: StoredItem[]; tools: string[] };

export type OpenAIStandIn = {
  url: string;
  requests: SeenRequest[];
  conversations: Map<string, StoredItem[]>;
  planTurn(steps: ModelStep[]): void;
  stop(): Promise<void>;
};

const CANNED_REPLY = "Thanks for your message! This is the stand-in AI replying.";

export function startOpenAIStandIn(port = 0): OpenAIStandIn {
  const conversations = new Map<string, StoredItem[]>();
  const requests: SeenRequest[] = [];
  const plannedTurns: ModelStep[][] = [];
  let currentTurn: ModelStep[] = [];
  let ids = 0;
  const nextId = (prefix: string) => `${prefix}_${++ids}`;

  const respond = async (request: Request): Promise<Response> => {
    if (!request.headers.get("authorization")?.startsWith("Bearer ")) return error(401, "missing key");
    const url = new URL(request.url);
    const path = url.pathname.replace(/^\/v1/, "");
    const parts = path.split("/").filter(Boolean);

    if (request.method === "GET" && parts[0] === "models" && parts[1]) {
      return Response.json({ id: parts[1], object: "model", created: 0, owned_by: "stand-in" });
    }
    if (request.method === "POST" && path === "/conversations") {
      const id = nextId("conv_standin");
      conversations.set(id, []);
      return Response.json({ id, object: "conversation", created_at: Math.floor(Date.now() / 1000), metadata: {} });
    }
    if (parts[0] === "conversations" && parts[2] === "items") {
      const items = conversations.get(parts[1] ?? "");
      if (items === undefined) return error(404, "conversation not found");
      if (request.method === "GET") {
        const ordered = url.searchParams.get("order") === "desc" ? [...items].reverse() : items;
        return Response.json({ object: "list", data: ordered, first_id: ordered[0]?.id ?? null, last_id: ordered.at(-1)?.id ?? null, has_more: false });
      }
      const body = (await request.json()) as { items: unknown[] };
      const created = body.items.map(normalize);
      items.push(...created);
      return Response.json({ object: "list", data: created, first_id: created[0]?.id ?? null, last_id: created.at(-1)?.id ?? null, has_more: false });
    }
    if (request.method === "POST" && path === "/responses") {
      return respondToModelRequest((await request.json()) as Record<string, unknown>);
    }
    return error(404, `no route ${request.method} ${path}`);
  };

  const respondToModelRequest = async (body: Record<string, unknown>): Promise<Response> => {
    const conversationId = typeof body.conversation === "string" ? body.conversation : null;
    const history = conversationId === null ? [] : conversations.get(conversationId);
    if (history === undefined) return error(404, "conversation not found");
    const input = (Array.isArray(body.input) ? body.input : [{ role: "user", content: String(body.input) }]).map(normalize);
    const tools = Array.isArray(body.tools) ? body.tools.map((t: { name?: string }) => String(t.name)) : [];
    requests.push({ conversation: conversationId, instructions: String(body.instructions ?? ""), input, tools });

    const all = [...history, ...input];
    const answered = new Set(all.filter((i) => i.type === "function_call_output").map((i) => i.call_id));
    const dangling = all.find((i) => i.type === "function_call" && !answered.has(i.call_id));
    if (dangling !== undefined) return error(400, `No tool output found for function call ${dangling.call_id}.`);

    if (input.some((item) => item.type === "message")) {
      currentTurn = plannedTurns.shift() ?? cannedTurn(input);
    }
    let step = currentTurn.shift();
    while (step !== undefined && "wait" in step) {
      await Bun.sleep(step.wait);
      step = currentTurn.shift();
    }
    if (step !== undefined && "fail" in step) return error(step.fail, "stand-in failure");

    const output: StoredItem =
      step === undefined
        ? { type: "message", id: nextId("msg"), role: "assistant", status: "completed", content: [{ type: "output_text", text: "DONE" }] }
        : { type: "function_call", id: nextId("fc"), call_id: nextId("call"), name: step.call, arguments: JSON.stringify(step.args), status: "completed" };
    history.push(...input, output);
    return Response.json({
      id: nextId("resp"),
      object: "response",
      created_at: Math.floor(Date.now() / 1000),
      status: "completed",
      model: body.model,
      output: [output.type === "message" ? { ...output, content: [{ type: "output_text", text: "DONE", annotations: [] }] } : output],
      usage: {
        input_tokens: 10,
        input_tokens_details: { cached_tokens: 0 },
        output_tokens: 5,
        output_tokens_details: { reasoning_tokens: 0 },
        total_tokens: 15,
      },
    });
  };

  const normalize = (raw: unknown): StoredItem => {
    const item = raw as Record<string, unknown>;
    if (item.type === "function_call_output") {
      return { type: "function_call_output", id: nextId("fco"), call_id: String(item.call_id), output: String(item.output) };
    }
    if (item.type === "function_call") {
      return { type: "function_call", id: nextId("fc"), call_id: String(item.call_id), name: String(item.name), arguments: String(item.arguments) };
    }
    const text = typeof item.content === "string" ? item.content : JSON.stringify(item.content);
    const role = item.role === "system" || item.role === "assistant" ? item.role : "user";
    return { type: "message", id: nextId("msg"), role, content: [{ type: "input_text", text }] };
  };

  const server = Bun.serve({ hostname: "127.0.0.1", port, fetch: respond });

  return {
    url: `http://127.0.0.1:${server.port}/v1`,
    requests,
    conversations,
    planTurn: (steps) => void plannedTurns.push([...steps]),
    stop: () => server.stop(true),
  };
}

function cannedTurn(input: StoredItem[]): ModelStep[] {
  return input.some((item) => item.role === "user") ? [{ call: "send_message", args: { text: CANNED_REPLY } }] : [];
}

function error(status: number, message: string): Response {
  return Response.json({ error: { message, type: status === 400 ? "invalid_request_error" : "server_error", code: null } }, { status });
}

if (import.meta.main) {
  const portArg = process.argv.indexOf("--port");
  const standIn = startOpenAIStandIn(portArg > 0 ? Number(process.argv[portArg + 1]) : 8788);
  console.log(`OpenAI stand-in on ${standIn.url}. Set OPENAI_BASE_URL to it.`);
}
