import { spawn, type ChildProcessWithoutNullStreams } from "node:child_process";
import { createInterface } from "node:readline";
import type { RpcReply } from "./wire.ts";

type ChildHandlers = {
  onNotification(notification: unknown): void;
  onExit(): void;
};

type Pending = { settle(reply: RpcReply): void; written: boolean };

/**
 * One `imsg rpc` child speaking JSON-RPC 2.0, one JSON object per line on stdin and stdout
 * (imsg docs/rpc.md). Private to imessage.
 *
 * Stdout lines with an id resolve the matching request. Lines without one are notifications
 * and go to onNotification untouched; this file never logs them. Stderr is drained and dropped:
 * imsg keeps it for human diagnostics, and dropping it keeps personal message details out of
 * our logs. Health comes from the structured `status` method instead.
 */
export class ImsgChild {
  readonly #bin: string;
  readonly #handlers: ChildHandlers;
  #child: ChildProcessWithoutNullStreams | null = null;
  #exited: Promise<void> = Promise.resolve();
  readonly #pending = new Map<number, Pending>();
  #nextId = 1;

  /** Plain fields, not constructor parameter properties: Node's type stripping runs this file as is. */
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
          pending.settle({ kind: "lost", written: pending.written });
        }
        this.#pending.clear();
        resolve();
        this.#handlers.onExit();
      };
      child.on("exit", finish);
      child.on("error", finish);
    });
  }

  /**
   * Writes one request and waits for its reply. If the child exits or the time runs out first:
   * { kind: "lost", written } where `written` says whether the line reached stdin. That bit is
   * what lets a send be called never-started instead of unknown.
   */
  request(method: string, params: Record<string, unknown>, timeoutMs: number): Promise<RpcReply> {
    const child = this.#child;
    if (child === null || !child.stdin.writable) {
      return Promise.resolve({ kind: "lost", written: false });
    }
    const id = this.#nextId++;
    return new Promise((resolve) => {
      const timer = setTimeout(
        () => pending.settle({ kind: "lost", written: pending.written }),
        timeoutMs,
      );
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
        if (error) pending.settle({ kind: "lost", written: false });
        else pending.written = true;
      });
    });
  }

  /** Closes stdin, so imsg drains accepted work and exits. Kills it if it has not exited after `graceMs`. */
  async stop(graceMs = 10_000): Promise<void> {
    const child = this.#child;
    if (child === null) return;
    child.stdin.end();
    const timer = setTimeout(() => child.kill("SIGKILL"), graceMs);
    await this.#exited;
    clearTimeout(timer);
  }

  #onLine(line: string): void {
    let message: {
      id?: unknown;
      result?: unknown;
      error?: { code?: unknown; message?: unknown; data?: unknown };
    };
    try {
      message = JSON.parse(line) as typeof message;
    } catch {
      return;
    }
    if (typeof message.id !== "number") {
      this.#handlers.onNotification(message);
      return;
    }
    const pending = this.#pending.get(message.id);
    if (pending === undefined) return;
    if (message.error !== undefined) {
      pending.settle({
        kind: "error",
        code: typeof message.error.code === "number" ? message.error.code : 0,
        message: typeof message.error.message === "string" ? message.error.message : "",
        data: message.error.data,
      });
    } else {
      pending.settle({ kind: "result", result: message.result });
    }
  }
}
