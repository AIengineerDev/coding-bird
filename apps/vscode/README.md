# Coding Bird

**A free, local-first coding agent for VS Code.** Ask questions about a project, edit files, run tests, and review Git changes. The model catalog includes open-weight models from US and EU developers.

Connect to Ollama, llama.cpp, or an OpenAI-compatible endpoint. Running locally requires your own hardware and a downloaded model. Coding Bird has no subscription fee. Hosted providers may charge for inference.

## What’s new in 0.1.4

Coding Bird now suggests smaller IBM Granite models on computers with limited memory. **Lite** targets 8 GB systems. **Standard** targets 16 GB and above. Both start with thinking off and release idle models sooner. The panel shows the active profile. Coding Bird never downloads models automatically.

## Changes in 0.1.3

* **Resume a conversation.** Choose **New** to see up to five recent chats, or **History** to search by the first message.
* **Run tasks in Auto.** Auto now runs edits and shell commands without confirmation, including commands that delete files, access the network, or publish changes. Use **Ask first** for approval prompts.
* **Set a time limit.** Each request defaults to 20 minutes, including time spent waiting for approvals. Change `codingbird.chat.maxMinutes` in VS Code Settings. Each model call has a five-minute limit.
* **Catch stalled tasks.** Coding Bird stops after three matching command results without a file edit or two recognized interactive prompt failures. Check the last command output before resuming.
* **Avoid misplaced files.** File tools reject writes to absolute paths outside the workspace instead of silently redirecting them into the project.

## What works today

- Streaming chat with workspace search, file reads, and project instructions.
- File creation and edits, with approval previews and VS Code undo for open files.
- Test and build commands, and Git status, diffs, history, and commit inspection.
- Planning-only requests: read tools are available; edits and shell commands are blocked for that turn. Use “Plan only” or the Read only permission mode when you do not want changes.
- Stop, step limits, and follow-up conversations.

Review generated changes and run your project's checks. Inline autocomplete, persistent task plans, and managed cloud deployment are unavailable.

## Getting started

