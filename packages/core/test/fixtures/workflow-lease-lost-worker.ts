import { createDemoDataset } from "../../src/fixtures.js";
import { SqliteHubStore } from "../../src/store/sqlite.js";

const path = process.env.SERAI_TEST_SQLITE_PATH;
const taskId = process.env.SERAI_TEST_TASK_ID;
if (!path || !taskId) throw new Error("Lost-worker fixture requires its isolated SQLite path and task id.");
const store = new SqliteHubStore(createDemoDataset(), path, { createIfMissing: false });
const result = store.claimWorkflowTask({
  workspaceId: "ws_demo", projectId: "proj_serai", actorId: "agent_codex",
  taskId, now: "2026-10-09T12:00:00.000Z", leaseSeconds: 60
});
// Persisted claim, no graceful close or application completion. The parent waits for death
// before reopening the file; the token is fixture-only evidence of the abandoned claim.
process.stdout.write(JSON.stringify({ taskId: result.task.id, claimToken: result.task.claimToken }), () => {
  process.kill(process.pid, "SIGKILL");
});
