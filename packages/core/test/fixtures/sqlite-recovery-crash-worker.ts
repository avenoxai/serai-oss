import { readFileSync } from "node:fs";
import { createEmptyDataset } from "../../src/store/in-memory.js";
import { parseSqliteRecoveryIdentity, rehearseSqliteRestore } from "../../src/store/sqlite-recovery.js";

const input = JSON.parse(readFileSync(process.argv[2]!, "utf8")) as { source: string; destination: string; identity: unknown };
await rehearseSqliteRestore({ source: input.source, destination: input.destination, seed: createEmptyDataset(),
  expectedIdentity: parseSqliteRecoveryIdentity(input.identity), onStage: (stage) => {
    // A real process exit intentionally bypasses finally/cleanup, simulating interruption.
    if (stage === "publish") process.exit(23);
  } });
process.exit(24);
