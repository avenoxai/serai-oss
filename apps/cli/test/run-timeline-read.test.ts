import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { createDemoDataset, InMemoryHubStore } from "@serai/core";
import type { RunEventReadStore } from "@serai/core/runs";
import { readRunTimelinePage } from "../src/run-timeline-read.js";

const scope = { workspaceId: "ws_demo", projectId: "proj_serai" };

function runReadPort(store: InMemoryHubStore): RunEventReadStore {
  return {
    snapshot() {
      const { runs, runEvents } = store.snapshot();
      return { runs, runEvents };
    }
  };
}

beforeEach(() => {
  vi.useFakeTimers();
  vi.setSystemTime(new Date("2026-10-09T12:00:00.000Z"));
});
afterEach(() => vi.useRealTimers());

describe("CLI run timeline capability consumer", () => {
  it("reads newest and forward pages through a run-only port", async () => {
    const store = new InMemoryHubStore(createDemoDataset());
    const started = store.startRun({ ...scope, actorId: "agent_codex", surface: "codex" });
    for (let index = 0; index < 3; index += 1) {
      store.recordRunEvent({
        ...scope,
        runId: started.run.id,
        eventType: "ContextCompiled",
        safePayload: { label: `context-${index}` }
      });
    }
    const port = runReadPort(store);
    const timelineScope = Object.freeze({ ...scope, runId: started.run.id });
    const newest = await readRunTimelinePage(port, timelineScope, { limit: 2 });
    expect(newest.timeline.items.map((item) => item.sequence)).toEqual([3, 4]);
    expect(newest.timeline.truncated).toBe(true);
    const forward = await readRunTimelinePage(port, timelineScope, {
      afterEventId: started.event.id,
      limit: 2
    });
    expect(forward.timeline.items.map((item) => item.sequence)).toEqual([2, 3]);
    expect(port.snapshot()).not.toHaveProperty("approvals");
    expect(port.snapshot()).not.toHaveProperty("receipts");
  });

  it("resolves an event cursor only inside the same authorized page scope", async () => {
    const store = new InMemoryHubStore(createDemoDataset());
    const started = store.startRun({ ...scope, actorId: "agent_codex", surface: "codex" });
    const foreign = { ...scope, projectId: "proj_avenoxos", runId: started.run.id };
    await expect(readRunTimelinePage(runReadPort(store), foreign, {
      afterEventId: started.event.id,
      limit: 2
    })).rejects.toThrow(/not visible in this scope/);
  });
});
