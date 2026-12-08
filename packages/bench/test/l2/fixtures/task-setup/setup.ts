import { writeFileSync } from "node:fs";
import { join } from "node:path";

export function setup(workdir: string): void {
  writeFileSync(join(workdir, "setup-ran.txt"), "setup ran\n", "utf8");
}
