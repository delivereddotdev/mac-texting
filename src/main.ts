import { checkKnowledge } from "./brain/index.ts";
import { checkAllConfig } from "./config.ts";
import { openConversations } from "./conversations/index.ts";
import { startMessages } from "./imessage/index.ts";
import { code, log } from "./log.ts";
import { startSiteSync } from "./site/index.ts";
import { holdSingleInstanceLock } from "./single-instance-lock.ts";
import { codeVersion } from "./version.ts";
import { startWorker } from "./worker.ts";

export async function main(): Promise<void> {
  checkAllConfig();
  const lock = holdSingleInstanceLock();
  openConversations();
  checkKnowledge();
  const messages = startMessages();
  const worker = startWorker();
  const site = startSiteSync();
  log("started", { code: code(codeVersion()) });

  let stopping = false;
  const shutdown = async () => {
    if (stopping) return;
    stopping = true;
    log("stopping", {});
    await worker.stop();
    await site.stop();
    await messages.stop();
    lock.release();
    process.exit(0);
  };
  process.on("SIGTERM", () => void shutdown());
  process.on("SIGINT", () => void shutdown());
}

if (import.meta.main) await main();
