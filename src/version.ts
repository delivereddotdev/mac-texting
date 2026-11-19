import { createHash } from "node:crypto";
import { readdirSync, readFileSync, statSync } from "node:fs";
import { join } from "node:path";
import { fileURLToPath } from "node:url";

export type TreeFile = { path: string; text: string };

export function readTree(dir: string): TreeFile[] {
  return readdirSync(dir, { recursive: true, encoding: "utf8" })
    .map((path) => path.split("\\").join("/"))
    .filter((path) => statSync(join(dir, path)).isFile())
    .sort()
    .map((path) => ({ path, text: readFileSync(join(dir, path), "utf8") }));
}

export function contentHash(files: readonly TreeFile[]): string {
  const hash = createHash("sha256");
  for (const file of files) hash.update(`${file.path}\0${file.text}\0`);
  return hash.digest("hex").slice(0, 12);
}

let code: string | null = null;

export function codeVersion(): string {
  code ??= `c-${contentHash(
    readTree(fileURLToPath(new URL(".", import.meta.url))).filter(
      (file) => !file.path.endsWith(".test.ts"),
    ),
  )}`;
  return code;
}
