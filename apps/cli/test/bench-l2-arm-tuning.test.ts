import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { DEFAULT_TUNING_VERSION, type BenchExperimentEventRecord, type WorkspaceTuningOverrideRecord } from "@serai/core";
import { rebuildL2ArmTuningOverridesFromEvents } from "../src/bench/run.js";
import {
  assertL2ArmTuningSelected,
  loadL2ArmTuningConfig,
  matchL2ArmTuningOverride,
  preflightL2ArmTunings,
  resolveBenchRunTuning,
  resolveL2ArmRuntimeTuning,
  resolveL2RunTuningStamp,
  TUNING_CHANGED_MID_RUN_NEXT_STEP,
  TUNING_REFUSAL_NEXT_STEP
} from "../src/bench/l2-arm-tuning.js";
import { commands } from "../src/cli-help.js";

const tempDirs: string[] = [];

afterEach(() => {
  for (const dir of tempDirs.splice(0)) rmSync(dir, { recursive: true, force: true });
});

function writeJson(path: string, value: unknown): void {
  writeFileSync(path, `${JSON.stringify(value, null, 2)}\n`, "utf8");
}

function tuningFixture(): { dir: string; configPath: string } {
  const dir = mkdtempSync(join(tmpdir(), "serai-l2-arm-tuning-"));
  tempDirs.push(dir);
  mkdirSync(join(dir, "knobs"));
  writeJson(join(dir, "knobs", "incumbent-v2.json"), {
    values: {
      "retrieval.lexicalIdfEnabled": 1,
      "frame.evidencePresentationEnabled": 1
    }
  });
  const configPath = join(dir, "sweep.json");
  writeJson(configPath, {
    schemaVersion: 1,
    armTuning: {
      candidate: {
        label: "incumbent-v2",
        overridesFile: "knobs/incumbent-v2.json"
      }
    }
  });
  return { dir, configPath };
}

