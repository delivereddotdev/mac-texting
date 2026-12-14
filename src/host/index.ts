import { dlopen, FFIType, ptr } from "bun:ffi";

const DISCLAIMED_MARKER = "TEXTING_DISCLAIMED";
const WATCH_INTERVAL_MS = 250;
const WNOHANG = 1;
const FORWARDED_SIGNALS = ["SIGTERM", "SIGINT", "SIGHUP"] as const;

export async function becomeResponsibleProcess(): Promise<void> {
  if (process.env.TEXTING_DISCLAIM !== "1" || process.env[DISCLAIMED_MARKER] === "1") return;
  const child = spawnSelfDisclaimed();
  superviseUntilChildExits(child);
  return new Promise<never>(() => {});
}

export function exitWhenOrphaned(): void {
  const parent = process.ppid;
  setInterval(() => {
    if (process.ppid !== parent) process.exit(1);
  }, WATCH_INTERVAL_MS).unref();
}

function libSystem() {
  return dlopen("/usr/lib/libSystem.B.dylib", {
    posix_spawnattr_init: { args: [FFIType.ptr], returns: FFIType.i32 },
    responsibility_spawnattrs_setdisclaim: {
      args: [FFIType.ptr, FFIType.i32],
      returns: FFIType.i32,
    },
    posix_spawn: {
      args: [FFIType.ptr, FFIType.ptr, FFIType.ptr, FFIType.ptr, FFIType.ptr, FFIType.ptr],
      returns: FFIType.i32,
    },
    waitpid: { args: [FFIType.i32, FFIType.ptr, FFIType.i32], returns: FFIType.i32 },
  }).symbols;
}

function spawnSelfDisclaimed(): number {
  const lib = libSystem();
  const attributes = new BigUint64Array(1);
  if (lib.posix_spawnattr_init(ptr(attributes)) !== 0)
    throw new Error("posix_spawnattr_init failed");
  if (lib.responsibility_spawnattrs_setdisclaim(ptr(attributes), 1) !== 0) {
    throw new Error("responsibility_spawnattrs_setdisclaim failed");
  }
  const runningCompiled = Bun.main.startsWith("/$bunfs/");
  const path = cString(process.execPath);
  const argv = [path, ...process.argv.slice(runningCompiled ? 2 : 1).map(cString)];
  const environment = Object.entries({ ...process.env, [DISCLAIMED_MARKER]: "1" }).map(
    ([key, value]) => cString(`${key}=${value}`),
  );
  const argvPointers = nullTerminatedPointers(argv);
  const environmentPointers = nullTerminatedPointers(environment);
  const pid = new Int32Array(1);
  const result = lib.posix_spawn(
    ptr(pid),
    ptr(path),
    null,
    ptr(attributes),
    ptr(argvPointers),
    ptr(environmentPointers),
  );
  if (result !== 0) throw new Error(`posix_spawn failed with ${result}`);
  return pid[0]!;
}

function superviseUntilChildExits(child: number): void {
  const lib = libSystem();
  const parent = process.ppid;
  for (const signal of FORWARDED_SIGNALS) {
    process.on(signal, () => process.kill(child, signal));
  }
  const status = new Int32Array(1);
  setInterval(() => {
    if (process.ppid !== parent) {
      process.kill(child, "SIGKILL");
      process.exit(1);
    }
    const waited = lib.waitpid(child, ptr(status), WNOHANG);
    if (waited === child) process.exit(exitCodeOf(status[0]!));
    if (waited === -1) process.exit(1);
  }, WATCH_INTERVAL_MS);
}

function exitCodeOf(waitStatus: number): number {
  const signal = waitStatus & 0x7f;
  return signal === 0 ? (waitStatus >> 8) & 0xff : 128 + signal;
}

function cString(text: string): Buffer {
  return Buffer.from(`${text}\0`);
}

function nullTerminatedPointers(buffers: Buffer[]): BigUint64Array {
  const pointers = new BigUint64Array(buffers.length + 1);
  buffers.forEach((buffer, index) => {
    pointers[index] = BigInt(ptr(buffer));
  });
  return pointers;
}
