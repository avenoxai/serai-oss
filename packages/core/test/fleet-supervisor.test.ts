import { describe, expect, it } from "vitest";
import {
  buildFleetSupervisorPlan,
  computeFleetResourceBudget,
  extractLaneReferencedPaths,
  hasCriticalSwapPressure,
  missingLanePathWarnings,
  normalizeFleetSupervisorProfile,
  parseFleetSupervisorLanes,
  reevaluateFleetRuntimeCapacity
} from "../src/fleet-supervisor.js";

describe("batch6 supervisor finite hysteresis boundaries", () => {
  function recoveredCapacityFixture() {
    const resources = { cpuCount: 8, freeMemoryBytes: 64 * 1024 ** 3, existingFleetLaneProcesses: 0 };
    const baseline = computeFleetResourceBudget({ profile: "workstation", requestedLanes: 6, resources });
    expect(baseline.recommendedMaxConcurrent).toBe(6);
    // Follow the conductor's real flow: seed from the computed budget, immediately shrink
    // under critical thermal pressure, then feed the returned state into recovery samples.
    const reduced = reevaluateFleetRuntimeCapacity({
      baseline,
      resources: { ...resources, thermalPressure: "critical" },
      activeLocalLanes: 0,
      state: { currentLimit: baseline.recommendedMaxConcurrent, calmSamples: 0 }
    });
    expect(reduced).toMatchObject({ limit: 0, sampledLimit: 0, state: { currentLimit: 0, calmSamples: 0 } });
    const sample = (state: typeof reduced.state, calmSamplesRequired?: number) => reevaluateFleetRuntimeCapacity({
      baseline, resources, activeLocalLanes: 0, state, calmSamplesRequired
    });
    return { reduced, sample };
  }

  it.each([Number.NaN, Number.POSITIVE_INFINITY, Number.NEGATIVE_INFINITY])(
    "recovers a nonfinite current limit %s through bounded hysteresis state feedback",
    (currentLimit) => {
      const { reduced, sample } = recoveredCapacityFixture();
      const first = sample({ ...reduced.state, currentLimit });
      expect(first).toMatchObject({ limit: 0, sampledLimit: 6, state: { currentLimit: 0, calmSamples: 1, expansionTarget: 6 } });
      const second = sample(first.state);
      expect(second).toMatchObject({ limit: 6, sampledLimit: 6, state: { currentLimit: 6, calmSamples: 0 } });
    }
  );

  it.each([Number.NaN, Number.POSITIVE_INFINITY, Number.NEGATIVE_INFINITY])(
    "does not treat nonfinite calm evidence %s as completed expansion samples",
    (calmSamples) => {
      const { reduced, sample } = recoveredCapacityFixture();
      const recovering = sample(reduced.state);
      expect(recovering.state.expansionTarget).toBe(6);
      const first = sample({ ...recovering.state, calmSamples });
      expect(first).toMatchObject({ limit: 0, state: { currentLimit: 0, calmSamples: 1, expansionTarget: 6 } });
      expect(sample(first.state)).toMatchObject({ limit: 6, state: { currentLimit: 6, calmSamples: 0 } });
    }
  );

  it.each([Number.NaN, Number.POSITIVE_INFINITY, Number.NEGATIVE_INFINITY])(
    "uses the existing two-sample default for a nonfinite requested threshold %s",
    (required) => {
      const { reduced, sample } = recoveredCapacityFixture();
      const first = sample(reduced.state, required);
      expect(first).toMatchObject({ limit: 0, state: { currentLimit: 0, calmSamples: 1 } });
      expect(sample(first.state, required)).toMatchObject({ limit: 6, state: { currentLimit: 6, calmSamples: 0 } });
    }
  );

  it.each([[0, 1], [1, 1], [2.5, 2], [3, 3]] as const)(
    "preserves the finite threshold %s as %s samples",
    (required, count) => {
      const { reduced, sample } = recoveredCapacityFixture();
      let state = reduced.state;
      for (let index = 1; index <= count; index += 1) {
        const next = sample(state, required);
        expect(next.sampledLimit).toBe(6);
        expect(next.limit).toBe(index === count ? 6 : 0);
        state = next.state;
      }
      expect(sample(state, required)).toMatchObject({ limit: 6, state: { currentLimit: 6, calmSamples: 0 } });
    }
  );
});