1. Install and start [Ollama](https://ollama.com/download).
2. Leave `codingbird.chat.model` blank to use automatic selection. Install the suggested model using the command for your hardware. The highest matching profile wins.

| Profile | Hardware | Ollama command | Default context | Idle time |
| --- | --- | --- | --- | --- |
| Lite | 8 GB system RAM | `ollama pull granite3.3:2b` | 4K | 1 minute |
| Standard | 16 GB system RAM | `ollama pull granite3.3:8b` | 8K | 5 minutes |
| Pro | 32 GB Apple Silicon or 24 GB NVIDIA VRAM | `ollama pull gpt-oss:20b` | 32K | 30 minutes |
| Ultra | 128 GB Apple Silicon or 96 GB NVIDIA VRAM | `ollama pull nemotron-3.5-super:120b` | 32K | 30 minutes |

These are minimum selection thresholds, not memory caps. GPU memory is measured per device. Actual usage depends on the model, context, runtime and other apps. The 8 GB target has not been benchmarked on an 8 GB machine. Try small requests first. If memory is tight, close other models and set `codingbird.chat.contextTokens` to 2048 for short chats. Large projects and multi-step tool calls may exceed a small context.

Explicit settings take precedence. Reset model, context, Think and keep-alive in VS Code Settings to restore automatic defaults. Use manual selection below 8 GB without a qualifying GPU.

3. Open the Coding Bird panel and run **Coding Bird: Check Model Connection**. To override the suggestion, select a different installed model in the panel. Automatic defaults apply only to the default local Ollama endpoint with context at or below 32K. For custom endpoints or larger contexts, set the model explicitly.
4. Leave permissions on **Ask first**, then request a small change. Review edits and commands before approving them.

Example explicit configuration:

```json
{
  "codingbird.provider": "ollama",
  "codingbird.chat.model": "gpt-oss:20b",
  "codingbird.chat.contextTokens": 32768,
  "codingbird.chat.permissions": "ask"
}
```

If the model is missing, pull the exact tag shown in settings or select one already installed. If the server is unreachable, start it and check the configured endpoint. On memory errors, choose a smaller model or reduce context. Model startup can take a while; performance depends heavily on hardware, runtime, model, and context.

## Permission modes

The permission selector controls what Coding Bird may do without your approval. It does not change the selected model or its intelligence. All four modes allow workspace inspection through the available read, search, and Git inspection tools.

| Mode | Create or edit files | Run shell commands | When to use it |
| --- | --- | --- | --- |
| **Read only** | Blocked | Blocked | Ask questions, review code, or explore a project without changes. |
| **Ask first** (default) | Requires approval | Requires approval | Review proposed edits and commands before they run. |
| **Auto-edit** | Automatic | Requires approval | Let the assistant write code while you control command execution. |
| **Auto** | Automatic | Automatic, including deletion, network access and publishing | Delegate implementation and tests in a trusted project. |

In **Ask first** and **Auto-edit**, choosing **allow for this chat** can skip subsequent prompts for that action category (edits or commands). Commands flagged by the risk checks still require approval, even after a category is allowed. Some narrowly recognized cleanup of files created by the agent in the current chat is exempt from the risk prompt.

For example, a request to fix a bug and run tests will produce suggestions in **Read only**, request approval for both edits and commands in **Ask first**, apply edits but ask before running tests in **Auto-edit**, and do both automatically in **Auto**. Recognized planning-only requests block edits and shell commands for that turn regardless of the selected mode.

Start with **Ask first**. Choose **Auto-edit** when you are comfortable with immediate file edits but still want to review commands.

**Auto is not a sandbox.** Risk checks use best-effort patterns and cannot detect every dangerous command. Shell commands run with your operating-system permissions and inherited environment, and can access files and networks beyond the workspace. Even a test script can execute arbitrary code. Coding Bird is disabled in untrusted workspaces.

Direct file tools restrict paths to the workspace and exclude common secret filenames. These filters cannot identify every secret and do not restrict approved shell commands or their output. Do not rely on them as a guarantee that sensitive data will never enter model context.

## Chat history

Use **History** beside **New** to reopen a conversation in the same workspace. Starting a new chat keeps previous chats available. VS Code stores up to 50 conversations per workspace, including your prompts, replies, model names, and timestamps. Prompts and replies may contain code.

Reopening a chat restores the conversation text. Attachments, tool logs, model thinking, and approval decisions are excluded.

## Privacy and hosted endpoints

The extension's inference requests go to the endpoint you configure. A local endpoint keeps inference on your machine; a remote endpoint receives prompts, selected code, project instructions, and tool results included in the conversation. Review that provider's retention and privacy terms. Commands you authorize may make additional network requests independently of inference.

Coding Bird does not collect telemetry. API keys for inference endpoints are stored using **Coding Bird: Set API Key for Endpoint** in VS Code SecretStorage. Shell credentials remain under your control; the extension does not provision cloud accounts.

## Model policy

The bundled catalog contains verified source identifiers for US- or EU-developed models from OpenAI, NVIDIA, IBM, and Mistral AI under Apache 2.0, OpenMDW, or the NVIDIA Nemotron Open Model License. “US- or EU-developed” refers to the model developer, not training-data origin or hosting location. Custom model names and endpoints are user-controlled and are not restricted by this catalog policy.

Publisher sources: [gpt-oss](https://github.com/openai/gpt-oss), [Nemotron 3.5 Super](https://huggingface.co/nvidia/NVIDIA-Nemotron-3.5-Super-VL-120B-A12B-BF16), [Granite FIM base](https://huggingface.co/ibm-granite/granite-4.1-3b-base). Granite is cataloged for experimental FIM testing; automatic inline completion is not available yet.

## Settings

Settings are under `codingbird.*`: `provider`, `endpoint`, `chat.model`, `chat.contextTokens`, `chat.permissions`, `chat.agent`, `chat.maxSteps`, `chat.maxMinutes`, `chat.think`, `chat.thinkLevel`, and `chat.keepAlive`. Reasoning controls depend on model/runtime support. For OpenAI-compatible providers, include `/v1` in the endpoint.

## Validation and limitations

A December 12, 2026 headless run with local Nemotron created a small backend, repaired two initial code errors, passed 10 generated tests and 8 independent API tests, and completed a local Git commit after an approval-harness follow-up. Planning took about 4m 52s and implementation about 7m 25s on that setup. This single task is not a general benchmark or a claim of production readiness. Cloud deployment was not tested.

Report problems through [GitHub Issues](https://github.com/AIengineerDev/coding-bird/issues). Include the extension version, OS, model, runtime, and redacted logs.

## License

[MIT](https://github.com/AIengineerDev/coding-bird/blob/main/LICENSE)

### Additional US and EU models

Install one model, then select its installed name in the chat model selector (or set `codingbird.chat.model`). The selector lists models installed on the configured backend; catalog entries do not download weights automatically. Existing automatic defaults are unchanged.

| Model | Developer | Local install command | Approximate download |
| --- | --- | --- | --- |
| Devstral Small 2 — coding-focused agent | Mistral AI, France (EU) | `ollama pull devstral-small-2:24b` | 15 GB |
| Mistral Small 3.2 — general chat and tools | Mistral AI, France (EU) | `ollama pull mistral-small3.2:24b` | 15 GB |
| Nemotron 3 Nano — smaller reasoning agent | NVIDIA, US | `ollama pull nemotron-3-nano:30b` | 18–24 GB |

These are download estimates, not total RAM requirements. Start with a modest context and leave memory for the runtime and other applications. Devstral Small 2 requires Ollama 0.13.3 or later. Coding Bird omits the unsupported thinking option for these Mistral models and maps reasoning levels to boolean thinking for Nano. Source identifiers and declared capabilities are verified; this is not an end-to-end coding benchmark for each model.

Sources: [Devstral model card](https://huggingface.co/mistralai/Devstral-Small-2-24B-Instruct-2512), [Devstral Ollama](https://ollama.com/library/devstral-small-2), [Mistral Small model card](https://huggingface.co/mistralai/Mistral-Small-3.2-24B-Instruct-2506), [Mistral Ollama](https://ollama.com/library/mistral-small3.2), [Nano model card](https://huggingface.co/nvidia/NVIDIA-Nemotron-3-Nano-30B-A3B-BF16), [Nano Ollama](https://ollama.com/library/nemotron-3-nano), [Nano license](https://www.nvidia.com/en-us/agreements/enterprise-software/nvidia-nemotron-open-model-license/).
