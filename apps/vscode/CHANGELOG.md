# Changelog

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
