import type { RpcReply } from "./wire.ts";

type ChildHandlers = {
  onNotification(notification: unknown): void;
  onExit(code: number | null): void;
};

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

  /** Plain fields, not constructor parameter properties: Node's type stripping runs this file as is. */
  constructor(bin: string, handlers: ChildHandlers) {
    this.#bin = bin;
    this.#handlers = handlers;
  }

  /** spawn(bin, ["rpc"]) with piped stdio. */
  start(): void {
    void this.#bin;
    void this.#handlers;
    throw new Error("not implemented");
  }

  /**
   * Writes one request and waits for its reply.
   * If the child exits first: { kind: "lost", written } where `written` says whether the line
   * reached stdin. That bit is what lets a send be called never-started instead of unknown.
   */
  request(method: string, params: Record<string, unknown>, timeoutMs: number): Promise<RpcReply> {
    void method;
    void params;
    void timeoutMs;
    throw new Error("not implemented");
  }

  /** Closes stdin. imsg cancels watches, drains accepted requests and exits. */
  stop(): Promise<void> {
    throw new Error("not implemented");
  }
}
