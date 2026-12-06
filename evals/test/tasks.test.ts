import { mkdtemp, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { loadTasks, validateTask } from "../src/tasks.ts";

const good = {
  id: "express-add-route",
  kind: "agent",
  repo: "https://github.com/example/app.git",
  commit: "0123456789abcdef0123456789abcdef01234567",
  prompt: "Add a GET /health route that returns 200",
  check: "npm test -- health",
  language: "typescript",
};

describe("eval tasks", () => {
  it("accepts a valid task", () => {
    expect(validateTask(good).id).toBe("express-add-route");
  });

  it("rejects a task without a pinned commit", () => {
    expect(() => validateTask({ ...good, commit: "main" })).toThrow(/git SHA/);
  });

  it("loads a directory and rejects duplicate ids", async () => {
    const dir = await mkdtemp(join(tmpdir(), "nct-evals-"));
    await writeFile(join(dir, "a.json"), JSON.stringify(good));
    expect(await loadTasks(dir)).toHaveLength(1);
    await writeFile(join(dir, "b.json"), JSON.stringify(good));
    await expect(loadTasks(dir)).rejects.toThrow(/duplicate/);
  });

  it("the shipped task folder loads", async () => {
    await expect(loadTasks(join(import.meta.dirname, "..", "tasks"))).resolves.toBeInstanceOf(Array);
  });
});
