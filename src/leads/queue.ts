import { BunHttpClient } from "@effect/platform-bun";
import { Context, Effect, flow, Layer, Option, Schema } from "effect";
import { HttpClient, HttpClientRequest } from "effect/http";
import { existsSync, readFileSync } from "node:fs";
import { nowIso } from "../clock.ts";
import { config } from "../config.ts";
import { code, log } from "../log.ts";
import { attributionFromRecord, Lead, LeadRecordFromJson, QueueError } from "./domain.ts";

const LEADS_HASH = "leads";
const PENDING_LIST = "pending";
const PROCESSING_LIST = "processing";
const COMMANDS_LIST = "texting:commands";
const COMMANDS_PROCESSING_LIST = "texting:commands:processing";
const REQUEST_TIMEOUT = "10 seconds";

const UpstashReply = Schema.Struct({
  result: Schema.optional(Schema.Unknown),
  error: Schema.optional(Schema.String),
});

const decodeUpstashReply = Schema.decodeUnknownEffect(UpstashReply);
const decodeLeadRecord = Schema.decodeUnknownEffect(LeadRecordFromJson);
const decodeOptionalString = Schema.decodeUnknownEffect(Schema.NullOr(Schema.String));
const decodeNumber = Schema.decodeUnknownEffect(Schema.Number);

export type UpstashSettings = {
  readonly url: string;
  readonly token: string;
};

export class UpstashConfig extends Context.Service<UpstashConfig, UpstashSettings>()(
  "mac-texting/leads/UpstashConfig",
) {}

