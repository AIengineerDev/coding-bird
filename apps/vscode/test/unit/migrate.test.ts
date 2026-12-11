import { describe, expect, it } from "vitest";
import { migrateLegacySettings, type Scope, type ScopedConfig } from "../../src/migrate.js";

function fakeConfig(values: Record<string, { globalValue?: unknown; workspaceValue?: unknown }>) {
  const writes: Array<[string, unknown, Scope]> = [];
  const cfg: ScopedConfig = {
    inspect: (key) => values[key],
    update: async (key, value, scope) => {
      writes.push([key, value, scope]);
    },
  };
  return { cfg, writes };
}

describe("migrateLegacySettings", () => {
  it("copies old user and workspace settings to the new section", async () => {
    const legacy = fakeConfig({
      "chat.model": { globalValue: "nemotron-3.5-super:120b" },
      "chat.permissions": { workspaceValue: "autoEdit" },
    });
    const current = fakeConfig({});
    const copied = await migrateLegacySettings(legacy.cfg, current.cfg);
    expect(current.writes).toEqual([
      ["chat.model", "nemotron-3.5-super:120b", "global"],
      ["chat.permissions", "autoEdit", "workspace"],
    ]);
    expect(copied).toEqual(["global:chat.model", "workspace:chat.permissions"]);
  });

  it("never overwrites a setting the user already set under the new name", async () => {
    const legacy = fakeConfig({ "chat.model": { globalValue: "old-model" } });
    const current = fakeConfig({ "chat.model": { globalValue: "new-model" } });
    expect(await migrateLegacySettings(legacy.cfg, current.cfg)).toEqual([]);
    expect(current.writes).toEqual([]);
  });
});
