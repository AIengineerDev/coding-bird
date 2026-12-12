import { mkdirSync } from "node:fs";
import { resolve } from "node:path";
import { defineConfig } from "@vscode/test-cli";

const workspace = resolve(".vscode-test/workspace");
mkdirSync(workspace, { recursive: true });

export default defineConfig({
  files: "out/test/**/*.test.cjs",
  version: process.env.VSCODE_TEST_VERSION ?? "stable",
  // A throwaway profile so the test never touches the developer's own settings or extensions.
  launchArgs: [workspace, "--disable-extensions", "--disable-workspace-trust"],
  mocha: { timeout: Number(process.env.NCT_TEST_TIMEOUT_MS ?? 300000) },
});
