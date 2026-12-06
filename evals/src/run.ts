/** Eval harness entry point. Phase 0: loads and lists tasks; runners arrive in phases 1 and 3. */
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { loadTasks } from "./tasks.ts";

const tasksDir = join(dirname(fileURLToPath(import.meta.url)), "..", "tasks");
const tasks = await loadTasks(tasksDir);
if (tasks.length === 0) {
  console.log("No eval tasks yet. Add JSON files to evals/tasks/ (see evals/README.md).");
} else {
  console.log(`${tasks.length} task(s):`);
  for (const t of tasks) console.log(`  ${t.id.padEnd(32)} ${t.kind.padEnd(6)} ${t.language.padEnd(11)} ${t.repo}`);
  console.log("\nRunners are not implemented yet (FIM in phase 1, agent in phase 3).");
}
