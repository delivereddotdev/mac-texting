import { authorizeCalendar } from "./calendar/index.ts";
import { runCheck } from "./check.ts";
import { loadConfig, servicePort } from "./config.ts";
import { becomeResponsibleProcess, exitWhenOrphaned } from "./host/index.ts";
import { startService } from "./service.ts";

const USAGE = `usage: mac-texting [serve | check | add-lead <phone> [language] [--name <name>] | send-purchase <phone> <value> [currency] [--email <email>] [--event-id <id>] [--test-code <code>] | authorize-calendar]`;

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

async function addLead(args: string[]): Promise<void> {
  const positional: string[] = [];
  let name: string | undefined;
  for (let i = 0; i < args.length; i += 1) {
    const arg = args[i]!;
    if (arg === "--name") name = args[++i];
    else positional.push(arg);
  }
  const [phone, language] = positional;
  if (phone === undefined) throw new Error(USAGE);
  const response = await fetch(`http://127.0.0.1:${servicePort()}/api/leads`, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({
      phone,
      ...(language === undefined ? {} : { language }),
      ...(name === undefined ? {} : { name }),
    }),
  });
  console.log(response.status, await response.text());
  if (!response.ok) process.exitCode = 1;
}

async function sendPurchase(args: string[]): Promise<void> {
  const positional: string[] = [];
  let email: string | undefined;
  let eventId: string | undefined;
  let testEventCode: string | undefined;
  for (let i = 0; i < args.length; i += 1) {
    const arg = args[i]!;
    if (arg === "--email") email = args[++i];
    else if (arg === "--event-id") eventId = args[++i];
    else if (arg === "--test-code") testEventCode = args[++i];
    else positional.push(arg);
  }
  const [phone, rawValue, currency] = positional;
  const value = Number(rawValue);
  if (phone === undefined || rawValue === undefined || !Number.isFinite(value) || value <= 0) {
    throw new Error(USAGE);
  }
  const response = await fetch(`http://127.0.0.1:${servicePort()}/api/meta/purchase`, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({
      phone,
      value,
      ...(currency === undefined ? {} : { currency }),
      ...(email === undefined ? {} : { email }),
      ...(eventId === undefined ? {} : { eventId }),
      ...(testEventCode === undefined ? {} : { testEventCode }),
    }),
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
      return addLead(rest);
    case "send-purchase":
      return sendPurchase(rest);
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
