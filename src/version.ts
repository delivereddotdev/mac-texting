import { createHash } from "node:crypto";
import { readdirSync, readFileSync, statSync } from "node:fs";
import { join } from "node:path";
import { fileURLToPath } from "node:url";

export type TreeFile = { path: string; text: string };

/** Every file under `dir`, with paths relative to it using "/", in path order. */
export function readTree(dir: string): TreeFile[] {
  return readdirSync(dir, { recursive: true, encoding: "utf8" })
    .map((path) => path.split("\\").join("/"))
    .filter((path) => statSync(join(dir, path)).isFile())
    .sort()
    .map((path) => ({ path, text: readFileSync(join(dir, path), "utf8") }));
}

/** The first 12 hex of a sha256 over the files' paths and contents. Same files, same hash, on any machine. */
export function contentHash(files: readonly TreeFile[]): string {
  const hash = createHash("sha256");
  for (const file of files) hash.update(`${file.path}\0${file.text}\0`);
  return hash.digest("hex").slice(0, 12);
}

let code: string | null = null;

/**
 * The version of the running service: "c-" + a content hash of src/, tests left out. A content
 * hash rather than a git commit, because the repo reaches the Mac Mini by hand and may have no .git.
 */
export function codeVersion(): string {
  code ??= `c-${contentHash(
    readTree(fileURLToPath(new URL(".", import.meta.url))).filter(
      (file) => !file.path.endsWith(".test.ts"),
    ),
  )}`;
  return code;
}
