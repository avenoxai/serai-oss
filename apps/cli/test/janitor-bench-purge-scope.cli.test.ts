import { spawnSync } from "node:child_process";
import { dirname, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { describe, expect, it, vi } from "vitest";
import {
  createDemoDataset,
  InMemoryColdTierObjectStore,
  InMemoryHubStore,
  type LifecyclePlan
} from "@serai/core";
import {
  assertJanitorPlanningOnlyFlags,
  benchPurgeUnsupportedError,
  handleJanitorCommand
} from "../src/handlers/janitor.js";
import { cliNodeArgs } from "./cli-launch.js";

const cliRoot = resolve(dirname(fileURLToPath(import.meta.url)), "..");
const workspaceRoot = resolve(cliRoot, "../..");
const cliEntry = resolve(cliRoot, "src/index.ts");
const tsxCli = fileURLToPath(new URL("../node_modules/tsx/dist/cli.mjs", import.meta.url));

/**
 * A33: `--benchPurge` moves a DESTRUCTIVE scope (core's raw-bench compaction valve). Before this
 * suite the flag was read on the default plan/run path only, and every other nested verb returned
 * without reading it and without warning — an operator who typed `hub janitor apply --benchPurge
 * coverage-gated` got a silent no-op that read like an honored request.
 *
 * The contract pinned here: honored exactly where core reads it (plan/run), rejected BY NAME
 * everywhere else, and never able to make apply execute a posture the reviewed plan did not show.
 */

const SCOPE = {
  workspaceId: "ws_demo",
  projectId: "proj_serai",
  actorId: "agent_codex"
} as const;

function store(): InMemoryHubStore {
  return new InMemoryHubStore(createDemoDataset());
}

/**
 * Flags each verb needs to get PAST its own required-flag validation, so a passing case proves the
 * benchPurge gate let the verb run — not that some earlier error masked it.
 */
const VERB_FLAGS: Record<string, Record<string, unknown>> = {
  plan: {},
  run: {},
  inspect: {},
  status: {},
  apply: { planId: "plan_x", planHash: "a".repeat(64) },
  seal: { registryId: "table:tool_call_receipts", partitionKey: "2025-01" },
  restore: { manifestId: "manifest_x" },
  drop: { manifestId: "manifest_x" },
  "hold-create": { registryId: "table:tool_call_receipts", reason: "legal preservation" },
  "hold-release": { holdId: "hold_x", reason: "case closed" }
};

const HONORED_VERBS = ["plan", "run"] as const;
const REJECTED_VERBS = [
  "inspect",
  "status",
  "apply",
  "seal",
  "restore",
  "drop",
  "hold-create",
  "hold-release"
] as const;

function invoke(verb: string, extraFlags: Record<string, unknown> = {}) {
  return handleJanitorCommand({
    command: "janitor",
    flags: { ...VERB_FLAGS[verb], ...extraFlags },
    runtimeStore: store(),
    ...SCOPE,
    argv: ["janitor", verb],
    coldTierObjectStore: new InMemoryColdTierObjectStore()
  });
}

describe("hub janitor --benchPurge subcommand scope", () => {
  it.each(HONORED_VERBS)("honors --benchPurge on the planning verb %s", async (verb) => {
    const result = await invoke(verb, { benchPurge: "coverage-gated" });
    const plan = result.plan as LifecyclePlan;
    const bench = plan.items.find((item) => item.metadata?.databaseStep === "bench");

    expect(result.command).toBe(`janitor:${verb}`);
    expect(bench?.metadata?.benchPurgeMode).toBe("coverage-gated");
  });

  it.each(HONORED_VERBS)("still forwards a rejected posture to core validation on %s", async (verb) => {
    await expect(invoke(verb, { benchPurge: "yolo" }))
      .rejects.toThrow(/^benchPurge must be "coverage-gated" or "blocked"; got yolo\.$/);
  });

  it.each(HONORED_VERBS)("carries the posture into the frozen plan on %s", async (verb) => {
    const blocked = await invoke(verb, { benchPurge: "blocked" });
    const gated = await invoke(verb, { benchPurge: "coverage-gated" });
    const benchItem = (result: Record<string, unknown>) =>
      (result.plan as LifecyclePlan).items.find((item) => item.metadata?.databaseStep === "bench");

    // The posture is not cosmetic: it changes the frozen candidate set the plan authorizes.
    expect(benchItem(blocked)?.metadata?.benchPurgeMode).toBe("blocked");
    expect(benchItem(gated)?.metadata?.benchPurgeMode).toBe("coverage-gated");
    expect(benchItem(blocked)?.blockedCandidateIds.length)
      .toBeGreaterThanOrEqual(benchItem(gated)?.blockedCandidateIds.length ?? 0);
  });

  it.each(REJECTED_VERBS)("rejects --benchPurge by name on %s instead of ignoring it", async (verb) => {
    await expect(invoke(verb, { benchPurge: "coverage-gated" }))
      .rejects.toThrow(new RegExp(`^--benchPurge is not accepted by \`hub janitor ${verb}\``));
  });

  it("names the plan-first remedy when apply is handed a posture", async () => {
    await expect(invoke("apply", { benchPurge: "coverage-gated" }))
      .rejects.toThrow(/Re-run `hub janitor plan --benchPurge <mode>` and apply the plan id it returns\.$/);
  });

  it.each(REJECTED_VERBS)("leaves %s working when the flag is absent", async (verb) => {
    // Absent flag must not trip the new gate: each verb still reaches its OWN failure/success mode.
    const settled = await invoke(verb).then(
      (value) => ({ ok: true as const, value }),
      (error: Error) => ({ ok: false as const, error })
    );
    if (!settled.ok) expect(settled.error.message).not.toMatch(/--benchPurge/);
    else expect(String(settled.value.command)).toBe(`janitor:${verb}`);
  });

  it("rejects an empty-string posture rather than treating it as absent", async () => {
    await expect(invoke("status", { benchPurge: "" }))
      .rejects.toThrow(/^--benchPurge is not accepted by `hub janitor status`/);
  });

  it("keeps the --global authority refusal ahead of the benchPurge gate on plan", async () => {
    await expect(invoke("plan", { global: true, benchPurge: "coverage-gated" }))
      .rejects.toThrow(/System-global lifecycle maintenance is not supported/);
  });
});

describe("hub janitor plan/apply bench-purge parity", () => {
  it("applies exactly the posture the plan showed, and refuses to be re-postured at apply", async () => {
    const runtimeStore = store();
    const base = { command: "janitor", runtimeStore, ...SCOPE } as const;

    const planned = await handleJanitorCommand({
      ...base,
      flags: { benchPurge: "coverage-gated" },
      argv: ["janitor", "plan"]
    });
    const plan = planned.plan as LifecyclePlan;
    const plannedBench = plan.items.find((item) => item.metadata?.databaseStep === "bench");
    expect(plannedBench?.metadata?.benchPurgeMode).toBe("coverage-gated");

    const applied = await handleJanitorCommand({
      ...base,
      flags: { planId: plan.id, planHash: plan.hash },
      argv: ["janitor", "apply"]
    });
    const execution = applied.execution as { planId: string; planHash: string };
    expect(execution.planId).toBe(plan.id);
    expect(execution.planHash).toBe(plan.hash);

    // The executed scope can never diverge from the reviewed plan, because apply refuses to take
    // a posture at all — including the SAME one the plan already froze.
    await expect(handleJanitorCommand({
      ...base,
      flags: { planId: plan.id, planHash: plan.hash, benchPurge: "coverage-gated" },
      argv: ["janitor", "apply"]
    })).rejects.toThrow(/^--benchPurge is not accepted by `hub janitor apply`/);
  });

  it("plan-and-apply through run consumes the plan that the same posture produced", async () => {
    const runtimeStore = store();
    const result = await handleJanitorCommand({
      command: "janitor",
      flags: { apply: true, benchPurge: "coverage-gated" },
      runtimeStore,
      ...SCOPE,
      argv: ["janitor", "run"]
    });
    const plan = result.plan as LifecyclePlan;
    const execution = result.execution as { planId: string; planHash: string };

    expect(result.mode).toBe("plan-and-apply");
    expect(execution.planId).toBe(plan.id);
    expect(execution.planHash).toBe(plan.hash);
    expect(plan.items.find((item) => item.metadata?.databaseStep === "bench")?.metadata?.benchPurgeMode)
      .toBe("coverage-gated");
  });
});

/**
 * `hub janitor cost-snapshot` is intercepted by the dispatcher BEFORE handleJanitorCommand, so the
 * handler-level gate above cannot see it. Only a spawned CLI proves that branch refuses too.
 */
function runHub(args: string[]) {
  const { FORCE_COLOR: _forceColor, ...parentEnv } = process.env;
  return spawnSync(process.execPath, cliNodeArgs(args, [tsxCli, cliEntry]), {
    cwd: workspaceRoot,
    encoding: "utf8",
    timeout: 60_000,
    env: {
      ...parentEnv,
      NO_COLOR: "1",
      SERAI_AUTH_MODE: "local",
      SERAI_RUNTIME_MODE: "demo",
      SERAI_ALLOW_DEMO_SCOPE_IN_BOUND_REPO: "1",
      SUPABASE_URL: "",
      NEXT_PUBLIC_SUPABASE_URL: "",
      SUPABASE_SERVICE_ROLE_KEY: "",
      SERAI_CONTEXT_CACHE_PATH: "off",
      SERAI_ENFORCEMENT: "",
      CLAUDECODE: "",
      CLAUDE_CODE_ENTRYPOINT: ""
    }
  });
}

const SCOPE_ARGS = [
  "--workspace", "ws_demo",
  "--project", "proj_serai",
  "--actor", "agent_codex",
  "--surface", "cli"
];

describe("hub janitor cost-snapshot --benchPurge", () => {
  it("refuses the flag at the dispatcher instead of running a snapshot that ignored it", () => {
    const result = runHub(["janitor", "cost-snapshot", ...SCOPE_ARGS, "--benchPurge", "coverage-gated", "--json"]);
    const parsed = JSON.parse(result.stdout) as { error?: { message?: string; retryable?: boolean } };

    expect(result.status).toBe(1);
    expect(parsed.error).toMatchObject({
      message: benchPurgeUnsupportedError("cost-snapshot"),
      retryable: false
    });
  }, 70_000);
});

describe("benchPurgeUnsupportedError", () => {
  it("names the offending verb and the two verbs that do read the posture", () => {
    const message = benchPurgeUnsupportedError("status");
    expect(message).toContain("hub janitor status");
    expect(message).toContain("hub janitor plan");
    expect(message).toContain("hub janitor run");
  });

  it("gives apply its own plan-identity explanation rather than the generic refusal", () => {
    const apply = benchPurgeUnsupportedError("apply");
    expect(apply).toContain("--planId/--planHash");
    expect(apply).toContain("request fingerprint");
    expect(apply).not.toContain("Drop the flag");
  });
});

/**
 * A33-b. `--benchDays` / `--eventDays` / `--expiresInMinutes` were read at exactly one place in
 * the handler — the `planJanitorOnStore(...)` call that only `plan` and `run` reach. Every other
 * nested verb accepted them and returned without reading them. Two of the three MOVE a destructive
 * scope (the retention cutoffs decide which rows a plan proposes to delete) and the third moves the
 * window in which a frozen plan may still be applied. A silently dropped value in any of them reads
 * to the operator like an honored request.
 *
 * `--idempotencyKey` was in this set for one round and is deliberately NOT here: it has live
 * readers outside the plan path (cost-snapshot's batch seed, and the honest-writes retry envelope
 * on every mutation), so refusing it broke the retry remedy the CLI itself prints. The
 * "never refuses the durable-write replay key" suite at the bottom of this file pins that.
 *
 * Same contract as `--benchPurge` above: honored exactly where core reads them, rejected BY NAME
 * everywhere else, and never able to re-posture an apply away from the plan that was reviewed.
 */
const PLANNING_ONLY_FLAGS = [
  { key: "benchDays", spelling: "--benchDays", value: 3 },
  { key: "eventDays", spelling: "--eventDays", value: 7 },
  { key: "expiresInMinutes", spelling: "--expiresInMinutes", value: 45 }
] as const;

const PLANNING_ONLY_REJECTIONS = REJECTED_VERBS.flatMap((verb) =>
  PLANNING_ONLY_FLAGS.map((flag) => ({ verb, ...flag }))
);

function benchCutoff(result: Record<string, unknown>): string | undefined {
  return (result.plan as LifecyclePlan).items.find((item) => item.metadata?.databaseStep === "bench")?.cutoff;
}

function eventCutoff(result: Record<string, unknown>): string | undefined {
  return (result.plan as LifecyclePlan).items.find((item) => item.metadata?.databaseStep === "events")?.cutoff;
}

describe("hub janitor retention-window flag scope", () => {
  it.each(PLANNING_ONLY_REJECTIONS)(
    "rejects $spelling by name on $verb instead of ignoring it",
    async ({ verb, key, spelling, value }) => {
      await expect(invoke(verb, { [key]: value }))
        .rejects.toThrow(new RegExp(`^${spelling} is not accepted by \`hub janitor ${verb}\``));
    }
  );

  it.each(PLANNING_ONLY_FLAGS)("points apply back at the plan step for $spelling", async ({ key, spelling, value }) => {
    const error = await invoke("apply", { [key]: value }).then(
      () => undefined,
      (caught: Error) => caught
    );

    expect(error?.message).toContain("--planId/--planHash");
    expect(error?.message).toContain(`Re-run \`hub janitor plan ${spelling} <value>\``);
  });

  it.each(HONORED_VERBS)("moves the raw-bench cutoff on %s when --benchDays changes", async (verb) => {
    const near = await invoke(verb, { benchDays: 2 });
    const far = await invoke(verb, { benchDays: 60 });

    // Not cosmetic: the cutoff is what decides which rows the plan proposes to delete.
    expect(Date.parse(benchCutoff(near) as string)).toBeGreaterThan(Date.parse(benchCutoff(far) as string));
  });

  it.each(HONORED_VERBS)("moves the event cutoff on %s when --eventDays changes", async (verb) => {
    const near = await invoke(verb, { eventDays: 2 });
    const far = await invoke(verb, { eventDays: 120 });

    expect(Date.parse(eventCutoff(near) as string)).toBeGreaterThan(Date.parse(eventCutoff(far) as string));
  });

  it.each(HONORED_VERBS)("widens the apply window on %s when --expiresInMinutes changes", async (verb) => {
    const short = (await invoke(verb, { expiresInMinutes: 5 })).plan as LifecyclePlan;
    const long = (await invoke(verb, { expiresInMinutes: 600 })).plan as LifecyclePlan;

    expect(Date.parse(short.expiresAt) - Date.parse(short.createdAt)).toBe(5 * 60_000);
    expect(Date.parse(long.expiresAt) - Date.parse(long.createdAt)).toBe(600 * 60_000);
  });

  it("replays the same plan on plan when --idempotencyKey repeats, and a new one when it does not", async () => {
    const runtimeStore = store();
    const base = { command: "janitor" as const, runtimeStore, ...SCOPE, argv: ["janitor", "plan"] as string[] };

    // The replay contract compares a request fingerprint that includes the planning clock, so the
    // clock has to be frozen for the key itself to be what decides replay vs fresh plan.
    vi.useFakeTimers();
    vi.setSystemTime(new Date("2026-03-04T05:06:07.000Z"));
    try {
      const first = await handleJanitorCommand({ ...base, flags: { idempotencyKey: "janitor-a33b-key" } });
      const replay = await handleJanitorCommand({ ...base, flags: { idempotencyKey: "janitor-a33b-key" } });
      const other = await handleJanitorCommand({ ...base, flags: { idempotencyKey: "janitor-a33b-other" } });

      expect(replay.existing).toBe(true);
      expect((replay.plan as LifecyclePlan).id).toBe((first.plan as LifecyclePlan).id);
      expect((other.plan as LifecyclePlan).id).not.toBe((first.plan as LifecyclePlan).id);
    } finally {
      vi.useRealTimers();
    }
  });

  it.each(PLANNING_ONLY_FLAGS)("still validates $spelling on the planning verbs", async ({ key, spelling }) => {
    // A rejected verb must not be the only place the flag is checked: plan still owns validation.
    const error = await invoke("plan", { [key]: 0 }).then(() => undefined, (caught: Error) => caught);

    expect(error?.message).toBe(`${spelling} must be a positive integer; zero-day retention is not permitted.`);
  });

  it.each(REJECTED_VERBS)("leaves %s working when no window flag is passed", async (verb) => {
    const settled = await invoke(verb).then(
      (value) => ({ ok: true as const, value }),
      (error: Error) => ({ ok: false as const, error })
    );
    if (!settled.ok) expect(settled.error.message).not.toMatch(/--benchDays|--eventDays|--expiresInMinutes/);
    else expect(String(settled.value.command)).toBe(`janitor:${verb}`);
  });

  it("keeps the --benchPurge refusal ahead of the window refusal when both are passed", async () => {
    await expect(invoke("status", { benchPurge: "coverage-gated", benchDays: 3 }))
      .rejects.toThrow(/^--benchPurge is not accepted by `hub janitor status`/);
  });

  it("rejects an empty-string retention window rather than treating it as absent", async () => {
    // `!== undefined`, not truthiness: an empty `--benchDays=` must not read as "flag absent".
    await expect(invoke("status", { benchDays: "" }))
      .rejects.toThrow(/^--benchDays is not accepted by `hub janitor status`/);
  });
});

describe("hub janitor cost-snapshot retention-window flags", () => {
  it.each(PLANNING_ONLY_FLAGS)("refuses $spelling at the dispatcher instead of snapshotting without it", ({ key, value }) => {
    const result = runHub([
      "janitor", "cost-snapshot", ...SCOPE_ARGS,
      `--${key}`, String(value),
      "--json"
    ]);
    const parsed = JSON.parse(result.stdout) as { error?: { message?: string; retryable?: boolean } };

    expect(result.status).toBe(1);
    expect(parsed.error?.message).toContain("is not accepted by `hub janitor cost-snapshot`");
  }, 70_000);
});

/**
 * ROUND 2 REGRESSION (review BLOCKER 1). `--idempotencyKey` is NOT planning-only: it is read
 * outside `planJanitorOnStore` by at least two live janitor readers.
 *
 *  - `janitor cost-snapshot` seeds its whole batch from it
 *    (`apps/cli/src/handlers/lifecycle-cost-snapshot.ts:511-513` -> `batchId` -> `captureId` ->
 *    every per-page governed-invoke key), so it is the only way to re-issue the same snapshot
 *    batch after a partial issue phase.
 *  - EVERY janitor mutation reads it at the dispatch boundary: `apps/cli/src/index.ts:2158-2163`
 *    forwards it into `executeWithHonestWrites`, which turns it into `safeToRetry: true` and the
 *    printed remedy `retryWith: "--idempotencyKey <k>"` (`apps/cli/src/dispatch/honest-writes.ts:484-486`).
 *
 * Refusing it therefore breaks the exact command the failure envelope just told the operator to
 * re-run. The invariant pinned here: whatever the planning-only set grows to, it must never
 * contain a flag a rejected verb actually reads.
 */
describe("janitor planning-only gate never refuses the durable-write replay key", () => {
  it.each([...REJECTED_VERBS, "cost-snapshot"])(
    "lets --idempotencyKey through on %s so the honest-writes retry remedy stays runnable",
    (verb) => {
      expect(() => assertJanitorPlanningOnlyFlags({ idempotencyKey: "janitor-replay-1" }, verb)).not.toThrow();
    }
  );

  it("still refuses the three genuinely plan-only windows on the same verbs", () => {
    // Guards the fix from over-correcting into "the gate refuses nothing".
    for (const verb of REJECTED_VERBS) {
      expect(() => assertJanitorPlanningOnlyFlags({ benchDays: 3 }, verb)).toThrow(/--benchDays is not accepted/);
      expect(() => assertJanitorPlanningOnlyFlags({ eventDays: 3 }, verb)).toThrow(/--eventDays is not accepted/);
      expect(() => assertJanitorPlanningOnlyFlags({ expiresInMinutes: 3 }, verb))
        .toThrow(/--expiresInMinutes is not accepted/);
    }
  });

  it("leaves the replay key alone on the planning verbs too", () => {
    for (const verb of HONORED_VERBS) {
      expect(() => assertJanitorPlanningOnlyFlags({ idempotencyKey: "janitor-replay-1" }, verb)).not.toThrow();
    }
  });
});
