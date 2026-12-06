import * as os from "node:os";
import type { Hardware } from "@nct/manifest";

/**
 * Phase 0 detection: total memory and Apple Silicon. VRAM detection (nvidia-smi, etc.)
 * comes with the setup wizard in phase 4.
 */
export function detectHardware(): Hardware {
  return {
    memoryGb: Math.round(os.totalmem() / 1024 ** 3),
    appleSilicon: process.platform === "darwin" && process.arch === "arm64",
  };
}
