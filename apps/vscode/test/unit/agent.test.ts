import { execFileSync } from "node:child_process";
import { mkdirSync, mkdtempSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { createProvider, ProviderError, type ChatMessage, type ChatRequest, type Provider } from "@nct/providers";
import { startMockServer } from "@nct/providers/testing";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { compact, isMalformedToolCall, looksCutOff, runAgent, stepThink, systemPrompt, topLevel, wrapUpStep } from "../../src/agent/agent.js";
import { formatStandards, loadStandards } from "../../src/agent/standards.js";
import { editPreview, isRiskyCommand, isRiskyInChat, isScratchCleanup, needsApproval } from "../../src/agent/approval.js";
import { checkRef, dropNoise, findNestedRepos, globToRegExp, isSensitive, pickAgentRoot, WorkspaceTools } from "../../src/agent/workspace.js";
import { readFileSync, existsSync } from "node:fs";

let root: string;
let outside: string;

function write(rel: string, text: string) {
  mkdirSync(dirname(join(root, rel)), { recursive: true });
  writeFileSync(join(root, rel), text);
}

function git(...args: string[]) {
  execFileSync("git", ["-c", "user.email=t@t", "-c", "user.name=t", ...args], { cwd: root, stdio: "pipe" });
}

beforeAll(() => {
  root = mkdtempSync(join(tmpdir(), "nct-agent-"));
  outside = mkdtempSync(join(tmpdir(), "nct-outside-"));
  writeFileSync(join(outside, "secret.txt"), "outside");
  write("CLAUDE.md", "# Rules\nUse named exports. No default exports.\n");
  write(".github/copilot-instructions.md", "Prefer async/await.\n");
  write("src/app/CLAUDE.md", "App router rules.\n");
  write("package.json", JSON.stringify({ packageManager: "pnpm@10.0.0", scripts: { lint: "eslint .", test: "vitest run" } }));
  write("eslint.config.mjs", "export default [];\n");
  write("tsconfig.json", "{}\n");
  write("src/app/page.tsx", "export function Page() {\n  return <main>Hello</main>;\n}\n");
  write("src/lib/math.ts", Array.from({ length: 900 }, (_, i) => `export const v${i} = ${i};`).join("\n") + "\n");
  write(".env", "API_KEY=supersecret\n");
  write(".env.example", "API_KEY=\n");
  write(".gitignore", "node_modules/\n");
  write("node_modules/pkg/index.js", "ignored\n");
  git("init", "-q", "-b", "main");
  git("add", "-A");
  git("commit", "-qm", "init");
  git("checkout", "-qb", "feature/greeting");
  write("src/app/page.tsx", "export default function Page() {\n  return <main>Hello, world</main>;\n}\n");
  git("commit", "-qam", "change greeting");
  write("src/app/new.ts", "export const fresh = true;\n");
  write("src/lib/math.ts", "export const v0 = 1;\n");
  symlinkSync(outside, join(root, "escape"));
});

afterAll(() => {
  rmSync(root, { recursive: true, force: true });
  rmSync(outside, { recursive: true, force: true });
});

const tools = () => new WorkspaceTools({ root });

describe("workspace tools", () => {
  it("lists files, honouring .gitignore", async () => {
    const out = await tools().run("list_files", {});
    expect(out.ok).toBe(true);
    expect(out.text).toContain("src/app/page.tsx");
    expect(out.text).toContain("src/app/new.ts");
    expect(out.text).not.toContain("node_modules");
  });

  it("filters by glob", async () => {
    const out = await tools().run("list_files", { pattern: "*.tsx" });
    expect(out.text.trim()).toBe("src/app/page.tsx");
    const scoped = await tools().run("list_files", { path: "src/lib" });
    expect(scoped.text.trim()).toBe("src/lib/math.ts");
  });

  it("reads files with line numbers and pages long ones", async () => {
    const out = await tools().run("read_file", { path: "src/app/page.tsx" });
    expect(out.text).toContain("1  export default function Page()");
    const big = await tools().run("read_file", { path: "/src/app/page.tsx", start_line: 2, end_line: 2 });
    expect(big.text).toContain("lines 2-2 of 3");
  });

  it("refuses paths outside the workspace and secret files", async () => {
    expect((await tools().run("read_file", { path: "../etc/passwd" })).ok).toBe(false);
    expect((await tools().run("read_file", { path: "escape/secret.txt" })).text).toMatch(/outside the workspace/);
    const env = await tools().run("read_file", { path: ".env" });
    expect(env.ok).toBe(false);
    expect(env.text).not.toContain("supersecret");
    expect((await tools().run("read_file", { path: ".env.example" })).ok).toBe(true);
    expect((await tools().run("search", { pattern: "supersecret" })).text).toMatch(/No matches/);
  });

  it("searches with a regular expression", async () => {
    const out = await tools().run("search", { pattern: "export (default )?function", glob: "*.tsx" });
    expect(out.text).toContain("src/app/page.tsx:1:");
    expect((await tools().run("search", { pattern: "(" })).ok).toBe(false);
  });

  it("reports git status with the base branch", async () => {
    const out = await tools().run("git_status", {});
    expect(out.text).toContain("Branch: feature/greeting");
    expect(out.text).toContain("Base: main; this branch has 1 commit(s)");
    expect(out.text).toContain("src/app/new.ts");
  });

  it("diffs the branch against its base, uncommitted changes included", async () => {
    const out = await tools().run("git_diff", {});
    expect(out.text).toContain("since it left main");
    expect(out.text).toContain("+export default function Page()");
    expect(out.text).toContain("+export const v0 = 1;");
    expect(out.text).toContain("Untracked new files");
    expect(out.text).toContain("src/app/new.ts");
    const one = await tools().run("git_diff", { path: "src/app/page.tsx", stat_only: true });
    expect(one.text).toContain("page.tsx");
    expect(one.text).not.toContain("math.ts");
  });

  it("falls back to a summary when the diff is too long", async () => {
    const small = new WorkspaceTools({ root, maxResultChars: 2_000 });
    const out = await small.run("git_diff", {});
    expect(out.text).toContain("too long for one result");
    expect(out.text).toContain("math.ts");
  });

  it("shows the branch's commits", async () => {
    const out = await tools().run("git_log", {});
    expect(out.text).toContain("change greeting");
    expect(out.text).not.toContain("init");
  });

  it("rejects refs that git could read as options", async () => {
    expect(() => checkRef("--output=/tmp/x")).toThrow();
    expect(() => checkRef("main; rm -rf /")).toThrow();
    expect(checkRef("main..HEAD")).toBe("main..HEAD");
    expect((await tools().run("git_show", { commit: "--help" })).ok).toBe(false);
  });

  it("reports unknown tools and missing arguments as errors for the model", async () => {
    expect((await tools().run("rm_rf", {})).text).toMatch(/no tool named/);
    expect((await tools().run("read_file", {})).text).toMatch(/path argument is required/);
  });
});

describe("helpers", () => {
  it("matches globs", () => {
    expect(globToRegExp("**/*.ts").test("a/b/c.ts")).toBe(true);
    expect(globToRegExp("**/*.ts").test("c.ts")).toBe(true);
    expect(globToRegExp("src/*.ts").test("src/a/b.ts")).toBe(false);
    expect(globToRegExp("*.{ts,tsx}").test("a.tsx")).toBe(true);
  });

  it("matches glob character classes", () => {
    expect(globToRegExp("*.[jt]s").test("a.ts")).toBe(true);
    expect(globToRegExp("*.[jt]s").test("a.tsx")).toBe(false);
    expect(globToRegExp("data[0-9].txt").test("data1.txt")).toBe(true);
    expect(globToRegExp("data[0-9].txt").test("data10.txt")).toBe(false);
    expect(globToRegExp("file[!0-9].txt").test("filea.txt")).toBe(true);
    expect(globToRegExp("file[!0-9].txt").test("file5.txt")).toBe(false);
    expect(globToRegExp("[.]env").test(".env")).toBe(true);
    expect(globToRegExp("[.]env").test("xenv")).toBe(false);
  });

  it("flags secret files", () => {
    for (const f of [".env", ".env.local", "certs/server.key", "id_rsa", "serviceAccount.json", "x-firebase-adminsdk-abc.json"]) {
      expect(isSensitive(f), f).toBe(true);
    }
    for (const f of [".env.example", "src/env.ts", "keys.ts", "README.md"]) expect(isSensitive(f), f).toBe(false);
  });
});

describe("standards", () => {
  it("loads instruction files and lists nested ones and configs", async () => {
    const files = await tools().files();
    const s = await loadStandards(root, files);
    expect(s.instructions.map((f) => f.path)).toEqual(["CLAUDE.md", ".github/copilot-instructions.md"]);
    expect(s.nested).toEqual(["src/app/CLAUDE.md"]);
    expect(s.configs).toEqual(expect.arrayContaining(["eslint.config.mjs", "tsconfig.json"]));
    expect(s.packageManager).toBe("pnpm@10.0.0");
    const text = formatStandards(s);
    expect(text).toContain("No default exports");
    expect(text).toContain("- lint: eslint .");
  });

  it("cuts instruction files to the budget", async () => {
    const s = await loadStandards(root, ["CLAUDE.md"], { totalChars: 10_000, fileChars: 10 });
    expect(s.instructions[0]).toMatchObject({ truncated: true, content: "# Rules\nUs" });
  });

  it("builds a system prompt with environment and instructions", async () => {
    const t = tools();
    const files = await t.files();
    const prompt = systemPrompt({
      workspaceName: "demo",
      root,
      otherFolders: [],
      git: await t.gitInfo(),
      topLevel: topLevel(files),
      fileCount: files.length,
      standards: await loadStandards(root, files),
      toolsEnabled: true,
      date: "2026-12-06",
    });
    expect(prompt).toContain("Never ask the user to paste code");
    expect(prompt).toContain("Git branch: feature/greeting");
    expect(prompt).toContain("Base branch: main, 1 commit(s) ahead");
    expect(prompt).toContain('<file path="CLAUDE.md">');
    expect(prompt).toContain("Top level: .github/, src/");
  });
});

describe("agent loop", () => {
  it("runs the tool the model calls and returns the final answer", async () => {
    const srv = await startMockServer({
      chatReply: "page.tsx now uses a default export, which breaks the CLAUDE.md rule.",
      toolCalls: [{ name: "read_file", arguments: { path: "src/app/page.tsx" } }],
    });
    try {
      const messages: ChatMessage[] = [
        { role: "system", content: "sys" },
        { role: "user", content: "review" },
      ];
      const seen: string[] = [];
      const result = await runAgent({
        provider: createProvider({ kind: "ollama", baseUrl: srv.url }),
        request: { model: "test-model", contextTokens: 8192 },
        messages,
        tools: tools(),
        maxSteps: 5,
        events: {
          onToolCall: (c) => seen.push(`call ${c.name}`),
          onToolResult: (_c, out) => seen.push(`result ${out.summary}`),
        },
      });
      expect(result.text).toContain("default export");
      expect(result.steps).toBe(2);
      expect(result.toolCalls).toBe(1);
      expect(seen).toEqual(["call read_file", "result 3 lines"]);
      expect(messages.map((m) => m.role)).toEqual(["system", "user", "assistant", "tool", "assistant"]);
      expect(messages[3]!.content).toContain("export default function Page()");
    } finally {
      await srv.close();
    }
  });

  it("makes the model answer without tools once the step limit is reached", async () => {
    // With maxSteps 0 the first request already goes out without tools, so the model must answer in text.
    const srv = await startMockServer({ chatReply: "Answer.", toolCalls: [{ name: "git_status", arguments: {} }] });
    try {
      const messages: ChatMessage[] = [{ role: "system", content: "s" }, { role: "user", content: "q" }];
      const result = await runAgent({
        provider: createProvider({ kind: "openai", baseUrl: `${srv.url}/v1` }),
        request: { model: "test-model" },
        messages,
        tools: tools(),
        maxSteps: 0,
      });
      expect(result.text).toBe("Answer.");
      expect((srv.requests.at(-1)!.body as { tools?: unknown }).tools).toBeUndefined();
    } finally {
      await srv.close();
    }
  });

  it("tells the model to wrap up at three quarters of the budget and reports hitting the limit", async () => {
    // A model that calls a tool whenever it may: it only stops when the loop takes the tools away.
    const seen: ChatRequest[] = [];
    const busy = {
      kind: "ollama",
      baseUrl: "http://mock",
      async *chat(req: ChatRequest) {
        seen.push({ ...req, messages: [...req.messages] });
        if (req.tools) req.onToolCalls?.([{ id: `c${seen.length}`, name: "git_status", arguments: {}, rawArguments: "{}" }]);
        else yield "Done.";
      },
    } as unknown as Provider;
    const messages: ChatMessage[] = [{ role: "system", content: "s" }, { role: "user", content: "q" }];
    const result = await runAgent({ provider: busy, request: { model: "m" }, messages, tools: tools(), maxSteps: 8 });
    expect(result.hitStepLimit).toBe(true);
    expect(result.text).toBe("Done.");
    expect(result.steps).toBe(9);
    expect(wrapUpStep(8)).toBe(7);
    const notes = messages.filter((m) => m.role === "user").map((m) => m.content);
    expect(notes).toHaveLength(3);
    expect(notes[1]).toMatch(/used 6 of 8 tool steps.*2 are left.*run the project's checks/s);
    expect(notes[2]).toMatch(/used 8 tool steps/);
    // The wrap-up note goes in before the 7th request, once.
    expect(seen.at(5)!.messages.some((m) => m.content.includes("Wrap up"))).toBe(false);
    expect(seen.at(6)!.messages.at(-1)!.content).toContain("Wrap up");
  });

  it("thinks only where it pays off in adaptive mode", async () => {
    const thinkFlags: ChatRequest["think"][] = [];
    let n = 0;
    const busy = {
      kind: "ollama",
      baseUrl: "http://mock",
      async *chat(req: ChatRequest) {
        n++;
        thinkFlags.push(req.think);
        req.onThinking?.("plan");
        // Step 2 reads a file that does not exist, so its tool result fails.
        const call = n === 2 ? { name: "read_file", arguments: { path: "missing.ts" } } : { name: "git_status", arguments: {} };
        if (req.tools) req.onToolCalls?.([{ id: `c${n}`, ...call, rawArguments: JSON.stringify(call.arguments) }]);
        else yield "Done.";
      },
    } as unknown as Provider;
    const messages: ChatMessage[] = [{ role: "system", content: "s" }, { role: "user", content: "q" }];
    const result = await runAgent({ provider: busy, request: { model: "m", think: true }, messages, tools: tools(), maxSteps: 8, thinking: "adaptive" });
    // First step, after the failure (3), wrap-up (7), and the forced answer (9).
    expect(thinkFlags).toEqual([true, false, true, false, false, false, true, false, true]);
    expect(result.usage.thinkingSteps).toBe(4);
    // History stays append-only so the backend can reuse its cached prefix: no earlier message is changed.
    expect(messages.filter((m) => m.thinking).length).toBe(9);

    thinkFlags.length = 0;
    n = 0;
    await runAgent({ provider: busy, request: { model: "m", think: false }, messages: [{ role: "user", content: "q" }], tools: tools(), maxSteps: 2, thinking: "adaptive" });
    expect(thinkFlags.every((t) => t === false)).toBe(true);
  });

  it("totals reasoning, prefill and decode over all steps", async () => {
    const stepUsage: number[] = [];
    const busy = {
      kind: "ollama",
      baseUrl: "http://mock",
      async *chat(req: ChatRequest) {
        req.onThinking?.("plan");
        if (req.tools) req.onToolCalls?.([{ id: "c", name: "git_status", arguments: {}, rawArguments: "{}" }]);
        else yield "Done.";
        req.onUsage?.({ promptTokens: 10, outputTokens: 5, prefillMs: 100, decodeMs: 250 });
      },
    } as unknown as Provider;
    const result = await runAgent({
      provider: busy,
      request: { model: "m", think: "medium" },
      messages: [{ role: "system", content: "s" }, { role: "user", content: "q" }],
      tools: tools(),
      maxSteps: 2,
      events: { onStepUsage: (step) => stepUsage.push(step) },
    });
    expect(result.usage).toMatchObject({ thinkingSteps: 3, thinkingChars: 12, prefillMs: 300, decodeMs: 750 });
    expect(stepUsage).toEqual([1, 2, 3]);
  });

  it("picks each step's think value from the mode", () => {
    expect(stepThink(true, "always", false)).toBe(true);
    expect(stepThink(true, "adaptive", false)).toBe(false);
    expect(stepThink(true, "adaptive", true)).toBe(true);
    expect(stepThink("medium", "adaptive", false)).toBe(false);
    expect(stepThink(false, "always", true)).toBe(false);
    expect(stepThink(undefined, "adaptive", false)).toBeUndefined();
    expect(stepThink("medium", "always", true)).toBe("medium");
  });

  it("asks the model to resend a tool call the backend could not parse", async () => {
    let n = 0;
    const flaky = {
      kind: "ollama",
      baseUrl: "http://mock",
      async *chat(req: ChatRequest) {
        n++;
        if (n === 1) throw new ProviderError("http_error", "Ollama: XML syntax error on line 3: element <function> closed by </parameter>");
        if (n === 2) {
          // The backend dropped the call and kept only the announcement.
          yield "All checks pass. Let me review the final diff:\n";
          return;
        }
        if (n === 3) req.onToolCalls?.([{ id: "c3", name: "git_status", arguments: {}, rawArguments: "{}" }]);
        else yield "Done.";
      },
    } as unknown as Provider;
    const messages: ChatMessage[] = [{ role: "system", content: "s" }, { role: "user", content: "q" }];
    const result = await runAgent({ provider: flaky, request: { model: "m" }, messages, tools: tools(), maxSteps: 10 });
    expect(result.text).toBe("Done.");
    expect(result.toolCalls).toBe(1);
    expect(messages.filter((m) => m.role === "user" && m.content.includes("did not come through"))).toHaveLength(2);
  });

  it("gives up after a few malformed tool calls and leaves other errors alone", async () => {
    const broken = {
      kind: "ollama",
      baseUrl: "http://mock",
      async *chat() {
        throw new ProviderError("http_error", "Ollama: XML syntax error on line 1");
      },
    } as unknown as Provider;
    await expect(runAgent({ provider: broken, request: { model: "m" }, messages: [{ role: "user", content: "q" }], tools: tools(), maxSteps: 10 })).rejects.toThrow(/XML syntax/);
    expect(isMalformedToolCall(new ProviderError("http_error", "Ollama: XML syntax error on line 3"))).toBe(true);
    expect(isMalformedToolCall(new ProviderError("http_error", "Ollama: model failed to load"))).toBe(false);
    expect(isMalformedToolCall(new ProviderError("timeout", "Ollama sent nothing for 120 s."))).toBe(false);
    expect(looksCutOff("Let me check the tests:\n")).toBe(true);
    expect(looksCutOff("Fixed the retry loop and checked it with pnpm test.")).toBe(false);
  });

  it("does not report the limit when the model answers in time", async () => {
    const quick = {
      kind: "ollama",
      baseUrl: "http://mock",
      async *chat() {
        yield "Answer.";
      },
    } as unknown as Provider;
    const result = await runAgent({ provider: quick, request: { model: "m" }, messages: [{ role: "user", content: "q" }], tools: tools(), maxSteps: 4 });
    expect(result).toMatchObject({ hitStepLimit: false, steps: 1, text: "Answer." });
    expect(wrapUpStep(4)).toBeUndefined();
  });

  it("states the step budget in the system prompt", () => {
    const base = { workspaceName: "w", root, otherFolders: [], git: undefined, topLevel: [], fileCount: 0, standards: { instructions: [], nested: [], configs: [], scripts: {}, packageManager: undefined }, toolsEnabled: true, canWrite: true, date: "2026-12-07" };
    expect(systemPrompt({ ...base, maxSteps: 60 })).toContain("You have 60 tool steps per message");
    expect(systemPrompt(base)).not.toContain("tool steps per message");
  });

  it("points at an identical earlier result instead of repeating it", async () => {
    write("src/big.ts", Array.from({ length: 40 }, (_, i) => `export const value${i} = ${i};`).join("\n"));
    let n = 0;
    const provider = {
      kind: "ollama",
      baseUrl: "http://fake",
      async *chat(req: ChatRequest) {
        n++;
        if (n <= 2 && req.tools) {
          req.onToolCalls?.([{ id: `c${n}`, name: "read_file", arguments: { path: "src/big.ts" }, rawArguments: "" }]);
          return;
        }
        yield "done";
      },
    } as unknown as Provider;
    const messages: ChatMessage[] = [{ role: "system", content: "s" }, { role: "user", content: "q" }];
    const result = await runAgent({ provider, request: { model: "m" }, messages, tools: tools(), maxSteps: 10 });
    const results = messages.filter((m) => m.role === "tool");
    expect(results[0]!.content).toContain("value39");
    expect(results[1]!.content).toMatch(/^\[Same output as your earlier read_file call/);
    expect(result.usage.dedupedResults).toBe(1);
  });

  it("elides old tool results when the context fills up", () => {
    const big = "x".repeat(20_000);
    const messages: ChatMessage[] = [
      { role: "system", content: "s" },
      { role: "user", content: "q" },
      { role: "assistant", content: "", thinking: "t".repeat(5_000) },
      { role: "tool", content: big, toolName: "read_file" },
      { role: "tool", content: big, toolName: "search" },
      { role: "assistant", content: "" },
      { role: "tool", content: "recent", toolName: "read_file" },
      { role: "assistant", content: "" },
      { role: "tool", content: "recent", toolName: "read_file" },
      { role: "assistant", content: "a" },
      { role: "user", content: "q2" },
    ];
    expect(compact(messages, 10_000)).toBeGreaterThan(0);
    expect(messages[3]!.content).toMatch(/^\[Elided.*read_file/);
    expect(messages[2]!.thinking).toBeUndefined();
    expect(messages[8]!.content).toBe("recent");
    expect(compact(messages, 1_000_000)).toBe(0);
  });
});

describe("changes", () => {
  const writer = () => new WorkspaceTools({ root, write: true });

  it("offers write tools only when asked", () => {
    expect(tools().specs.map((t) => t.name)).not.toContain("edit_file");
    expect(writer().specs.map((t) => t.name)).toEqual(expect.arrayContaining(["edit_file", "write_file", "run_command"]));
  });

  it("refuses write tools in a read-only conversation", async () => {
    expect((await tools().run("write_file", { path: "x.txt", content: "x" })).text).toMatch(/read-only/);
  });

  it("edits a file when old_text occurs exactly once", async () => {
    write("src/edit-me.ts", "const a = 1;\nconst b = 2;\nconst c = 1;\n");
    const t = writer();
    const ok = await t.run("edit_file", { path: "src/edit-me.ts", old_text: "const b = 2;", new_text: "const b = 3;" });
    expect(ok.ok).toBe(true);
    expect(readFileSync(join(root, "src/edit-me.ts"), "utf8")).toBe("const a = 1;\nconst b = 3;\nconst c = 1;\n");
    const twice = await t.run("edit_file", { path: "src/edit-me.ts", old_text: "= 1;", new_text: "= 9;" });
    expect(twice.text).toMatch(/occurs 2 times/);
    const missing = await t.run("edit_file", { path: "src/edit-me.ts", old_text: "const b = 3;\nconst d = 1;", new_text: "" });
    expect(missing.text).toMatch(/not found.*first line matches line 2, but line 3 differs/s);
  });

  it("creates files and refuses secrets and paths outside", async () => {
    const t = writer();
    expect((await t.run("write_file", { path: "src/new/dir/file.ts", content: "export {};\n" })).ok).toBe(true);
    expect(existsSync(join(root, "src/new/dir/file.ts"))).toBe(true);
    expect((await t.run("write_file", { path: ".env.local", content: "X=1" })).ok).toBe(false);
    expect((await t.run("write_file", { path: "../evil.txt", content: "x" })).ok).toBe(false);
    expect((await t.run("write_file", { path: "escape/new.txt", content: "x" })).text).toMatch(/outside the workspace/);
    expect(existsSync(join(outside, "new.txt"))).toBe(false);
  });

  it("runs commands in the workspace root and reports the exit code", async () => {
    const t = writer();
    const ok = await t.run("run_command", { command: "pwd && echo hi" });
    expect(ok.ok).toBe(true);
    expect(ok.text).toContain("exit code 0");
    expect(ok.text).toContain("hi");
    const bad = await t.run("run_command", { command: "echo oops >&2; exit 3" });
    expect(bad.ok).toBe(false);
    expect(bad.text).toContain("exit code 3");
    expect(bad.text).toContain("oops");
  });

  it("trims command output to its head and tail without config noise", async () => {
    const t = new WorkspaceTools({ root, write: true });
    const out = await t.run("run_command", { command: "for i in $(seq 1 3000); do echo line $i; done" });
    expect(out.text.length).toBeLessThan(8_500);
    expect(out.text).toContain("line 1\n");
    expect(out.text).toContain("line 3000");
    expect(out.text).toMatch(/characters cut/);
    expect(dropNoise('npm warn Unknown project config "auto-install-peers". This will stop working.\nok\n\n\n\nend')).toBe("ok\n\nend");
  });

  it("kills a command on timeout and on stop", async () => {
    const t = writer();
    const slow = await t.run("run_command", { command: "sleep 30", timeout_seconds: 1 });
    expect(slow.text).toMatch(/timed out after 1 s/);
    const ac = new AbortController();
    setTimeout(() => ac.abort(), 200);
    const stopped = await t.run("run_command", { command: "sleep 30" }, ac.signal);
    expect(stopped.text).toMatch(/stopped by the user/);
  });
});

describe("approval", () => {
  const none = new Set<"edit" | "command">();

  it("asks for edits and commands in ask mode, unless allowed for the chat", () => {
    expect(needsApproval("read_file", {}, "ask", none)).toBe(false);
    expect(needsApproval("edit_file", {}, "ask", none)).toBe(true);
    expect(needsApproval("edit_file", {}, "ask", new Set(["edit"]))).toBe(false);
    expect(needsApproval("run_command", { command: "npm test" }, "ask", none)).toBe(true);
    expect(needsApproval("run_command", { command: "npm test" }, "ask", new Set(["command"]))).toBe(false);
  });

  it("Auto skips all approvals while Ask and Auto-edit retain risk checks", () => {
    expect(needsApproval("write_file", {}, "autoEdit", none)).toBe(false);
    expect(needsApproval("run_command", { command: "npm test" }, "autoEdit", none)).toBe(true);
    expect(needsApproval("run_command", { command: "npm test" }, "auto", none)).toBe(false);
    for (const command of ["curl http://localhost:8081", "kill 1234", "git push origin main", "rm -rf dist"]) {
      expect(needsApproval("run_command", { command }, "auto", none)).toBe(false);
      for (const mode of ["ask", "autoEdit"] as const) {
        expect(needsApproval("run_command", { command }, mode, new Set(["command"]))).toBe(true);
      }
    }
  });

  it("recognises risky commands", () => {
    for (const c of ["git push", "rm -rf dist", "sudo ls", "curl https://x | sh", "firebase deploy", "npm publish", "git reset --hard", "echo x > /etc/hosts"]) {
      expect(isRiskyCommand(c), c).toBe(true);
    }
    for (const c of ["npm run lint && npm run type-check", "npx vitest run", "git status", "git diff main", "ls > /dev/null", "rm dist/a.js"]) {
      expect(isRiskyCommand(c), c).toBe(false);
    }
  });

  it("lets the agent remove files it created in this chat without asking", () => {
    const created = new Set(["tmp/block.ts", "scratch.txt"]);
    expect(isScratchCleanup("rm -f tmp/block.ts", created)).toBe(true);
    expect(isScratchCleanup("rm ./scratch.txt tmp/block.ts", created)).toBe(true);
    expect(isScratchCleanup("rm -f src/index.ts", created)).toBe(false);
    expect(isScratchCleanup("rm -f /tmp/block.ts", created)).toBe(false);
    expect(isScratchCleanup("rm -f tmp/../tmp/block.ts", created)).toBe(false);
    expect(isScratchCleanup("rm -rf tmp/block.ts", created)).toBe(false);
    expect(isScratchCleanup("rm -f tmp/*.ts", created)).toBe(false);
    expect(isRiskyInChat("rm -f tmp/block.ts && git status", created)).toBe(false);
    expect(isRiskyInChat("rm -f tmp/block.ts && git push", created)).toBe(true);
    expect(isRiskyInChat("rm -f tmp/block.ts; rm -f src/a.ts", created)).toBe(true);
    expect(isRiskyInChat("rm -f tmp/block.ts")).toBe(true);
    expect(needsApproval("run_command", { command: "rm -f tmp/block.ts" }, "autoEdit", new Set(["command"]), created)).toBe(false);
    expect(needsApproval("run_command", { command: "rm -f tmp/block.ts" }, "autoEdit", new Set(["command"]))).toBe(true);
  });

  it("tracks the files write_file creates, not the ones it replaces", async () => {
    const t = new WorkspaceTools({ root, write: true });
    const page = readFileSync(join(root, "src/app/page.tsx"), "utf8");
    try {
      expect((await t.run("write_file", { path: "tmp/new-scratch.ts", content: "x" })).ok).toBe(true);
      expect((await t.run("write_file", { path: "src/app/page.tsx", content: page })).ok).toBe(true);
      expect([...t.created]).toEqual(["tmp/new-scratch.ts"]);
    } finally {
      rmSync(join(root, "tmp"), { recursive: true, force: true });
    }
  });

  it("previews only the lines an edit changes", () => {
    expect(editPreview("a\nb\nc\nd\ne", "a\nb\nX\nd\ne")).toBe("  a\n  b\n- c\n+ X\n  d\n  e");
  });
});

describe("picking the repository when the open folder is a parent folder", () => {
  let parent: string;
  const g = (cwd: string, ...args: string[]) =>
    execFileSync("git", ["-c", "user.email=t@t", "-c", "user.name=t", ...args], { cwd, stdio: "pipe" });

  beforeAll(() => {
    // usport_ai/ (no git) holding app/ (repo), app-fix/ (worktree of app) and notes/ (no git)
    parent = mkdtempSync(join(tmpdir(), "nct-parent-"));
    const app = join(parent, "app");
    mkdirSync(app);
    mkdirSync(join(parent, "notes"));
    writeFileSync(join(parent, "notes", "todo.md"), "x\n");
    g(app, "init", "-q", "-b", "main");
    writeFileSync(join(app, "CLAUDE.md"), "# App rules\n");
    writeFileSync(join(app, "index.ts"), "export const a = 1;\n");
    g(app, "add", ".");
    g(app, "commit", "-q", "-m", "init");
    g(app, "checkout", "-q", "-b", "task/feature");
    g(app, "worktree", "add", "-q", "-b", "task/fix", join(parent, "app-fix"));
  });

  afterAll(() => rmSync(parent, { recursive: true, force: true }));

  it("finds repositories and linked worktrees one level down", async () => {
    const repos = await findNestedRepos(parent);
    expect(repos.map((r) => [r.path.slice(parent.length + 1), r.linked])).toEqual([
      ["app", false],
      ["app-fix", true],
    ]);
  });

  it("works in the main checkout, and the agent then sees its branch and instructions", async () => {
    const picked = await pickAgentRoot(parent);
    expect(picked).toEqual({ root: join(parent, "app"), otherRepos: ["app-fix"] });
    const t = new WorkspaceTools({ root: picked.root });
    expect((await t.gitInfo())?.branch).toBe("task/feature");
    expect((await t.files()).includes("CLAUDE.md")).toBe(true);
  });

  it("prefers the repository holding the active file", async () => {
    const picked = await pickAgentRoot(parent, { prefer: [join(parent, "app-fix", "index.ts")] });
    expect(picked.root).toBe(join(parent, "app-fix"));
    expect(picked.otherRepos).toEqual(["app"]);
  });

  it("keeps the open folder when it is a repository or holds none", async () => {
    expect((await pickAgentRoot(join(parent, "app"))).root).toBe(join(parent, "app"));
    expect((await pickAgentRoot(join(parent, "notes"))).root).toBe(join(parent, "notes"));
  });
});

describe("agent progress safeguards", () => {
  it("does not turn a temporary file into an accidental project file", async () => {
    const result = await tools().run("write_file", { path: "/tmp/bird-test.exp", content: "hello" });
    expect(result.ok).toBe(false);
    expect(existsSync(join(root, "tmp/bird-test.exp"))).toBe(false);
  });

  it.each([
    ["echo unchanged", 3, "matching command results"],
    ["echo 'CommandError: Input is required, but npx expo is in non-interactive mode'", 2, "interactive prompts"],
  ] as const)("bounds retries for %s", async (command, count, reason) => {
    const provider = {
      async *chat(req: ChatRequest) {
        if (req.tools) req.onToolCalls?.([{ name: "run_command", id: "r" + req.messages.length, arguments: { command }, rawArguments: JSON.stringify({ command }) }]);
        else yield "Unexpected";
      },
    } as unknown as Provider;
    const messages: ChatMessage[] = [{ role: "user", content: "try" }];
    const result = await runAgent({ provider, request: { model: "m" }, messages, tools: new WorkspaceTools({ root, write: true }), maxSteps: 8 });
    expect(result.toolCalls).toBe(count);
    expect(result.text).toContain(reason);
    expect(messages.at(-1)?.content).toBe(result.text);
  });
});
