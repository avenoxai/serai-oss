import { describe, expect, it } from "vitest";

import { laneStatusLabel } from "../app/app/fleet/fleet-format";
import { runEventLabel } from "../lib/run-event-display";

describe("fan-out winner and detach labels", () => {
  it("labels write-once winners and quorum winner sets", () => {
    expect(runEventLabel("FanoutJoined", { winnerTaskId: "task-a" })).toBe("Fan-out winner selected");
    expect(runEventLabel("FanoutJoined", { winnerTaskIds: ["task-a", "task-b"] })).toBe("Fan-out quorum selected");
    expect(laneStatusLabel("succeeded", { winner: true })).toBe("winner");
  });

  it("distinguishes detached cancellation from ordinary cancellation", () => {
    expect(laneStatusLabel("cancelled", { cancelReason: "detached:join-first-success" })).toBe("detached");
    expect(laneStatusLabel("cancelled", { cancelReason: "operator cancelled" })).toBe("cancelled");
  });
});
