// Fixes from a real session on a large Next.js repo: edits that failed on indentation, a stopped analysis with no
// answer, an edit made in reply to a question, rereads, guessed paths, macOS-only commands and two different bases.
import { execFileSync } from "node:child_process";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import type { ChatMessage, ChatRequest, Provider } from "@nct/providers";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import {
  closeOpenToolCalls,
  readAlreadyInContext,
  runAgent,
  summarizeStopped,
  systemLine,
  systemPrompt,
} from "../../src/agent/agent.js";
import { classifyIntent, intentNote } from "../../src/agent/intent.js";
import { applyEdit, editList, WorkspaceTools } from "../../src/agent/workspace.js";

let root: string;
let remote: string;

function write(rel: string, text: string) {
  mkdirSync(dirname(join(root, rel)), { recursive: true });
  writeFileSync(join(root, rel), text);
}

function git(cwd: string, ...args: string[]) {
  return execFileSync("git", ["-c", "user.email=t@t", "-c", "user.name=t", ...args], { cwd, stdio: "pipe" }).toString();
}

beforeAll(() => {
  root = mkdtempSync(join(tmpdir(), "nct-fixes-"));
  remote = mkdtempSync(join(tmpdir(), "nct-remote-"));
  git(remote, "init", "-q", "--bare", "-b", "main");
  write("src/merge.ts", "export function merge(a, b) {\n\tif (a) {\n\t\treturn a;\n\t}\n\treturn b;\n}\n");
  write("src/lib/scout-inbox.ts", Array.from({ length: 40 }, (_, i) => `export const s${i} = ${i};`).join("\n") + "\n");
  git(root, "init", "-q", "-b", "main");
  git(root, "add", "-A");
  git(root, "commit", "-qm", "init");
  git(root, "remote", "add", "origin", remote);
  git(root, "push", "-q", "origin", "main");
  // Local main moves on without being pushed, so origin/main is stale: 5 commits behind.
  for (let i = 0; i < 5; i++) {
    write(`notes/${i}.md`, `${i}\n`);
    git(root, "add", "-A");
    git(root, "commit", "-qm", `main ${i}`);
  }
  git(root, "checkout", "-qb", "task/scout");
  write("src/lib/scout-data.ts", "export const data = 1;\n");
  git(root, "add", "-A");
  git(root, "commit", "-qm", "scout");
});

afterAll(() => {
  rmSync(root, { recursive: true, force: true });
  rmSync(remote, { recursive: true, force: true });
});