describe("normalizeFleetSupervisorProfile", () => {
  it("defaults to laptop_safe", () => {
    expect(normalizeFleetSupervisorProfile(undefined)).toBe("laptop_safe");
    expect(normalizeFleetSupervisorProfile("")).toBe("laptop_safe");
  });

  it("rejects unknown profiles", () => {
    expect(() => normalizeFleetSupervisorProfile("turbo")).toThrow(/fleet profile must be one of/);
  });
});

describe("hasCriticalSwapPressure", () => {
  const gib = 1024 ** 3;
  it.each<{ name: string; platform?: "linux" | "darwin"; total?: number; available?: number; used: number; critical: boolean }>([
    { name: "Linux stale swap with ample MemAvailable", platform: "linux", total: 16, available: 12, used: 1.9, critical: false },
    { name: "Linux stale swap with ample RAM and no platform tag", total: 16, available: 12, used: 1.9, critical: false },
    { name: "Linux swap and memory pressure", platform: "linux", total: 16, available: 0.5, used: 1.9, critical: true },
    { name: "Linux at the swap threshold", platform: "linux", total: 16, available: 0.5, used: 1.8, critical: true },
    { name: "Linux below the swap threshold", platform: "linux", total: 16, available: 0.5, used: 1.79, critical: false },
    { name: "Linux at the 1 GiB boundary", platform: "linux", total: 16, available: 1, used: 1.9, critical: false },
    { name: "Linux below 10% but above 1 GiB", platform: "linux", total: 32, available: 2, used: 1.9, critical: false },
    { name: "Linux below 1 GiB but above 10%", platform: "linux", total: 4, available: 0.5, used: 1.9, critical: false },
    { name: "Linux at the 10% boundary", platform: "linux", total: 4, available: 0.4, used: 1.9, critical: false },
    { name: "Linux below both memory thresholds", platform: "linux", total: 4, available: 0.39, used: 1.9, critical: true },
    { name: "Linux with zero MemAvailable", platform: "linux", total: 16, available: 0, used: 2, critical: true },
    { name: "Linux with unknown MemAvailable", platform: "linux", total: 16, used: 1.9, critical: true },
    { name: "Linux with unknown physical capacity", platform: "linux", available: 12, used: 1.9, critical: true },
    { name: "Linux with invalid MemAvailable", platform: "linux", total: 16, available: Number.NaN, used: 1.9, critical: true },
    { name: "Linux with infinite MemAvailable", platform: "linux", total: 16, available: Number.POSITIVE_INFINITY, used: 1.9, critical: true },
    { name: "Linux with negative MemAvailable", platform: "linux", total: 16, available: -1, used: 1.9, critical: true },
    { name: "Linux with MemAvailable above capacity", platform: "linux", total: 16, available: 17, used: 1.9, critical: true },
    { name: "macOS dynamic swap unchanged", platform: "darwin", total: 16, available: 0, used: 1.9, critical: false },
    { name: "macOS physical capacity pressure unchanged", platform: "darwin", total: 2, available: 2, used: 1.9, critical: true }
  ])("$name", ({ platform, total, available, used, critical }) => {
    expect(hasCriticalSwapPressure({
      swapPressurePlatform: platform,
      swapTotalBytes: 2 * gib,
      swapUsedBytes: used * gib,
      totalMemoryBytes: total === undefined ? undefined : total * gib,
      freeMemoryBytes: available === undefined ? undefined : available * gib
    })).toBe(critical);
  });

  it.each([
    {},
    { swapTotalBytes: 0, swapUsedBytes: 0 },
    { swapTotalBytes: 2 * gib, swapUsedBytes: 3 * gib },
    { swapTotalBytes: 2 * gib, swapUsedBytes: -1 },
    { swapTotalBytes: Number.NaN, swapUsedBytes: gib },
    { swapTotalBytes: 2 * gib, swapUsedBytes: Number.POSITIVE_INFINITY }
  ])("does not invent swap pressure from unavailable or invalid swap metrics: %j", (swap) => {
    expect(hasCriticalSwapPressure({ ...swap, swapPressurePlatform: "linux", totalMemoryBytes: 16 * gib, freeMemoryBytes: 0 })).toBe(false);
  });
});

