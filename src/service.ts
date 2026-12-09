import { startAgent, takeDueTurns, turnInFlight } from "./agent/index.ts";
import { startCalendar, stopCalendar } from "./calendar/index.ts";
import { loadConfig } from "./config.ts";
import { markInterruptedSendsInDoubt } from "./conversations/index.ts";
import { startMessages, stopMessages } from "./imessage/index.ts";
import {
  drainGreetingSequences,
  sendDueFirstMessages,
  sendDueNudges,
  startWebsiteHandoff,
  stopWebsiteHandoff,
} from "./leads/index.ts";
import { log } from "./log.ts";
import {
  applyQueuedCommand,
  flushOpsSync,
  retryPendingPurchases,
  stopOpsSync,
  stopPendingPurchases,
} from "./ops/index.ts";
import { closeStore, holdOneCopyLock, openStore } from "./store/index.ts";
import { startWeb } from "./web/index.ts";

const DUE_WORK_EVERY_MS = 1_000;
const TURN_GRACE_ON_STOP_MS = 5_000;
const INITIAL_COMMAND_DRAIN_WAIT_MS = 3_000;

export async function startService(): Promise<{ url: URL; stop(): Promise<void> }> {
  loadConfig();
  const lock = holdOneCopyLock();
  openStore();
  const sendsInDoubt = markInterruptedSendsInDoubt();
  startAgent();
  startMessages();
  startCalendar();
  const initialHandoff = startWebsiteHandoff({
    applyCommand: (raw) => applyQueuedCommand(raw),
    onCommandsDrained: () => {
      void flushOpsSync();
    },
  });
  await Promise.race([initialHandoff, Bun.sleep(INITIAL_COMMAND_DRAIN_WAIT_MS)]);
  const web = startWeb();
  const dueWork = setInterval(() => {
    sendDueFirstMessages();
    sendDueNudges();
    void takeDueTurns();
    void retryPendingPurchases();
    void flushOpsSync();
  }, DUE_WORK_EVERY_MS);
  log("service_started", { port: Number(web.url.port), sendsInDoubt });

  let stopped: Promise<void> | null = null;
  const stop = () =>
    (stopped ??= (async () => {
      clearInterval(dueWork);
      await stopWebsiteHandoff();
      await stopPendingPurchases();
      await stopOpsSync();
      await web.stop();
      stopCalendar();
      await stopMessages();
      await drainGreetingSequences();
      await Promise.race([turnInFlight(), Bun.sleep(TURN_GRACE_ON_STOP_MS)]);
      closeStore();
      lock.release();
      log("service_stopped");
    })());
  return { url: web.url, stop };
}
