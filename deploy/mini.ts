import { $ } from "bun";
import { join } from "node:path";
import ecosystem from "./ecosystem.config.cjs";

type Pm2App = { name: string; script: string; cwd: string; env: Record<string, string> };

export const MINI = "mini";
export const APP: Pm2App = ecosystem.apps[0];
export const ROOT = APP.cwd;
export const LAUNCH_AGENT = "org.example.pm2";
export const LAUNCH_AGENT_SOURCE = join(import.meta.dir, `${LAUNCH_AGENT}.plist`);
export const LAUNCH_AGENT_PLIST = `/Users/demo/Library/LaunchAgents/${LAUNCH_AGENT}.plist`;
export const PM2 = "/Users/demo/.local/bin/pm2";
export const PM2_VERSION = "7.1.2";
export const TAILSCALE = "/Applications/Tailscale.app/Contents/MacOS/Tailscale";

const SHELL_SETUP = [
  "export PATH=/Users/demo/.local/share/vite-plus/bin:/Users/demo/.local/bin:/opt/homebrew/bin:/usr/bin:/bin:/usr/sbin:/sbin",
  "export PM2_HOME=/Users/demo/.pm2",
  "export LAUNCHD_DOMAIN=gui/$(id -u)",
].join("; ");

export function onMini(script: string) {
  return $`ssh ${MINI} ${`${SHELL_SETUP}; ${script}`}`;
}

export function quote(value: string): string {
  return `'${value.replaceAll("'", `'\\''`)}'`;
}

export function checkOnMini() {
  const environment = Object.entries(APP.env)
    .map(([key, value]) => `${key}=${quote(value)}`)
    .join(" ");
  return onMini(`cd ${ROOT}; env ${environment} ${APP.script} check`).nothrow();
}
