import { build, context } from "esbuild";
import { readdirSync } from "node:fs";

const args = new Set(process.argv.slice(2));
const production = args.has("--production");

/** @type {import('esbuild').BuildOptions} */
const common = {
  bundle: true,
  platform: "node",
  target: "node20",
  format: "cjs",
  external: ["vscode"],
  sourcemap: !production,
  minify: production,
  logLevel: "info",
};

if (args.has("--tests")) {
  // Integration tests run inside VS Code's extension host (mocha, CommonJS).
  const entries = readdirSync("test/suite").filter((f) => f.endsWith(".test.ts")).map((f) => `test/suite/${f}`);
  await build({ ...common, entryPoints: entries, outdir: "out/test", outExtension: { ".js": ".cjs" }, external: ["vscode", "mocha"] });
} else {
  const options = { ...common, entryPoints: ["src/extension.ts"], outfile: "dist/extension.cjs" };
  if (args.has("--watch")) await (await context(options)).watch();
  else await build(options);
}
