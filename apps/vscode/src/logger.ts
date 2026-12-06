import * as vscode from "vscode";

/**
 * One log channel for the extension. Log metadata only (model, sizes, timings, errors),
 * never the user's code or prompts.
 */
let channel: vscode.LogOutputChannel | undefined;

export function initLogger(): vscode.LogOutputChannel {
  channel ??= vscode.window.createOutputChannel("NewCodingTool", { log: true });
  return channel;
}

export const log = {
  info: (msg: string, ...args: unknown[]) => channel?.info(msg, ...args),
  warn: (msg: string, ...args: unknown[]) => channel?.warn(msg, ...args),
  error: (msg: string | Error, ...args: unknown[]) => channel?.error(msg, ...args),
  debug: (msg: string, ...args: unknown[]) => channel?.debug(msg, ...args),
  show: () => channel?.show(true),
};
