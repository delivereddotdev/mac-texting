import { describe, expect, test } from "bun:test";
import { Effect, Fiber, Layer, Option, Ref } from "effect";
import { TestClock } from "effect/testing";
import {
  drainQueue,
  HandoffError,
  Lead,
  LeadQueue,
  runPollCycle,
  TextingBot,
  UpstashConfig,
} from "./index.ts";

function makeMemoryQueue(initial: Lead[]) {
  const pending = [...initial];
  const processing: Lead[] = [];
  const acked: string[] = [];
  const requeued: string[] = [];
  const commands: string[] = [];
  const commandsProcessing: string[] = [];

  const layer = Layer.succeed(LeadQueue)(
    LeadQueue.of({
      hasPendingWork: Effect.sync(() => pending.length > 0 || commands.length > 0),
      claimNext: Effect.sync(() => {
        const next = pending.shift();
        if (next === undefined) return Option.none();
        processing.push(next);
        return Option.some(next);
      }),
      ack: (phone) =>
        Effect.sync(() => {
          const index = processing.findIndex((lead) => lead.phone === phone);
          if (index >= 0) processing.splice(index, 1);
          acked.push(phone);
        }),
      requeue: (phone) =>
        Effect.sync(() => {
          const index = processing.findIndex((lead) => lead.phone === phone);
          if (index >= 0) {
            const [lead] = processing.splice(index, 1);
            pending.push(lead!);
          }
          requeued.push(phone);
        }),
      recoverStale: Effect.sync(() => {
        let count = 0;
        while (processing.length > 0) {
          pending.unshift(processing.pop()!);
          count += 1;
        }
        return count;
      }),
      claimNextCommand: Effect.sync(() => {
        const next = commands.shift();
        if (next === undefined) return Option.none();
        commandsProcessing.push(next);
        return Option.some(next);
      }),
      ackCommand: (raw) =>
        Effect.sync(() => {
          const index = commandsProcessing.indexOf(raw);
          if (index >= 0) commandsProcessing.splice(index, 1);
        }),
      requeueCommand: (raw) =>
        Effect.sync(() => {
          const index = commandsProcessing.indexOf(raw);
          if (index >= 0) commandsProcessing.splice(index, 1);
          commands.unshift(raw);
        }),
      recoverStaleCommands: Effect.sync(() => {
        let count = 0;
        while (commandsProcessing.length > 0) {
          commands.unshift(commandsProcessing.pop()!);
          count += 1;
        }
        return count;
      }),
      ping: Effect.void,
    }),
  );

  return { layer, pending, processing, acked, requeued, commands, commandsProcessing };
}

function startFakeUpstash(seed: {
  pending?: string[];
  processing?: string[];
  commands?: string[];
  commandsProcessing?: string[];
  leads?: Record<string, string>;
}) {
  const pending = [...(seed.pending ?? [])];
  const processing = [...(seed.processing ?? [])];
  const commands = [...(seed.commands ?? [])];
  const commandsProcessing = [...(seed.commandsProcessing ?? [])];
  const leads = new Map<string, string>(Object.entries(seed.leads ?? {}));
  const redisLog: string[][] = [];

  const listByName = (name: string): string[] => {
    if (name === "pending") return pending;
    if (name === "processing") return processing;
    if (name === "texting:commands") return commands;
    if (name === "texting:commands:processing") return commandsProcessing;
    throw new Error(`Unknown list: ${name}`);
  };

  const server = Bun.serve({
    hostname: "127.0.0.1",
    port: 0,
    async fetch(request) {
      if (request.headers.get("authorization") !== "Bearer test-token") {
        return Response.json({ error: "UNAUTHORIZED" }, { status: 401 });
      }
      const raw = (await request.json()) as string[];
      redisLog.push(raw);
      const [command, ...args] = raw;
      switch (command) {
        case "PING":
          return Response.json({ result: "PONG" });
        case "EXISTS": {
          let count = 0;
          for (const key of args) {
            if (key === "pending" && pending.length > 0) count += 1;
            else if (key === "processing" && processing.length > 0) count += 1;
            else if (key === "texting:commands" && commands.length > 0) count += 1;
            else if (key === "texting:commands:processing" && commandsProcessing.length > 0)
              count += 1;
            else if (key === "leads" && leads.size > 0) count += 1;
          }
          return Response.json({ result: count });
        }
        case "LMOVE": {
          const [srcName, dstName, fromSide, toSide] = args;
          const src = listByName(srcName!);
          const dst = listByName(dstName!);
          const item = fromSide === "LEFT" ? src.shift() : src.pop();
          if (item === undefined) return Response.json({ result: null });
          if (toSide === "LEFT") dst.unshift(item);
          else dst.push(item);
          return Response.json({ result: item });
        }
        case "HGET":
          return Response.json({ result: leads.get(args[1]!) ?? null });
        case "HSET":
          leads.set(args[1]!, args[2]!);
          return Response.json({ result: 0 });
        case "LPUSH":
          listByName(args[0]!).unshift(args[1]!);
          return Response.json({ result: listByName(args[0]!).length });
        case "RPUSH":
          listByName(args[0]!).push(args[1]!);
          return Response.json({ result: listByName(args[0]!).length });
        case "LREM": {
          const list = listByName(args[0]!);
          const count = Number(args[1]!);
          const target = args[2]!;
          let removed = 0;
          for (let i = list.length - 1; i >= 0; i -= 1) {
            if (list[i] === target && (count === 0 || removed < Math.abs(count))) {
              list.splice(i, 1);
              removed += 1;
            }
          }
          return Response.json({ result: removed });
        }
        default:
          return Response.json({ error: `Unsupported command ${command}` }, { status: 400 });
      }
    },
  });

  return {
    url: server.url.href.replace(/\/+$/, ""),
    pending,
    processing,
    commands,
    commandsProcessing,
    leads,
    redisLog,
    stop: () => server.stop(true),
  };
}

