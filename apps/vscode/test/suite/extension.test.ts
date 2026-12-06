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
import type { NewCodingToolApi } from "../../src/extension.js";

const live = process.env.NCT_LIVE === "1";
const EXTENSION_ID = "newcodingtool.newcodingtool-vscode";

suite(live ? "Phase 0 gate (live model)" : "Extension (mock backend)", () => {
  let mock: MockServer | undefined;
  let api: NewCodingToolApi;

  suiteSetup(async () => {
    const cfg = vscode.workspace.getConfiguration("newcodingtool");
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
    const ext = vscode.extensions.getExtension<NewCodingToolApi>(EXTENSION_ID);
    assert.ok(ext, `extension ${EXTENSION_ID} is installed`);
    api = await ext.activate();
  });

  suiteTeardown(async () => {
    await mock?.close();
  });

  test("registers its commands", async () => {
    const all = await vscode.commands.getCommands(true);
    for (const c of ["newcodingtool.ask", "newcodingtool.newChat", "newcodingtool.checkConnection", "newcodingtool.testAutocomplete", "newcodingtool.setApiKey"]) {
      assert.ok(all.includes(c), `${c} is registered`);
    }
  });

  test("opens the chat panel", async () => {
    await vscode.commands.executeCommand("newcodingtool.ask");
    await vscode.commands.executeCommand("newcodingtool.newChat");
  });

  test("connects to the backend", async () => {
    const r = await api.checkConnection();
    assert.equal(r.ok, true, r.detail);
    if (live) {
      const model = vscode.workspace.getConfiguration("newcodingtool").get<string>("chat.model")!;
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
