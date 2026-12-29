# Changelog

## 1.0.4

- Stable Marketplace release of the 0.1.7 build with Lite and Standard Ollama profiles, workspace chat history and Nemotron 3.5 Super editing improvements.
- Ask first remains the default. Auto allows all commands, including deletion and publishing, without approval.

## 0.1.7

- Improved local Nemotron 3.5 Super code edits with deterministic sampling, boundary checks and exact source matching guidance. Existing thinking preferences remain in effect.
- Includes the Lite and Standard profiles from 0.1.4.

## 0.1.4

- Added Lite and Standard profiles for local Ollama, targeting computers with 8 GB and 16 GB of RAM.
- The chat panel now identifies the active profile and shows the pull command when Ollama reports an empty model list.
- Existing model, context, thinking, and keep-alive settings take precedence.

## 0.1.3

- Open History beside New to resume saved workspace chats. New also shows recent conversations.
- Configure the 20-minute request limit with `codingbird.chat.maxMinutes`. Individual model calls are limited to five minutes.
- Stop repeated commands and long model calls, report interactive failures and reject misplaced writes.
- Auto runs all edits and commands without approval, including deletion and publishing. Ask first and Auto-edit retain command risk checks.

## 0.1.2 (2026-12-14, pre-release)

- Updated the extension and Marketplace icon to the cyan flying bird with coding brackets on a navy background.

## 0.1.1 (2026-12-12, pre-release)

- Conservative model defaults: gpt-oss-20b for supported 32 GB+ Apple Silicon / 24 GB+ single NVIDIA GPU configurations; Nemotron requires 128 GB unified memory or 96 GB on one GPU. Unknown hardware, custom endpoints, and contexts above 32K require explicit model selection.
- US-only bundled recommendations with checked source identifiers; removed unsupported/unverified catalog defaults.
- Planning-only turns hide mutating tools and reject edits and shell calls at execution, including unsolicited model calls.
- Corrected privacy and execution-boundary claims; untrusted workspaces are disabled and Ask first remains the default.
- Added release regression checks and packaged-extension smoke validation.


- Added a colorful status-text shimmer with light-theme colors and reduced-motion/forced-color fallbacks.

- Expanded recommendations to US/EU developers: Devstral Small 2, Mistral Small 3.2, and Nemotron 3 Nano, with local setup instructions and model-specific thinking compatibility. Existing automatic defaults are unchanged.

- Replaced the chat activity spinner with a flying bird: flapping wings, gentle hovering, and motion trails. The bird rests while approval is pending and stays still when reduced motion is enabled.

## 0.1.1 (2026-12-12, pre-release)

- Conservative model defaults: gpt-oss-20b for supported 32 GB+ Apple Silicon / 24 GB+ single NVIDIA GPU configurations; Nemotron requires 128 GB unified memory or 96 GB on one GPU. Unknown hardware, custom endpoints, and contexts above 32K require explicit model selection.
- US-only bundled recommendations with checked source identifiers; removed unsupported/unverified catalog defaults.
- Planning-only turns hide mutating tools and reject edits and shell calls at execution, including unsolicited model calls.
- Corrected privacy and execution-boundary claims; untrusted workspaces are disabled and Ask first remains the default.
- Added release regression checks and packaged-extension smoke validation.


- Edits no longer fail on indentation: whole lines that differ only in tabs, indent width or trailing spaces still match, and the new text is re-indented to the file's. A failed edit shows the file's exact lines at that spot.
- `edit_file` takes several edits to one file at once, all or nothing, so a file is never left half changed. Its result shows the edited lines, and a later failed edit says which earlier edits already changed the file.
- Questions ("how would you fix this?") get an answer and a proposed diff instead of edits. Analyses and reviews are asked to answer in writing within about 15 tool steps, and must answer a few steps later.
- Stop now leaves a short summary of what the run found, plus the files it changed, and keeps the run's findings in the conversation for the next message. Press Stop again to skip the summary.
- The model is told the OS and shell. On macOS it is warned off GNU-only flags (`cat -A`, `sed -i` without `''`), and a failing command with a bad option gets the same hint.
- Fewer wasted steps: a wrong path suggests files with the same name, and rereading lines that are already in the conversation, unchanged, points to the earlier read.
- One git base for every tool: when `main` and `origin/main` disagree, the nearer one is used, and git_status and the prompt say how far the other is.

## 0.1.0 (2026-12-11)

First public release.

- Chat panel in the activity bar with streaming replies, collapsible reasoning and tokens per second.
- Workspace agent: lists, reads and searches files, reads git status, branch diff, log and commits, edits files and runs commands.
- When the open folder is a parent of a git repository (as VS Code's Git view allows), the agent works in that repository, so it sees the branch and the repository's instructions.
- Loads the workspace's own instructions (`AGENTS.md`, `CLAUDE.md`, Copilot and Cursor rules, `CONTRIBUTING.md`) and lists lint and format configs.
- Permission modes: Read only, Ask first (default), Auto-edit and Auto. Risky commands always ask.
- Step budget with a wrap-up warning and a Continue button at the limit.
- Token savings for long agent tasks: repeated tool results are deduplicated, command output is capped, and Ollama's prompt cache is reused.
- Backends: Ollama (default), llama.cpp server, any OpenAI-compatible endpoint. API keys in VS Code's secret storage.
- Picks a default model from your hardware (Nemotron 3.5 Super on Macs with 64 GB or more).
- Settings from the preview build (`newcodingtool.*`) are copied to `codingbird.*` on first start.