describe("parseFleetSupervisorLanes", () => {
  it("normalizes lane file variants and defaults", () => {
    const lanes = parseFleetSupervisorLanes([
      {
        content: "Inspect fleet code",
        assignedActor: "agent_codex",
        assignedSurface: "codex",
        role: "explorer",
        laneClaims: "packages/core/src/fleet.ts,apps/cli/src/index.ts"
      },
      {
        instructions: "Patch fleet CLI",
        assignedActorId: "agent_codex",
        model: "gpt-5.6-sol",
        tier: "ultra",
        laneClaims: ["apps/cli/src/index.ts"],
        metadata: { a: 1 },
        context: { b: 2 }
      }
    ], { laneRole: "executor", fleetCategory: "standard" });

    expect(lanes).toEqual([
      {
        instructions: "Inspect fleet code",
        assignedActorId: "agent_codex",
        assignedSurface: "codex",
        providerAdapter: undefined,
        model: undefined,
        tier: undefined,
        laneRole: "explorer",
        fleetCategory: "standard",
        ownershipBundles: [],
        laneClaims: ["packages/core/src/fleet.ts", "apps/cli/src/index.ts"],
        metadata: undefined,
        context: undefined
      },
      {
        instructions: "Patch fleet CLI",
        assignedActorId: "agent_codex",
        assignedSurface: undefined,
        providerAdapter: undefined,
        model: "gpt-5.6-sol",
        tier: "ultra",
        laneRole: "executor",
        fleetCategory: "standard",
        ownershipBundles: [],
        laneClaims: ["apps/cli/src/index.ts"],
        metadata: { a: 1 },
        context: { b: 2 }
      }
    ]);
  });

  it("expands named ownership bundles deterministically before overlap checks", () => {
    const lanes = parseFleetSupervisorLanes([
      {
        content: "Own the conductor policy contract.",
        laneRole: "executor",
        laneClaims: ["docs/ARCHITECTURE.md"],
        ownershipBundles: ["fleet-conductor-contract"]
      },
      {
        content: "Review the same contract.",
        laneRole: "code-reviewer",
        ownershipBundles: "fleet-conductor-contract"
      }
    ]);

    expect(lanes[0]?.ownershipBundles).toEqual(["fleet-conductor-contract"]);
    expect(lanes[0]?.laneClaims).toEqual([
      "docs/ARCHITECTURE.md",
      "packages/core/src/fleet-conductor/types.ts",
      "packages/core/src/fleet-conductor/policy.ts",
      "packages/core/test/fleet-conductor.test.ts"
    ]);
    const plan = buildFleetSupervisorPlan({
      lanes,
      resources: { cpuCount: 8, freeMemoryBytes: 64 * 1024 ** 3 }
    });
    expect(plan.lanes[0]?.ownershipBundles).toEqual(["fleet-conductor-contract"]);
    expect(plan.warnings.join(" ")).toMatch(/lane 1: lane claim also appears in lane 0/);
  });

  it("rejects unknown ownership bundles instead of inferring claims from prose", () => {
    expect(() => parseFleetSupervisorLanes([
      { content: "Own whatever files seem relevant.", ownershipBundles: ["inferred-from-brief"] }
    ])).toThrow(/unknown fleet ownership bundle "inferred-from-brief"/);
  });

  it("throws on malformed lane files", () => {
    expect(() => parseFleetSupervisorLanes({})).toThrow(/must be a JSON array/);
    expect(() => parseFleetSupervisorLanes([{}])).toThrow(/requires content or instructions/);
  });
});

