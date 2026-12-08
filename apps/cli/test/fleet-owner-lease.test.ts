import * as childProcess from "node:child_process";
import { mkdtempSync, readFileSync, rmSync, writeFileSync, symlinkSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import { collectDoctorProcessCensus, composeDoctorOperationalReport } from "../src/doctor-census.js";
import { createDemoDataset, InMemoryHubStore } from "@serai/core";
import { handleDelegationCommand, inspectLocalFleetCapacity } from "../src/handlers/delegation.js";
import { claimFleetOwner, fleetOwnerClaimStatus, normalizeFleetOwnerClaim, releaseFleetOwner, renewFleetOwner } from "../src/fleet-owner-lease.js";
import { fleetLaneWorktreeIsDirty, createFleetManifest, finalizeReservedFleetManifest, mutateFleetManifest, readFleetManifest, type FleetManifest } from "../src/fleet-supervisor.js";

vi.mock("node:child_process", async (importOriginal) => {
  const actual = await importOriginal<typeof import("node:child_process")>();
  return { ...actual, spawnSync: vi.fn(actual.spawnSync) };
});

const now = "2026-10-17T12:00:00.000Z";
const later = "2026-10-17T12:02:00.000Z";
const worktrees = [{ worktreePath: "/declared/worktree", baseCommit: "a".repeat(40), headCommit: "b".repeat(40) }];
const dirs: string[] = [];
function fixture() {
  const dir = mkdtempSync(join(tmpdir(), "serai-owner-lease-")); dirs.push(dir);
  const path = join(dir, "manifest.json");
  const manifest = { schemaVersion: 1, kind: "serai-fleet-manifest", createdAt: now, updatedAt: now, workspaceId: "fixture", surface: "codex", profile: "laptop_safe", resourceBudget: {}, plan: {}, fanOutGroupId: "reserved-group", lanes: [] } as unknown as FleetManifest;
  const reservation = createFleetManifest(path, manifest);
  return { path, reservation };
}
afterEach(() => { for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true }); });

