import * as os from "node:os";
import { execFileSync } from "node:child_process";
import type { Hardware } from "@nct/manifest";

/** Use the largest single GPU: separate GPUs do not automatically pool their memory. */
export function parseVramGb(output: string): number | undefined {
  const values = output.trim().split(/\r?\n/).map((line) => /^\d+(?:\.\d+)?$/.test(line.trim()) ? Number(line.trim()) / 1024 : NaN)
    .filter((n) => Number.isFinite(n) && n > 0);
  return values.length ? Math.max(...values) : undefined;
}

export function detectHardware(): Hardware {
  let vramGb: number | undefined;
  if (process.platform !== "darwin") {
    try {
      vramGb = parseVramGb(execFileSync("nvidia-smi", ["--query-gpu=memory.total", "--format=csv,noheader,nounits"], {
        encoding: "utf8", timeout: 1000, windowsHide: true, stdio: ["ignore", "pipe", "ignore"],
      }));
    } catch { /* Missing/unsupported GPU: require manual model selection. */ }
  }
  return {
    memoryGb: Math.round(os.totalmem() / 1024 ** 3),
    appleSilicon: process.platform === "darwin" && process.arch === "arm64",
    ...(vramGb !== undefined ? { vramGb } : {}),
  };
}