describe("computeFleetResourceBudget", () => {
  it("blocks a launch when swap is nearly exhausted and physical memory capacity is unknown", () => {
    const budget = computeFleetResourceBudget({
      requestedLanes: 2,
      resources: {
        cpuCount: 8,
        freeMemoryBytes: 32 * 1024 ** 3,
        swapTotalBytes: 4 * 1024 ** 3,
        swapUsedBytes: 3.8 * 1024 ** 3,
        nodeProcessCount: 150
      }
    });
    expect(budget.blocked).toBe(true);
    expect(budget.recommendedMaxConcurrent).toBe(0);
    expect(budget.warnings.join(" ")).toMatch(/swap.*(critical|exhausted)/i);
    expect(budget.resources.nodeProcessCount).toBe(150);
  });

  it("does not block on low swap use or unavailable swap metrics", () => {
    for (const swap of [{ swapTotalBytes: 4 * 1024 ** 3, swapUsedBytes: 2 * 1024 ** 3 }, {}]) {
      const budget = computeFleetResourceBudget({
        requestedLanes: 1,
        resources: { cpuCount: 8, freeMemoryBytes: 32 * 1024 ** 3, ...swap }
      });
      expect(budget.blocked).toBe(false);
    }
  });

  it("uses physical memory for dynamic macOS swap instead of its expanding total", () => {
    const resources = { cpuCount: 8, totalMemoryBytes: 32 * 1024 ** 3, freeMemoryBytes: 18 * 1024 ** 3,
      swapTotalBytes: 9 * 1024 ** 3, swapUsedBytes: 8.3 * 1024 ** 3, swapPressurePlatform: "darwin" as const };
    expect(computeFleetResourceBudget({ requestedLanes: 1, resources }).blocked).toBe(false);
    expect(computeFleetResourceBudget({ requestedLanes: 1, resources: { ...resources, swapUsedBytes: 31 * 1024 ** 3, swapTotalBytes: 32 * 1024 ** 3 } }).blocked).toBe(true);
  });

  it("keeps laptop_safe conservative even when many lanes are requested", () => {
    const budget = computeFleetResourceBudget({
      profile: "laptop_safe",
      requestedLanes: 12,
      resources: {
        cpuCount: 10,
        freeMemoryBytes: 12 * 1024 ** 3,
        totalMemoryBytes: 16 * 1024 ** 3
      }
    });

    expect(budget.recommendedMaxConcurrent).toBe(3);
    expect(budget.blocked).toBe(false);
    expect(budget.launchStaggerMs).toBe(5_000);
  });

  it("blocks local launch on critical thermal pressure", () => {
    const budget = computeFleetResourceBudget({
      profile: "workstation",
      requestedLanes: 4,
      resources: {
        cpuCount: 12,
        freeMemoryBytes: 64 * 1024 ** 3,
        thermalPressure: "critical"
      }
    });

    expect(budget.recommendedMaxConcurrent).toBe(0);
    expect(budget.blocked).toBe(true);
    expect(budget.warnings.join(" ")).toMatch(/thermal pressure is critical/);
  });

  it("accounts for existing Codex processes", () => {
    const budget = computeFleetResourceBudget({
      profile: "laptop_safe",
      requestedLanes: 3,
      resources: {
        cpuCount: 8,
        freeMemoryBytes: 32 * 1024 ** 3,
        existingCodexProcesses: 2
      }
    });

    expect(budget.recommendedMaxConcurrent).toBe(1);
    expect(budget.warnings.join(" ")).toMatch(/active Codex exec lane/);
  });

  it("does not reduce capacity for stale or zombie Codex exec diagnostics", () => {
    const budget = computeFleetResourceBudget({
      profile: "laptop_safe",
      requestedLanes: 3,
      resources: {
        cpuCount: 8,
        freeMemoryBytes: 32 * 1024 ** 3,
        observedCodexProcesses: 2,
        ignoredCodexProcesses: 2,
        staleCodexProcesses: 1,
        zombieCodexProcesses: 1,
        existingCodexProcesses: 0
      }
    });

    expect(budget.recommendedMaxConcurrent).toBe(3);
    expect(budget.blocked).toBe(false);
    expect(budget.warnings.join(" ")).toMatch(/ignored 2 inactive Codex exec process/);
  });

  it("uses generic mixed-provider totals without changing legacy Codex fields", () => {
    const budget = computeFleetResourceBudget({
      profile: "workstation",
      requestedLanes: 6,
      resources: {
        cpuCount: 12,
        freeMemoryBytes: 64 * 1024 ** 3,
        existingCodexProcesses: 1,
        existingFleetLaneProcesses: 3,
        observedFleetLaneProcesses: 5,
        ignoredFleetLaneProcesses: 2,
        staleFleetLaneProcesses: 1,
        zombieFleetLaneProcesses: 1,
        fleetLaneProcessesByProvider: { claude: 2, codex: 1 }
      }
    });

    expect(budget.recommendedMaxConcurrent).toBe(5);
    expect(budget.resources).toMatchObject({
      existingCodexProcesses: 1,
      existingFleetLaneProcesses: 3,
      fleetLaneProcessesByProvider: { claude: 2, codex: 1 }
    });
    expect(budget.warnings).toContain(
      "detected 3 active fleet lane process(es) (claude: 2, codex: 1); local launch capacity is reduced."
    );
    expect(budget.warnings.join(" ")).toMatch(/ignored 2 inactive fleet lane process.*1 stale, 1 zombie/);
  });

  it("subtracts active local lanes from the generic mixed-provider runtime count", () => {
    const baseline = computeFleetResourceBudget({
      profile: "workstation",
      requestedLanes: 6,
      resources: {
        cpuCount: 8,
        freeMemoryBytes: 64 * 1024 ** 3,
        existingCodexProcesses: 1,
        existingFleetLaneProcesses: 3,
        fleetLaneProcessesByProvider: { claude: 2, codex: 1 }
      }
    });
    const result = reevaluateFleetRuntimeCapacity({
      baseline,
      resources: {
        cpuCount: 8,
        freeMemoryBytes: 64 * 1024 ** 3,
        existingCodexProcesses: 1,
        existingFleetLaneProcesses: 3,
        fleetLaneProcessesByProvider: { claude: 2, codex: 1 }
      },
      activeLocalLanes: 2,
      state: { currentLimit: 3, calmSamples: 0 }
    });

    expect(result.sampledLimit).toBe(6);
    expect(result.limit).toBe(3);
    expect(result.state).toMatchObject({ calmSamples: 1, expansionTarget: 6 });
  });

  it("keeps an explicit maxConcurrent override above host probe limits only when safe", () => {
    const budget = computeFleetResourceBudget({
      profile: "workstation",
      requestedLanes: 4,
      maxConcurrentOverride: 3,
      resources: {
        cpuCount: 12,
        freeMemoryBytes: 64 * 1024 ** 3
      }
    });

    expect(budget.limits.override).toBe(3);
    expect(budget.recommendedMaxConcurrent).toBe(3);
  });
});

