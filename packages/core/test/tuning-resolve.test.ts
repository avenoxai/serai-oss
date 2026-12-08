import { afterEach, describe, expect, it, vi } from "vitest";
import { applyTuningOverrides, DEFAULT_TUNING, resolvedTuningSnapshotIdentity, sha256 } from "../src/index.js";
import {
  resolveWorkspaceTuning,
  resolveWorkspaceTuningFromRecords,
  resolveWorkspaceTuningWithProvenance,
  type WorkspaceTuningStore
} from "../src/tuning/resolve.js";
import type { HubTuningKnob, WorkspaceTuningOverrideRecord } from "../src/index.js";

function activeOverride(values: Record<string, unknown>, revision = 7): WorkspaceTuningOverrideRecord {
  return {
    id: `tuning_override_${revision}`,
    workspaceId: "ws_demo",
    revision,
    values,
    status: "active",
    proposedBy: "agent_test",
    proposedAt: "2026-07-05T02:10:00.000Z",
    activatedAt: "2026-07-05T02:11:00.000Z"
  };
}

function mutableNumberOverride(): { knobKey: string; oldValue: number; newValue: number } {
  for (const [knobKey, knob] of Object.entries(DEFAULT_TUNING.knobs)) {
    if (!knob.mutable || typeof knob.value !== "number" || !Number.isFinite(knob.value)) continue;
    const bounds = (knob as HubTuningKnob<number>).bounds;
    const min = typeof bounds?.min === "number" ? bounds.min : Number.NEGATIVE_INFINITY;
    const max = typeof bounds?.max === "number" ? bounds.max : Number.POSITIVE_INFINITY;
    const up = Number((knob.value + 0.01).toFixed(4));
    if (up <= max) return { knobKey, oldValue: knob.value, newValue: up };
    const down = Number((knob.value - 0.01).toFixed(4));
    if (down >= min) return { knobKey, oldValue: knob.value, newValue: down };
  }
  throw new Error("DEFAULT_TUNING must contain at least one mutable numeric knob for resolver coverage.");
}

describe("resolveWorkspaceTuning", () => {
  it("content-addresses effective knob values independently from the revision label", () => {
    const relabeled = { ...DEFAULT_TUNING, tuningVersion: `${DEFAULT_TUNING.tuningVersion}+label-only` };
    const { knobKey, newValue } = mutableNumberOverride();
    const changed = applyTuningOverrides(DEFAULT_TUNING, { [knobKey]: newValue }, 9);

    const incumbent = resolvedTuningSnapshotIdentity(DEFAULT_TUNING);
    const labelOnly = resolvedTuningSnapshotIdentity(relabeled);
    const changedValues = resolvedTuningSnapshotIdentity(changed);

    expect(labelOnly.tuningVersion).not.toBe(incumbent.tuningVersion);
    expect(labelOnly.contentHash).toBe(incumbent.contentHash);
    expect(changedValues.contentHash).not.toBe(incumbent.contentHash);
  });

  it("returns the frozen default tuning when no active override exists", async () => {
    const calls: string[] = [];
    const store: WorkspaceTuningStore = {
      async getActiveWorkspaceTuningOverride(workspaceId) {
        calls.push(workspaceId);
        return undefined;
      }
    };

    const tuning = await resolveWorkspaceTuning(store, "ws_demo");

    expect(tuning).toBe(DEFAULT_TUNING);
    expect(calls).toEqual(["ws_demo"]);
  });

  it("applies the active workspace override and stamps the workspace revision", async () => {
    const { knobKey, oldValue, newValue } = mutableNumberOverride();
    const store: WorkspaceTuningStore = {
      async getActiveWorkspaceTuningOverride() {
        return activeOverride({ [knobKey]: newValue });
      }
    };

    const tuning = await resolveWorkspaceTuning(store, "ws_demo");

    expect(tuning).not.toBe(DEFAULT_TUNING);
    expect(tuning.tuningVersion).toBe(`${DEFAULT_TUNING.tuningVersion}+ws.7`);
    expect(tuning.knobs[knobKey]?.value).toBe(newValue);
    expect(DEFAULT_TUNING.knobs[knobKey]?.value).toBe(oldValue);
  });

  it("fails closed to defaults when the store read throws", async () => {
    const store: WorkspaceTuningStore = {
      async getActiveWorkspaceTuningOverride() {
        throw new Error("temporary store outage");
      }
    };

    await expect(resolveWorkspaceTuning(store, "ws_demo")).resolves.toBe(DEFAULT_TUNING);
  });

  it("fails closed to defaults when a stored override no longer validates", async () => {
    const store: WorkspaceTuningStore = {
      async getActiveWorkspaceTuningOverride() {
        return activeOverride({ "unknown.knob": 1 });
      }
    };

    await expect(resolveWorkspaceTuning(store, "ws_demo")).resolves.toBe(DEFAULT_TUNING);
  });
});