describe("bench-l2 per-arm tuning config", () => {
  it("parses a relative override file into auditable candidate-arm metadata", () => {
    const { configPath } = tuningFixture();
    const parsed = loadL2ArmTuningConfig(configPath);
    expect(parsed["hub-candidate"]).toMatchObject({
      label: "incumbent-v2",
      sourcePath: expect.stringContaining("knobs/incumbent-v2.json"),
      overrideHash: expect.any(String),
      values: {
        "retrieval.lexicalIdfEnabled": 1,
        "frame.evidencePresentationEnabled": 1
      }
    });
    expect(parsed["hub-candidate"]?.overrideHash).toHaveLength(64);
  });

  it("rejects hub-off overrides and configs targeting an unselected arm", () => {
    const { dir } = tuningFixture();
    const offConfig = join(dir, "off.json");
    writeJson(offConfig, {
      schemaVersion: 1,
      armTuning: { off: "knobs/incumbent-v2.json" }
    });
    expect(() => loadL2ArmTuningConfig(offConfig)).toThrow(/hub-off.*hub-free/);

    const declared = loadL2ArmTuningConfig(join(dir, "sweep.json"));
    expect(() => assertL2ArmTuningSelected(["hub-off", "hub-incumbent"], declared)).toThrow(/absent from --arms/);
  });

  it("resolves the active workspace tuning and pins the declared override values before frame use", async () => {
    const { configPath } = tuningFixture();
    const declared = loadL2ArmTuningConfig(configPath)["hub-candidate"]!;
    const active: WorkspaceTuningOverrideRecord = {
      id: "override-7",
      workspaceId: "ws-candidate",
      revision: 7,
      values: declared.values,
      status: "active",
      proposedBy: "actor",
      approvalId: "approval",
      proposalReceiptId: "receipt",
      activationReceiptId: "activation-receipt",
      proposedAt: "2026-07-18T00:00:00.000Z",
      activatedAt: "2026-07-18T00:01:00.000Z",
      reason: "test"
    };
    const store = { getActiveWorkspaceTuningOverride: async () => active };

    const resolved = await resolveL2ArmRuntimeTuning(store, "ws-candidate", "hub-candidate", declared);
    expect(resolved.tuning.knobs["retrieval.lexicalIdfEnabled"]?.value).toBe(1);
    expect(resolved.tuning.knobs["frame.evidencePresentationEnabled"]?.value).toBe(1);
    expect(resolved.metadata).toMatchObject({
      label: "incumbent-v2",
      effectiveTuningVersion: `${DEFAULT_TUNING_VERSION}+ws.7`
    });
  });

  it("fails closed when the active arm workspace does not match the declared file", async () => {
    const { configPath } = tuningFixture();
    const declared = loadL2ArmTuningConfig(configPath)["hub-candidate"]!;
    const store = { getActiveWorkspaceTuningOverride: async () => undefined };
    await expect(resolveL2ArmRuntimeTuning(store, "ws-candidate", "hub-candidate", declared))
      .rejects.toThrow(/does not match active hub-candidate workspace tuning/);
  });

  it("stamps an already-resolved frame tuning with the audit version", async () => {
    const { configPath } = tuningFixture();
    const declared = loadL2ArmTuningConfig(configPath)["hub-candidate"]!;
    const active: WorkspaceTuningOverrideRecord = {
      id: "override-8",
      workspaceId: "ws-candidate",
      revision: 8,
      values: declared.values,
      status: "active",
      proposedBy: "actor",
      approvalId: "approval",
      proposalReceiptId: "receipt",
      activationReceiptId: "activation-receipt",
      proposedAt: "2026-07-18T00:00:00.000Z",
      activatedAt: "2026-07-18T00:01:00.000Z",
      reason: "test"
    };
    const { tuning } = await resolveL2ArmRuntimeTuning(
      { getActiveWorkspaceTuningOverride: async () => active },
      "ws-candidate",
      "hub-candidate"
    );
    expect(matchL2ArmTuningOverride("hub-candidate", tuning, declared)?.effectiveTuningVersion)
      .toBe(`${DEFAULT_TUNING_VERSION}+ws.8`);
  });

  it("stamps the declared override with the provenance of the tuning it was matched against", async () => {
    const { configPath } = tuningFixture();
    const declared = loadL2ArmTuningConfig(configPath)["hub-candidate"]!;
    const active = activeRecord(9, declared.values);
    const resolved = await resolveL2ArmRuntimeTuning({ getActiveWorkspaceTuningOverride: async () => active }, "ws-candidate", "hub-candidate", declared);

    expect(resolved.provenance).toMatchObject({ source: "override", measurementStatus: "VALID", requestedRevisionId: active.id, requestedRevision: 9 });
    expect(resolved.metadata?.tuningProvenance).toEqual(resolved.provenance);
    expect(resolved.metadata?.effectiveTuningVersion).toBe(resolved.provenance.tuningVersion);
  });

  it("keeps metadata absent for an arm with no declared override, so presence still means declared", async () => {
    const resolved = await resolveL2ArmRuntimeTuning({ getActiveWorkspaceTuningOverride: async () => undefined }, "ws-incumbent", "hub-incumbent");
    expect(resolved.metadata).toBeUndefined();
    expect(resolved.provenance).toMatchObject({ source: "default-no-override", measurementStatus: "VALID", tuningVersion: DEFAULT_TUNING_VERSION });
  });

  it("refuses an arm whose workspace tuning could not be read before any cell is measured as defaults", async () => {
    const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
    try {
      await expect(resolveL2ArmRuntimeTuning(
        { getActiveWorkspaceTuningOverride: async () => { throw new Error("fixture offline"); } },
        "ws-candidate",
        "hub-candidate",
        undefined,
        { sleep: async () => undefined }
      )).rejects.toThrow(/^INVALID_EVIDENCE: ws-candidate workspace tuning defaulted after error \(ACTIVE_TUNING_READ_FAILED\) on 3 attempt\(s\)/);
    } finally {
      warn.mockRestore();
    }
  });
});

function activeRecord(revision: number, values: Record<string, unknown>): WorkspaceTuningOverrideRecord {
  return {
    id: `override-${revision}`,
    workspaceId: "ws-fixture",
    revision,
    values,
    status: "active",
    proposedBy: "actor",
    proposedAt: "2026-09-22T00:00:00.000Z",
    activatedAt: "2026-09-22T00:00:01.000Z"
  };
}

