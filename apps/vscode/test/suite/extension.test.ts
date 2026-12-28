/**
 * Runs inside a real VS Code instance (via @vscode/test-cli).
 *
 * By default it starts a mock backend so CI needs no model. Set NCT_LIVE=1 to run the
 * phase 0 gate against a real local model instead:
 *   NCT_LIVE=1 NCT_PROVIDER=ollama NCT_CHAT_MODEL=gpt-oss:20b pnpm test:vscode
 */
import * as assert from "node:assert/strict";
import * as vscode from "vscode";
import { startMockServer, type MockServer } from "@nct/providers/testing";
import extensionManifest from "../../package.json" with { type: "json" };
import type { CodingBirdApi } from "../../src/extension.js";

const live = process.env.NCT_LIVE === "1";
const EXTENSION_ID = "aiengineerdev.coding-bird";

suite(live ? "Phase 0 gate (live model)" : "Extension (mock backend)", () => {
  let mock: MockServer | undefined;
  let api: CodingBirdApi;

  suiteSetup(async () => {
    const cfg = vscode.workspace.getConfiguration("codingbird");
    const target = vscode.ConfigurationTarget.Global;
    if (live) {
      await cfg.update("provider", process.env.NCT_PROVIDER ?? "ollama", target);
      await cfg.update("endpoint", process.env.NCT_ENDPOINT ?? "", target);
      await cfg.update("chat.model", process.env.NCT_CHAT_MODEL ?? "gpt-oss:20b", target);
    } else {
      mock = await startMockServer({ models: ["mock-chat"], chatReply: "Hello from the mock model." });
      await cfg.update("provider", "ollama", target);
      await cfg.update("endpoint", mock.url, target);
      await cfg.update("chat.model", "mock-chat", target);
    }
    const ext = vscode.extensions.getExtension<CodingBirdApi>(EXTENSION_ID);
    assert.ok(ext, `extension ${EXTENSION_ID} is installed`);
    api = await ext.activate();
    if (process.env.NCT_PACKAGE_TEST === "1") {
      assert.equal(ext.packageJSON.version, extensionManifest.version);
      assert.ok(ext.extensionPath.includes("extensions"), "testing the installed VSIX, not the source checkout");
      for (const asset of ["dist/extension.cjs", "media/chat.js", "media/chat.css", "images/icon.png"]) {
        await vscode.workspace.fs.stat(vscode.Uri.joinPath(ext.extensionUri, asset));
      }
    }
  });

  suiteTeardown(async () => {
    await mock?.close();
  });

  test("registers its commands", async () => {
    const all = await vscode.commands.getCommands(true);
    for (const c of ["codingbird.ask", "codingbird.newChat", "codingbird.history", "codingbird.checkConnection", "codingbird.testAutocomplete", "codingbird.setApiKey"]) {
      assert.ok(all.includes(c), `${c} is registered`);
    }
  });

  test("opens the chat panel", async () => {
    await vscode.commands.executeCommand("codingbird.ask");
    await vscode.commands.executeCommand("codingbird.newChat");
  });

  test("connects to the backend", async () => {
    const r = await api.checkConnection();
    assert.equal(r.ok, true, r.detail);
    if (live) {
      const model = vscode.workspace.getConfiguration("codingbird").get<string>("chat.model")!;
      assert.ok(r.models.includes(model), `model ${model} is available; found: ${r.models.join(", ")}`);
    }
  });

  test("returns a chat reply", async () => {
    const started = Date.now();
    const reply = await api.ask("Reply with one short sentence that contains the word 'ready'.");
    console.log(`[gate] reply in ${Date.now() - started} ms: ${JSON.stringify(reply.slice(0, 200))}`);
    assert.ok(reply.trim().length > 0, "reply is not empty");
    if (!live) assert.equal(reply, "Hello from the mock model.");
  });
});
