/** Real extension-host/editor checks; a deterministic transport stands in for webview clicks. */
import * as assert from "node:assert/strict";
import { existsSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import * as vscode from "vscode";
import { startMockServer, type MockServer, type MockServerOptions } from "@nct/providers/testing";
import { ChatViewProvider } from "../../src/chat.js";
import { Session } from "../../src/session.js";

type Message = { type: string; [key: string]: unknown };

suite("Release workflows (real VS Code host)", () => {
  let mock: MockServer;
  let session: Session;
  let panel: ChatViewProvider;
  let receive: (message: unknown) => void;
  let events: Message[];
  let react: ((message: Message) => void) | undefined;
  let secretsChanged: vscode.EventEmitter<vscode.SecretStorageChangeEvent>;
  const root = () => vscode.workspace.workspaceFolders![0]!.uri.fsPath;
  const disposable = () => new vscode.Disposable(() => {});

  async function setupPanel(options: MockServerOptions = {}, permissions = "ask", model = "mock-chat") {
    mock = await startMockServer({ models: ["mock-chat"], chatReply: "Done.", ...options });
    const cfg = vscode.workspace.getConfiguration("codingbird");
    for (const [key, value] of Object.entries({ provider: "ollama", endpoint: mock.url, "chat.model": model, "chat.agent": true, "chat.permissions": permissions })) {
      await cfg.update(key, value, vscode.ConfigurationTarget.Global);
    }
    secretsChanged = new vscode.EventEmitter<vscode.SecretStorageChangeEvent>();
    const secrets = { get: async () => undefined, store: async () => {}, delete: async () => {}, onDidChange: secretsChanged.event } as vscode.SecretStorage;
    session = new Session(secrets);
    panel = new ChatViewProvider(vscode.extensions.getExtension("aiengineerdev.coding-bird")!.extensionUri, session);
    events = [];
    react = undefined;
    panel.resolveWebviewView({
      webview: {
        options: {}, html: "", cspSource: "vscode-webview:",
        asWebviewUri: (uri: vscode.Uri) => uri,
        onDidReceiveMessage: (fn: (m: unknown) => void) => { receive = fn; return disposable(); },
        postMessage: async (message: Message) => { events.push(message); queueMicrotask(() => react?.(message)); return true; },
      },
      onDidDispose: () => disposable(),
    } as unknown as vscode.WebviewView);
  }

  async function waitFor(type: string) {
    const until = Date.now() + 10000;
    while (!events.some((e) => e.type === type)) {
      if (Date.now() > until) assert.fail(`No ${type}: ${JSON.stringify(events)}`);
      await new Promise((r) => setTimeout(r, 20));
    }
    return events.find((e) => e.type === type)!;
  }
  const send = (text: string) => receive({ type: "send", text, includeSelection: false });

  teardown(async () => {
    panel?.dispose(); session?.dispose(); secretsChanged?.dispose(); await mock?.close();
  });

  test("New clears the view and History resumes the previous chat", async () => {
    await setupPanel();
    send("Explain a binary tree");
    await waitFor("done");
    events.length = 0;
    receive({ type: "clear" });
    await waitFor("cleared");
    const recent = await waitFor("recent");
    assert.equal((recent.chats as { title: string }[])[0]!.title, "Explain a binary tree");
    receive({ type: "history" });
    await new Promise(resolve => setTimeout(resolve, 500));
    await vscode.commands.executeCommand("workbench.action.acceptSelectedQuickOpenItem");
    const restored = await waitFor("restore");
    assert.deepEqual(restored.turns, [{ question: "Explain a binary tree", answer: "Done.", model: "mock-chat" }]);
    send("Give an example");
    await waitFor("done");
    const requests = mock.requests.filter(r => r.path === "/api/chat");
    assert.match(JSON.stringify(requests.at(-1)), /Explain a binary tree/);
  });

  test("onboarding reports a missing selection without sending inference", async () => {
    await setupPanel({}, "ask", ""); send("Hello");
    assert.match(String((await waitFor("error")).message), /Choose an installed model/);
    assert.equal(mock.requests.filter((r) => r.path === "/api/chat").length, 0);
  });

  test("missing installed model produces an actionable error", async () => {
    await setupPanel({}, "ask", "missing-model"); send("Hello");
    assert.match(String((await waitFor("error")).message), /missing-model/);
  });

  test("planning blocks unsolicited file and shell calls even in Auto", async () => {
    const path = "must-not-exist.txt";
    await setupPanel({ toolCalls: [
      { name: "write_file", arguments: { path, content: "unexpected" } },
      { name: "run_command", arguments: { command: "echo planning-command" } },
    ] }, "auto");
    send("Plan only: create a file and test the project. Do not edit files."); await waitFor("done");
    assert.equal(existsSync(join(root(), path)), false);
    assert.equal(events.some((e) => e.type === "approval"), false);
    assert.equal(events.filter((e) => e.type === "toolResult" && e.ok === false).length, 2);
    const body = mock.requests.find((r) => r.path === "/api/chat")!.body as { tools: { function: { name: string } }[] };
    assert.ok(body.tools.every((t) => !["write_file", "edit_file", "run_command"].includes(t.function.name)));
  });

  test("approval denial leaves the file unchanged", async () => {
    const path = "denied.txt";
    await setupPanel({ toolCalls: [{ name: "write_file", arguments: { path, content: "no" } }] });
    react = (m) => { if (m.type === "approval") receive({ type: "approve", id: m.id, decision: "deny" }); };
    send("Create denied.txt"); await waitFor("done");
    assert.ok(events.some((m) => m.type === "approval")); assert.equal(existsSync(join(root(), path)), false);
  });

  test("approved edit is saved and can be undone in the editor", async () => {
    const path = join(root(), "undo.txt"); writeFileSync(path, "before\n");
    const doc = await vscode.workspace.openTextDocument(path); await vscode.window.showTextDocument(doc);
    await setupPanel({ toolCalls: [{ name: "edit_file", arguments: { path: "undo.txt", old_text: "before", new_text: "after" } }] });
    react = (m) => { if (m.type === "approval") receive({ type: "approve", id: m.id, decision: "allow" }); };
    send("Change undo.txt from before to after"); await waitFor("done");
    assert.equal(doc.getText(), "after\n"); assert.equal(doc.isDirty, false);
    await vscode.commands.executeCommand("undo"); assert.equal(doc.getText(), "before\n"); await doc.save();
  });

  test("Stop cancels a pending approval without applying it", async () => {
    const path = "cancelled.txt";
    await setupPanel({ toolCalls: [{ name: "write_file", arguments: { path, content: "no" } }] });
    react = (m) => { if (m.type === "approval") receive({ type: "stop" }); };
    send("Create cancelled.txt"); const done = await waitFor("done");
    assert.equal(done.stopped, true); assert.equal(existsSync(join(root(), path)), false);
  });
});