describe("buildFleetSupervisorPlan", () => {
  it("builds waves and warns about unsafe lane shape", () => {
    const lanes = parseFleetSupervisorLanes([
      { content: "Write A", laneRole: "executor", laneClaims: ["packages/core/src/a.ts"] },
      { content: "Write B", laneRole: "executor", laneClaims: ["packages/core/src/a.ts"] },
      { content: "Write C", laneRole: "executor" },
      { content: "Read docs", laneRole: "explorer" },
      { content: "Dogfood QA", laneRole: "qa", providerAdapter: "codex/gpt-5.6-sol/high" }
    ]);
    const plan = buildFleetSupervisorPlan({
      lanes,
      profile: "workstation",
      maxConcurrentOverride: 2,
      resources: { cpuCount: 8, freeMemoryBytes: 64 * 1024 ** 3 },
      now: "2026-06-27T00:00:00.000Z",
      manifestPath: ".serai/fleets/fleet.json"
    });

    expect(plan.kind).toBe("fleet-supervisor-plan.v1");
    expect(plan.resourceBudget.recommendedMaxConcurrent).toBe(2);
    expect(plan.waves.map((wave) => wave.laneIndices)).toEqual([[0, 1], [2, 3], [4]]);
    expect(plan.lanes[3]!.readOnlyLikely).toBe(true);
    expect(plan.warnings.join(" ")).toMatch(/lane 1: lane claim also appears in lane 0/);
    expect(plan.warnings.join(" ")).toMatch(/lane 2: writable fleet lane has no laneClaims/);
    expect(plan.warnings.join(" ")).toMatch(/lane 4: explicit high reasoning exceeds the qa preset \(medium\)/);
  });

  // A-FLEET-CLAIM-FIX: the plan read the raw laneRole against hand-copied role sets, so aliases that
  // delegate-batch resolves (reviewer, implementer, gate-review, ...) lost their read-only state and warnings.
  const planFor = (lanes: Array<Record<string, unknown>>) => buildFleetSupervisorPlan({
    lanes: parseFleetSupervisorLanes(lanes),
    resources: { cpuCount: 8, freeMemoryBytes: 64 * 1024 ** 3 },
    now: "2026-06-27T00:00:00.000Z"
  });

  it.each([
    ["reviewer", true],
    ["gate-review", true],
    ["Code Reviewer", true],
    ["explorer", true],
    ["implementer", false],
    ["executor", false],
    ["wizard", false],
    ["constructor", false]
  ])("derives readOnlyLikely for laneRole %j from the normalized preset", (laneRole, expected) => {
    const plan = planFor([{ content: "Lane", laneRole, laneClaims: ["packages/core/src"] }]);
    expect(plan.lanes[0]!.laneRole).toBe(laneRole);
    expect(plan.lanes[0]!.readOnlyLikely).toBe(expected);
  });

  it.each(["implementer", "implementation", "Executor"])("warns that the writable alias %j has no laneClaims", (laneRole) => {
    const plan = planFor([{ content: "Implement changes", laneRole }]);
    expect(plan.lanes[0]!.warnings).toContain("writable fleet lane has no laneClaims; delegate-batch will reject it.");
  });

  it.each([
    ["reviewer", "max"],
    ["gate-review", "max"],
    ["quality", "medium"]
  ])("judges an explicit ultra tier against the %s alias preset (%s)", (laneRole, preset) => {
    const plan = planFor([{ content: "Review deeply", laneRole, tier: "ultra" }]);
    expect(plan.lanes[0]!.warnings.join(" ")).toContain(
      `explicit ultra reasoning exceeds the ${laneRole} preset (${preset})`
    );
  });

  it("keeps unknown roles warning-free without resolving them through Object.prototype", () => {
    const plan = planFor([
      { content: "Lane A", laneRole: "constructor" },
      { content: "Lane B", laneRole: "wizard", tier: "ultra" }
    ]);
    expect(plan.lanes.map((lane) => lane.readOnlyLikely)).toEqual([false, false]);
    expect(plan.lanes.flatMap((lane) => lane.warnings)).toEqual([]);
  });
});

