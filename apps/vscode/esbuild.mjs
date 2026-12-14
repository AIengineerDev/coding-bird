import { build, context } from "esbuild";
import { readdirSync, readFileSync, statSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { join } from "node:path";

const args = new Set(process.argv.slice(2));
const production = args.has("--production");

// Reject Marketplace-invalid icons before creating a release bundle.
if (production && !args.has("--tests")) {
  const directory = fileURLToPath(new URL(".", import.meta.url));
  const { icon } = JSON.parse(readFileSync(join(directory, "package.json"), "utf8"));
  if (typeof icon !== "string" || !icon) throw new Error("Missing 'icon' field in package.json");
  const info = statSync(join(directory, icon), { throwIfNoEntry: false });
  if (!info?.isFile()) throw new Error(`Extension icon is missing or not a file: ${icon}`);
  if (info.size > 1024 * 1024) {
    throw new Error(`Extension icon exceeds the Marketplace limit of 1024 KB: ${icon} (${info.size} bytes). Resize or compress it before packaging.`);
  }
}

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
