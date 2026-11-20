import { $ } from "bun";
import { join } from "node:path";

const SIGNING_IDENTITY = "Apple Development: Example (XXXXXXXXXX)";
const REPO = join(import.meta.dir, "..");
const HELPER_SOURCE = join(REPO, "calendar-helper");

export const DIST = join(REPO, "dist");
export const SERVICE_BINARY = join(DIST, "mac-texting");
export const CALENDAR_BINARY = join(DIST, "mac-calendar");

export async function build(): Promise<void> {
  await $`rm -f ${SERVICE_BINARY} ${CALENDAR_BINARY}`;
  await $`bun install --frozen-lockfile`.cwd(REPO).quiet();
  await buildService();
  await buildCalendarHelper();
  await verifySignature(SERVICE_BINARY, "org.example.texting");
  await verifySignature(CALENDAR_BINARY, "org.example.calendar");
}

async function buildService(): Promise<void> {
  await $`bun build --compile --production --no-compile-autoload-dotenv --no-compile-autoload-bunfig --target=bun-darwin-arm64 ./src/main.ts --outfile ${SERVICE_BINARY}`.cwd(
    REPO,
  );
  await $`codesign --force --sign ${SIGNING_IDENTITY} --identifier org.example.texting --timestamp=none ${SERVICE_BINARY}`;
}

async function buildCalendarHelper(): Promise<void> {
  await $`swiftc -O -target arm64-apple-macos14 -o ${CALENDAR_BINARY} main.swift -Xlinker -sectcreate -Xlinker __TEXT -Xlinker __info_plist -Xlinker Info.plist`.cwd(
    HELPER_SOURCE,
  );
  await $`codesign --force --options runtime --entitlements entitlements.plist --identifier org.example.calendar --sign ${SIGNING_IDENTITY} ${CALENDAR_BINARY}`.cwd(
    HELPER_SOURCE,
  );
}

async function verifySignature(binary: string, identifier: string): Promise<void> {
  await $`codesign --verify --strict ${binary}`;
  const requirement = await $`codesign --display --requirements - ${binary}`.text();
  const expected = [`identifier "${identifier}"`, `certificate leaf[subject.CN] = "${SIGNING_IDENTITY}"`];
  if (!expected.every((part) => requirement.includes(part))) {
    throw new Error(`${binary} is not signed as ${identifier} by ${SIGNING_IDENTITY}:\n${requirement}`);
  }
}

if (import.meta.main) {
  await build();
  console.log(`Built and signed ${SERVICE_BINARY} and ${CALENDAR_BINARY}`);
}
