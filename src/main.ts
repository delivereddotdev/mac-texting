import { authorizeCalendar } from "./calendar/index.ts";
import { runCheck } from "./check.ts";
import { loadConfig, servicePort } from "./config.ts";
import { becomeResponsibleProcess, exitWhenOrphaned } from "./host/index.ts";
import { startService } from "./service.ts";

const USAGE = `usage: mac-texting [serve | check | add-lead <phone> [language] | authorize-calendar]`;

async function serve(): Promise<void> {
  await becomeResponsibleProcess();
  exitWhenOrphaned();
  const service = await startService();
  const shutdown = async () => {
    await service.stop();
    process.exit(0);
  };
  process.on("SIGTERM", () => void shutdown());
  process.on("SIGINT", () => void shutdown());
}

async function addLead(phone: string | undefined, language: string | undefined): Promise<void> {
  if (phone === undefined) throw new Error(USAGE);
  const response = await fetch(`http://127.0.0.1:${servicePort()}/api/leads`, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ phone, ...(language === undefined ? {} : { language }) }),
  });
  console.log(response.status, await response.text());
  if (!response.ok) process.exitCode = 1;
}

async function authorize(): Promise<void> {
  loadConfig();
  const reply = await authorizeCalendar();
  console.log(JSON.stringify(reply));
  if (!reply.ok || !reply.granted) process.exitCode = 1;
}

async function main(argv: string[]): Promise<void> {
  const [command = "serve", ...rest] = argv;
  switch (command) {
    case "serve":
      return serve();
    case "check":
      await becomeResponsibleProcess();
      if (!(await runCheck())) process.exitCode = 1;
      return;
    case "add-lead":
      return addLead(rest[0], rest[1]);
    case "authorize-calendar":
      return authorize();
    default:
      console.error(USAGE);
      process.exitCode = 2;
  }
}

try {
  await main(process.argv.slice(2));
} catch (error) {
  console.error(error instanceof Error ? error.message : "The program failed to start.");
  process.exit(1);
}