describe("explicit fleet owner lease", () => {
  it("does not turn a launch session into a claim and reports uncovered worktrees", () => {
    const { reservation } = fixture();
    const manifest = { ...reservation, sessionId: "launch-session", lanes: [{ worktreePath: "/uncovered" }] } as FleetManifest;
    expect(fleetOwnerClaimStatus(manifest, now)).toEqual({ state: "unclaimed", claim: null, clockRollback: false, expiryEstablished: false, uncoveredWorktrees: ["/uncovered"] });
  });
  it.each([undefined, 0, 0.9, 61, Infinity, NaN])("requires explicit bounded TTL %s", (ttl) => {
    const { path } = fixture();
    expect(() => claimFleetOwner(path, { sessionId: "owner", ttlMinutes: ttl as number, worktrees, now })).toThrow(/explicit TTL/);
    expect(readFleetManifest(path).ownerClaim).toBeUndefined();
  });
  it("claims and normalizes declared metadata without inspecting git", () => {
    const { path } = fixture();
    const result = claimFleetOwner(path, { sessionId: " owner ", ttlMinutes: 1, worktrees, now });
    expect(result.ownerClaim).toMatchObject({ sessionId: "owner", ttlMinutes: 1, renewedAt: now, worktrees });
    expect(result.ownerClaim?.generation).toMatch(/^[0-9a-f-]{36}$/);
    expect(fleetOwnerClaimStatus(result, now).state).toBe("claimed-fresh");
    expect(fleetOwnerClaimStatus(result, "2026-10-17T12:01:00Z").state).toBe("claimed-expired");
    expect(fleetOwnerClaimStatus(result, "2026-10-17T11:59:59Z").state).toBe("claimed-clock-uncertain");
  });
  it("refuses fresh replacement and fences expired takeover by generation", () => {
    const { path } = fixture();
    const first = claimFleetOwner(path, { sessionId: "owner", ttlMinutes: 1, worktrees, now }).ownerClaim!;
    const input = { sessionId: "next", ttlMinutes: 1, worktrees, observedGeneration: first.generation };
    expect(() => claimFleetOwner(path, { ...input, now })).toThrow(/fresh/);
    expect(() => claimFleetOwner(path, { ...input, observedGeneration: "wrong", now: later })).toThrow(/observed generation/);
    const next = claimFleetOwner(path, { ...input, now: later }).ownerClaim!;
    expect(next.generation).not.toBe(first.generation);
    expect(() => renewFleetOwner(path, { sessionId: "owner", generation: first.generation, now: later })).toThrow(/matching/);
    expect(() => releaseFleetOwner(path, { sessionId: "owner", generation: first.generation, now: later })).toThrow(/matching/);
  });
  it("renew and release require both session and generation and renewal refuses rollback", () => {
    const { path } = fixture();
    const claim = claimFleetOwner(path, { sessionId: "owner", ttlMinutes: 1, worktrees, now }).ownerClaim!;
    expect(() => renewFleetOwner(path, { sessionId: "other", generation: claim.generation, now: later })).toThrow(/matching/);
    expect(() => releaseFleetOwner(path, { sessionId: "owner", generation: "wrong", now })).toThrow(/matching/);
    expect(() => renewFleetOwner(path, { sessionId: "owner", generation: claim.generation, now: "2026-10-17T11:59:59Z" })).toThrow(/rollback/);
    expect(renewFleetOwner(path, { sessionId: "owner", generation: claim.generation, now: later }).ownerClaim).toMatchObject({ renewedAt: later, generation: claim.generation, ttlMinutes: 1 });
    expect(releaseFleetOwner(path, { sessionId: "owner", generation: claim.generation, now: later }).ownerClaim).toBeUndefined();
  });
  it.each([{ worktreePath: "relative" }, { baseCommit: "abc" }, { headCommit: "HEAD" }])("rejects incomplete declared metadata %j", (override) => {
    const { path } = fixture();
    expect(() => claimFleetOwner(path, { sessionId: "owner", ttlMinutes: 1, worktrees: [{ ...worktrees[0]!, ...override }], now })).toThrow();
  });
  it("rejects malformed persisted claim, generation, timestamps and duplicate paths", () => {
    const claim = { sessionId: "owner", ttlMinutes: 1, generation: "77777777-7777-4777-8777-777777777777", renewedAt: now, worktrees };
    expect(() => normalizeFleetOwnerClaim({ ...claim, generation: "old" })).toThrow(/UUID/);
    expect(() => normalizeFleetOwnerClaim({ ...claim, renewedAt: "yesterday" })).toThrow(/timestamp/);
    expect(() => normalizeFleetOwnerClaim({ ...claim, worktrees: [...worktrees, ...worktrees] })).toThrow(/duplicate/);
  });
  it("create-only refuses overwrite and finalization preserves a concurrently acquired claim", () => {
    const { path, reservation } = fixture();
    expect(() => createFleetManifest(path, reservation)).toThrow(/already exists/);
    const claimed = claimFleetOwner(path, { sessionId: "owner", ttlMinutes: 1, worktrees, now });
    const final = finalizeReservedFleetManifest(path, reservation, { ...reservation, parentRunId: "parent" });
    expect(final.ownerClaim).toEqual(claimed.ownerClaim);
    expect(final.parentRunId).toBe("parent");
  });
  it("changed reservation or replay group is retained byte-for-byte on refusal", () => {
    const { path, reservation } = fixture();
    expect(() => finalizeReservedFleetManifest(path, reservation, { ...reservation, fanOutGroupId: "different" })).toThrow(/different group/);
    mutateFleetManifest(path, (current) => ({ ...current, parentRunId: "changed" }));
    const before = readFileSync(path, "utf8");
    expect(() => finalizeReservedFleetManifest(path, reservation, reservation)).toThrow(/reservation changed/);
    expect(readFileSync(path, "utf8")).toBe(before);
  });
  it("creates absent destination parents and refuses dangling destination symlinks", () => {
    const { path, reservation } = fixture();
    const nested = join(path + "-new", "child", "manifest.json");
    dirs.push(path + "-new");
    expect(createFleetManifest(nested, reservation)).toMatchObject({ fanOutGroupId: "reserved-group" });
    const link = join(path + "-new", "link.json");
    symlinkSync(join(path + "-new", "missing.json"), link);
    expect(() => createFleetManifest(link, reservation)).toThrow(/already exists/);
  });
  it("local doctor reports fresh, expired, and unclaimed leases with uncovered paths", () => {
    const { path, reservation } = fixture();
    const census = (time: string) => collectDoctorProcessCensus({
      homeDir: path + "-home", projectRoot: path + "-root", cwd: path + "-root", env: { SERAI_FLEET_MANIFEST: path }, nowMs: Date.parse(time),
      dependencies: { listProcesses: () => [], listTempHomeNames: () => [], resolveFleetCacheRoot: () => path + "-cache" }
    });
    expect(census(now).fleetOwnerLeases?.[0]?.state).toBe("unclaimed");
    claimFleetOwner(path, { sessionId: "owner", ttlMinutes: 1, worktrees, now });
    expect(census(now).fleetOwnerLeases?.[0]?.state).toBe("claimed-fresh");
    expect(census(later).fleetOwnerLeases?.[0]?.state).toBe("claimed-expired");
    const rollback = composeDoctorOperationalReport({}, { syncHealth: { health: { verdict: "ok" } }, processCensus: census("2026-10-17T11:59:59Z") }, { compact: true });
    expect(rollback.processCensus.fleetOwnerLeases).toMatchObject({ "claimed-expired": 0, "claimed-fresh": 0, "claimed-clock-uncertain": 1, clockRollback: 1 });
    // Census accepts old minimal manifests and still reports uncovered paths.
    writeFileSync(path, JSON.stringify({ ...reservation, lanes: [{ worktreePath: "/uncovered", pid: 123 }] }));
    expect(census(now).fleetOwnerLeases?.[0]?.uncoveredWorktrees).toEqual(["/uncovered"]);
    expect(census(now).scanned.ownedFleetProcessGroups).toBe(1);
    const compact = composeDoctorOperationalReport({}, { syncHealth: { health: { verdict: "ok" } }, processCensus: census(now) }, { compact: true });
    expect(compact.processCensus.fleetOwnerLeases).toEqual({ unclaimed: 1, "claimed-fresh": 0, "claimed-expired": 0, "claimed-clock-uncertain": 0, uncoveredWorktrees: 1, clockRollback: 0 });
    expect(JSON.stringify(compact)).not.toContain("/uncovered");
    expect(JSON.stringify(compact.operationalProfile)).not.toContain("owner");
  });
  it("claim commands and fleet status/doctor expose the same owner lease", async () => {
    const { path } = fixture();
    const store = new InMemoryHubStore(createDemoDataset());
    const command = (name: string, flags: Record<string, unknown>) => handleDelegationCommand({
      command: name, flags: { manifest: path, surface: "codex", ...flags }, runtimeStore: store,
      workspaceId: "ws_demo", projectId: "proj_serai", actorId: "agent_codex", argv: [],
      flushRuntimeStore: async () => {}, refreshRuntimeStoreForPoll: async () => {}
    }) as Promise<{ ownerLease: ReturnType<typeof fleetOwnerClaimStatus> }>;
    await expect(command("fleet:claim", { session: "owner", input: JSON.stringify({ worktrees }) })).rejects.toThrow(/explicit TTL/);
    const claimed = await command("fleet:claim", { session: "owner", ttlMinutes: 1, input: JSON.stringify({ worktrees }) });
    expect(claimed.ownerLease.state).toBe("claimed-fresh");
    const generation = claimed.ownerLease.claim!.generation;
    expect((await command("fleet:status", {})).ownerLease.claim?.generation).toBe(generation);
    expect(inspectLocalFleetCapacity({ manifest: path })).toMatchObject({ ownerLease: { state: "claimed-fresh" } });
    expect((await command("fleet:renew", { session: "owner", claimGeneration: generation })).ownerLease.state).toBe("claimed-fresh");
    expect((await command("fleet:release", { session: "owner", claimGeneration: generation })).ownerLease.state).toBe("unclaimed");
  });

  it("bounds the dirty-worktree probe and withholds cleanup on timeout", () => {
    const { path } = fixture();
    const spawn = vi.spyOn(childProcess, "spawnSync").mockReturnValue({
      pid: 0, output: [], stdout: "", stderr: "", status: null, signal: "SIGKILL",
      error: Object.assign(new Error("fixture timeout"), { code: "ETIMEDOUT" })
    });
    try {
      expect(fleetLaneWorktreeIsDirty({ worktreePath: path })).toBe(true);
      expect(spawn).toHaveBeenCalledWith("git", expect.any(Array), expect.objectContaining({ timeout: 2_000, killSignal: "SIGKILL" }));
    } finally { spawn.mockRestore(); }
  });

  it.each([
    "2026-02-30T12:00:00Z", "2026-04-31T12:00:00Z", "2026-13-01T12:00:00Z",
    "2026-10-17T24:00:00Z", "2026-10-17T12:60:00Z", "2026-10-17T12:00Z",
    "2026-10-17T12:00:00+0000", "2026-10-17T12:00:00"
  ])("rejects invalid calendar or timestamp shape %s", (renewedAt) => {
    expect(() => normalizeFleetOwnerClaim({
      sessionId: "owner", generation: "77777777-7777-4777-8777-777777777777",
      ttlMinutes: 1, renewedAt, worktrees
    })).toThrow(/timestamp/);
  });
  it("preserves fractional TTL and submillisecond timestamp precision", () => {
    const { path } = fixture();
    const claimed = claimFleetOwner(path, { sessionId: "owner", ttlMinutes: 1.000001, worktrees, now: "2026-10-17T12:00:00.000500000Z" });
    expect(fleetOwnerClaimStatus(claimed, "2026-10-17T12:01:00.000559999Z").state).toBe("claimed-fresh");
    expect(fleetOwnerClaimStatus(claimed, "2026-10-17T12:01:00.000560000Z").state).toBe("claimed-expired");
    expect(fleetOwnerClaimStatus(claimed, "2026-10-17T12:00:00.000499999Z")).toMatchObject({ state: "claimed-clock-uncertain", clockRollback: true, expiryEstablished: false });
    expect(() => renewFleetOwner(path, { sessionId: "owner", generation: claimed.ownerClaim!.generation, now: "2026-10-17T12:00:00.000499999Z" })).toThrow(/rollback/);
  });

  it("accepts a real leap day and zoned offset without changing declared precision", () => {
    const { path } = fixture();
    const renewedAt = "2024-02-29T13:00:00.000500000+01:00";
    const claimed = claimFleetOwner(path, { sessionId: "owner", ttlMinutes: 1.5, worktrees, now: renewedAt });
    expect(claimed.ownerClaim).toMatchObject({ renewedAt, ttlMinutes: 1.5 });
    expect(fleetOwnerClaimStatus(claimed, "2024-02-29T12:01:30.000499999Z").expiryEstablished).toBe(false);
    expect(fleetOwnerClaimStatus(claimed, "2024-02-29T12:01:30.000500000Z").expiryEstablished).toBe(true);
  });
  it("keeps explicit generation-observed takeover separate from uncertain-clock cleanup", () => {
    const { path } = fixture();
    const first = claimFleetOwner(path, { sessionId: "owner", ttlMinutes: 1, worktrees, now: later }).ownerClaim!;
    expect(() => claimFleetOwner(path, { sessionId: "next", ttlMinutes: 1, worktrees, now })).toThrow(/observed generation/);
    expect(claimFleetOwner(path, { sessionId: "next", ttlMinutes: 1, worktrees, now, observedGeneration: first.generation }).ownerClaim?.sessionId).toBe("next");
  });

});
