import { createDemoDataset } from "../../src/fixtures.js";
import { createEmptyDataset } from "../../src/store/empty-dataset.js";
import { SqliteHubStore } from "../../src/store/sqlite.js";
import "../../src/scheduler-runners.js";

const path = process.env.SERAI_TEST_SQLITE_PATH;
if (!path || !process.send) throw new Error("worker requires SQLite path and IPC");
const store = new SqliteHubStore(process.env.SERAI_TEST_SEED === "demo" ? createDemoDataset() : createEmptyDataset(), path);

process.on("message", async (message: any) => {
  if (message.type === "prepare") {
    store.snapshot();
    process.send!({ type: "ready", round: message.round });
  } else if (message.type === "go") {
    try {
      let result: any;
      if (message.scenario === "claim") {
        result = store.claimWorkflowTask(message.input);
        result = { winner: !result.existing, id: result.task.id };
      } else if (message.scenario === "claim-point") {
        result = await store.claimWorkflowTaskPoint(message.input);
        result = { winner: result.state === "found" && !result.value.existing, id: result.value?.task.id };
      } else if (message.scenario === "schedule") {
        result = store.runWorkflowScheduleNow(message.input);
        result = { winner: Boolean(result.task) && !result.existing, id: result.task?.id };
      } else if (message.scenario === "due-schedule") {
        result = store.runDueWorkflowSchedules(message.input);
        result = { winner: result.ran.length === 1, id: result.ran[0]?.task.id };
      } else {
        result = store.recordInboundEventAndDispatch(message.input);
        result = { winner: result.dispatched && !result.idempotent, id: result.task?.id };
      }
      process.send!({ type: "result", round: message.round, result });
    } catch (error) {
      process.send!({ type: "error", round: message.round, error: error instanceof Error ? error.message : String(error) });
    }
  } else if (message.type === "fail") {
    store.close();
    process.stderr.write("intentional lifecycle failure\n", () => process.exit(23));
  } else if (message.type === "close") {
    store.close();
    process.exit(0);
  }
});

process.send({ type: "online" });