describe("whitespace-tolerant edits", () => {
  it("matches whole lines whose indentation differs and re-indents new_text to the file's", () => {
    // The file uses tabs; the model wrote two spaces per level.
    const file = "function f() {\n\tif (a) {\n\t\treturn a;\n\t}\n}\n";
    const r = applyEdit(file, "  if (a) {\n    return a;\n  }", "  if (a && b) {\n    return a;\n  }");
    expect(r.text).toBe("function f() {\n\tif (a && b) {\n\t\treturn a;\n\t}\n}\n");
    expect(r.line).toBe(2);
    expect(r.note).toMatch(/ignoring whitespace/);
  });

  it("re-indents lines deeper than any matched line by the same rule", () => {
    const file = "    x();\n    y();\n";
    const r = applyEdit(file, "  x();", "  if (z) {\n    x();\n  }");
    expect(r.text).toBe("    if (z) {\n      x();\n    }\n    y();\n");
  });

  it("ignores trailing spaces and keeps CRLF files CRLF", () => {
    const file = "a = 1;   \r\nb = 2;\r\n";
    expect(applyEdit(file, "a = 1;\nb = 2;", "a = 3;\nb = 4;").text).toBe("a = 3;\r\nb = 4;\r\n");
  });

  it("deletes the matched lines when new_text is empty", () => {
    expect(applyEdit("a\n  b\nc\n", "    b", "").text).toBe("a\nc\n");
  });

  it("refuses a loose match that occurs more than once, naming the lines", () => {
    expect(() => applyEdit("  x();\n\tx();\n", "x();  ", "y();")).toThrow(/occurs 2 times.*lines 1, 2/);
  });

  it("shows the file's exact lines when old_text does not match", () => {
    const file = "if (a) {\n  return a;\n}\n";
    expect(() => applyEdit(file, "if (a) {\n  return b;", "x")).toThrow(/line 2 differs.*\n1  if \(a\) \{\n2    return a;/s);
  });

  it("applies several edits to one file all or nothing", async () => {
    const t = new WorkspaceTools({ root, write: true });
    const before = readFileSync(join(root, "src/merge.ts"), "utf8");
    const bad = await t.run("edit_file", {
      path: "src/merge.ts",
      edits: [
        { old_text: "return a;", new_text: "return a ?? b;" },
        { old_text: "return c;", new_text: "return d;" },
      ],
    });
    expect(bad.ok).toBe(false);
    expect(bad.text).toMatch(/Edit 2 of 2 failed.*None of the edits were applied/s);
    expect(readFileSync(join(root, "src/merge.ts"), "utf8")).toBe(before);

    const ok = await t.run("edit_file", {
      path: "src/merge.ts",
      edits: [
        { old_text: "return a;", new_text: "return a ?? b;" },
        { old_text: "  return b;", new_text: "  return null;" },
      ],
    });
    expect(ok.ok).toBe(true);
    // The result shows the edited lines, so the model need not read the file again.
    expect(ok.text).toMatch(/The file now reads:\n.*3  \t\treturn a \?\? b;/s);
    expect(readFileSync(join(root, "src/merge.ts"), "utf8")).toBe(
      "export function merge(a, b) {\n\tif (a) {\n\t\treturn a ?? b;\n\t}\n\treturn null;\n}\n",
    );
    // A later failure says that earlier edits changed the file.
    const later = await t.run("edit_file", { path: "src/merge.ts", old_text: "return a;", new_text: "x" });
    expect(later.text).toMatch(/2 earlier edit\(s\) to src\/merge.ts in this chat were applied/);
    git(root, "checkout", "--", "src/merge.ts");
  });
});

describe("fewer wasted steps", () => {
  it("suggests files with the same name when a path is guessed wrong", async () => {
    const t = new WorkspaceTools({ root });
    const r = await t.run("read_file", { path: "src/scout/scout-inbox.ts" });
    expect(r.ok).toBe(false);
    expect(r.text).toMatch(/does not exist\. Did you mean: src\/lib\/scout-inbox\.ts\?/);
    const dir = await t.run("list_files", { path: "src/scout" });
    expect(dir.text).toMatch(/folder src\/scout does not exist/);
  });

  it("points at earlier reads instead of reading the same lines again", async () => {
    const t = new WorkspaceTools({ root });
    const whole = (await t.run("read_file", { path: "src/lib/scout-inbox.ts" })).text;
    const part = (await t.run("read_file", { path: "src/lib/scout-inbox.ts", start_line: 10, end_line: 20 })).text;
    const msgs: ChatMessage[] = [{ role: "tool", content: whole, toolName: "read_file", toolCallId: "1" }];
    expect(readAlreadyInContext(msgs, part)).toMatch(/Lines 10-20 of src\/lib\/scout-inbox.ts are unchanged/);
    // A changed line means a fresh read.
    const changed = part.replace("s12 = 12", "s12 = 99");
    expect(readAlreadyInContext(msgs, changed)).toBeUndefined();
    // An elided earlier read does not count.
    expect(readAlreadyInContext([{ role: "tool", content: "[Elided]", toolName: "read_file" }], part)).toBeUndefined();
  });
});

describe("one git base", () => {
  it("uses the nearer of main and origin/main, and says that they differ", async () => {
    const t = new WorkspaceTools({ root });
    const info = (await t.gitInfo())!;
    expect(info.base).toBe("main");
    expect(info.ahead).toBe(1);
    expect(info.baseNote).toMatch(/1 commit\(s\) ahead of main but 6 ahead of origin\/main/);
    const status = await t.run("git_status", {});
    expect(status.text).toMatch(/Base: main; this branch has 1 commit/);
    const log = await t.run("git_log", {});
    expect(log.summary).toBe("1 commit");
    const diff = await t.run("git_diff", { stat_only: true });
    expect(diff.summary).toBe("1 file changed");
    // A range against the other copy gets a note naming the base the other tools use.
    const other = await t.run("git_log", { range: "origin/main..HEAD" });
    expect(other.text).toMatch(/note: this branch's base is main, which it is 1 commit\(s\) ahead of/);
    expect(systemPrompt({
      workspaceName: "w", root, otherFolders: [], git: info, topLevel: [], fileCount: 3,
      standards: { instructions: [], nested: [], configs: [], scripts: [], packageManager: undefined } as never,
      toolsEnabled: true, canWrite: true, date: "2026-12-11",
    })).toMatch(/Base branch: main, 1 commit\(s\) ahead of it.*origin\/main is out of date/s);
  });
});

describe("system and shell", () => {
  it("names macOS and its BSD pitfalls", () => {
    expect(systemLine("darwin", "/bin/zsh")).toMatch(/macOS, commands run in \/bin\/zsh.*no `cat -A`/);
    expect(systemLine("linux", "/bin/bash")).toBe("- System: Linux, commands run in /bin/bash.");
    expect(systemLine(undefined, "/bin/sh")).toBeUndefined();
  });
});

describe("questions and analyses", () => {
  it("tells questions, analyses and change requests apart", () => {
    expect(classifyIntent("Do you have suggestion how fix that?")).toBe("question");
    expect(classifyIntent("Analzye current branch")).toBe("analysis");
    expect(classifyIntent("Analyze urrent branch")).toBe("analysis");
    expect(classifyIntent("Review the branch")).toBe("analysis");
    expect(classifyIntent("What does scout-inbox do?")).toBe("question");
    expect(classifyIntent("how would you fix the merge bug?")).toBe("question");
    expect(classifyIntent("Can you fix that?")).toBe("change");
    expect(classifyIntent("Fix the failing test")).toBe("change");
    expect(classifyIntent("Why do the tests fail? Fix them.")).toBe("change");
    expect(classifyIntent("Review the branch and fix what you find")).toBe("change");
    expect(classifyIntent("Add a loading spinner")).toBe("change");
    expect(intentNote("change", 16)).toBeUndefined();
    expect(intentNote("question", 16)).toMatch(/Don't edit files/);
  });

  it("tells the model to answer after answerBy steps and makes it answer a few steps later", async () => {
    const seen: ChatRequest[] = [];
    const busy = {
      kind: "ollama",
      baseUrl: "http://mock",
      async *chat(req: ChatRequest) {
        seen.push({ ...req, messages: [...req.messages] });
        if (req.tools) req.onToolCalls?.([{ id: `c${seen.length}`, name: "git_status", arguments: {}, rawArguments: "{}" }]);
        else yield "Here is what I found.";
      },
    } as unknown as Provider;
    const messages: ChatMessage[] = [{ role: "system", content: "s" }, { role: "user", content: "Analyze the branch" }];
    const t = new WorkspaceTools({ root });
    const r = await runAgent({ provider: busy, request: { model: "m" }, messages, tools: t, maxSteps: 80, answerBy: 3 });
    expect(r.text).toBe("Here is what I found.");
    expect(r.hitStepLimit).toBe(false);
    // Steps 1-3 explore, the note goes in before step 4, steps 4-7 may still use tools, step 8 must answer.
    expect(r.steps).toBe(8);
    expect(seen[3]!.messages.at(-1)!.content).toMatch(/used 3 tool steps on this question/);
    expect(seen[7]!.tools).toBeUndefined();
  });
});

describe("stopping", () => {
  it("summarizes what a stopped run found, without tools, and closes unanswered tool calls", async () => {
    let req: ChatRequest | undefined;
    const p = {
      kind: "ollama",
      baseUrl: "http://mock",
      async *chat(r: ChatRequest) {
        req = r;
        yield "The 3 failures come from ";
        yield "the unmatched-sender branch.";
      },
    } as unknown as Provider;
    const messages: ChatMessage[] = [
      { role: "system", content: "s" },
      { role: "user", content: "Analyze" },
      { role: "assistant", content: "", toolCalls: [{ id: "a", name: "run_command", arguments: { command: "x" }, rawArguments: "" }] },
    ];
    const deltas: string[] = [];
    const text = await summarizeStopped({
      provider: p,
      request: { model: "m" },
      messages,
      changedFiles: ["src/merge.ts"],
      onText: (d) => deltas.push(d),
    });
    expect(text).toBe("The 3 failures come from the unmatched-sender branch.");
    expect(req!.tools).toBeUndefined();
    expect(req!.maxTokens).toBe(2000);
    expect(messages.map((m) => m.role)).toEqual(["system", "user", "assistant", "tool", "user", "assistant"]);
    expect(messages[3]!.content).toMatch(/stopped/);
    expect(messages[4]!.content).toMatch(/Don't call tools.*src\/merge.ts/s);
    expect(deltas).toHaveLength(2);
  });

  it("leaves answered tool calls alone", () => {
    const messages: ChatMessage[] = [
      { role: "assistant", content: "", toolCalls: [{ id: "a", name: "git_status", arguments: {}, rawArguments: "" }] },
      { role: "tool", content: "ok", toolCallId: "a", toolName: "git_status" },
    ];
    closeOpenToolCalls(messages);
    expect(messages).toHaveLength(2);
  });
});

describe("edit argument spellings", () => {
  it("accepts old_string/new_string and old_str/new_str as old_text/new_text", () => {
    expect(editList({ path: "a", old_string: "x", new_string: "y" })).toEqual([{ oldText: "x", newText: "y" }]);
    expect(editList({ path: "a", old_str: "x", new_str: "" })).toEqual([{ oldText: "x", newText: "" }]);
    expect(editList({ path: "a", edits: [{ old_string: "a", new_string: "b" }] })).toEqual([{ oldText: "a", newText: "b" }]);
  });

  it("prefers old_text/new_text when both spellings are sent", () => {
    expect(editList({ old_text: "x", old_string: "z", new_text: "y" })).toEqual([{ oldText: "x", newText: "y" }]);
  });

  it("still names old_text when nothing usable is sent", () => {
    expect(() => editList({ path: "a", new_text: "y" })).toThrow(/old_text/);
  });
});

describe("polite change requests after a symptom", () => {
  it("treats a polite ask to fix as a change, in any sentence", () => {
    expect(classifyIntent("When I compute std of [2, 4, 4, 4, 5, 5, 7, 9] I get the wrong number. Can you find out why and fix it?")).toBe("change");
    expect(classifyIntent("The tests are failing, could you look into it and fix them?")).toBe("change");
    expect(classifyIntent("It crashes on empty input. Could you please fix it?")).toBe("change");
    expect(classifyIntent("The page is blank and can you add a loading state?")).toBe("change");
    expect(classifyIntent("my spreadsheet says the standard deviation of 2, 4, 4, 4, 5, 5, 7, 9 is about 2.14, but this library gives me a different number. a bunch of tests are failing too. can you find out why and fix it?")).toBe("change");
  });

  it("keeps questions and advice as questions", () => {
    expect(classifyIntent("It crashes on empty input. Can you explain why?")).toBe("question");
    expect(classifyIntent("how would you fix the merge bug?")).toBe("question");
    expect(classifyIntent("Could you suggest how to fix that?")).toBe("question");
    expect(classifyIntent("Do you have suggestion how fix that?")).toBe("question");
  });
});

describe("checking web pages", () => {
  it("tells a writing agent to check pages, not only module tests", () => {
    const p = systemPrompt({
      workspaceName: "w", root: "/w", otherFolders: [], git: undefined, topLevel: [], fileCount: 1,
      standards: { instructions: [], nested: [], configs: [], scripts: [], packageManager: undefined } as never,
      toolsEnabled: true, canWrite: true, date: "2026-12-13",
    });
    expect(p).toContain("node --check");
    expect(p).toContain("runs on load");
    expect(p).toContain("list every feature the user asked for");
    expect(p).toContain("exercise each one with check_page actions");
    expect(p).toContain('environment: "jsdom"');
  });
});
