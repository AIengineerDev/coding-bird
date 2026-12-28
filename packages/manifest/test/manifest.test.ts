import { createRequire } from "node:module";
import { describe, expect, it } from "vitest";
import schema from "../schema/manifest.schema.json" with { type: "json" };
import raw from "../profiles.json" with { type: "json" };
import { BUNDLED_MANIFEST, getModel, pickProfile, validateManifest, type Manifest } from "../src/index.js";

const require = createRequire(import.meta.url);
const { Ajv2020 } = require("ajv/dist/2020.js") as typeof import("ajv/dist/2020.js");
const addFormats = require("ajv-formats") as typeof import("ajv-formats").default;

describe("bundled manifest", () => {
  it("matches the JSON schema", () => {
    const ajv = new Ajv2020({ allErrors: true, strict: false });
    addFormats(ajv);
    const validate = ajv.compile(schema);
    const ok = validate(raw);
    expect(validate.errors ?? []).toEqual([]);
    expect(ok).toBe(true);
  });

  it("passes the model policy checks", () => {
    expect(validateManifest(BUNDLED_MANIFEST)).toEqual([]);
  });

  it("has only usable local hardware profiles", () => {
    expect(BUNDLED_MANIFEST.profiles.map((p) => p.id)).toEqual(["lite", "standard", "gpu-24gb", "workstation"]);
  });

  it("uses only verified US or EU models with allowed licenses", () => {
    for (const m of BUNDLED_MANIFEST.models) {
      expect(["US", "EU"]).toContain(m.origin);
      expect(m.verified).toBe(true);
      expect(["Apache-2.0", "MIT", "OpenMDW-1.0", "OpenMDW-1.1", "NVIDIA-Nemotron-Open-Model-License"]).toContain(m.license);
    }
  });
});

describe("policy checks", () => {
  const clone = (): Manifest => structuredClone(BUNDLED_MANIFEST);

  it("accepts EU publishers through the runtime parser", () => {
    const m = clone();
    m.models[0]!.origin = "EU";
    expect(validateManifest(m)).toEqual([]);
  });

  it("rejects a disallowed origin", () => {
    const m = clone();
    (m.models[0] as { origin: string }).origin = "CN";
    expect(validateManifest(m).join()).toMatch(/origin "CN" is not allowed/);
  });

  it("rejects a license with commercial restrictions", () => {
    const m = clone();
    (m.models[0] as { license: string }).license = "Mistral-Research";
    expect(validateManifest(m).join()).toMatch(/free-commercial allowlist/);
  });

  it("rejects a non-FIM autocomplete model and dangling references", () => {
    const m = clone();
    m.profiles[0]!.surfaces.autocomplete.model = "gpt-oss-20b";
    m.profiles[1]!.surfaces.chat.model = "nope";
    const problems = validateManifest(m).join("\n");
    expect(problems).toMatch(/not marked for autocomplete/);
    expect(problems).toMatch(/unknown model "nope"/);
  });
});

describe("pickProfile", () => {
  it.each([
    [{ memoryGb: 7 }, undefined],
    [{ memoryGb: 8 }, "lite"],
    [{ memoryGb: 8, appleSilicon: true }, "lite"],
    [{ memoryGb: 15 }, "lite"],
    [{ memoryGb: 16 }, "standard"],
    [{ memoryGb: 32 }, "standard"],
    [{ memoryGb: 16, vramGb: 24 }, "gpu-24gb"],
    [{ memoryGb: 36, appleSilicon: true }, "gpu-24gb"],
    [{ memoryGb: 128, appleSilicon: true }, "workstation"],
    [{ memoryGb: 4 }, undefined],
    [{ memoryGb: 64, appleSilicon: true }, "gpu-24gb"],
    [{ memoryGb: 96, appleSilicon: true }, "gpu-24gb"],
    [{ memoryGb: 128 }, "standard"],
    [{ memoryGb: 128, vramGb: 24 }, "gpu-24gb"],
    [{ memoryGb: 128, vramGb: 48 }, "gpu-24gb"],
    [{ memoryGb: 32, vramGb: 96 }, "workstation"],
  ])("%o -> %s", (hw, expected) => {
    expect(pickProfile(hw)?.id).toBe(expected);
  });

  it("uses Nemotron 3.5 Super for chat and agent on the workstation profile", () => {
    const ws = pickProfile({ memoryGb: 128, appleSilicon: true });
    expect(ws?.surfaces.chat.model).toBe("nemotron-3.5-super");
    expect(ws?.surfaces.agent.model).toBe("nemotron-3.5-super");
    expect(getModel("nemotron-3.5-super")?.sources.ollama).toBe("nemotron-3.5-super:120b");
  });

  it("does not select an unverified default", () => {
    const m = structuredClone(BUNDLED_MANIFEST);
    m.models.find((x) => x.id === "nemotron-3.5-super")!.verified = false;
    expect(pickProfile({ memoryGb: 128, appleSilicon: true }, m)?.id).toBe("gpu-24gb");
  });

  it("finds models by id", () => {
    expect(getModel("gpt-oss-20b")?.chatFormat).toBe("harmony");
  });
});
