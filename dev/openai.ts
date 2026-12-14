export type ModelStep =
  | { call: string; args: Record<string, unknown> }
  | { fail: number }
  | { wait: number };

export type StoredItem = {
  type: "message" | "function_call" | "function_call_output" | "reasoning";
  id: string;
  role?: "user" | "system" | "assistant";
  content?: { type: string; text: string }[];
  call_id?: string;
  name?: string;
  arguments?: string;
  output?: string;
  status?: string;
};

export type SeenRequest = {
  model: string;
  reasoning: unknown;
  instructions: string;
  input: StoredItem[];
  tools: string[];
};

export type OpenAIStandIn = {
  url: string;
  requests: SeenRequest[];
  planTurn(steps: ModelStep[]): void;
  stop(): Promise<void>;
};

const CANNED_REPLY = "Thanks for your message! This is the stand-in AI replying.";

export function startOpenAIStandIn(port = 0): OpenAIStandIn {
  const requests: SeenRequest[] = [];
  const plannedTurns: ModelStep[][] = [];
  let currentTurn: ModelStep[] = [];
  let ids = 0;
  const nextId = (prefix: string) => `${prefix}_${++ids}`;

  const respond = async (request: Request): Promise<Response> => {
    if (!request.headers.get("authorization")?.startsWith("Bearer "))
      return error(401, "missing key");
    const url = new URL(request.url);
    const path = url.pathname.replace(/^\/api\/v1/, "").replace(/^\/v1/, "");
    const parts = path.split("/").filter(Boolean);

    if (request.method === "GET" && path === "/key") {
      return Response.json({ data: { label: "stand-in" } });
    }
    if (
      request.method === "GET" &&
      (parts[0] === "model" || parts[0] === "models") &&
      parts.length >= 2
    ) {
      return Response.json({ data: { id: parts.slice(1).join("/") } });
    }
    if (request.method === "POST" && path === "/responses") {
      return respondToModelRequest((await request.json()) as Record<string, unknown>);
    }
    return error(404, `no route ${request.method} ${path}`);
  };

  const respondToModelRequest = async (body: Record<string, unknown>): Promise<Response> => {
    if (body.store === true || body.conversation != null || body.previous_response_id != null) {
      return error(400, "OpenRouter Responses API is stateless.");
    }
    const input = (
      Array.isArray(body.input) ? body.input : [{ role: "user", content: String(body.input) }]
    ).map(normalize);
    const tools = Array.isArray(body.tools)
      ? body.tools.map((t: { name?: string }) => String(t.name))
      : [];
    requests.push({
      model: String(body.model ?? ""),
      reasoning: body.reasoning ?? null,
      instructions: String(body.instructions ?? ""),
      input,
      tools,
    });

    const answered = new Set(
      input.filter((i) => i.type === "function_call_output").map((i) => i.call_id),
    );
    const dangling = input.find((i) => i.type === "function_call" && !answered.has(i.call_id));
    if (dangling !== undefined)
      return error(400, `No tool output found for function call ${dangling.call_id}.`);

    const last = input.at(-1);
    if (last?.type === "message") {
      currentTurn = plannedTurns.shift() ?? cannedTurn(latestTurnItems(input));
    }
    let step = currentTurn.shift();
    while (step !== undefined && "wait" in step) {
      await Bun.sleep(step.wait);
      step = currentTurn.shift();
    }
    if (step !== undefined && "fail" in step) return error(step.fail, "stand-in failure");

    const output: StoredItem =
      step === undefined
        ? {
            type: "message",
            id: nextId("msg"),
            role: "assistant",
            status: "completed",
            content: [{ type: "output_text", text: "DONE" }],
          }
        : {
            type: "function_call",
            id: nextId("fc"),
            call_id: nextId("call"),
            name: step.call,
            arguments: JSON.stringify(step.args),
            status: "completed",
          };
    return Response.json({
      id: nextId("resp"),
      object: "response",
      created_at: Math.floor(Date.now() / 1000),
      status: "completed",
      model: body.model,
      output: [
        output.type === "message"
          ? { ...output, content: [{ type: "output_text", text: "DONE", annotations: [] }] }
          : output,
      ],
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
      return {
        type: "function_call_output",
        id: nextId("fco"),
        call_id: String(item.call_id),
        output: String(item.output),
      };
    }
    if (item.type === "function_call") {
      return {
        type: "function_call",
        id: nextId("fc"),
        call_id: String(item.call_id),
        name: String(item.name),
        arguments: String(item.arguments),
      };
    }
    if (item.type === "reasoning") {
      return { type: "reasoning", id: String(item.id ?? nextId("rs")) };
    }
    const text =
      typeof item.content === "string"
        ? item.content
        : Array.isArray(item.content)
          ? item.content
              .map((part: unknown) =>
                part !== null &&
                typeof part === "object" &&
                "text" in part &&
                typeof part.text === "string"
                  ? part.text
                  : "",
              )
              .join("")
          : JSON.stringify(item.content);
    const role = item.role === "system" || item.role === "assistant" ? item.role : "user";
    return { type: "message", id: nextId("msg"), role, content: [{ type: "input_text", text }] };
  };

  const server = Bun.serve({ hostname: "127.0.0.1", port, fetch: respond });

  return {
    url: `http://127.0.0.1:${server.port}/api/v1`,
    requests,
    planTurn: (steps) => void plannedTurns.push([...steps]),
    stop: () => server.stop(true),
  };
}

function latestTurnItems(input: StoredItem[]): StoredItem[] {
  let start = 0;
  for (let i = input.length - 1; i >= 0; i -= 1) {
    const item = input[i]!;
    if (item.role === "system" && item.content?.[0]?.text.startsWith("SERVER NOTE (turn ")) {
      start = i;
      break;
    }
  }
  return input.slice(start);
}

function cannedTurn(input: StoredItem[]): ModelStep[] {
  return input.some((item) => item.role === "user")
    ? [{ call: "send_message", args: { text: CANNED_REPLY } }]
    : [];
}

function error(status: number, message: string): Response {
  return Response.json(
    {
      error: {
        message,
        type: status === 400 ? "invalid_request_error" : "server_error",
        code: null,
      },
    },
    { status },
  );
}

if (import.meta.main) {
  const portArg = process.argv.indexOf("--port");
  const standIn = startOpenAIStandIn(portArg > 0 ? Number(process.argv[portArg + 1]) : 8788);
  console.log(`OpenRouter stand-in on ${standIn.url}. Set OPENROUTER_BASE_URL to it.`);
}
