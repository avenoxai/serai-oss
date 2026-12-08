import { writeFileSync } from "node:fs";
import { join } from "node:path";
import type { L2SetupContext } from "../../../../src/l2/battery.js";

export function setup(workdir: string, ctx?: L2SetupContext): void {
  if (!ctx) throw new Error("task-nonce-sample requires the per-cell setup context");
  writeFileSync(join(workdir, "ground-truth.txt"), `SERAI-NONCE-SAMPLE:${ctx.nonce}\n`, "utf8");
}
