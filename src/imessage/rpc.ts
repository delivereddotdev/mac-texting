import { spawn, type ChildProcessWithoutNullStreams } from "node:child_process";
import { createInterface } from "node:readline";
import { z } from "zod";
import type { RpcReply } from "./wire.ts";

type ChildHandlers = {
  onNotification(notification: unknown): void;
  onExit(): void;
};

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
  readonly #handlers: ChildHandlers;
  #child: ChildProcessWithoutNullStreams | null = null;
  #exited: Promise<void> = Promise.resolve();
  readonly #pending = new Map<number, Pending>();
  #nextId = 1;

  constructor(bin: string, handlers: ChildHandlers) {
    this.#bin = bin;
    this.#handlers = handlers;
  }

  start(): void {
    const child = spawn(this.#bin, ["rpc"], { stdio: ["pipe", "pipe", "pipe"] });
    this.#child = child;
    child.stderr.resume();
    child.stdin.on("error", () => {});
    createInterface({ input: child.stdout }).on("line", (line) => this.#onLine(line));
    let done = false;
    this.#exited = new Promise((resolve) => {
      const finish = () => {
        if (done) return;
        done = true;
        this.#child = null;
        for (const pending of this.#pending.values()) {
          pending.settle(lost(pending.written));
        }
        this.#pending.clear();
        resolve();
        this.#handlers.onExit();
      };
      child.on("exit", finish);
      child.on("error", finish);
    });
  }

  request(method: string, params: Record<string, unknown>, timeoutMs: number): Promise<RpcReply> {
    const child = this.#child;
    if (child === null || !child.stdin.writable) {
      return Promise.resolve(lost(false));
    }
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
      child.stdin.write(`${JSON.stringify({ jsonrpc: "2.0", id, method, params })}\n`, (error) => {
        if (error) pending.settle(lost(false));
        else pending.written = true;
      });
    });
  }

  async stop(graceMs = 10_000): Promise<void> {
    const child = this.#child;
    if (child === null) return;
    child.stdin.end();
    const timer = setTimeout(() => child.kill("SIGKILL"), graceMs);
    await this.#exited;
    clearTimeout(timer);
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
      this.#handlers.onNotification(message);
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