describe("resolveBenchRunTuning (the stamp every bench run publishes under)", () => {
  const sleeps: number[] = [];
  const sleep = async (ms: number) => { sleeps.push(ms); };
  let warn: ReturnType<typeof vi.spyOn>;

  beforeEach(() => { warn = vi.spyOn(console, "warn").mockImplementation(() => {}); });
  afterEach(() => { sleeps.length = 0; warn.mockRestore(); });

  it("returns the tuning with a VALID provenance on the first read, without sleeping", async () => {
    const resolution = await resolveBenchRunTuning({ getActiveWorkspaceTuningOverride: async () => undefined }, "ws-incumbent", { sleep });
    expect(resolution.tuning.tuningVersion).toBe(DEFAULT_TUNING_VERSION);
    expect(Object.keys(resolution.tuning.knobs).length).toBeGreaterThan(0);
    expect(resolution.provenance).toMatchObject({ source: "default-no-override", measurementStatus: "VALID" });
    expect(sleeps).toEqual([]);
  });

  it("retries a transient read failure with 500ms/1000ms backoff and stamps the recovered read", async () => {
    let calls = 0;
    const resolution = await resolveBenchRunTuning({
      getActiveWorkspaceTuningOverride: async () => {
        calls += 1;
        if (calls < 3) throw new Error("TimeoutError: fixture backend");
        return undefined;
      }
    }, "ws-candidate", { sleep });
    expect(calls).toBe(3);
    expect(sleeps).toEqual([500, 1000]);
    expect(resolution.provenance.measurementStatus).toBe("VALID");
  });

  it("refuses to stamp a default the run never read when every attempt fails", async () => {
    let calls = 0;
    await expect(resolveBenchRunTuning({
      getActiveWorkspaceTuningOverride: async () => { calls += 1; throw new Error("fixture offline"); }
    }, "ws-candidate", { sleep })).rejects.toThrow(
      /^INVALID_EVIDENCE: ws-candidate workspace tuning defaulted after error \(ACTIVE_TUNING_READ_FAILED\) on 3 attempt\(s\); refusing to stamp/
    );
    expect(calls).toBe(3);
    expect(sleeps).toEqual([500, 1000]);
  });

  // A stored override the current code cannot apply is deterministic: the row WAS read, so reading
  // it again returns the same fault. Retrying only delays the refusal.
  it("fails a stored-override fault on the first attempt instead of retrying it", async () => {
    let calls = 0;
    await expect(resolveBenchRunTuning({
      getActiveWorkspaceTuningOverride: async () => { calls += 1; return activeRecord(4, { "fixture.retired_knob": 1 }); }
    }, "ws-candidate", { sleep })).rejects.toThrow(
      /^INVALID_EVIDENCE: ws-candidate workspace tuning defaulted after error \(STORED_TUNING_OVERRIDE_INVALID\) on 1 attempt\(s\)/
    );
    expect(calls).toBe(1);
    expect(sleeps).toEqual([]);
  });

  it("keeps the backend exception and the stored values out of the refusal", async () => {
    const failures = [
      resolveBenchRunTuning({ getActiveWorkspaceTuningOverride: async () => { throw new Error("fixture offline sk-FAKE_TEST_TOKEN_xxxxxxxxxxxxxxxxxxxxx"); } }, "ws-a", { attempts: 1, sleep }),
      resolveBenchRunTuning({ getActiveWorkspaceTuningOverride: async () => activeRecord(5, { "fixture.secret_named_knob": 1 }) }, "ws-b", { sleep })
    ];
    for (const failure of failures) {
      const error = await failure.then(() => undefined, (caught: unknown) => caught as Error);
      expect(error?.message).toMatch(/^INVALID_EVIDENCE: /);
      expect(error?.message).not.toMatch(/sk-FAKE_TEST_TOKEN|fixture offline|fixture\.secret_named_knob/);
    }
    expect(sleeps).toEqual([]);
  });

  it.each([
    [0, 1],
    [-2, 1],
    [1.9, 1],
    [Number.NaN, 3]
  ])("reads at least once, and falls back to the default for a non-finite count (attempts=%s → %s)", async (attempts, expectedReads) => {
    let calls = 0;
    await expect(resolveBenchRunTuning({
      getActiveWorkspaceTuningOverride: async () => { calls += 1; throw new Error("fixture offline"); }
    }, "ws-edge", { attempts, sleep })).rejects.toThrow(new RegExp(`on ${expectedReads} attempt\\(s\\)`));
    expect(calls).toBe(expectedReads);
  });
});

