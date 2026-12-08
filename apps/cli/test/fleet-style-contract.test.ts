import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterAll, describe, expect, it } from "vitest";
import { parseFleetSupervisorLanes } from "@serai/core";
import {
  buildFleetLocalPlan,
  buildFleetManifest,
  buildFleetPlan,
  readFleetManifest,
  renderFleetLanePrompt,
  writeFleetManifest,
  type FleetLocalPlan
} from "../src/fleet-supervisor.js";

const scratch = mkdtempSync(join(tmpdir(), "fleet-style-contract-"));
afterAll(() => rmSync(scratch, { recursive: true, force: true }));

const manifestPath = join(scratch, "manifest.json");

const TERSE_MARKER = "## Style contract";

describe("renderFleetLanePrompt with styleContract", () => {
  const styleContract = { id: "terse-v1" as const, text: "Respond terse. Filler dies." };

  it("inserts the style section between protocol and mission when a task id exists", () => {
    const prompt = renderFleetLanePrompt({
      instructions: "Map the thing.",
      taskId: "task-123",
      styleContract
    });
    const protocolIdx = prompt.indexOf("## Serai fleet lane protocol");
    const styleIdx = prompt.indexOf(TERSE_MARKER);
    const missionIdx = prompt.indexOf("## Lane mission");
    expect(protocolIdx).toBeGreaterThanOrEqual(0);
    expect(styleIdx).toBeGreaterThan(protocolIdx);
    expect(missionIdx).toBeGreaterThan(styleIdx);
    expect(prompt).toContain("Respond terse. Filler dies.");
  });

  it("still renders the style section without a task id", () => {
    const prompt = renderFleetLanePrompt({ instructions: "Map the thing.", styleContract });
    expect(prompt).toContain(TERSE_MARKER);
    expect(prompt.indexOf(TERSE_MARKER)).toBeLessThan(prompt.indexOf("## Lane mission"));
    expect(prompt).toContain("Map the thing.");
  });

  it("renders no style section when no contract is passed", () => {
    expect(renderFleetLanePrompt({ instructions: "Map.", taskId: "t" })).not.toContain(TERSE_MARKER);
    expect(renderFleetLanePrompt({ instructions: "Map." })).toBe("Map.");
  });
});

describe("buildFleetLocalPlan styleContract resolution", () => {
  const baseInput = {
    manifestPath,
    baseCommit: "0123456789abcdef0123456789abcdef01234567",
    staggerMs: 0
  };

  const lanesJson = (extra: Record<string, unknown> = {}, laneRole = "qa") => parseFleetSupervisorLanes([
    { content: "Report on X.", laneRole, laneClaims: [], ...extra }
  ]);

  const onlyLane = (plan: FleetLocalPlan) => {
    expect(plan.lanes).toHaveLength(1);
    return plan.lanes[0]!;
  };

  it("auto mode injects terse-v1 for read-only roles and records it on the plan lane", () => {
    const lane = onlyLane(buildFleetLocalPlan({ ...baseInput, lanes: lanesJson() }));
    expect(lane.prompt).toContain(TERSE_MARKER);
    expect(lane.styleContract).toBe("terse-v1");
  });

  it("persists the resolved style contract in the fleet manifest audit lane", () => {
    const lanes = lanesJson();
    const localPlan = buildFleetLocalPlan({ ...baseInput, lanes });
    const plan = buildFleetPlan({
      lanes,
      profile: "manual",
      resources: {
        cpuCount: 4,
        freeMemoryBytes: 16 * 1024 ** 3,
        loadAverage1m: 0,
        existingCodexProcesses: 0
      }
    });
    const manifest = buildFleetManifest({
      workspaceId: "ws_test",
      projectId: "proj_test",
      actorId: "agent_test",
      surface: "codex",
      plan,
      lanes,
      localPlan,
      manifestPath,
      now: "2026-07-24T00:00:00.000Z"
    });

    writeFleetManifest(manifestPath, manifest);
    expect(readFleetManifest(manifestPath).lanes[0]?.styleContract).toBe("terse-v1");
  });

  it("auto mode leaves executor lanes untouched", () => {
    const lane = onlyLane(buildFleetLocalPlan({
      ...baseInput,
      lanes: lanesJson({ laneClaims: ["src/foo.ts"] }, "executor")
    }));
    expect(lane.prompt).not.toContain(TERSE_MARKER);
    expect(lane.styleContract).toBeUndefined();
  });

  it("fleet mode off suppresses the read-only default", () => {
    const lane = onlyLane(buildFleetLocalPlan({ ...baseInput, lanes: lanesJson(), styleContractMode: "off" }));
    expect(lane.prompt).not.toContain(TERSE_MARKER);
    expect(lane.styleContract).toBeUndefined();
  });

  it("fleet mode on forces the contract onto executor lanes", () => {
    const lane = onlyLane(buildFleetLocalPlan({
      ...baseInput,
      lanes: lanesJson({ laneClaims: ["src/foo.ts"] }, "executor"),
      styleContractMode: "on"
    }));
    expect(lane.prompt).toContain(TERSE_MARKER);
    expect(lane.styleContract).toBe("terse-v1");
  });

  it("lane-local off beats fleet mode on", () => {
    const lane = onlyLane(buildFleetLocalPlan({
      ...baseInput,
      lanes: lanesJson({ styleContract: "off" }),
      styleContractMode: "on"
    }));
    expect(lane.prompt).not.toContain(TERSE_MARKER);
  });

  it("the injected prompt keeps the byte-exactness rule so payload is protected", () => {
    const lane = onlyLane(buildFleetLocalPlan({ ...baseInput, lanes: lanesJson() }));
    expect(lane.prompt).toMatch(/byte-exact/);
  });

  it("parseFleetSupervisorLanes rejects unknown styleContract values", () => {
    expect(() => parseFleetSupervisorLanes([
      { content: "x", laneRole: "qa", laneClaims: [], styleContract: "caveman-ultra" }
    ])).toThrow(/styleContract 'caveman-ultra' is not recognized/);
  });
});
