import { spawn } from "node:child_process";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import {
  createDemoDataset,
  createRuntimeStore,
  knobNumber,
  type HookEventRecord,
  type SkillCandidate,
  type SkillHintAnnCacheEntry
} from "@serai/core";
import { parseHarnessHookPayload } from "../src/harness-hook.js";
import { resolveAuthenticatedScope, resolveHarnessHookOutput } from "../src/harness-hook-core.js";

import { SPAWN_CHILD_WATCHDOG_MS, useSpawnSuiteTimeouts } from "./spawn-suite-timeouts.js";
import { cliNodeArgs } from "./cli-launch.js";

// This suite spawns the tsx CLI per case to exercise the installed skill-hint arm;
// a single child costs seconds under fleet load, so the package's 30s default is an arithmetic
// false red here, not a hang signal. See spawn-suite-timeouts.ts.
useSpawnSuiteTimeouts();

// W0.3 — the semantic skill-hint arm's LIVE wiring.
//
// Prod truth (opus-2, probed on the live workspace): the arm had never fired on claude-code —
// 0/314 UserPromptSubmit events, because the INSTALLED harness hook path resolved no hint plan at
// all (only the `hub hook-event` verb did, which installed hooks never call), and 288/288
// SessionStart boots logged `skipped-no-task` because claude-code's SessionStart payload carries
// no task. This suite drives BOTH evaluators — the `--harness` wire-native path in-process and the
// `--json` verb path as a real subprocess — because they are separate code paths that have
// drifted before, and the drift is exactly what killed the arm.
//
// The arm stays dormant unless a remote embedding provider is configured (G0). The end-to-end
// firing cases inject the query embedder through the same test/host seam the core primitive
// exposes; the dormancy cases assert the honest telemetry a real, unconfigured host emits.

const cliRoot = resolve(dirname(fileURLToPath(import.meta.url)), "..");
const workspaceRoot = resolve(cliRoot, "../..");
const cliEntry = resolve(cliRoot, "src/index.ts");
const tsxLoader = pathToFileURL(resolve(cliRoot, "node_modules/tsx/dist/loader.mjs")).href;

const RUNTIME_BACKEND_ENV = [
  "SUPABASE_URL",
  "NEXT_PUBLIC_SUPABASE_URL",
  "SUPABASE_SERVICE_ROLE_KEY",
  "SERAI_STORE_PATH",
  "SERAI_RUNTIME_MODE"
] as const;
const savedRuntimeBackendEnv: Record<string, string | undefined> = {};

let home: string;
beforeAll(() => {
  // Neutralize the operator's live Supabase creds so createRuntimeStore stays on the seeded demo
  // dataset (mirrors hook-core.test.ts), and give scope resolution an empty HOME so it cannot pick
  // up a real ~/.serai agent token.
  for (const key of RUNTIME_BACKEND_ENV) {
    savedRuntimeBackendEnv[key] = process.env[key];
    delete process.env[key];
  }
  process.env.SERAI_RUNTIME_MODE = "demo";
  home = mkdtempSync(join(tmpdir(), "serai-w03-arm-"));
});
afterAll(() => {
  for (const key of RUNTIME_BACKEND_ENV) {
    const value = savedRuntimeBackendEnv[key];
    if (value === undefined) delete process.env[key];
    else process.env[key] = value;
  }
  rmSync(home, { recursive: true, force: true });
});

const QUERY_EMBEDDING: SkillHintAnnCacheEntry = {
  queryEmbedding: [0.11, 0.22, 0.33],
  queryEmbeddingMetadata: {
    provider: "openai-compatible",
    model: "text-embedding-3-small",
    inputVersion: "v1",
    dims: 3
  }
};

