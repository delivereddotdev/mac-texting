export type RedisStandIn = {
  url: string;
  token: string;
  stop(): Promise<void>;
};

function asString(value: unknown): string {
  return typeof value === "string" ? value : JSON.stringify(value);
}

export function startRedisStandIn(initialSlots: Record<string, string> = {}): RedisStandIn {
  const token = `eval-redis-${crypto.randomUUID()}`;
  const hashes = new Map<string, Map<string, string>>();
  const lists = new Map<string, string[]>();
  const strings = new Map<string, string>();

  if (Object.keys(initialSlots).length > 0) {
    const slots = new Map<string, string>();
    for (const [key, value] of Object.entries(initialSlots)) {
      slots.set(key, String(value));
    }
    hashes.set("slots", slots);
  }

  const getHash = (name: string): Map<string, string> => {
    let map = hashes.get(name);
    if (!map) {
      map = new Map<string, string>();
      hashes.set(name, map);
    }
    return map;
  };

  const getList = (name: string): string[] => {
    let list = lists.get(name);
    if (!list) {
      list = [];
      lists.set(name, list);
    }
    return list;
  };

  const runCommand = (command: unknown[]): { result?: unknown; error?: string } => {
    const cmd = String(command[0] ?? "").toUpperCase();
    const args = command.slice(1);
    switch (cmd) {
      case "PING":
        return { result: "PONG" };
      case "GET":
        return { result: strings.get(String(args[0] ?? "")) ?? null };
      case "SET":
        strings.set(String(args[0] ?? ""), asString(args[1] ?? ""));
        return { result: "OK" };
      case "EXISTS": {
        const key = String(args[0] ?? "");
        return { result: hashes.has(key) || lists.has(key) || strings.has(key) ? 1 : 0 };
      }
      case "HGET": {
        const hash = hashes.get(String(args[0] ?? ""));
        return { result: hash?.get(String(args[1] ?? "")) ?? null };
      }
      case "HMGET": {
        const hash = hashes.get(String(args[0] ?? ""));
        return { result: args.slice(1).map((field) => hash?.get(String(field)) ?? null) };
      }
      case "HGETALL": {
        const hash = hashes.get(String(args[0] ?? ""));
        if (!hash) return { result: [] };
        const flat: string[] = [];
        for (const [field, value] of hash.entries()) {
          flat.push(field, value);
        }
        return { result: flat };
      }
      case "HKEYS": {
        const hash = hashes.get(String(args[0] ?? ""));
        return { result: hash ? [...hash.keys()] : [] };
      }
      case "HLEN": {
        const hash = hashes.get(String(args[0] ?? ""));
        return { result: hash ? hash.size : 0 };
      }
      case "HSET": {
        const hash = getHash(String(args[0] ?? ""));
        let added = 0;
        for (let i = 1; i + 1 < args.length; i += 2) {
          const field = String(args[i]);
          if (!hash.has(field)) added += 1;
          hash.set(field, asString(args[i + 1]));
        }
        return { result: added };
      }
      case "HSETNX": {
        const hash = getHash(String(args[0] ?? ""));
        const field = String(args[1] ?? "");
        if (hash.has(field)) return { result: 0 };
        hash.set(field, asString(args[2]));
        return { result: 1 };
      }
      case "RPUSH": {
        const list = getList(String(args[0] ?? ""));
        for (const item of args.slice(1)) list.push(asString(item));
        return { result: list.length };
      }
      case "LMOVE": {
        const src = getList(String(args[0] ?? ""));
        const dst = getList(String(args[1] ?? ""));
        const fromSide = String(args[2] ?? "LEFT").toUpperCase();
        const toSide = String(args[3] ?? "RIGHT").toUpperCase();
        const item = fromSide === "LEFT" ? src.shift() : src.pop();
        if (item === undefined) return { result: null };
        if (toSide === "LEFT") dst.unshift(item);
        else dst.push(item);
        return { result: item };
      }
      case "LREM": {
        const list = getList(String(args[0] ?? ""));
        const count = Number(args[1] ?? 0);
        const target = asString(args[2]);
        let removed = 0;
        if (count >= 0) {
          for (let i = 0; i < list.length;) {
            if (list[i] === target && (count === 0 || removed < count)) {
              list.splice(i, 1);
              removed += 1;
            } else {
              i += 1;
            }
          }
        } else {
          const limit = Math.abs(count);
          for (let i = list.length - 1; i >= 0; i -= 1) {
            if (list[i] === target && removed < limit) {
              list.splice(i, 1);
              removed += 1;
            }
          }
        }
        return { result: removed };
      }
      default:
        return { error: `Unsupported command ${cmd}` };
    }
  };

  const server = Bun.serve({
    hostname: "127.0.0.1",
    port: 0,
    async fetch(request) {
      if (request.headers.get("authorization") !== `Bearer ${token}`) {
        return Response.json({ error: "UNAUTHORIZED" }, { status: 401 });
      }
      const url = new URL(request.url);
      if (request.method === "GET") {
        const segments = url.pathname.split("/").filter(Boolean).map(decodeURIComponent);
        if (segments.length === 0) return Response.json({ error: "BAD_COMMAND" }, { status: 400 });
        const reply = runCommand(segments);
        return Response.json(reply, { status: reply.error ? 400 : 200 });
      }
      if (request.method !== "POST") {
        return Response.json({ error: "METHOD_NOT_ALLOWED" }, { status: 405 });
      }
      const text = await request.text();
      if (text.trim() === "") {
        const segments = url.pathname.split("/").filter(Boolean).map(decodeURIComponent);
        if (segments.length === 0) return Response.json({ error: "BAD_COMMAND" }, { status: 400 });
        const reply = runCommand(segments);
        return Response.json(reply, { status: reply.error ? 400 : 200 });
      }
      const body = JSON.parse(text) as unknown;
      if (url.pathname === "/pipeline" && Array.isArray(body)) {
        return Response.json(
          body.map((item) => (Array.isArray(item) ? runCommand(item) : { error: "BAD_COMMAND" })),
        );
      }
      if (!Array.isArray(body)) {
        return Response.json({ error: "BAD_COMMAND" }, { status: 400 });
      }
      const reply = runCommand(body);
      return Response.json(reply, { status: reply.error ? 400 : 200 });
    },
  });

  return {
    url: server.url.href.replace(/\/+$/, ""),
    token,
    stop: () => server.stop(true),
  };
}
