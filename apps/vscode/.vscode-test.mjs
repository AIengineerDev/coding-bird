import { defineConfig } from "@vscode/test-cli";

export default defineConfig({
  files: "out/test/**/*.test.cjs",
  version: process.env.VSCODE_TEST_VERSION ?? "stable",
  // A throwaway profile so the test never touches the developer's own settings or extensions.
  launchArgs: ["--disable-extensions"],
  mocha: { timeout: Number(process.env.NCT_TEST_TIMEOUT_MS ?? 300000) },
});