describe("the refusal names a next step", () => {
  it("appends the constant remediation built only from registered tuning verbs", async () => {
    const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
    try {
      const error = await resolveBenchRunTuning(
        { getActiveWorkspaceTuningOverride: async () => activeRecord(6, { "fixture.secret_named_knob": 1 }) },
        "ws-hint",
        { sleep: async () => undefined }
      ).then(() => undefined, (caught: unknown) => caught as Error);
      expect(error?.message.endsWith(TUNING_REFUSAL_NEXT_STEP)).toBe(true);
      expect(TUNING_REFUSAL_NEXT_STEP).toMatch(/hub tuning show .*hub tuning revisions .*hub tuning activate --revisionId <id> --approvalId <id>/);
      // Nothing from the store is interpolated into the hint.
      expect(TUNING_REFUSAL_NEXT_STEP).not.toMatch(/ws-hint|fixture\.|override-6/);
    } finally {
      warn.mockRestore();
    }
  });

  it.each(["tuning:show", "tuning:revisions", "tuning:activate"])("names %s, which the CLI registers", (verb) => {
    expect(commands).toContain(verb);
  });
});

describe("preflightL2ArmTunings (before any cell spends)", () => {
  const workspaceByArm = { "hub-incumbent": "ws-incumbent", "hub-candidate": "ws-candidate" } as const;
  const storeBy = (byWorkspace: Record<string, () => Promise<WorkspaceTuningOverrideRecord | undefined>>) => {
    const reads: string[] = [];
    return {
      reads,
      store: {
        getActiveWorkspaceTuningOverride: async (workspaceId: string) => {
          reads.push(workspaceId);
          return byWorkspace[workspaceId]?.();
        }
      }
    };
  };

  it("resolves every hub arm, declared override or not, and skips hub-off", async () => {
    const { store, reads } = storeBy({ "ws-incumbent": async () => undefined, "ws-candidate": async () => undefined });
    const result = await preflightL2ArmTunings(store, { arms: ["hub-off", "hub-incumbent", "hub-candidate"], workspaceByArm, declared: {} });
    expect(reads.sort()).toEqual(["ws-candidate", "ws-incumbent"]);
    expect(Object.keys(result.provenance).sort()).toEqual(["hub-candidate", "hub-incumbent"]);
    expect(result.provenance["hub-incumbent"]).toMatchObject({ source: "default-no-override", measurementStatus: "VALID" });
    expect(result.activeArmTuningOverrides).toEqual({});
  });

  // The bug: an undeclared arm with a stored override the code cannot apply was only read AFTER
  // the whole battery ran, so the refusal discarded paid-for outcomes.
  it("refuses an undeclared arm whose stored override cannot apply, before any spend", async () => {
    const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
    try {
      const { store } = storeBy({
        "ws-incumbent": async () => activeRecord(3, { "fixture.retired_knob": 1 }),
        "ws-candidate": async () => undefined
      });
      await expect(preflightL2ArmTunings(store, { arms: ["hub-incumbent", "hub-candidate"], workspaceByArm, declared: {} }))
        .rejects.toThrow(/^INVALID_EVIDENCE: ws-incumbent workspace tuning defaulted after error \(STORED_TUNING_OVERRIDE_INVALID\) on 1 attempt\(s\)/);
    } finally {
      warn.mockRestore();
    }
  });

  it("still refuses a declared override for an arm with no hub workspace", async () => {
    const { configPath } = tuningFixture();
    const declared = loadL2ArmTuningConfig(configPath)["hub-candidate"]!;
    const { store } = storeBy({});
    await expect(preflightL2ArmTunings(store, { arms: ["hub-candidate"], workspaceByArm: {}, declared: { "hub-candidate": declared } }))
      .rejects.toThrow(/arm tuning incumbent-v2 has no hub workspace/);
  });

  it("stamps a declared override with the provenance it was matched against", async () => {
    const { configPath } = tuningFixture();
    const declared = loadL2ArmTuningConfig(configPath)["hub-candidate"]!;
    const { store } = storeBy({ "ws-candidate": async () => activeRecord(7, declared.values) });
    const result = await preflightL2ArmTunings(store, { arms: ["hub-candidate"], workspaceByArm, declared: { "hub-candidate": declared } });
    expect(result.activeArmTuningOverrides["hub-candidate"]?.tuningProvenance).toEqual(result.provenance["hub-candidate"]);
  });
});