describe("resolveWorkspaceTuningFromRecords", () => {
  it("ignores foreign workspaces and inactive revisions in a hydrated snapshot", () => {
    const key = "approvals.gateRequestTtlMinutes";
    const records: WorkspaceTuningOverrideRecord[] = [
      activeOverride({ [key]: 60 }, 1),
      { ...activeOverride({ [key]: 120 }, 2), status: "superseded" },
      { ...activeOverride({ [key]: 180 }, 3), status: "proposed" },
      { ...activeOverride({ [key]: 240 }, 4), workspaceId: "ws_other" }
    ];
    const tuning = resolveWorkspaceTuningFromRecords(records, "ws_demo");
    expect(tuning.knobs[key]?.value).toBe(60);
    expect(tuning.tuningVersion).toBe(`${DEFAULT_TUNING.tuningVersion}+ws.1`);
    expect(resolveWorkspaceTuningFromRecords(records, "ws_missing")).toBe(DEFAULT_TUNING);
  });

  it("retains the default fallback for an invalid stored override", () => {
    expect(resolveWorkspaceTuningFromRecords([activeOverride({ "unknown.knob": 1 })], "ws_demo"))
      .toBe(DEFAULT_TUNING);
  });
});

describe("tuning fallback visibility", () => {
  afterEach(() => {
    vi.restoreAllMocks();
    vi.useRealTimers();
  });

  // Each case uses its own workspace id: the warning is deduped per (workspace, source, reason)
  // within a time window, so a shared id would make one case swallow another's warning.
  it("names the workspace and the reason when a hydrated override stops validating", () => {
    const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
    const records = [{ ...activeOverride({ "unknown.knob": 1 }), workspaceId: "ws_warn_records" }];

    expect(resolveWorkspaceTuningFromRecords(records, "ws_warn_records")).toBe(DEFAULT_TUNING);

    expect(warn).toHaveBeenCalledTimes(1);
    const message = String(warn.mock.calls[0]?.[0]);
    expect(message).toContain("ws_warn_records");
    expect(message).toContain("DEFAULT_TUNING");
    expect(message).toContain("unknown.knob");
  });

  it("warns once per repeated identical fallback so a per-approval path cannot flood", () => {
    const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
    const records = [{ ...activeOverride({ "unknown.knob": 1 }), workspaceId: "ws_warn_dedupe" }];

    resolveWorkspaceTuningFromRecords(records, "ws_warn_dedupe");
    resolveWorkspaceTuningFromRecords(records, "ws_warn_dedupe");
    resolveWorkspaceTuningFromRecords(records, "ws_warn_dedupe");

    expect(warn).toHaveBeenCalledTimes(1);
  });

  it("re-announces a fallback that never clears so a long-lived process keeps signalling", () => {
    vi.useFakeTimers();
    vi.setSystemTime(new Date("2026-09-22T00:00:00.000Z"));
    const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
    const records = [{ ...activeOverride({ "unknown.knob": 1 }), workspaceId: "ws_warn_window" }];

    resolveWorkspaceTuningFromRecords(records, "ws_warn_window");
    expect(warn).toHaveBeenCalledTimes(1);

    // A minute later the per-approval path still cannot flood: the dedupe window is open.
    vi.advanceTimersByTime(60_000);
    resolveWorkspaceTuningFromRecords(records, "ws_warn_window");
    expect(warn).toHaveBeenCalledTimes(1);

    // An hour later the same permanent failure is announced again rather than swallowed forever,
    // which is the whole point: an operator who missed the first line still gets a signal.
    vi.advanceTimersByTime(60 * 60 * 1000);
    resolveWorkspaceTuningFromRecords(records, "ws_warn_window");
    expect(warn).toHaveBeenCalledTimes(2);
  });

  it("surfaces a live read that throws instead of silently serving defaults", async () => {
    const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
    const store: WorkspaceTuningStore = {
      async getActiveWorkspaceTuningOverride() {
        throw new Error("temporary store outage");
      }
    };

    await expect(resolveWorkspaceTuning(store, "ws_warn_live")).resolves.toBe(DEFAULT_TUNING);

    expect(warn).toHaveBeenCalledTimes(1);
    expect(String(warn.mock.calls[0]?.[0])).toContain("temporary store outage");
  });

  it("stays silent for the benign cases: no override, foreign workspace, empty records", async () => {
    const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
    const store: WorkspaceTuningStore = {
      async getActiveWorkspaceTuningOverride() {
        return undefined;
      }
    };

    expect(resolveWorkspaceTuningFromRecords([], "ws_warn_quiet")).toBe(DEFAULT_TUNING);
    expect(resolveWorkspaceTuningFromRecords([activeOverride({})], "ws_warn_quiet")).toBe(DEFAULT_TUNING);
    await expect(resolveWorkspaceTuning(store, "ws_warn_quiet")).resolves.toBe(DEFAULT_TUNING);

    expect(warn).not.toHaveBeenCalled();
  });

  it("still falls back when the thrown value cannot even be stringified", async () => {
    const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
    const store: WorkspaceTuningStore = {
      async getActiveWorkspaceTuningOverride() {
        throw { toString: () => { throw new Error("hostile toString"); } };
      }
    };

    await expect(resolveWorkspaceTuning(store, "ws_warn_unprintable")).resolves.toBe(DEFAULT_TUNING);
    expect(warn).toHaveBeenCalledTimes(1);
    expect(String(warn.mock.calls[0]?.[0])).toContain("unprintable thrown value");
  });
});