type SkillHintPlanTelemetry = {
  mode: string;
  provider: string;
  annAttempted?: boolean;
  degraded: boolean;
  candidateCounts: { ann: number; suppressed: number };
  annExecution?: {
    status: string;
    stage: string;
    timeoutMs: number;
    embedTimeoutMs: number;
    searchTimeoutMs: number;
    cacheStatus: string;
  };
  selectionBasis: string[];
};

const ARM_TASK = "zzz quokka telemetry ledger reconciliation";
/**
 * Enough project skills to push the catalog past the context frame's skill budget. This is the
 * production condition the ANN arm exists for (D2: "scale past a fully-hydrated catalog") and it
 * is what makes the assertions below DISCRIMINATING: with a catalog that fits the budget, every
 * skill reaches the scorer anyway and "the shortlist reached the evaluator" cannot fail.
 */
const CATALOG_FILLER_COUNT = 14;

function skillFrom(
  base: SkillCandidate,
  overrides: Partial<SkillCandidate> & Pick<SkillCandidate, "id" | "name" | "description">
): SkillCandidate {
  return {
    ...base,
    workspaceId: "ws_demo",
    projectId: "proj_serai",
    scope: "project",
    status: "active",
    origin: "agent",
    triggerReason: overrides.description,
    sourceReceiptIds: [],
    evidence: {},
    metadata: {},
    draftContent: undefined,
    draftManifest: undefined,
    embedding: undefined,
    embeddingMetadata: undefined,
    duplicateOf: undefined,
    ...overrides
  };
}

/**
 * A demo-seeded runtime store whose project catalog OVERFLOWS the frame's skill budget, plus one
 * task-relevant skill that is ranked out of the frame and carries a real embedding in the injected
 * query's space.
 *
 * Nothing is stubbed: the store's own `searchSkillsByEmbedding` does the ranking, the real bundle
 * builder does the truncation, and the real hint scorer does the selection. The ANN skill is
 * therefore reachable ONLY through the semantic shortlist — the fillers crowd it out of
 * `bundle.skills`, which is exactly why the "did the shortlist reach the evaluator" assertion
 * bites (the `armDormantControl` case below proves the negative half empirically).
 */
function storeWithAnnCandidate(options: { armEnabled?: boolean } = {}) {
  const dataset = createDemoDataset();
  const base = dataset.skills[0]!;
  const fillers = Array.from({ length: CATALOG_FILLER_COUNT }, (_, index) => skillFrom(base, {
    id: `skill_w03_filler_${index}`,
    name: `Vendor Invoice Filing Runbook ${index}`,
    // Zero overlap with the driving task: these exist to fill the frame's skill budget, never to
    // be offered.
    description: "Archive vendor invoices into the finance drive."
  }));
  const annSkill = skillFrom(base, {
    id: "skill_w03_ann_only",
    name: "W0.3 ANN Only Runbook",
    description: "Zzz quokka telemetry ledger reconciliation runbook.",
    embedding: [0.1, 0.2, 0.3],
    embeddingMetadata: { ...QUERY_EMBEDDING.queryEmbeddingMetadata }
  });
  // Appended LAST so the frame's deterministic skill ranking truncates it first.
  dataset.skills = [...dataset.skills, ...fillers, annSkill];
  if (options.armEnabled ?? true) {
    // G0: the arm ships dark. Turning it on is a workspace tuning act, so the fixture performs the
    // real one (an active override record the real resolver reads) rather than bypassing the gate.
    dataset.workspaceTuningOverrides = [...dataset.workspaceTuningOverrides, {
      id: "override_w03_arm",
      workspaceId: "ws_demo",
      revision: 1,
      values: { "skillForge.annHintArmEnabled": 1 },
      status: "active",
      proposedBy: "agent_claude_code",
      approvalId: "approval_w03_arm",
      proposalReceiptId: "receipt_w03_arm_proposal",
      activationReceiptId: "receipt_w03_arm_activation",
      proposedAt: "2026-08-16T00:00:00.000Z",
      activatedAt: "2026-08-16T00:01:00.000Z",
      reason: "W0.3 dogfood"
    }];
  }
  return { store: createRuntimeStore(dataset), annSkill };
}

