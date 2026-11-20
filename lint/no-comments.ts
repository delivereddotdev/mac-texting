import { readdirSync, readFileSync } from "node:fs";
import { basename, extname, join, relative, resolve } from "node:path";
import { definePlugin, defineRule } from "vite-plus/lint/plugins";

const sweepAnchor = "vite.config.ts";
const foldersOutsideTheSweep = new Set(["node_modules", "data"]);
const hashCommentFiles = new Set([".yaml", ".example"]);
const markupCommentFiles = new Set([".plist"]);

const lineAt = (text: string, offset: number) => text.slice(0, offset).split("\n").length;

const hashLineOffsets = (text: string) =>
  [...text.matchAll(/^[ \t]*#/gm)].map((match) => match.index);

const markupCommentOffsets = (markup: string) =>
  [...markup.matchAll(/<!--/g)].map((match) => match.index);

function filesUnder(folder: string): string[] {
  return readdirSync(folder, { withFileTypes: true }).flatMap((entry) => {
    const path = join(folder, entry.name);
    if (!entry.isDirectory()) return [path];
    if (entry.name.startsWith(".") || foldersOutsideTheSweep.has(entry.name)) return [];
    return filesUnder(path);
  });
}

function commentLinesOxlintCannotSee(path: string): number[] {
  const extension = extname(path);
  const findOffsets =
    hashCommentFiles.has(extension) || basename(path) === ".gitignore"
      ? hashLineOffsets
      : markupCommentFiles.has(extension)
        ? markupCommentOffsets
        : undefined;
  if (!findOffsets) return [];
  const text = readFileSync(path, "utf8");
  return findOffsets(text).map((offset) => lineAt(text, offset));
}

const noComments = defineRule({
  meta: {
    messages: {
      comment:
        "Comments are banned in this repo. Say it in the code (a name, a type, a small function) or delete it.",
      elsewhere:
        "{{place}} has a comment. Comments are banned in this repo. Say it in the file's own content or delete it.",
    },
  },
  create(context) {
    const sweepProject = () => {
      const firstLine = { line: 1, column: 0 };
      for (const file of filesUnder(context.cwd)) {
        for (const line of commentLinesOxlintCannotSee(file)) {
          context.report({
            loc: { start: firstLine, end: firstLine },
            messageId: "elsewhere",
            data: { place: `${relative(context.cwd, file)}:${line}` },
          });
        }
      }
    };

    return {
      Program() {
        for (const comment of context.sourceCode.getAllComments()) {
          if (comment.type !== "Shebang")
            context.report({ loc: comment.loc, messageId: "comment" });
        }
        if (context.physicalFilename === resolve(context.cwd, sweepAnchor)) sweepProject();
      },
    };
  },
});

export default definePlugin({
  meta: { name: "app" },
  rules: { "no-comments": noComments },
});
