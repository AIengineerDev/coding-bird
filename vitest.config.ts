import { defineConfig } from "vitest/config";

export default defineConfig({
  test: {
    include: ["packages/*/test/**/*.test.ts", "evals/test/**/*.test.ts", "apps/vscode/test/unit/**/*.test.ts"],
    environment: "node",
  },
});
