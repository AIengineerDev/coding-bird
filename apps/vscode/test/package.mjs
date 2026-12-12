// Install the actual VSIX into a throwaway profile, then run in a real extension host.
import { execFileSync } from "node:child_process";
import { mkdtempSync, mkdirSync, writeFileSync, rmSync, existsSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { downloadAndUnzipVSCode, resolveCliArgsFromVSCodeExecutablePath, runTests } from "@vscode/test-electron";

const vsix = resolve("coding-bird.vsix");
if (!existsSync(vsix)) throw new Error("Run pnpm package before pnpm test:package.");
const scratch = mkdtempSync(join(tmpdir(), "codingbird-package-"));
const executable = process.env.VSCODE_EXECUTABLE_PATH || await downloadAndUnzipVSCode(process.env.VSCODE_TEST_VERSION || "stable");
const userData = join(scratch, "profile");
const extensions = join(scratch, "extensions");
const workspace = join(scratch, "workspace");
const harness = join(scratch, "harness");
for (const dir of [userData, extensions, workspace, harness]) mkdirSync(dir);
writeFileSync(join(harness, "package.json"), JSON.stringify({ name: "codingbird-test-harness", publisher: "local-test", version: "0.0.1", engines: { vscode: "^1.95.0" } }));
writeFileSync(resolve("out/run-package.cjs"), `const Mocha = require('mocha');
const {readdirSync} = require('node:fs');
const {join} = require('node:path');
exports.run = () => new Promise((resolve, reject) => {
  const mocha = new Mocha({ui:'tdd',timeout:20000});
  for (const file of readdirSync(join(__dirname,'test')).filter(f=>f.endsWith('.test.cjs'))) mocha.addFile(join(__dirname,'test',file));
  mocha.run(failures => failures ? reject(new Error(failures+' extension tests failed')) : resolve());
});
`);
try {
  const [cli, ...args] = resolveCliArgsFromVSCodeExecutablePath(executable, { reuseMachineInstall: true });
  execFileSync(cli, [...args, "--user-data-dir", userData, "--extensions-dir", extensions, "--install-extension", vsix, "--force"], { stdio: "inherit", timeout: 60000 });
  await runTests({
    vscodeExecutablePath: executable,
    extensionDevelopmentPath: harness,
    extensionTestsPath: resolve("out/run-package.cjs"),
    launchArgs: [workspace, "--user-data-dir", userData, "--extensions-dir", extensions, "--disable-workspace-trust", "--skip-welcome", "--skip-release-notes"],
    extensionTestsEnv: { NCT_PACKAGE_TEST: "1" },
  });
} finally {
  rmSync(scratch, { recursive: true, force: true });
}