function readVarFromFile(file: string, name: string): string | null {
  if (!existsSync(file)) return null;
  const pattern = new RegExp(`^\\s*(?:export\\s+)?${name}\\s*=\\s*(.*)$`);
  for (const line of readFileSync(file, "utf8").split("\n")) {
    const match = pattern.exec(line);
    const value = match?.[1]?.trim().replace(/^(['"])(.*)\1$/, "$2");
    if (value) return value;
  }
  return null;
}

function readSecret(names: readonly string[]): string | null {
  for (const name of names) {
    const fromEnv = process.env[name]?.trim();
    if (fromEnv) return fromEnv;
  }
  const files = [config().secretsFile, config().leadsEnvFile].filter(
    (file): file is string => file !== undefined && file !== "",
  );
  for (const file of files) {
    for (const name of names) {
      const fromFile = readVarFromFile(file, name);
      if (fromFile) return fromFile;
    }
  }
  return null;
}

export function readUpstashConfig(): UpstashSettings | null {
  const rawUrl = readSecret(["UPSTASH_REDIS_REST_URL", "KV_REST_API_URL"]);
  const token = readSecret(["UPSTASH_REDIS_REST_TOKEN", "KV_REST_API_TOKEN"]);
  if (rawUrl === null || token === null) return null;
  try {
    const parsed = new URL(rawUrl);
    if (parsed.protocol !== "http:" && parsed.protocol !== "https:") return null;
  } catch {
    return null;
  }
  return { url: rawUrl.replace(/\/+$/, ""), token };
}

export class LeadQueue extends Context.Service<
  LeadQueue,
  {
    readonly hasPendingWork: Effect.Effect<boolean, QueueError>;
    readonly claimNext: Effect.Effect<Option.Option<Lead>, QueueError>;
    readonly ack: (phone: string) => Effect.Effect<void, QueueError>;
    readonly requeue: (phone: string) => Effect.Effect<void, QueueError>;
    readonly recoverStale: Effect.Effect<number, QueueError>;
    readonly claimNextCommand: Effect.Effect<Option.Option<string>, QueueError>;
    readonly ackCommand: (raw: string) => Effect.Effect<void, QueueError>;
    readonly requeueCommand: (raw: string) => Effect.Effect<void, QueueError>;
    readonly recoverStaleCommands: Effect.Effect<number, QueueError>;
    readonly ping: Effect.Effect<void, QueueError>;
  }
>()("mac-texting/leads/LeadQueue") {
  static readonly layerFromHttp = Layer.effect(
    LeadQueue,
    Effect.gen(function* () {
      const settings = yield* UpstashConfig;
      const client = (yield* HttpClient.HttpClient).pipe(
        HttpClient.mapRequest(
          flow(HttpClientRequest.bearerToken(settings.token), HttpClientRequest.acceptJson),
        ),
        HttpClient.filterStatusOk,
      );

      const command = Effect.fn("LeadQueue.command")(function* (
        args: ReadonlyArray<string>,
      ): Effect.fn.Return<unknown, QueueError> {
        const request = HttpClientRequest.post(settings.url).pipe(
          HttpClientRequest.bodyJsonUnsafe(args),
        );
        const response = yield* client.execute(request).pipe(
          Effect.timeout(REQUEST_TIMEOUT),
          Effect.mapError((cause) => new QueueError({ message: "Redis request failed", cause })),
        );
        const body = yield* response.json.pipe(
          Effect.mapError(
            (cause) => new QueueError({ message: "Redis response was not JSON", cause }),
          ),
        );
        const reply = yield* decodeUpstashReply(body).pipe(
          Effect.mapError(
            (cause) => new QueueError({ message: "Unexpected Redis response shape", cause }),
          ),
        );
        if (reply.error !== undefined) {
          return yield* new QueueError({ message: reply.error });
        }
        return reply.result ?? null;
      });

      const stringCommand = Effect.fn("LeadQueue.stringCommand")(function* (
        args: ReadonlyArray<string>,
      ): Effect.fn.Return<string | null, QueueError> {
        const raw = yield* command(args);
        return yield* decodeOptionalString(raw).pipe(
          Effect.mapError(
            (cause) => new QueueError({ message: "Redis reply was not a string", cause }),
          ),
        );
      });

      const numberCommand = Effect.fn("LeadQueue.numberCommand")(function* (
        args: ReadonlyArray<string>,
      ): Effect.fn.Return<number, QueueError> {
        const raw = yield* command(args);
        return yield* decodeNumber(raw).pipe(
          Effect.mapError(
            (cause) => new QueueError({ message: "Redis reply was not a number", cause }),
          ),
        );
      });

      const hasPendingWork = Effect.gen(function* () {
        const count = yield* numberCommand(["EXISTS", PENDING_LIST, COMMANDS_LIST]);
        return count > 0;
      });

      const removeFromProcessing = Effect.fn("LeadQueue.removeFromProcessing")(function* (
        phone: string,
      ) {
        yield* command(["LREM", PROCESSING_LIST, "0", phone]);
      });

      const claimNext: Effect.Effect<Option.Option<Lead>, QueueError> = Effect.gen(function* () {
        while (true) {
          const phone = yield* stringCommand([
            "LMOVE",
            PENDING_LIST,
            PROCESSING_LIST,
            "LEFT",
            "RIGHT",
          ]);
          if (phone === null) return Option.none();
          const rawRecord = yield* stringCommand(["HGET", LEADS_HASH, phone]);
          if (rawRecord === null) {
            log("website_lead_invalid", { code: code("missing_record") });
            yield* removeFromProcessing(phone);
            continue;
          }
          const decoded = yield* decodeLeadRecord(rawRecord).pipe(
            Effect.map(Option.some),
            Effect.catch(() => Effect.succeed(Option.none())),
          );
          if (Option.isNone(decoded)) {
            log("website_lead_invalid", { code: code("invalid_record") });
            yield* removeFromProcessing(phone);
            continue;
          }
          const attribution = attributionFromRecord(decoded.value);
          const name = decoded.value.name?.trim();
          return Option.some(
            new Lead({
              phone,
              language: decoded.value.language,
              requestedAt: decoded.value.requestedAt,
              ...(name ? { name } : {}),
              ...(attribution === undefined ? {} : { attribution }),
            }),
          );
        }
      });

      const ack = Effect.fn("LeadQueue.ack")(function* (phone: string) {
        const rawRecord = yield* stringCommand(["HGET", LEADS_HASH, phone]);
        if (rawRecord !== null) {
          const decoded = yield* decodeLeadRecord(rawRecord).pipe(
            Effect.map(Option.some),
            Effect.catch(() => Effect.succeed(Option.none())),
          );
          if (Option.isSome(decoded)) {
            const updated = yield* Effect.try({
              try: () => {
                const parsed: unknown = JSON.parse(rawRecord);
                const base =
                  typeof parsed === "object" && parsed !== null && !Array.isArray(parsed)
                    ? (parsed as Record<string, unknown>)
                    : decoded.value;
                return JSON.stringify({ ...base, handedOffAt: nowIso() });
              },
              catch: (cause) => new QueueError({ message: "Could not encode lead record", cause }),
            });
            yield* command(["HSET", LEADS_HASH, phone, updated]);
          }
        }
        yield* removeFromProcessing(phone);
      });

      const requeue = Effect.fn("LeadQueue.requeue")(function* (phone: string) {
        yield* command(["RPUSH", PENDING_LIST, phone]);
        yield* command(["LREM", PROCESSING_LIST, "1", phone]);
      });

      const recoverStale = Effect.gen(function* () {
        let moved = 0;
        while (true) {
          const phone = yield* stringCommand([
            "LMOVE",
            PROCESSING_LIST,
            PENDING_LIST,
            "RIGHT",
            "LEFT",
          ]);
          if (phone === null) return moved;
          moved += 1;
        }
      });

      const claimNextCommand: Effect.Effect<Option.Option<string>, QueueError> = Effect.gen(
        function* () {
          const raw = yield* stringCommand([
            "LMOVE",
            COMMANDS_LIST,
            COMMANDS_PROCESSING_LIST,
            "LEFT",
            "RIGHT",
          ]);
          return raw === null ? Option.none() : Option.some(raw);
        },
      );

      const ackCommand = Effect.fn("LeadQueue.ackCommand")(function* (raw: string) {
        yield* command(["LREM", COMMANDS_PROCESSING_LIST, "1", raw]);
      });

      const requeueCommand = Effect.fn("LeadQueue.requeueCommand")(function* (raw: string) {
        yield* command(["LPUSH", COMMANDS_LIST, raw]);
        yield* command(["LREM", COMMANDS_PROCESSING_LIST, "1", raw]);
      });

      const recoverStaleCommands = Effect.gen(function* () {
        let moved = 0;
        while (true) {
          const raw = yield* stringCommand([
            "LMOVE",
            COMMANDS_PROCESSING_LIST,
            COMMANDS_LIST,
            "RIGHT",
            "LEFT",
          ]);
          if (raw === null) return moved;
          moved += 1;
        }
      });

      const ping = Effect.gen(function* () {
        const reply = yield* stringCommand(["PING"]);
        if (reply !== "PONG") {
          return yield* new QueueError({ message: `Unexpected PING reply: ${String(reply)}` });
        }
      });

      return LeadQueue.of({
        hasPendingWork,
        claimNext,
        ack,
        requeue,
        recoverStale,
        claimNextCommand,
        ackCommand,
        requeueCommand,
        recoverStaleCommands,
        ping,
      });
    }),
  );

  static readonly layer = LeadQueue.layerFromHttp.pipe(Layer.provide(BunHttpClient.layer));
}