describe("resolveL2RunTuningStamp (after the cells ran)", () => {
  const workspaceByArm = { "hub-incumbent": "ws-incumbent", "hub-candidate": "ws-candidate" } as const;

  it("stamps each hub arm with the version and provenance the pre-flight saw", async () => {
    const store = { getActiveWorkspaceTuningOverride: async () => undefined };
    const preflight = await preflightL2ArmTunings(store, { arms: ["hub-off", "hub-incumbent"], workspaceByArm, declared: {} });
    const stamp = await resolveL2RunTuningStamp(store, { arms: ["hub-off", "hub-incumbent"], workspaceByArm, preflight: preflight.provenance });
    expect(stamp.tuningVersions).toEqual({ "hub-incumbent": DEFAULT_TUNING_VERSION });
    expect(stamp.tuningProvenance["hub-incumbent"]).toEqual(preflight.provenance["hub-incumbent"]);
  });

  it("refuses to stamp cells that ran under a tuning that changed mid-run", async () => {
    const { configPath } = tuningFixture();
    const values = loadL2ArmTuningConfig(configPath)["hub-candidate"]!.values;
    let active: WorkspaceTuningOverrideRecord | undefined;
    const store = { getActiveWorkspaceTuningOverride: async () => active };
    const preflight = await preflightL2ArmTunings(store, { arms: ["hub-candidate"], workspaceByArm, declared: {} });
    active = activeRecord(8, values); // someone activated an override while the battery ran
    await expect(resolveL2RunTuningStamp(store, { arms: ["hub-candidate"], workspaceByArm, preflight: preflight.provenance }))
      .rejects.toThrow(new RegExp(`^INVALID_EVIDENCE: hub-candidate workspace tuning changed during the run \\(${DEFAULT_TUNING_VERSION.replaceAll(".", "\\.")} -> ${DEFAULT_TUNING_VERSION.replaceAll(".", "\\.")}\\+ws\\.8\\)`));
  });

  // GPFW2-FU-L3 (2): activation is the remedy for a pre-flight mismatch, not for a tuning that moved
  // while the battery ran. The mid-run refusal must say re-run after the tuning settles instead.
  it("mid-run refusal does not tell the operator to activate", async () => {
    const { configPath } = tuningFixture();
    const values = loadL2ArmTuningConfig(configPath)["hub-candidate"]!.values;
    let active: WorkspaceTuningOverrideRecord | undefined;
    const store = { getActiveWorkspaceTuningOverride: async () => active };
    const preflight = await preflightL2ArmTunings(store, { arms: ["hub-candidate"], workspaceByArm, declared: {} });
    active = activeRecord(9, values);
    const error = await resolveL2RunTuningStamp(store, { arms: ["hub-candidate"], workspaceByArm, preflight: preflight.provenance })
      .then(() => undefined, (caught: unknown) => caught as Error);

    expect(error?.message).toMatch(/^INVALID_EVIDENCE: hub-candidate workspace tuning changed during the run/);
    expect(error?.message).not.toMatch(/activate/i);
    expect(error?.message).not.toContain(TUNING_REFUSAL_NEXT_STEP);
    expect(error?.message.endsWith(TUNING_CHANGED_MID_RUN_NEXT_STEP)).toBe(true);
  });

  it("keeps the activation remedy for a refusal that activation can fix", async () => {
    const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
    try {
      const error = await resolveBenchRunTuning(
        { getActiveWorkspaceTuningOverride: async () => activeRecord(10, { "fixture.retired_knob": 1 }) },
        "ws-candidate",
        { sleep: async () => undefined }
      ).then(() => undefined, (caught: unknown) => caught as Error);
      expect(error?.message.endsWith(TUNING_REFUSAL_NEXT_STEP)).toBe(true);
      expect(error?.message).not.toContain(TUNING_CHANGED_MID_RUN_NEXT_STEP);
    } finally {
      warn.mockRestore();
    }
  });
});

