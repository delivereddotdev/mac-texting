import { afterAll, describe, expect, test } from "bun:test";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

const folder = mkdtempSync(join(tmpdir(), "demo-host-"));
const service = join(folder, "service.ts");
writeFileSync(
  service,
  `import { becomeResponsibleProcess, exitWhenOrphaned } from ${JSON.stringify(join(import.meta.dir, "index.ts"))};
await becomeResponsibleProcess();
exitWhenOrphaned();
console.log(JSON.stringify({ pid: process.pid, ppid: process.ppid, args: process.argv.slice(2) }));
process.on("SIGTERM", () => { console.log("stopping"); process.exit(0); });
if (process.argv[2] === "exit") process.exit(Number(process.argv[3]));
setInterval(() => {}, 1000);
`,
);

afterAll(() => rmSync(folder, { recursive: true, force: true }));

type ServiceLine = { pid: number; ppid: number; args: string[] };

function start(args: string[], disclaim: boolean) {
  const env = { ...process.env, TEXTING_DISCLAIM: disclaim ? "1" : "", TEXTING_DISCLAIMED: "" };
  return Bun.spawn([process.execPath, service, ...args], {
    env,
    stdout: "pipe",
    stderr: "inherit",
  });
}

async function firstLine(
  stream: ReadableStream<Uint8Array>,
): Promise<{ line: ServiceLine; rest: Promise<string> }> {
  const reader = stream.getReader();
  let text = "";
  while (!text.includes("\n")) {
    const { value, done } = await reader.read();
    if (done) throw new Error("service printed nothing");
    text += new TextDecoder().decode(value);
  }
  const rest = (async () => {
    let more = text.slice(text.indexOf("\n") + 1);
    for (;;) {
      const { value, done } = await reader.read();
      if (done) return more;
      more += new TextDecoder().decode(value);
    }
  })();
  return { line: JSON.parse(text.slice(0, text.indexOf("\n"))), rest };
}

function alive(pid: number): boolean {
  try {
    process.kill(pid, 0);
    return true;
  } catch {
    return false;
  }
}

async function until(condition: () => boolean, ms = 3000): Promise<void> {
  const deadline = Date.now() + ms;
  while (!condition()) {
    if (Date.now() > deadline) throw new Error("timed out");
    await Bun.sleep(50);
  }
}

describe("becomeResponsibleProcess", () => {
  test("without TEXTING_DISCLAIM the service runs in the started process", async () => {
    const run = start(["exit", "0"], false);
    const { line } = await firstLine(run.stdout);
    expect(line.pid).toBe(run.pid);
    expect(await run.exited).toBe(0);
  });

  test("with TEXTING_DISCLAIM the service runs in a child that gets the same arguments", async () => {
    const wrapper = start(["exit", "7"], true);
    const { line } = await firstLine(wrapper.stdout);
    expect(line.pid).not.toBe(wrapper.pid);
    expect(line.ppid).toBe(wrapper.pid);
    expect(line.args).toEqual(["exit", "7"]);
    expect(await wrapper.exited).toBe(7);
  });

  test("a stop signal to the wrapper reaches the service", async () => {
    const wrapper = start(["serve"], true);
    const { line, rest } = await firstLine(wrapper.stdout);
    wrapper.kill("SIGTERM");
    expect(await wrapper.exited).toBe(0);
    expect(await rest).toBe("stopping\n");
    expect(alive(line.pid)).toBe(false);
  });

  test("killing the service makes the wrapper exit with the signal's code", async () => {
    const wrapper = start(["serve"], true);
    const { line } = await firstLine(wrapper.stdout);
    process.kill(line.pid, "SIGKILL");
    expect(await wrapper.exited).toBe(137);
  });
});

describe("exitWhenOrphaned", () => {
  for (const disclaim of [false, true]) {
    test(`the service exits when its supervisor dies${disclaim ? ", through the wrapper" : ""}`, async () => {
      const supervisor = Bun.spawn(
        ["/bin/sh", "-c", `"$0" "$1" serve & wait`, process.execPath, service],
        {
          env: { ...process.env, TEXTING_DISCLAIM: disclaim ? "1" : "", TEXTING_DISCLAIMED: "" },
          stdout: "pipe",
          stderr: "inherit",
        },
      );
      const { line } = await firstLine(supervisor.stdout);
      supervisor.kill("SIGKILL");
      await until(() => !alive(line.pid) && !alive(line.ppid));
    });
  }
});