describe("website lead handoff", () => {
  test("drainQueue hands off and acks every queued lead until empty", async () => {
    const first = new Lead({
      phone: "+14695550101",
      language: "en",
      requestedAt: "2026-11-21T10:00:00.000Z",
    });
    const second = new Lead({
      phone: "+14695550102",
      language: "ko",
      requestedAt: "2026-11-21T10:01:00.000Z",
    });
    const queue = makeMemoryQueue([first, second]);
    const handedOff: Lead[] = [];
    const botLayer = Layer.succeed(TextingBot)(
      TextingBot.of({
        handoff: (lead) =>
          Effect.sync(() => {
            handedOff.push(lead);
          }),
      }),
    );

    await Effect.runPromise(drainQueue.pipe(Effect.provide(Layer.merge(queue.layer, botLayer))));

    expect(handedOff.map((lead) => [lead.phone, lead.language])).toEqual([
      ["+14695550101", "en"],
      ["+14695550102", "ko"],
    ]);
    expect(queue.acked).toEqual(["+14695550101", "+14695550102"]);
    expect(queue.pending).toEqual([]);
    expect(queue.processing).toEqual([]);
  });

  test("retries retryable failures up to 5 attempts before requeuing, and acks permanent failures immediately", async () => {
    const permanent = new Lead({
      phone: "+14695550103",
      language: "zh",
      requestedAt: "2026-11-21T10:02:00.000Z",
    });
    const transient = new Lead({
      phone: "+14695550104",
      language: "en",
      requestedAt: "2026-11-21T10:03:00.000Z",
    });
    const queue = makeMemoryQueue([permanent, transient]);
    const attempts = new Map<string, number>();

    const botLayer = Layer.succeed(TextingBot)(
      TextingBot.of({
        handoff: (lead) =>
          Effect.suspend(() => {
            attempts.set(lead.phone, (attempts.get(lead.phone) ?? 0) + 1);
            if (lead.phone === permanent.phone) {
              return Effect.fail(new HandoffError({ reason: "invalid_phone", retryable: false }));
            }
            return Effect.fail(new HandoffError({ reason: "sqlite_busy", retryable: true }));
          }),
      }),
    );

    const program = Effect.gen(function* () {
      const fiber = yield* Effect.forkChild(drainQueue);
      for (let step = 0; step < 6; step += 1) {
        yield* TestClock.adjust("15 seconds");
      }
      yield* Fiber.join(fiber);
    }).pipe(Effect.provide(Layer.mergeAll(queue.layer, botLayer, TestClock.layer())));

    await Effect.runPromise(program);

    expect(attempts.get(permanent.phone)).toBe(1);
    expect(attempts.get(transient.phone)).toBe(5);
    expect(queue.acked).toEqual([permanent.phone]);
    expect(queue.requeued).toEqual([transient.phone]);
    expect(queue.pending.map((lead) => lead.phone)).toEqual([transient.phone]);
    expect(queue.processing).toEqual([]);
  });

  test("LeadQueue recovers stale processing leads, drains over Upstash REST, and stamps handedOffAt", async () => {
    const stalePhone = "+14695550105";
    const freshPhone = "+14695550106";
    const upstash = startFakeUpstash({
      processing: [stalePhone],
      pending: [freshPhone],
      leads: {
        [stalePhone]: JSON.stringify({ language: "ko", requestedAt: "2026-11-21T10:04:00.000Z" }),
        [freshPhone]: JSON.stringify({ language: "zh", requestedAt: "2026-11-21T10:05:00.000Z" }),
      },
    });

    try {
      const handedOff: Lead[] = [];
      const queueLayer = LeadQueue.layer.pipe(
        Layer.provide(Layer.succeed(UpstashConfig)({ url: upstash.url, token: "test-token" })),
      );
      const botLayer = Layer.succeed(TextingBot)(
        TextingBot.of({
          handoff: (lead) =>
            Effect.sync(() => {
              handedOff.push(lead);
            }),
        }),
      );

      const moved = await Effect.runPromise(
        Effect.gen(function* () {
          const queue = yield* LeadQueue;
          yield* queue.ping;
          const recovered = yield* queue.recoverStale;
          yield* drainQueue;
          return recovered;
        }).pipe(Effect.provide(Layer.merge(queueLayer, botLayer))),
      );

      expect(moved).toBe(1);
      expect(handedOff.map((lead) => [lead.phone, lead.language])).toEqual([
        [stalePhone, "ko"],
        [freshPhone, "zh"],
      ]);
      expect(upstash.pending).toEqual([]);
      expect(upstash.processing).toEqual([]);
      const staleRecord = JSON.parse(upstash.leads.get(stalePhone)!);
      const freshRecord = JSON.parse(upstash.leads.get(freshPhone)!);
      expect(typeof staleRecord.handedOffAt).toBe("string");
      expect(typeof freshRecord.handedOffAt).toBe("string");
      expect(staleRecord.language).toBe("ko");
      expect(freshRecord.language).toBe("zh");
    } finally {
      await upstash.stop();
    }
  });

  test("LeadQueue preserves Meta attribution in Redis on ack and forwards it on handoff", async () => {
    const phone = "+14695550107";
    const attribution = {
      eventId: "lead-evt-1",
      fbp: "fb.1.1700000000.123456",
      fbc: "fb.1.1700000000.AbCdEf",
      fbclid: "AbCdEf",
      utm: { source: "meta", medium: "paid", campaign: "example" },
      landingUrl: "https://example.com/?fbclid=AbCdEf&utm_source=meta",
      clientIp: "203.0.113.42",
      userAgent: "Mozilla/5.0 Test",
    };
    const upstash = startFakeUpstash({
      pending: [phone],
      leads: {
        [phone]: JSON.stringify({
          language: "en",
          requestedAt: "2026-11-23T10:00:00.000Z",
          name: "Sarah Kim",
          ...attribution,
        }),
      },
    });

    try {
      const handedOff: Lead[] = [];
      const queueLayer = LeadQueue.layer.pipe(
        Layer.provide(Layer.succeed(UpstashConfig)({ url: upstash.url, token: "test-token" })),
      );
      const botLayer = Layer.succeed(TextingBot)(
        TextingBot.of({
          handoff: (lead) =>
            Effect.sync(() => {
              handedOff.push(lead);
            }),
        }),
      );

      await Effect.runPromise(drainQueue.pipe(Effect.provide(Layer.merge(queueLayer, botLayer))));

      expect(handedOff).toHaveLength(1);
      expect(handedOff[0]!.name).toBe("Sarah Kim");
      expect(handedOff[0]!.attribution).toEqual(attribution);
      const stored = JSON.parse(upstash.leads.get(phone)!);
      expect(typeof stored.handedOffAt).toBe("string");
      expect(stored.name).toBe("Sarah Kim");
      expect(stored.fbp).toBe(attribution.fbp);
      expect(stored.fbc).toBe(attribution.fbc);
      expect(stored.eventId).toBe(attribution.eventId);
      expect(stored.utm).toEqual(attribution.utm);
      expect(stored.clientIp).toBe(attribution.clientIp);
      expect(stored.userAgent).toBe(attribution.userAgent);
    } finally {
      await upstash.stop();
    }
  });

  test("idle poll sends one EXISTS command, and active cycle drains commands before leads", async () => {
    const upstash = startFakeUpstash({});
    try {
      const order: string[] = [];
      const queueLayer = LeadQueue.layer.pipe(
        Layer.provide(Layer.succeed(UpstashConfig)({ url: upstash.url, token: "test-token" })),
      );
      const botLayer = Layer.succeed(TextingBot)(
        TextingBot.of({
          handoff: (lead) =>
            Effect.sync(() => {
              order.push(`lead:${lead.phone}`);
            }),
          applyCommand: (raw) =>
            Effect.sync(() => {
              order.push(`cmd:${raw}`);
            }),
        }),
      );

      await Effect.runPromise(
        Effect.gen(function* () {
          const recovered = yield* Ref.make(true);
          upstash.redisLog.length = 0;

          yield* runPollCycle(recovered);
          expect(upstash.redisLog).toEqual([["EXISTS", "pending", "texting:commands"]]);

          upstash.commands.push('{"id":"cmd-1"}');
          upstash.pending.push("+14695550199");
          upstash.leads.set(
            "+14695550199",
            JSON.stringify({ language: "en", requestedAt: "2026-11-30T04:00:00.000Z" }),
          );

          yield* runPollCycle(recovered);
        }).pipe(Effect.provide(Layer.merge(queueLayer, botLayer))),
      );

      expect(order).toEqual(['cmd:{"id":"cmd-1"}', "lead:+14695550199"]);
      expect(upstash.commands).toEqual([]);
      expect(upstash.commandsProcessing).toEqual([]);
      expect(upstash.pending).toEqual([]);
      expect(upstash.processing).toEqual([]);
    } finally {
      await upstash.stop();
    }
  });
});
