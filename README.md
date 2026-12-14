# Coding Bird

A local-first AI coding assistant for VS Code with a recommended catalog of open-weight models from US and EU developers, under licenses that are free for commercial use.

Status: **0.1.1, early-access pre-release** (marketplace page text: [apps/vscode/README.md](apps/vscode/README.md)). The extension connects to Ollama, a llama.cpp server or any OpenAI-compatible endpoint, and has a chat panel in the activity bar (multi-turn, streaming, collapsible thinking for reasoning models, tokens/s per reply). The chat model works on the open workspace by itself, like a coding agent: it lists, reads and searches files, looks at git status, the branch diff against its base, log and commits, edits and creates files, and runs commands such as the project's lint and tests. A selector in the panel sets what it may do: Read only, Ask first (the default: every edit and command waits for Apply or Run in the panel), Auto-edit, or Auto. Commands matching best-effort risk checks ask for approval; shell execution is not sandboxed. Edits go through VS Code, so in a file open in the editor Cmd+Z undoes them. It starts each conversation with the workspace's own instructions (CLAUDE.md, AGENTS.md, Copilot and Cursor rules, CONTRIBUTING, coding standards) and a list of its lint and format configs. Autocomplete and inline edit follow in phases 1 and 2.

## Layout

```
apps/vscode/          VS Code extension (commands, settings, status bar, logs)
packages/providers/   Ollama, llama.cpp and OpenAI-compatible clients behind one Provider interface
packages/manifest/    Model catalog, hardware profiles, JSON schema and policy checks
evals/                Eval task format and runner (runners arrive in phases 1 and 3)
```

## Develop

Needs Node 20+ and pnpm 10.

```sh
pnpm install
pnpm test          # unit tests (Vitest), no model needed
pnpm typecheck
pnpm lint
pnpm package       # builds apps/vscode/coding-bird.vsix
pnpm test:vscode   # source integration tests inside VS Code, against a mock backend
pnpm test:package  # after pnpm package: installs VSIX in a disposable profile and tests it
```

## Try it with a local model

```sh
ollama pull gpt-oss:20b
code --install-extension apps/vscode/coding-bird.vsix
```

In VS Code run **Coding Bird: Check Model Connection**, then open the Coding Bird icon in the activity bar (or **Coding Bird: Open Chat**). With `chat.model` left empty and the default local Ollama endpoint at up to 32K context, the hardware profile suggests gpt-oss:20b on 32 GB+ Apple Silicon or a detected 24 GB+ NVIDIA GPU, and Nemotron 3.5 Super on 128 GB+ Apple Silicon or a detected 96 GB+ GPU. Other configurations require an explicit model. Settings live under `codingbird.*` (provider, endpoint, chat model, context size, thinking, keep-alive, workspace tools on or off, permissions, step limit, autocomplete model). Direct file tools restrict workspace paths and filter common secret filenames. Shell commands run with host permissions and inherited environment, so these file-tool protections do not apply to commands. Remote inference endpoints receive the context sent to them. API keys for hosted endpoints are stored with **Coding Bird: Set API Key for Endpoint** in VS Code's secret storage.

Phase 0 gate, against the real model:

```sh
NCT_LIVE=1 NCT_CHAT_MODEL=gpt-oss:20b pnpm test:vscode
```

## Model policy

`packages/manifest` enforces it in tests: every model must come from a US lab and use Apache-2.0, MIT or OpenMDW. Autocomplete models must support fill-in-the-middle; agent models must support tool calling. Bundled entries have checked publisher source identifiers. Unknown hardware and unverified defaults are not automatically selected; custom models remain user-controlled.

## Publish

`pnpm package` builds a pre-release `apps/vscode/coding-bird.vsix`. Upload it by hand at <https://marketplace.visualstudio.com/manage>, or run the **Publish** workflow in GitHub Actions, which publishes to the VS Code Marketplace (Trusted Publishing, no token) and to Open VSX (secret `OVSX_PAT`). Bump `version` in `apps/vscode/package.json` and add a `CHANGELOG.md` entry first.
