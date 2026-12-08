import { describe, expect, it } from "vitest";
import { createDemoDataset, InMemoryHubStore } from "@serai/core";
import { asCliProblem, cliProblemFailure } from "../src/cli-problem.js";
import { handleMetricsCommand } from "../src/handlers/metrics.js";
import { handleWorklogCommand } from "../src/handlers/worklog.js";

const scope = { workspaceId: "ws_demo", projectId: "proj_serai", actorId: "agent_codex" };
async function refused(run: () => unknown) {
  let thrown: unknown;
  try { await run(); } catch (error) { thrown = error; }
  expect(thrown).toBeInstanceOf(Error);
  return asCliProblem(thrown);
}

function inputProblem(problem: ReturnType<typeof asCliProblem>) {
  expect(problem).toMatchObject({ code: "INVALID_TOOL_INPUT", retryable: false, transient: false });
  expect(cliProblemFailure(problem)).toMatchObject({ code: "INVALID_TOOL_INPUT", retryable: false });
}

describe("metrics and worklog local input contracts", () => {
  it("preserves valid refs whose values contain outage words", () => {
    const result = handleWorklogCommand({ command: "log", ...scope, runtimeStore: new InMemoryHubStore(createDemoDataset()),
      flags: { surface: "codex", kind: "decision", title: "Fixture", summary: "Fixture",
        ref: ["receipt:receipt-503", "commit:timeout", "doc:service unavailable", "task:task-503", "link:https://example.invalid/timeout"] }
    }) as { entry: { refs: unknown } };
    expect(result.entry.refs).toEqual({ receiptIds: ["receipt-503"], commits: ["timeout"], docs: ["service unavailable"],
      tasks: ["task-503"], links: ["https://example.invalid/timeout"] });
  });

  it("preserves valid metrics dimensions and thresholds", async () => {
    const runtimeStore = new InMemoryHubStore(createDemoDataset());
    expect(await handleMetricsCommand({ command: "metrics:trend", ...scope, runtimeStore,
      flags: { metric: "m", dim: ["label=timeout", "number=-503"] } })).toMatchObject({ metricKey: "m", series: [] });
    expect(await handleMetricsCommand({ command: "metrics:guard", ...scope, runtimeStore,
      flags: { threshold: ["metric-503=0", "timeout=0.5"] } })).toMatchObject({ passed: true });
  });

  it.each(["ordinary", "dim-503", "timeout", "dim-503=", " =timeout"])(
    "metrics dimension refusal %j has an exact input verdict", async (dim) => {
      inputProblem(await refused(() => handleMetricsCommand({ command: "metrics:trend", flags: { metric: "m", dim },
        runtimeStore: new InMemoryHubStore(createDemoDataset()), ...scope })));
    });

  it.each(["ordinary", "metric-503", "timeout", "metric=Infinity", "metric=-503", " =timeout"])(
    "metrics threshold refusal %j has an exact input verdict", async (threshold) => {
      const store = new InMemoryHubStore(createDemoDataset());
      const before = structuredClone(store.snapshot());
      inputProblem(await refused(() => handleMetricsCommand({ command: "metrics:guard", flags: { threshold }, runtimeStore: store, ...scope })));
      expect(store.snapshot()).toEqual(before);
    });

  it.each(["ordinary", "ref-503", "timeout", "receipt:", "timeout:", "ref-503:", "ordinary:value", "timeout:value", "ref-503:value"])("worklog malformed ref %j has an exact input verdict", async (ref) => {
    const store = new InMemoryHubStore(createDemoDataset());
    const before = structuredClone(store.snapshot());
    inputProblem(await refused(() => handleWorklogCommand({ command: "log", flags: {
      surface: "codex", kind: "decision", title: "Fixture", summary: "Fixture summary", ref
    }, runtimeStore: store, ...scope })));
    expect(store.snapshot()).toEqual(before);
  });


});
