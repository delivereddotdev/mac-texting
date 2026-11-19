import { createServer, type IncomingMessage } from "node:http";
import type { AddressInfo } from "node:net";

/**
 * A stand-in for the OpenAI Responses API on localhost. It answers POST /v1/responses the way
 * the real API does for a structured-output request: a completed response whose one message
 * holds the JSON text. Tests, the evals runner's test and the end-to-end script point
 * OPENAI_BASE_URL at it. `node dev/openai.ts` runs it with canned replies for running the
 * service by hand.
 */

export type ResponsesBody = {
  model: string;
  instructions?: string;
  input: Array<{ role: string; content: string }>;
  text: { format: { name: string; schema: unknown } };
  reasoning?: { effort: string };
  store?: boolean;
};

/** What the model "says": a JSON value for the requested format, or an HTTP failure. */
export type StandInReply = { json: unknown } | { status: number };

export type ModelStandIn = {
  url: string;
  requests: ResponsesBody[];
  close(): Promise<void>;
};

export async function startModelStandIn(
  respond: (body: ResponsesBody) => StandInReply,
  port = 0,
): Promise<ModelStandIn> {
  const requests: ResponsesBody[] = [];
  let ids = 0;
  const server = createServer(async (req, res) => {
    const body = JSON.parse(await readBody(req)) as ResponsesBody;
    if (req.method !== "POST" || req.url !== "/v1/responses") {
      res.writeHead(404).end();
      return;
    }
    if (!req.headers.authorization?.startsWith("Bearer ")) {
      res.writeHead(401).end();
      return;
    }
    requests.push(body);
    const reply = respond(body);
    if ("status" in reply) {
      res.writeHead(reply.status, { "content-type": "application/json" });
      res.end(JSON.stringify({ error: { message: "stand-in failure", type: "server_error" } }));
      return;
    }
    ids += 1;
    res.writeHead(200, { "content-type": "application/json" });
    res.end(
      JSON.stringify({
        id: `resp_${ids}`,
        object: "response",
        created_at: Math.floor(Date.now() / 1000),
        status: "completed",
        model: body.model,
        output: [
          {
            type: "message",
            id: `msg_${ids}`,
            status: "completed",
            role: "assistant",
            content: [{ type: "output_text", text: JSON.stringify(reply.json), annotations: [] }],
          },
        ],
        usage: { input_tokens: 1, output_tokens: 1, total_tokens: 2 },
      }),
    );
  });
  await new Promise<void>((resolve) => server.listen(port, "127.0.0.1", resolve));
  const { port: bound } = server.address() as AddressInfo;
  return {
    url: `http://127.0.0.1:${bound}/v1`,
    requests,
    close: () =>
      new Promise((resolve) => {
        server.closeAllConnections();
        server.close(() => resolve());
      }),
  };
}

/** A friendly reply in English to any decision, and a pass on every statement a judge is shown. */
export function cannedReply(body: ResponsesBody): StandInReply {
  if (body.text.format.name === "verdicts") {
    const count = (body.input[0]?.content.match(/^\d+\. /gm) ?? []).length;
    return {
      json: {
        verdicts: Array.from({ length: count }, (_, i) => ({
          statement: i + 1,
          pass: true,
          reason: "canned",
        })),
      },
    };
  }
  return {
    json: {
      action: "say",
      message: "Thanks! Which day works best for a free lesson at your home?",
      language: "en",
      note_for_operator: null,
      lesson: null,
    },
  };
}

async function readBody(req: IncomingMessage): Promise<string> {
  let text = "";
  for await (const chunk of req) text += String(chunk);
  return text;
}

if (import.meta.main) {
  const port = Number(process.argv[process.argv.indexOf("--port") + 1] || 8788);
  const standIn = await startModelStandIn(cannedReply, port);
  process.stdout.write(`OpenAI stand-in on ${standIn.url}. Set OPENAI_BASE_URL to it.\n`);
}
