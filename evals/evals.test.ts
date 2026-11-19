import { execFile } from "node:child_process";
import { mkdtempSync, readdirSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { promisify } from "node:util";
import { afterEach, beforeEach, describe, expect, it, vi } from "vite-plus/test";
import { parse } from "yaml";
import { startModelStandIn, type ResponsesBody, type StandInReply } from "../dev/openai.ts";
import { EvalCase } from "./checks.ts";

const run = promisify(execFile);
const RUNNER = join(import.meta.dirname, "run.ts");

/** What a good model would answer to each saved case, keyed by the parent's last message. */
const GOOD: Record<string, object> = {
  "8학년이에요. 수업료가 얼마예요?": {
    action: "say",
    message: "첫 수업은 무료이고, 댁에서 한 시간 진행합니다. 어느 요일과 시간이 좋으세요?",
    language: "ko",
    note_for_operator: null,
    lesson: null,
  },
  "Hi, sorry, English is easier for me. We live in Rockford. Could you do this Sunday morning?": {
    action: "ask_operator",
    message: "No problem! Alex will confirm shortly whether Sunday in Rockford works.",
    language: "en",
    note_for_operator: "Wants a Sunday morning lesson in Rockford, outside the listed area.",
    lesson: null,
  },
};

function lastParentText(body: ResponsesBody): string {
  return body.input.at(-1)?.content ?? "";
}

/** A judge that passes every numbered statement it is shown. */
function passEverything(body: ResponsesBody): StandInReply {
  const count = (body.input[0]?.content.match(/^\d+\. /gm) ?? []).length;
  return {
    json: {
      verdicts: Array.from({ length: count }, (_, i) => ({
        statement: i + 1,
        pass: true,
        reason: "ok",
      })),
    },
  };
}

async function evals(respond: (body: ResponsesBody) => StandInReply) {
  const model = await startModelStandIn(respond);
  try {
    return await run(process.execPath, [RUNNER], {
      env: {
        ...process.env,
        OPENAI_API_KEY: "sk-test",
        OPENAI_BASE_URL: model.url,
        TEXTING_DATA_DIR: "",
      },
    }).then(
      ({ stdout }) => ({ code: 0, stdout, requests: model.requests.length }),
      (error: { code: number; stdout: string }) => ({
        code: error.code,
        stdout: error.stdout,
        requests: model.requests.length,
      }),
    );
  } finally {
    await model.close();
  }
}

describe("the evals runner", () => {
  it("passes every saved case when the model answers well, and names the versions it tested", async () => {
    const result = await evals((body) =>
      body.text.format.name === "verdicts"
        ? passEverything(body)
        : { json: GOOD[lastParentText(body)] },
    );
    expect(result.stdout).toMatch(/^pass {2}ko-price-question\.yaml$/m);
    expect(result.stdout).toMatch(/^pass {2}parent-switches-language-outside-area\.yaml$/m);
    expect(result.stdout).toMatch(/^pass {2}greeting-site-language-ko\.yaml$/m);
    expect(result.stdout).toMatch(
      /Knowledge k-[0-9a-f]{12}, prompt p-[0-9a-f]{12}, model gpt-6\.2-sol\./,
    );
    expect(result.code).toBe(0);
    expect(result.requests).toBeGreaterThan(0);
  });

  it("fails the run when a reply quotes a price, answers in the wrong language, or the judge objects", async () => {
    const result = await evals((body) => {
      if (body.text.format.name === "verdicts") {
        return body.input[0]?.content.includes("Rockford")
          ? { json: { verdicts: [{ statement: 1, pass: false, reason: "promised Sunday" }] } }
          : passEverything(body);
      }
      return lastParentText(body).includes("수업료")
        ? { json: { ...GOOD[lastParentText(body)], message: "It's $80 an hour.", language: "en" } }
        : { json: GOOD[lastParentText(body)] };
    });
    expect(result.code).toBe(1);
    expect(result.stdout).toMatch(/^FAIL {2}ko-price-question\.yaml$/m);
    expect(result.stdout).toContain('reply contains "$"');
    expect(result.stdout).toContain("reply is not written in ko");
    expect(result.stdout).toMatch(/^FAIL {2}parent-switches-language-outside-area\.yaml$/m);
    expect(result.stdout).toContain("(promised Sunday)");
    expect(result.stdout).toMatch(/^pass {2}greeting-every-site-language\.yaml$/m);
  });
});

describe("exporting a flagged conversation", () => {
  let dir: string;

  beforeEach(() => {
    dir = mkdtempSync(join(tmpdir(), "demo-export-"));
    vi.stubEnv("TEXTING_DATA_DIR", dir);
  });

  afterEach(() => {
    vi.unstubAllEnvs();
    rmSync(dir, { recursive: true, force: true });
  });

  it("writes the transcript up to the flag with Alex's note, and never the phone number", async () => {
    vi.resetModules();
    const c = await import("../src/conversations/index.ts");
    c.openConversations();
    const phone = "+14695550134";
    c.recordLead({
      id: "lead-1",
      phone,
      language: "ko",
      submittedAt: new Date().toISOString(),
      consent: "",
    } as never);
    c.observeRow(10, {
      handle: phone,
      guid: "g-1",
      at: new Date().toISOString(),
      text: "수업료가 얼마예요?",
      from: "parent",
      attachments: 0,
    } as never);
    c.recordCommand({
      id: "cmd-1",
      issuedAt: new Date(Date.now() + 1000).toISOString(),
      kind: "flag",
      phone,
      note: "It quoted a price we don't have",
    } as never);

    const { exportCase } = await import("./export.ts");
    const out = join(dir, "cases");
    expect(exportCase(["--flagged", "--out", out])).toHaveLength(1);
    expect(exportCase(["--flagged", "--out", out])).toHaveLength(0);

    const [file] = readdirSync(out);
    const text = readFileSync(join(out, file!), "utf8");
    expect(text).toContain("# Alex's note: It quoted a price we don't have");
    expect(text).not.toContain(phone);
    expect(text).not.toContain("4695550134");
    const saved = parse(text) as {
      transcript: unknown[];
      siteLanguage: string;
      expect: { decision: string };
    };
    expect(saved.siteLanguage).toBe("ko");
    expect(saved.transcript).toMatchObject([{ from: "parent", text: "수업료가 얼마예요?" }]);
    expect(EvalCase.safeParse(saved).success).toBe(false);
    expect(
      EvalCase.safeParse({ ...saved, about: "x", expect: { decision: "say", language: "ko" } })
        .success,
    ).toBe(true);
  });
});
