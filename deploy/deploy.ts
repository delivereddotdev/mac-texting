import { $ } from "bun";
import { join } from "node:path";
import { build, CALENDAR_BINARY, DIST, SERVICE_BINARY } from "./build.ts";
import { APP, LAUNCH_AGENT, LAUNCH_AGENT_PLIST, LAUNCH_AGENT_SOURCE, MINI, onMini, PM2, quote, ROOT, TAILSCALE } from "./mini.ts";

const REPO = join(import.meta.dir, "..");
const BUNDLE = join(DIST, "bundle");

type Pm2Process = { name: string; pid: number; pm2_env: { status: string; restart_time: number } };

const dirty = await $`git status --porcelain`.cwd(REPO).text();
if (dirty.trim() !== "") {
  console.error(`Commit or discard these changes first, so the Mini runs a real commit:\n${dirty}`);
  process.exit(1);
}
const commit = (await $`git rev-parse --short=12 HEAD`.cwd(REPO).text()).trim();
const release = `${new Date().toISOString().replace(/\D/g, "").slice(0, 14)}-${commit}`;

await preflight();
await build();
await assembleBundle();
await upload();
await switchRelease();
const pid = await waitForOneStableCopy();
const address = await publishOnTailnet();
const check = await onMini(`cd ${ROOT}; env ${appEnvironment()} ${APP.script} check`).nothrow();

console.log(`\nDeployed ${release} to the Mini.`);
console.log(`Service online under pm2, one copy, service pid ${pid}.`);
console.log(`Phone address ${address}`);
console.log(`check exited ${check.exitCode}${check.exitCode === 0 ? ", everything ready" : ", something is not ready yet"}`);

async function preflight(): Promise<void> {
  const plistHash = (await $`shasum -a 256 ${LAUNCH_AGENT_SOURCE}`.text()).split(" ")[0];
  const problems = await onMini(`
test -x /opt/homebrew/bin/imsg || echo "imsg is not installed"
test -x ${PM2} || echo "pm2 is not installed"
test -d ${ROOT}/data || echo "${ROOT} is not set up"
test "$(shasum -a 256 ${LAUNCH_AGENT_PLIST} 2>/dev/null | cut -d' ' -f1)" = "${plistHash}" || echo "the installed pm2 launch agent differs from deploy/${LAUNCH_AGENT}.plist"
launchd_pid=$(launchctl print "$LAUNCHD_DOMAIN/${LAUNCH_AGENT}" 2>/dev/null | awk '$1 == "pid" { print $3 }')
test -n "$launchd_pid" || echo "pm2's launch agent is not running"
test "$launchd_pid" = "$(cat ~/.pm2/pm2.pid 2>/dev/null)" || echo "the pm2 daemon is not the one launchd runs"
true`).text();
  if (problems.trim() !== "") {
    console.error(`The Mini is not ready for a deploy. Run bun run setup-mini first.\n${problems}`);
    process.exit(1);
  }
}

async function assembleBundle(): Promise<void> {
  await $`rm -rf ${BUNDLE} && mkdir -p ${BUNDLE}/content`;
  await $`cp ${SERVICE_BINARY} ${CALENDAR_BINARY} ${join(import.meta.dir, "ecosystem.config.cjs")} ${join(import.meta.dir, "switch.sh")} ${BUNDLE}`;
  await $`git archive HEAD prompt knowledge | tar -x -C ${join(BUNDLE, "content")}`.cwd(REPO);
  await $`shasum -a 256 mac-texting mac-calendar > SHA256SUMS`.cwd(BUNDLE);
}

async function upload(): Promise<void> {
  const incoming = `${ROOT}/incoming/${release}`;
  const receive = `rm -rf ${ROOT}/incoming && mkdir -p ${incoming} && tar -x -C ${incoming}`;
  await $`COPYFILE_DISABLE=1 tar --no-xattrs --no-mac-metadata -c -C ${BUNDLE} . | ssh ${MINI} ${receive}`;
}

async function switchRelease(): Promise<void> {
  const log = `${ROOT}/deploy.log`;
  await onMini(`nohup /bin/sh ${ROOT}/incoming/${release}/switch.sh ${release} > ${log} 2>&1; code=$?; cat ${log}; exit $code`);
}

async function waitForOneStableCopy(): Promise<number> {
  let previous: Pm2Process | undefined;
  for (let attempt = 0; attempt < 20; attempt++) {
    await Bun.sleep(3000);
    const app = await pm2App();
    const steady =
      app.pm2_env.status === "online" &&
      previous?.pid === app.pid &&
      previous.pm2_env.restart_time === app.pm2_env.restart_time;
    if (steady) return await oneServiceUnder(app.pid);
    previous = app;
  }
  console.error("The service did not stay online. Its logs are in ~/.pm2/logs on the Mini.");
  process.exit(1);
}

async function pm2App(): Promise<Pm2Process> {
  const output = await onMini(`${PM2} jlist`).text();
  const processes: Pm2Process[] = JSON.parse(output.slice(output.indexOf("[")));
  const app = processes.find((candidate) => candidate.name === APP.name);
  if (!app) throw new Error(`pm2 has no app named ${APP.name}`);
  return app;
}

async function oneServiceUnder(wrapper: number): Promise<number> {
  const table = await onMini(`ps -axo pid=,ppid=,command=`).text();
  const copies = table
    .split("\n")
    .map((line) => line.trim().split(/\s+/))
    .filter(([, , command, argument]) => command === APP.script && argument === "serve")
    .map(([pid, ppid]) => ({ pid: Number(pid), ppid: Number(ppid) }));
  const services = copies.filter((copy) => copy.ppid === wrapper);
  if (copies.length !== 2 || services.length !== 1) {
    throw new Error(`Expected pm2's process ${wrapper} and one service under it, found ${JSON.stringify(copies)}`);
  }
  return services[0]!.pid;
}

async function publishOnTailnet(): Promise<string> {
  await onMini(`${TAILSCALE} serve --bg --https=443 http://127.0.0.1:${APP.env.TEXTING_PORT}`).quiet();
  const status = await onMini(`${TAILSCALE} status --json`).json();
  const address = `https://${String(status.Self.DNSName).replace(/\.$/, "")}/`;
  const page = await fetch(address, { signal: AbortSignal.timeout(60_000) });
  if (!page.ok) throw new Error(`${address} answered ${page.status}`);
  return address;
}

function appEnvironment(): string {
  return Object.entries(APP.env)
    .map(([key, value]) => `${key}=${quote(value)}`)
    .join(" ");
}