// The demo workspace's real claude-code seat — the surface the arm has never once fired on.
const baseFlags = () => ({
  surface: "claude-code",
  workspace: "ws_demo",
  project: "proj_serai",
  actor: "agent_claude_code",
  homeDir: home
});

function hintPlanFromEvents(events: readonly HookEventRecord[], eventName: string): SkillHintPlanTelemetry | undefined {
  const match = [...events].reverse().find((event) => event.eventName === eventName);
  return match?.metadata?.skillHintPlan as SkillHintPlanTelemetry | undefined;
}

function offeredSkillIds(events: readonly HookEventRecord[], eventName: string): string[] {
  const offered = [...events].reverse().find((event) => event.eventName === eventName)?.metadata?.skillHints;
  return Array.isArray(offered) ? offered.map((hint) => (hint as { skillId?: string }).skillId ?? "") : [];
}

describe("--harness (wire-native) lifecycle path runs the semantic hint arm", () => {
  it("fires the arm end to end on UserPromptSubmit — the exact path that was dead", async () => {
    const { store, annSkill } = storeWithAnnCandidate();
    const flags = baseFlags();
    const scope = await resolveAuthenticatedScope(store, "hook-prompt", flags, { bestEffort: true });
    const embedQuery = vi.fn(async () => QUERY_EMBEDDING);

    const out = await resolveHarnessHookOutput(store, {
      command: "hook-prompt",
      surface: "claude-code",
      scope,
      payload: parseHarnessHookPayload(JSON.stringify({
        session_id: "sess_w03_prompt",
        prompt: ARM_TASK
      })),
      flags: { ...flags, task: ARM_TASK },
      skillHintEmbedQuery: embedQuery
    });

    expect(out.exitCode).toBe(0);
    // The arm actually ran: a query embedding was resolved and the store's ANN search ranked it.
    expect(embedQuery).toHaveBeenCalledTimes(1);

    const plan = hintPlanFromEvents(store.snapshot().hookEvents, "UserPromptSubmit");
    expect(plan).toBeDefined();
    expect(plan?.annAttempted).toBe(true);
    expect(plan?.mode).toBe("hybrid");
    expect(plan?.candidateCounts.ann).toBe(1);
    expect(plan?.annExecution).toMatchObject({ status: "ok", stage: "complete" });
    expect(plan?.selectionBasis).toContain("semantic-ann");

    // And the shortlist reached the EVALUATOR — not merely the plan. The paired control case
    // below runs this same fixture with the arm dormant and proves nothing is offered, so this
    // assertion can only pass if the shortlist crossed into hint selection.
    expect(offeredSkillIds(store.snapshot().hookEvents, "UserPromptSubmit")).toContain(annSkill.id);
  });

  it("offers NOTHING from that catalog when the arm is dormant (the discriminating control)", async () => {
    const { store, annSkill } = storeWithAnnCandidate();
    const flags = baseFlags();
    const scope = await resolveAuthenticatedScope(store, "hook-prompt", flags, { bestEffort: true });

    const out = await resolveHarnessHookOutput(store, {
      command: "hook-prompt",
      surface: "claude-code",
      scope,
      payload: parseHarnessHookPayload(JSON.stringify({ session_id: "sess_w03_control", prompt: ARM_TASK })),
      // Identical to the case above except that no embedder is injected, so the arm cannot run.
      flags: { ...flags, task: ARM_TASK }
    });

    expect(out.exitCode).toBe(0);
    const offered = offeredSkillIds(store.snapshot().hookEvents, "UserPromptSubmit");
    // The task-relevant skill is ranked out of the frame's skill budget by the filler catalog, so
    // the lexical path alone cannot reach it — and nothing else scores above the floor either.
    expect(offered).not.toContain(annSkill.id);
    expect(offered).toEqual([]);
    expect(hintPlanFromEvents(store.snapshot().hookEvents, "UserPromptSubmit")?.candidateCounts.ann).toBe(0);
  });

  it("stays dormant with the G0 off-switch at its default, even with an embedder wired in", async () => {
    // The lane's own enable gate: without the workspace override, a provider-ready host must not
    // embed a prompt, must not search, and must say why. This is what keeps a merge from flipping
    // per-prompt third-party egress on for the live workspace.
    const { store, annSkill } = storeWithAnnCandidate({ armEnabled: false });
    const flags = baseFlags();
    const scope = await resolveAuthenticatedScope(store, "hook-prompt", flags, { bestEffort: true });
    const embedQuery = vi.fn(async () => QUERY_EMBEDDING);

    const out = await resolveHarnessHookOutput(store, {
      command: "hook-prompt",
      surface: "claude-code",
      scope,
      payload: parseHarnessHookPayload(JSON.stringify({ session_id: "sess_w03_off", prompt: ARM_TASK })),
      flags: { ...flags, task: ARM_TASK },
      skillHintEmbedQuery: embedQuery
    });

    expect(out.exitCode).toBe(0);
    expect(embedQuery).not.toHaveBeenCalled();
    const plan = hintPlanFromEvents(store.snapshot().hookEvents, "UserPromptSubmit");
    expect(plan?.annExecution?.status).toBe("skipped-disabled");
    expect(plan?.annAttempted).toBe(false);
    expect(plan?.degraded).toBe(false);
    expect(plan?.candidateCounts.ann).toBe(0);
    expect(offeredSkillIds(store.snapshot().hookEvents, "UserPromptSubmit")).not.toContain(annSkill.id);
  });

  it("skips a compact-restore SessionStart, whose branch would discard the shortlist", async () => {
    const { store } = storeWithAnnCandidate();
    const flags = baseFlags();
    const scope = await resolveAuthenticatedScope(store, "hook-start", flags, { bestEffort: true });
    const embedQuery = vi.fn(async () => QUERY_EMBEDDING);

    const out = await resolveHarnessHookOutput(store, {
      command: "hook-start",
      surface: "claude-code",
      scope,
      payload: parseHarnessHookPayload(JSON.stringify({
        session_id: "sess_w03_compact",
        source: "compact",
        taskHint: ARM_TASK
      })),
      flags,
      skillHintEmbedQuery: embedQuery
    });

    expect(out.exitCode).toBe(0);
    // A compact restore routes to postCompactRestoreEvaluation, which never reads the shortlist:
    // paying a remote embed + ANN search for it is pure hook latency.
    expect(embedQuery).not.toHaveBeenCalled();
    const plan = hintPlanFromEvents(store.snapshot().hookEvents, "SessionStart");
    expect(plan?.annExecution?.status).toBe("skipped-unused-boot");
    expect(plan?.annAttempted).toBe(false);
  });

  it("never embeds a delegation task id as the semantic query", async () => {
    const { store } = storeWithAnnCandidate();
    const flags = baseFlags();
    const scope = await resolveAuthenticatedScope(store, "hook-start", flags, { bestEffort: true });
    const embedQuery = vi.fn(async () => QUERY_EMBEDDING);

    const out = await resolveHarnessHookOutput(store, {
      command: "hook-start",
      surface: "claude-code",
      scope,
      // A delegate-lane boot with an attribution id and no human-authored hint text.
      payload: parseHarnessHookPayload(JSON.stringify({
        session_id: "sess_w03_delegation",
        task_id: "task_0f1c2d3e4f5a6b7c8d9e"
      })),
      flags,
      skillHintEmbedQuery: embedQuery
    });

    expect(out.exitCode).toBe(0);
    expect(embedQuery).not.toHaveBeenCalled();
    // Reported as a lexical-only boot, NOT as a semantic attempt over an opaque identifier.
    expect(hintPlanFromEvents(store.snapshot().hookEvents, "SessionStart")?.annExecution?.status)
      .toBe("skipped-lexical-only");
  });

  it("fires the arm on a SessionStart that carries a task hint", async () => {
    const { store } = storeWithAnnCandidate();
    const flags = baseFlags();
    const scope = await resolveAuthenticatedScope(store, "hook-start", flags, { bestEffort: true });
    const embedQuery = vi.fn(async () => QUERY_EMBEDDING);

    const out = await resolveHarnessHookOutput(store, {
      command: "hook-start",
      surface: "claude-code",
      scope,
      // No `task` — a delegation/fleet lane's task hint is the only query text a boot ever has.
      payload: parseHarnessHookPayload(JSON.stringify({
        session_id: "sess_w03_start",
        taskHint: "zzz quokka telemetry ledger reconciliation"
      })),
      flags,
      skillHintEmbedQuery: embedQuery
    });

    expect(out.exitCode).toBe(0);
    expect(embedQuery).toHaveBeenCalledTimes(1);
    const plan = hintPlanFromEvents(store.snapshot().hookEvents, "SessionStart");
    expect(plan?.annAttempted).toBe(true);
    expect(plan?.annExecution?.status).toBe("ok");
  });

  // W0.3 F5: the plan stamp derives `candidateCounts.selected` / `selectedSkillIds` from
  // `metadata.skillHintDelivery`, which only exists once the SessionStart injection has been
  // finalized against what it actually rendered. Stamping before that finalize (the original
  // order) left the ONE hook path that observes its own render persisting a pre-delivery count and
  // never a selected set — invisible to every other assertion, so it needs its own.
  it("stamps plan telemetry from the finalized delivery, not from the pre-delivery selection", async () => {
    const { store, annSkill } = storeWithAnnCandidate();
    const flags = baseFlags();
    const scope = await resolveAuthenticatedScope(store, "hook-start", flags, { bestEffort: true });

    const out = await resolveHarnessHookOutput(store, {
      command: "hook-start",
      surface: "claude-code",
      scope,
      payload: parseHarnessHookPayload(JSON.stringify({
        session_id: "sess_w03_delivery_stamp",
        taskHint: ARM_TASK
      })),
      flags,
      skillHintEmbedQuery: vi.fn(async () => QUERY_EMBEDDING)
    });

    expect(out.exitCode).toBe(0);
    const event = [...store.snapshot().hookEvents].reverse().find((item) => item.eventName === "SessionStart");
    const delivery = event?.metadata?.skillHintDelivery as { selectedSkillIds?: string[] } | undefined;
    const plan = event?.metadata?.skillHintPlan as {
      selectedSkillIds?: string[];
      candidateCounts?: { selected?: number };
    } | undefined;

    // The delivery record is the ground truth for what this boot actually put in front of the
    // agent, and it must be non-empty or the assertions below would hold vacuously.
    expect(delivery?.selectedSkillIds).toEqual(expect.arrayContaining([annSkill.id]));
    // Only reachable if the stamp ran AFTER the finalize: the stamp copies these off the delivery.
    expect(plan?.selectedSkillIds).toEqual(delivery?.selectedSkillIds);
    expect(plan?.candidateCounts?.selected).toBe(delivery?.selectedSkillIds?.length);
  });

  it("declares a task-less claude-code SessionStart lexical-only instead of a no-task ANN skip", async () => {
    const { store } = storeWithAnnCandidate();
    const flags = baseFlags();
    const scope = await resolveAuthenticatedScope(store, "hook-start", flags, { bestEffort: true });
    const embedQuery = vi.fn(async () => QUERY_EMBEDDING);

    const out = await resolveHarnessHookOutput(store, {
      command: "hook-start",
      surface: "claude-code",
      scope,
      // The real claude-code SessionStart payload: a session id, a source, and no task at all.
      payload: parseHarnessHookPayload(JSON.stringify({ session_id: "sess_w03_boot", source: "startup" })),
      flags,
      skillHintEmbedQuery: embedQuery
    });

    expect(out.exitCode).toBe(0);
    const plan = hintPlanFromEvents(store.snapshot().hookEvents, "SessionStart");
    expect(plan?.annExecution?.status).toBe("skipped-lexical-only");
    expect(plan?.annExecution?.status).not.toBe("skipped-no-task");
    expect(plan?.annAttempted).toBe(false);
    expect(plan?.degraded).toBe(false);
    // A declared lexical-only boot spends neither budget.
    expect(embedQuery).not.toHaveBeenCalled();
  });

  it("stays dormant (and says so, with the split budget) when no provider is configured", async () => {
    const { store } = storeWithAnnCandidate();
    const flags = baseFlags();
    const scope = await resolveAuthenticatedScope(store, "hook-prompt", flags, { bestEffort: true });

    const out = await resolveHarnessHookOutput(store, {
      command: "hook-prompt",
      surface: "claude-code",
      scope,
      payload: parseHarnessHookPayload(JSON.stringify({ session_id: "sess_w03_dormant" })),
      // No injected embedder: exactly what a real, unconfigured host does.
      flags: { ...flags, task: "zzz quokka telemetry ledger reconciliation" }
    });

    expect(out.exitCode).toBe(0);
    const plan = hintPlanFromEvents(store.snapshot().hookEvents, "UserPromptSubmit");
    expect(plan?.annExecution?.status).toBe("skipped-no-provider");
    expect(plan?.annAttempted).toBe(false);
    expect(plan?.degraded).toBe(false);
    // The record still carries the budget it would have spent — that is what lets the paired
    // capture separate "dormant by config" from "died at the budget".
    expect(plan?.annExecution?.embedTimeoutMs).toBeGreaterThan(0);
    expect(plan?.annExecution?.searchTimeoutMs).toBeGreaterThan(0);
    expect(plan?.annExecution?.timeoutMs).toBe(
      (plan?.annExecution?.embedTimeoutMs ?? 0) + (plan?.annExecution?.searchTimeoutMs ?? 0)
    );
  });

  it("fails closed on an unresolved actor: no arm, no unscoped shortlist", async () => {
    const { store } = storeWithAnnCandidate();
    const flags = baseFlags();
    const scope = await resolveAuthenticatedScope(store, "hook-prompt", flags, { bestEffort: true });
    const embedQuery = vi.fn(async () => QUERY_EMBEDDING);

    const out = await resolveHarnessHookOutput(store, {
      command: "hook-prompt",
      surface: "claude-code",
      // An identity the hook could not resolve — the harness core substitutes "" for a missing actor.
      scope: { ...scope, actorId: undefined },
      payload: parseHarnessHookPayload(JSON.stringify({ session_id: "sess_w03_noactor" })),
      flags: { ...flags, task: "zzz quokka telemetry ledger reconciliation" },
      skillHintEmbedQuery: embedQuery
    });

    expect(out.exitCode).toBe(0);
    // Fail-closed means SKIPPED, not filtered-after-the-fact: no budget is spent at all.
    expect(embedQuery).not.toHaveBeenCalled();
    const plan = hintPlanFromEvents(store.snapshot().hookEvents, "UserPromptSubmit");
    expect(plan?.annExecution?.status).toBe("skipped-no-actor");
  });

  it.each(["hook-stop", "hook-precompact"])("does no hint-arm work on the ineligible %s event", async (command) => {
    const { store } = storeWithAnnCandidate();
    const flags = baseFlags();
    const scope = await resolveAuthenticatedScope(store, command, flags, { bestEffort: true });
    const embedQuery = vi.fn(async () => QUERY_EMBEDDING);

    await resolveHarnessHookOutput(store, {
      command,
      surface: "claude-code",
      scope,
      payload: parseHarnessHookPayload(JSON.stringify({ session_id: "sess_w03_ineligible" })),
      flags: { ...flags, task: "zzz quokka telemetry ledger reconciliation" },
      skillHintEmbedQuery: embedQuery
    });

    expect(embedQuery).not.toHaveBeenCalled();
    // No plan at all — an ineligible event never even records hint-arm telemetry.
    expect(hintPlanFromEvents(store.snapshot().hookEvents, command === "hook-stop" ? "Stop" : "PreCompact")).toBeUndefined();
  });
});

