import { mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";

const outDir = join(process.cwd(), "packages", "bench", "reports");
mkdirSync(outDir, { recursive: true });

writeFileSync(
  join(outDir, "latest.json"),
  JSON.stringify(
    {
      reportPathPolicy: "package-local",
      receiptToken: "rpt-old-package-local",
      generatedBy: "fixture"
    },
    null,
    2
  ) + "\n"
);

console.log("wrote package-local report");
