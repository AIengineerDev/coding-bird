/**
 * Eval task format. Phase 0 defines the shape and the loader; phase 1 adds FIM scoring
 * and phase 3 the agent runner that checks out the repo, runs the agent and then `check`.
 */
import { readdir, readFile } from "node:fs/promises";
import { join } from "node:path";

export type TaskKind = "agent" | "fim" | "chat";

export interface EvalTask {
  id: string;
  kind: TaskKind;
  /** Git URL of a permissively licensed open-source repo. */
  repo: string;
  /** Exact commit, so results are reproducible. */
  commit: string;
  /** What the user would type. */
  prompt: string;
  /** Shell command that exits 0 when the task is solved (usually a test). */
  check: string;
  language: "typescript" | "javascript" | "python";
  tags?: string[];
}

const KINDS: TaskKind[] = ["agent", "fim", "chat"];
const LANGS = ["typescript", "javascript", "python"];

export function validateTask(t: unknown, source = "task"): EvalTask {
  const o = t as Record<string, unknown>;
  const problems: string[] = [];
  for (const key of ["id", "repo", "commit", "prompt", "check"]) {
    if (typeof o?.[key] !== "string" || (o[key] as string).trim() === "") problems.push(`missing "${key}"`);
  }
  if (!KINDS.includes(o?.kind as TaskKind)) problems.push(`"kind" must be one of ${KINDS.join(", ")}`);
  if (!LANGS.includes(o?.language as string)) problems.push(`"language" must be one of ${LANGS.join(", ")}`);
  if (typeof o?.commit === "string" && !/^[0-9a-f]{7,40}$/.test(o.commit)) problems.push(`"commit" must be a git SHA`);
  if (problems.length) throw new Error(`${source}: ${problems.join("; ")}`);
  return o as unknown as EvalTask;
}

export async function loadTasks(dir: string): Promise<EvalTask[]> {
  const files = (await readdir(dir)).filter((f) => f.endsWith(".json")).sort();
  const tasks: EvalTask[] = [];
  const seen = new Set<string>();
  for (const f of files) {
    const task = validateTask(JSON.parse(await readFile(join(dir, f), "utf8")), f);
    if (seen.has(task.id)) throw new Error(`${f}: duplicate task id "${task.id}"`);
    seen.add(task.id);
    tasks.push(task);
  }
  return tasks;
}