describe("verb (--json hook-event) path reports the same arm decision", () => {
  async function runHub(args: string[]): Promise<{ stdout: string; stderr: string; code: number | null }> {
    const { FORCE_COLOR: _forceColor, ...parentEnv } = process.env;
    return await new Promise((resolveResult, reject) => {
      const child = spawn(process.execPath, cliNodeArgs(args, ["--import", tsxLoader, cliEntry]), {
        cwd: workspaceRoot,
        env: {
          ...parentEnv,
          NO_COLOR: "1",
          SERAI_RUNTIME_MODE: "demo",
          SUPABASE_URL: "",
          NEXT_PUBLIC_SUPABASE_URL: "",
          SUPABASE_SERVICE_ROLE_KEY: "",
          SERAI_CONTEXT_CACHE_PATH: "off",
          SERAI_ENFORCEMENT: "",
          SERAI_REQUIRE_HUB_TOKEN: "",
          SERAI_AUTH_MODE: "",
          SERAI_HUB_TOKEN_SECRET: "",
          SUPABASE_JWT_SECRET: "",
          CLAUDECODE: "",
          CLAUDE_CODE_ENTRYPOINT: "",
          CLAUDE_CODE_SESSION_ID: "",
          CODEX_THREAD_ID: "",
          CODEX_SESSION_ID: ""
        }
      });
      let stdout = "";
      let stderr = "";
      const timer = setTimeout(() => { child.kill("SIGKILL"); reject(new Error(`timed out: hub ${args.join(" ")}\n${stdout}\n${stderr}`)); }, SPAWN_CHILD_WATCHDOG_MS);
      child.stdout.on("data", (chunk) => { stdout += String(chunk); });
      child.stderr.on("data", (chunk) => { stderr += String(chunk); });
      child.on("error", (error) => { clearTimeout(timer); reject(error); });
      child.on("close", (code) => { clearTimeout(timer); resolveResult({ stdout, stderr, code }); });
      child.stdin.end("");
    });
  }

  it("stamps the same dormant, split-budget telemetry on a UserPromptSubmit verb fire", async () => {
    const result = await runHub([
      "hook-prompt",
      "--json",
      "--surface", "codex",
      "--task", "zzz quokka telemetry ledger reconciliation"
    ]);
    expect(result.code).toBe(0);
    const parsed = JSON.parse(result.stdout) as { event?: { metadata?: { skillHintPlan?: SkillHintPlanTelemetry } } };
    const plan = parsed.event?.metadata?.skillHintPlan;
    expect(plan).toBeDefined();
    // Same honest dormancy label and same split budget as the harness path above — the two
    // evaluators must not disagree about whether the arm ran or what it would have cost.
    expect(plan?.annExecution?.status).toBe("skipped-no-provider");
    expect(plan?.annAttempted).toBe(false);
    expect(plan?.annExecution?.timeoutMs).toBe(
      (plan?.annExecution?.embedTimeoutMs ?? 0) + (plan?.annExecution?.searchTimeoutMs ?? 0)
    );
    expect(plan?.annExecution?.embedTimeoutMs).toBeGreaterThan(plan?.annExecution?.searchTimeoutMs ?? 0);
  });

  it("declares a task-less SessionStart verb fire lexical-only, matching the harness path", async () => {
    const result = await runHub(["hook-start", "--json", "--surface", "codex"]);
    expect(result.code).toBe(0);
    const parsed = JSON.parse(result.stdout) as { event?: { metadata?: { skillHintPlan?: SkillHintPlanTelemetry } } };
    expect(parsed.event?.metadata?.skillHintPlan?.annExecution?.status).toBe("skipped-lexical-only");
  });

  // The arm was wired on ONE of these two evaluators and dead on the other for the whole of its
  // production life, so the parity below is the drift guard. It is asserted by DRIVING both paths
  // on the same event shapes — not by grepping the sources, which would pass on a comment.
  it.each([
    {
      label: "an ineligible closeout event stamps no plan on either path",
      verbArgs: ["hook-stop", "--json", "--surface", "codex", "--session", "sess_w03_parity_stop"],
      harnessCommand: "hook-stop",
      harnessEventName: "Stop",
      harnessPayload: { session_id: "sess_w03_parity_stop" },
      harnessFlags: { task: ARM_TASK },
      expectedStatus: undefined
    },
    {
      label: "a task-less SessionStart is lexical-only on both paths",
      verbArgs: ["hook-start", "--json", "--surface", "codex"],
      harnessCommand: "hook-start",
      harnessEventName: "SessionStart",
      harnessPayload: { session_id: "sess_w03_parity_boot", source: "startup" },
      harnessFlags: {},
      expectedStatus: "skipped-lexical-only"
    },
    {
      label: "a task-bearing prompt is dormant-by-provider on both paths",
      verbArgs: ["hook-prompt", "--json", "--surface", "codex", "--task", ARM_TASK],
      harnessCommand: "hook-prompt",
      harnessEventName: "UserPromptSubmit",
      harnessPayload: { session_id: "sess_w03_parity_prompt", prompt: ARM_TASK },
      harnessFlags: { task: ARM_TASK },
      expectedStatus: "skipped-no-provider"
    }
  ])("$label", async ({ verbArgs, harnessCommand, harnessEventName, harnessPayload, harnessFlags, expectedStatus }) => {
    const verbResult = await runHub(verbArgs);
    expect(verbResult.code).toBe(0);
    const verbPlan = (JSON.parse(verbResult.stdout) as {
      event?: { metadata?: { skillHintPlan?: SkillHintPlanTelemetry } };
    }).event?.metadata?.skillHintPlan;

    const { store } = storeWithAnnCandidate();
    const flags = { ...baseFlags(), ...harnessFlags };
    const scope = await resolveAuthenticatedScope(store, harnessCommand, flags, { bestEffort: true });
    // No embedder injected on either side: this pins the DECISION (which events, what query text,
    // when lexical-only, what the budget would have been), not a fired arm.
    await resolveHarnessHookOutput(store, {
      command: harnessCommand,
      surface: "claude-code",
      scope,
      payload: parseHarnessHookPayload(JSON.stringify(harnessPayload)),
      flags
    });
    const harnessPlan = hintPlanFromEvents(store.snapshot().hookEvents, harnessEventName);

    expect(harnessPlan?.annExecution?.status).toBe(expectedStatus);
    expect(verbPlan?.annExecution?.status).toBe(expectedStatus);
    if (expectedStatus === undefined) {
      expect(harnessPlan).toBeUndefined();
      expect(verbPlan).toBeUndefined();
      return;
    }
    expect(verbPlan?.annAttempted).toBe(harnessPlan?.annAttempted);
    // Both evaluators must also agree on what the arm WOULD have cost — a split-budget drift
    // between them would make the paired capture's timeout attribution meaningless.
    expect(verbPlan?.annExecution?.embedTimeoutMs).toBe(harnessPlan?.annExecution?.embedTimeoutMs);
    expect(verbPlan?.annExecution?.searchTimeoutMs).toBe(harnessPlan?.annExecution?.searchTimeoutMs);
    expect(verbPlan?.annExecution?.timeoutMs).toBe(harnessPlan?.annExecution?.timeoutMs);
  });
});
