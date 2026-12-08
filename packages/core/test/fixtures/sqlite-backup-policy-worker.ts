import { readFileSync } from "node:fs";
import { createReceipt } from "../../src/receipt.js";
import { createEmptyDataset } from "../../src/store/empty-dataset.js";
import { runSqliteBackupPolicy } from "../../src/store/sqlite-backup-policy.js";
import { parseSqliteRecoveryIdentity } from "../../src/store/sqlite-recovery.js";
import { SqliteHubStore } from "../../src/store/sqlite.js";

const [mode, source, directory, identityFile] = process.argv.slice(2);
if (mode === "crash") {
  await runSqliteBackupPolicy({ source: source!, seed: createEmptyDataset(), expectedIdentity: parseSqliteRecoveryIdentity(JSON.parse(readFileSync(identityFile!, "utf8"))),
    policy: { id: "fixture", directory: directory!, maxAgeMs: 60_000, retainedGenerations: 1, diskBudgetBytes: 100_000_000 },
    onStage(stage) { if (stage === "manifest-published") process.kill(process.pid, "SIGKILL"); } });
} else if (mode === "writer") {
  const store = new SqliteHubStore(createEmptyDataset(), source!, { createIfMissing: false });
  let written = 0;
  const append = () => {
    store.appendReceipt(createReceipt({ workspaceId: "fixture-workspace", actorId: "fixture-agent", toolName: "fixture.policy.continuing-write",
      riskLevel: "read", status: "executed", input: { sequence: ++written } }));
  };
  append(); process.stdout.write("ready\n");
  const timer = setInterval(append, 3);
  process.once("SIGTERM", () => { clearInterval(timer); store.close(); process.exit(0); });
} else {
  throw new Error("Unknown synthetic policy worker mode.");
}
