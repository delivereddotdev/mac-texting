import { defineConfig } from "vite-plus";

const publicSurface = (folder: string) => ({
  group: [`**/${folder}/*`, `!**/${folder}/index.ts`, "!**/site/contract.ts"],
  message: `Import ${folder} through its index.ts. Everything else in that folder is private.`,
});

export default defineConfig({
  staged: {
    "*": "vp check --fix",
    "{*.{yaml,plist,example},.gitignore}": () => "vp lint",
  },
  fmt: {},
  lint: {
    jsPlugins: [
      { name: "vite-plus", specifier: "vite-plus/oxlint-plugin" },
      "./lint/no-comments.ts",
    ],
    rules: {
      "vite-plus/prefer-vite-plus-imports": "error",
      "app/no-comments": "error",
      "no-restricted-imports": [
        "error",
        { patterns: ["conversations", "brain", "imessage", "site"].map(publicSurface) },
      ],
    },
    options: { typeAware: true, typeCheck: true },
    overrides: [
      {
        files: ["src/brain/**"],
        rules: {
          "no-restricted-imports": [
            "error",
            {
              patterns: [
                {
                  group: ["**/conversations/**", "**/imessage/**", "**/site/**"],
                  message:
                    "The brain runs offline in evals, so it must not depend on the ledger, Messages or the site.",
                },
              ],
            },
          ],
        },
      },
    ],
  },
  test: {
    include: ["src/**/*.test.ts", "evals/**/*.test.ts", "dev/**/*.test.ts"],
    testTimeout: 20_000,
    silent: "passed-only",
  },
});