// G200: a brief naming a path that was never in the tree ("packages/core/src/skill-hint-feedback.ts")
// sent a lane hunting for a file that does not exist, and nothing between authoring and spawn checked.
describe("lane brief path preflight (G200)", () => {
  describe("extractLaneReferencedPaths", () => {
    it("finds repo-relative paths in prose, code fences, and claims", () => {
      expect(extractLaneReferencedPaths([
        "Fix `packages/core/src/skill-hint-feedback.ts` and check apps/web/lib/nav.ts.",
        "packages/core/test/**"
      ])).toEqual([
        "apps/web/lib/nav.ts",
        "packages/core/src/skill-hint-feedback.ts",
        "packages/core/test"
      ]);
    });

    it("strips file:line references, anchors, and trailing punctuation", () => {
      expect(extractLaneReferencedPaths(["See packages/core/src/war-room.ts:197, then docs/DB_PLAN.md#rls."]))
        .toEqual(["docs/DB_PLAN.md", "packages/core/src/war-room.ts"]);
    });

    it("ignores URLs, bare words, and wildcard-only prefixes", () => {
      expect(extractLaneReferencedPaths([
        "Read https://app.serai.run/agents and the delegation brief; do not touch apps/*.",
        undefined
      ])).toEqual([]);
    });

    it("dedupes and sorts", () => {
      expect(extractLaneReferencedPaths(["a/b.ts a/b.ts a/a.ts"])).toEqual(["a/a.ts", "a/b.ts"]);
    });
  });

  describe("missingLanePathWarnings", () => {
    const tree = new Set([
      "packages/core",
      "packages/core/src",
      "packages/core/src/host-integration.ts",
      "packages/core/src/skill-adoption.ts"
    ]);
    const pathExists = (path: string): boolean => tree.has(path);

    it("names the missing path and its nearest existing ancestor", () => {
      const warnings = missingLanePathWarnings(
        { instructions: "Patch packages/core/src/skill-hint-feedback.ts.", laneClaims: [] },
        pathExists
      );
      expect(warnings).toEqual([
        "references packages/core/src/skill-hint-feedback.ts, which does not exist in the base tree "
        + "(nearest existing path: packages/core/src). Fix the brief before spawning, or confirm the lane is meant to create it."
      ]);
    });

    it("omits the hint when no ancestor exists either", () => {
      const [warning] = missingLanePathWarnings(
        { instructions: "Patch apps/ghost/src/nope.ts.", laneClaims: [] },
        pathExists
      );
      expect(warning).toBe(
        "references apps/ghost/src/nope.ts, which does not exist in the base tree. "
        + "Fix the brief before spawning, or confirm the lane is meant to create it."
      );
    });

    it("stays silent when every referenced path exists", () => {
      expect(missingLanePathWarnings(
        { instructions: "Patch packages/core/src/host-integration.ts.", laneClaims: ["packages/core/src/skill-adoption.ts"] },
        pathExists
      )).toEqual([]);
    });

    it("preflights a glob claim by its static prefix", () => {
      expect(missingLanePathWarnings({ instructions: "x", laneClaims: ["packages/core/src/**"] }, pathExists)).toEqual([]);
      const [warning] = missingLanePathWarnings({ instructions: "x", laneClaims: ["packages/ghost/**"] }, pathExists);
      expect(warning).toContain("references packages/ghost, which does not exist");
    });

    it("caps the warning list and reports the overflow count", () => {
      const instructions = Array.from({ length: 9 }, (_, index) => `packages/core/src/missing-${index}.ts`).join(" ");
      const warnings = missingLanePathWarnings({ instructions, laneClaims: [] }, pathExists);
      expect(warnings).toHaveLength(6);
      expect(warnings[5]).toBe("references 4 further path(s) that do not exist in the base tree.");
    });
  });

  it("surfaces the preflight through buildFleetSupervisorPlan warnings, and not at all without a predicate", () => {
    const lanes = parseFleetSupervisorLanes([
      { content: "Patch packages/core/src/skill-hint-feedback.ts", laneRole: "executor", laneClaims: ["packages/core/src/skill-adoption.ts"] }
    ]);
    const pathExists = (path: string): boolean => path === "packages/core/src/skill-adoption.ts" || path === "packages/core/src";

    const preflighted = buildFleetSupervisorPlan({ lanes, pathExists, now: "2026-06-27T00:00:00.000Z" });
    expect(preflighted.warnings.join(" ")).toMatch(/lane 0: references packages\/core\/src\/skill-hint-feedback\.ts, which does not exist/);

    // Pre-G200 callers that supply no predicate keep the old, non-preflighting behavior.
    const unchecked = buildFleetSupervisorPlan({ lanes, now: "2026-06-27T00:00:00.000Z" });
    expect(unchecked.warnings.join(" ")).not.toMatch(/does not exist in the base tree/);
  });

  it("warns before spawn when an existing brief path falls outside stored claims", () => {
    const lanes = parseFleetSupervisorLanes([{
      content: "Edit apps/cli/src/index.ts and apps/cli/src/handlers/session.ts.",
      laneRole: "executor",
      laneClaims: ["apps/cli/src/handlers/**"]
    }]);
    const plan = buildFleetSupervisorPlan({
      lanes,
      pathExists: () => true,
      now: "2026-06-27T00:00:00.000Z"
    });
    expect(plan.warnings.join(" ")).toContain("apps/cli/src/index.ts, which is outside laneClaims");
    expect(plan.warnings.join(" ")).not.toContain("apps/cli/src/handlers/session.ts, which is outside laneClaims");
  });

  it("sorts provider warning entries deterministically using binary comparison", () => {
    const budget = computeFleetResourceBudget({
      requestedLanes: 1,
      resources: {
        cpuCount: 8,
        existingFleetLaneProcesses: 3,
        fleetLaneProcessesByProvider: {
          "provider-b": 1,
          "provider-a": 1,
          "provider-Z": 1
        }
      }
    });
    expect(budget.warnings.some((w) => w.includes("provider-Z: 1, provider-a: 1, provider-b: 1"))).toBe(true);
  });
});

