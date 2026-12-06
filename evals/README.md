# Evals

Phase 0 ships the task format and loader only.

- `tasks/*.json`: one task per file. Fields: `id`, `kind` (`agent`, `fim`, `chat`), `repo` (permissively licensed), `commit` (pinned SHA), `prompt`, `check` (command that exits 0 when solved), `language`.
- `pnpm evals` lists the tasks.

Coming next: FIM latency and acceptance scoring (phase 1), the 20-task agent suite (phase 3), and standards scoring (lint errors per 100 lines, test pass rate).