describe("resolveWorkspaceTuningWithProvenance", () => {
  afterEach(() => {
    vi.restoreAllMocks();
  });

  function storeReturning(read: () => Promise<WorkspaceTuningOverrideRecord | undefined>): WorkspaceTuningStore {
    return { getActiveWorkspaceTuningOverride: read };
  }

  it("marks a workspace with no override as a VALID default, not a fallback", async () => {
    const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
    const resolution = await resolveWorkspaceTuningWithProvenance(storeReturning(async () => undefined), "ws_prov_none");

    expect(resolution.tuning).toBe(DEFAULT_TUNING);
    expect(resolution.provenance).toEqual({
      source: "default-no-override",
      measurementStatus: "VALID",
      tuningVersion: DEFAULT_TUNING.tuningVersion,
      effectiveTuningHash: resolvedTuningSnapshotIdentity(DEFAULT_TUNING).contentHash
    });
    expect(warn).not.toHaveBeenCalled();
  });

  it("names the override revision it applied and hashes requested and effective values apart", async () => {
    const { knobKey, newValue } = mutableNumberOverride();
    const record = activeOverride({ [knobKey]: newValue }, 11);
    const resolution = await resolveWorkspaceTuningWithProvenance(storeReturning(async () => record), "ws_prov_override");

    expect(resolution.tuning.knobs[knobKey]?.value).toBe(newValue);
    expect(resolution.provenance).toEqual({
      source: "override",
      measurementStatus: "VALID",
      tuningVersion: `${DEFAULT_TUNING.tuningVersion}+ws.11`,
      requestedRevisionId: record.id,
      requestedRevision: 11,
      requestedOverrideHash: sha256(record.values),
      effectiveTuningHash: resolvedTuningSnapshotIdentity(resolution.tuning).contentHash
    });
    expect(resolution.provenance.effectiveTuningHash).not.toBe(resolvedTuningSnapshotIdentity(DEFAULT_TUNING).contentHash);
  });

  it("labels a read that threw as INVALID_EVIDENCE while still serving defaults and warning", async () => {
    const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
    const resolution = await resolveWorkspaceTuningWithProvenance(
      storeReturning(async () => { throw new Error("fixture store outage"); }),
      "ws_prov_read_failed"
    );

    expect(resolution.tuning).toBe(DEFAULT_TUNING);
    expect(resolution.provenance).toEqual({
      source: "default-after-error",
      measurementStatus: "INVALID_EVIDENCE",
      tuningVersion: DEFAULT_TUNING.tuningVersion,
      effectiveTuningHash: resolvedTuningSnapshotIdentity(DEFAULT_TUNING).contentHash,
      error: "ACTIVE_TUNING_READ_FAILED"
    });
    // The operator signal is unchanged: the fallback warning still names the reason on stderr.
    expect(warn).toHaveBeenCalledTimes(1);
    expect(String(warn.mock.calls[0]?.[0])).toContain("fixture store outage");
  });

  it("keeps the identity of a stored override the current code can no longer apply", async () => {
    vi.spyOn(console, "warn").mockImplementation(() => {});
    const record = activeOverride({ "fixture.retired_knob": 1 }, 4);
    const resolution = await resolveWorkspaceTuningWithProvenance(storeReturning(async () => record), "ws_prov_invalid");

    expect(resolution.tuning).toBe(DEFAULT_TUNING);
    expect(resolution.provenance).toEqual({
      source: "default-after-error",
      measurementStatus: "INVALID_EVIDENCE",
      tuningVersion: DEFAULT_TUNING.tuningVersion,
      effectiveTuningHash: resolvedTuningSnapshotIdentity(DEFAULT_TUNING).contentHash,
      requestedRevisionId: record.id,
      requestedRevision: 4,
      requestedOverrideHash: sha256(record.values),
      error: "STORED_TUNING_OVERRIDE_INVALID"
    });
  });

  it("omits the requested hash rather than failing when the stored values cannot be hashed", async () => {
    vi.spyOn(console, "warn").mockImplementation(() => {});
    const values: Record<string, unknown> = {};
    values.loop = values;
    const record = { ...activeOverride({}, 6), values } as WorkspaceTuningOverrideRecord;
    const resolution = await resolveWorkspaceTuningWithProvenance(storeReturning(async () => record), "ws_prov_cyclic");

    expect(resolution.tuning).toBe(DEFAULT_TUNING);
    expect(resolution.provenance).toMatchObject({
      measurementStatus: "INVALID_EVIDENCE",
      requestedRevisionId: record.id,
      error: "STORED_TUNING_OVERRIDE_INVALID"
    });
    expect(resolution.provenance).not.toHaveProperty("requestedOverrideHash");
  });

  it.each([
    ["an exception carrying a credential-bearing URL", () => new Error("https://fixture-user:sk-FAKE_TEST_TOKEN_xxxxxxxxxxxxxxxxxxxxx@db.invalid.test/fixture-payload")],
    ["a thrown value whose toString throws", () => ({ toString: () => { throw new Error("fixture-payload"); } })]
  ])("keeps %s out of the durable provenance", async (label, failure) => {
    vi.spyOn(console, "warn").mockImplementation(() => {});
    const resolution = await resolveWorkspaceTuningWithProvenance(
      storeReturning(async () => { throw failure(); }),
      `ws_prov_egress_${label.length}`
    );

    expect(resolution.provenance.error).toBe("ACTIVE_TUNING_READ_FAILED");
    expect(JSON.stringify(resolution.provenance)).not.toMatch(/sk-FAKE_TEST_TOKEN|fixture-user|invalid\.test|fixture-payload/);
  });

  it("backs resolveWorkspaceTuning, which returns the same tuning object", async () => {
    vi.spyOn(console, "warn").mockImplementation(() => {});
    const { knobKey, newValue } = mutableNumberOverride();
    const store = storeReturning(async () => activeOverride({ [knobKey]: newValue }, 12));
    const direct = await resolveWorkspaceTuning(store, "ws_prov_parity");
    const withProvenance = await resolveWorkspaceTuningWithProvenance(store, "ws_prov_parity");
    expect(direct).toEqual(withProvenance.tuning);
    expect(direct.tuningVersion).toBe(withProvenance.provenance.tuningVersion);
  });
});
