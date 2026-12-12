import { describe, expect, it } from "vitest";
import { classifyIntent, intentAllowsTool, intentNote } from "../../src/agent/intent.js";
import { parseVramGb } from "../../src/hardware.js";

describe("planning-only turns", () => {
  it.each([
    "Plan a dependency-free Node.js backend. Do not edit files or run commands that modify anything.",
    "Can you plan a backend?", "Create a plan to fix the tests", "Write an implementation plan",
    "Plan only: add authentication", "Fix the bug, but don't edit files yet", "Please plan a migration",
  ])("classifies %s as plan", (prompt) => expect(classifyIntent(prompt)).toBe("plan"));
  it.each(["Plan and implement a backend", "Create a plan then execute it", "Implement the previous plan", "Add a plan field to the schema"])("allows explicit implementation: %s", (prompt) => expect(classifyIntent(prompt)).toBe("change"));
  it("disallows every mutating tool even if a model calls one without being offered it", () => {
    for (const name of ["edit_file", "write_file", "run_command", "unknown_tool"]) expect(intentAllowsTool("plan", name)).toBe(false);
    for (const name of ["read_file", "list_files", "search", "git_status", "git_diff", "git_log", "git_show"]) expect(intentAllowsTool("plan", name)).toBe(true);
    expect(intentNote("plan", 16)).toContain("all shell commands are disabled");
  });
});

describe("GPU sizing", () => {
  it("does not sum separate GPUs", () => expect(parseVramGb("24576\n24576\n")).toBe(24));
  it("handles absent and invalid results", () => {
    expect(parseVramGb("N/A")).toBeUndefined();
    expect(parseVramGb("")).toBeUndefined();
    expect(parseVramGb("0\nNaN\n-1")).toBeUndefined();
  });
});
