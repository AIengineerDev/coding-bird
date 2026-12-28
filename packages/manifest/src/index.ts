import bundled from "../profiles.json" with { type: "json" };

export type Surface = "autocomplete" | "chat" | "agent";
export type Origin = "US" | "EU";

/** Licenses that are free for commercial use with no revenue cap or separate agreement. */
export const ALLOWED_LICENSES = ["Apache-2.0", "MIT", "OpenMDW-1.0", "OpenMDW-1.1", "NVIDIA-Nemotron-Open-Model-License"] as const;
export type License = (typeof ALLOWED_LICENSES)[number];
export const ALLOWED_ORIGINS: readonly Origin[] = ["US", "EU"];

export interface ModelEntry {
  id: string;
  displayName: string;
  vendor: string;
  origin: Origin;
  license: License;
  roles: Surface[];
  fim: boolean;
  toolCalling?: boolean;
  chatFormat?: "default" | "harmony";
  contextTokens?: number;
  approxSizeGb?: number;
  sources: { ollama?: string; huggingface?: string; gguf?: string };
  verified: boolean;
  notes?: string;
}

export interface Assignment {
  model: string;
  alternatives?: string[];
  endpoint?: "local" | "hosted";
}

export interface Profile {
  id: string;
  label: string;
  match: { minSystemGb?: number; minMemoryGb?: number; orMinVramGb?: number };
  runtime: "ollama" | "llamacpp" | "openai";
  surfaces: Record<Surface, Assignment>;
}

export interface Manifest {
  version: 1;
  updated: string;
  notes?: string;
  models: ModelEntry[];
  profiles: Profile[];
}

export interface Hardware {
  memoryGb: number;
  vramGb?: number;
  appleSilicon?: boolean;
}

/**
 * Checks the rules the JSON schema cannot express, plus Alex's model policy:
 * US or EU labs only, free commercial licenses only, FIM-capable autocomplete models,
 * tool calling for agent models, and no dangling references.
 * Returns a list of problems; empty means valid.
 */
export function validateManifest(m: Manifest): string[] {
  const problems: string[] = [];
  const byId = new Map<string, ModelEntry>();
  for (const model of m.models) {
    if (byId.has(model.id)) problems.push(`duplicate model id "${model.id}"`);
    byId.set(model.id, model);
    if (!ALLOWED_ORIGINS.includes(model.origin)) problems.push(`${model.id}: origin "${model.origin}" is not allowed`);
    if (!(ALLOWED_LICENSES as readonly string[]).includes(model.license)) {
      problems.push(`${model.id}: license "${model.license}" is not on the free-commercial allowlist`);
    }
    if (model.roles.includes("autocomplete") && !model.fim) problems.push(`${model.id}: autocomplete models must support FIM`);
    if (model.roles.includes("agent") && !model.toolCalling) problems.push(`${model.id}: agent models must support tool calling`);
  }
  const profileIds = new Set<string>();
  for (const p of m.profiles) {
    if (profileIds.has(p.id)) problems.push(`duplicate profile id "${p.id}"`);
    profileIds.add(p.id);
    for (const surface of ["autocomplete", "chat", "agent"] as const) {
      const a = p.surfaces[surface];
      for (const id of [a.model, ...(a.alternatives ?? [])]) {
        const model = byId.get(id);
        if (!model) problems.push(`${p.id}.${surface}: unknown model "${id}"`);
        else if (!model.roles.includes(surface)) problems.push(`${p.id}.${surface}: model "${id}" is not marked for ${surface}`);
      }
    }
  }
  return problems;
}

export function parseManifest(json: unknown): Manifest {
  const m = json as Manifest;
  if (!m || typeof m !== "object" || m.version !== 1 || !Array.isArray(m.models) || !Array.isArray(m.profiles)) {
    throw new Error("Not a version 1 model manifest.");
  }
  const problems = validateManifest(m);
  if (problems.length) throw new Error(`Invalid model manifest:\n- ${problems.join("\n- ")}`);
  return m;
}

/** The manifest shipped inside the extension, used until a remote one is fetched. */
export const BUNDLED_MANIFEST: Manifest = parseManifest(bundled);

/**
 * Picks the strongest local profile the hardware can run. Profiles are ordered weakest first;
 * the hosted profile has no requirements and is never auto-picked.
 */
export function pickProfile(hw: Hardware, manifest: Manifest = BUNDLED_MANIFEST): Profile | undefined {
  const local = manifest.profiles.filter((p) => p.runtime !== "openai");
  let best: Profile | undefined;
  for (const p of local) {
    const { minMemoryGb, orMinVramGb, minSystemGb } = p.match;
    const systemOk = minSystemGb !== undefined && Number.isFinite(hw.memoryGb) && hw.memoryGb >= minSystemGb;
    const memOk = hw.appleSilicon === true && minMemoryGb !== undefined && hw.memoryGb >= minMemoryGb;
    const vramOk = orMinVramGb !== undefined && (hw.vramGb ?? 0) >= orMinVramGb;
    const model = manifest.models.find((m) => m.id === p.surfaces.chat.model);
    if ((systemOk || memOk || vramOk) && model?.verified && model.sources.ollama && model.toolCalling) best = p;
  }
  return best;
}

export function getModel(id: string, manifest: Manifest = BUNDLED_MANIFEST): ModelEntry | undefined {
  return manifest.models.find((m) => m.id === id);
}