describe("the mid-run next step", () => {
  it("is a constant that names re-running and where the paid outcomes are kept, and no activation", () => {
    expect(TUNING_CHANGED_MID_RUN_NEXT_STEP).toMatch(/changed while the battery ran/);
    expect(TUNING_CHANGED_MID_RUN_NEXT_STEP).toMatch(/nothing was stamped/);
    expect(TUNING_CHANGED_MID_RUN_NEXT_STEP).toMatch(/re-run/i);
    expect(TUNING_CHANGED_MID_RUN_NEXT_STEP).toMatch(/invalid: true/);
    expect(TUNING_CHANGED_MID_RUN_NEXT_STEP).not.toMatch(/activate/i);
    // The unregistered verb an earlier hint draft named.
    expect(TUNING_CHANGED_MID_RUN_NEXT_STEP).not.toMatch(/bench-stage-candidate/);
  });

  it("names only verbs the CLI registers", () => {
    const named = [...TUNING_CHANGED_MID_RUN_NEXT_STEP.matchAll(/`hub ([a-z0-9-]+)(?: ([a-z0-9-]+))?/g)]
      .map((match) => (match[2] ? `${match[1]}:${match[2]}` : match[1]!));
    expect(named.length).toBeGreaterThan(0);
    for (const verb of named) expect(commands).toContain(verb);
  });
});

describe("rebuildL2ArmTuningOverridesFromEvents keeps the stamped provenance on replay", () => {
  const provenance = {
    source: "override",
    measurementStatus: "VALID",
    tuningVersion: `${DEFAULT_TUNING_VERSION}+ws.9`,
    effectiveTuningHash: "e".repeat(64),
    requestedRevisionId: "override-9",
    requestedRevision: 9,
    requestedOverrideHash: "r".repeat(64)
  };
  const stamp = (tuningProvenance?: unknown) => ({
    label: "incumbent-v2",
    sourcePath: "/fixture/knobs/incumbent-v2.json",
    overrideHash: "h".repeat(64),
    values: { "retrieval.lexicalIdfEnabled": 1 },
    effectiveTuningVersion: `${DEFAULT_TUNING_VERSION}+ws.9`,
    ...(tuningProvenance === undefined ? {} : { tuningProvenance })
  });
  const event = (armTuningOverride: unknown) => ({
    id: "event-fixture",
    arm: "hub-candidate",
    metadata: { armTuningOverride }
  }) as unknown as BenchExperimentEventRecord;

  it("round-trips the bounded provenance fields", () => {
    const rebuilt = rebuildL2ArmTuningOverridesFromEvents([event(stamp(provenance))]);
    expect(rebuilt["hub-candidate"]?.tuningProvenance).toEqual(provenance);
  });

  it("reads a legacy stamp without provenance unchanged", () => {
    const rebuilt = rebuildL2ArmTuningOverridesFromEvents([event(stamp())]);
    expect(rebuilt["hub-candidate"]).toEqual(stamp());
  });

  it.each([
    ["an unknown source", { ...provenance, source: "guessed" }],
    ["an unknown status", { ...provenance, measurementStatus: "MAYBE" }],
    ["a missing effective hash", { ...provenance, effectiveTuningHash: undefined }],
    ["a non-object", "override"]
  ])("drops provenance with %s instead of guessing", (_label, malformed) => {
    const rebuilt = rebuildL2ArmTuningOverridesFromEvents([event(stamp(malformed))]);
    expect(rebuilt["hub-candidate"]).toBeDefined();
    expect(rebuilt["hub-candidate"]).not.toHaveProperty("tuningProvenance");
  });

  it("keeps only the known error codes and drops extra fields", () => {
    const rebuilt = rebuildL2ArmTuningOverridesFromEvents([event(stamp({
      ...provenance,
      error: "free text https://fixture-user@invalid.test",
      rawException: "fixture-payload"
    }))]);
    expect(rebuilt["hub-candidate"]?.tuningProvenance).toEqual(provenance);
  });
});
