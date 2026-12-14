import type { Subprocess } from "bun";
import { z } from "zod";

export type RpcReply =
  | { kind: "result"; result: unknown }
  | { kind: "error"; code: number; message: string; data: unknown }
  | { kind: "lost_before_write" }
  | { kind: "lost_after_write" };

type Pending = { settle(reply: RpcReply): void; written: boolean };

const Response = z.object({
  id: z.number(),
  result: z.unknown().optional(),
  error: z
    .object({
      code: z.number().catch(0),
      message: z.string().catch(""),
      data: z.unknown().optional(),
    })
    .optional(),
});

export class ImsgChild {
  readonly #bin: string;
  readonly #onNotification: (notification: unknown) => void;
  readonly #onExit: () => void;
  #process: Subprocess<"pipe", "pipe", "ignore"> | null = null;
  readonly #pending = new Map<number, Pending>();
  #nextId = 1;

  constructor(
    bin: string,
    handlers: { onNotification(notification: unknown): void; onExit(): void },
  ) {
    this.#bin = bin;
    this.#onNotification = handlers.onNotification;
    this.#onExit = handlers.onExit;
  }

  start(): boolean {
    try {
      this.#process = Bun.spawn([this.#bin, "rpc"], {
        stdin: "pipe",
        stdout: "pipe",
        stderr: "ignore",
        env: process.env,
      });
    } catch {
      return false;
    }
    const imsg = this.#process;
    void this.#readLines(imsg.stdout);
    void imsg.exited.then(() => {
      this.#process = null;
      for (const pending of this.#pending.values()) pending.settle(lost(pending.written));
      this.#pending.clear();
      this.#onExit();
    });
    return true;
  }

  request(method: string, params: Record<string, unknown>, timeoutMs: number): Promise<RpcReply> {
    const imsg = this.#process;
    if (imsg === null) return Promise.resolve(lost(false));
    const id = this.#nextId++;
    return new Promise((resolve) => {
      const timer = setTimeout(() => pending.settle(lost(pending.written)), timeoutMs);
      const pending: Pending = {
        written: false,
        settle: (reply) => {
          clearTimeout(timer);
          this.#pending.delete(id);
          resolve(reply);
        },
      };
      this.#pending.set(id, pending);
      try {
        imsg.stdin.write(`${JSON.stringify({ jsonrpc: "2.0", id, method, params })}\n`);
        imsg.stdin.flush();
        pending.written = true;
      } catch {
        pending.settle(lost(false));
      }
    });
  }

  async stop(graceMs = 2_000): Promise<void> {
    const imsg = this.#process;
    if (imsg === null) return;
    try {
      imsg.stdin.end();
    } catch {
      imsg.kill("SIGKILL");
    }
    const timer = setTimeout(() => imsg.kill("SIGKILL"), graceMs);
    await imsg.exited;
    clearTimeout(timer);
  }

  async #readLines(stdout: ReadableStream<Uint8Array>): Promise<void> {
    const decoder = new TextDecoder();
    let buffer = "";
    for await (const chunk of stdout) {
      buffer += decoder.decode(chunk, { stream: true });
      for (let end = buffer.indexOf("\n"); end >= 0; end = buffer.indexOf("\n")) {
        this.#onLine(buffer.slice(0, end));
        buffer = buffer.slice(end + 1);
      }
    }
  }

  #onLine(line: string): void {
    let message: unknown;
    try {
      message = JSON.parse(line);
    } catch {
      return;
    }
    const response = Response.safeParse(message);
    if (!response.success) {
      this.#onNotification(message);
      return;
    }
    const { id, result, error } = response.data;
    const pending = this.#pending.get(id);
    if (pending === undefined) return;
    if (error !== undefined) pending.settle({ kind: "error", ...error, data: error.data });
    else pending.settle({ kind: "result", result });
  }
}

function lost(written: boolean): RpcReply {
  return { kind: written ? "lost_after_write" : "lost_before_write" };
}
