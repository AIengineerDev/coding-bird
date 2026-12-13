/** Settings section used before the extension was renamed to Coding Bird. */
export const LEGACY_SECTION = "newcodingtool";

/** Keys under the settings section, as declared in package.json. */
export const SETTING_KEYS = [
  "provider",
  "endpoint",
  "chat.model",
  "chat.contextTokens",
  "chat.think",
  "chat.thinkEveryStep",
  "chat.thinkLevel",
  "chat.keepAlive",
  "chat.agent",
  "chat.maxSteps",
  "chat.permissions",
  "chat.browserPath",
  "autocomplete.model",
  "requestTimeoutSeconds",
] as const;

/** The scopes VS Code calls Global (user settings) and Workspace. */
export type Scope = "global" | "workspace";

/** Minimal view of vscode.WorkspaceConfiguration so the migration stays testable without VS Code. */
export interface ScopedConfig {
  inspect(key: string): { globalValue?: unknown; workspaceValue?: unknown } | undefined;
  update(key: string, value: unknown, scope: Scope): PromiseLike<void>;
}

/**
 * Copies settings from the old `newcodingtool.*` keys to `codingbird.*`, in user and workspace
 * settings, where the new key is not set yet. Old keys are left in place. Returns the keys copied.
 */
export async function migrateLegacySettings(legacy: ScopedConfig, current: ScopedConfig): Promise<string[]> {
  const copied: string[] = [];
  for (const key of SETTING_KEYS) {
    const old = legacy.inspect(key);
    const now = current.inspect(key);
    if (!old) continue;
    for (const [scope, oldValue, newValue] of [
      ["global", old.globalValue, now?.globalValue],
      ["workspace", old.workspaceValue, now?.workspaceValue],
    ] as const) {
      if (oldValue === undefined || newValue !== undefined) continue;
      await current.update(key, oldValue, scope);
      copied.push(`${scope}:${key}`);
    }
  }
  return copied;
}
