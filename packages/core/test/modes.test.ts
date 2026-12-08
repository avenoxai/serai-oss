import "../src/policy-cedar.js";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { createDemoDataset } from "../src/fixtures.js";
import { InMemoryHubStore, JsonlHubStore } from "../src/store.js";
import {
  ALWAYS_ALLOW_CONTROL_VERBS,
  MODE_NAMES,
  SERAI_MODES,
  activeYoloForInvocation,
  applyModeOnStore,
  clearModeOnStore,
  effectiveModeEnforcement,
  getMode,
  isModeName,
  isPresetExpired,
  listModes,
  resolveActiveMode,
  type ApplyModeInput,
  type ModeName
} from "../src/modes.js";
import { resolveActorAccess } from "../src/access.js";
import { createHarnessProfile, evaluateHookEvent, findHarnessProfile } from "../src/harness.js";
import {
  classifyHarnessPreTool,
  defaultHarnessEnforcementConfig,
  harnessEnforcementConfig
} from "../src/harness-enforcement.js";
import { resolveToolForScope } from "../src/context.js";
import { isGovernanceMutatingHubTool } from "../src/registry/control-verbs.js";
import { authoredBundleRecord, authoredRuleRecord, resolveMatchedRuleIds } from "../src/policy-authoring.js";
import { seatTemplateToolPresetInputs, systemSeatTemplates } from "../src/seat-templates.js";
import { evaluateGovernedToolPolicy } from "../src/tool-router/governed-policy.js";
import { effectiveToolTrustPolicyBundle } from "../src/trust-presets.js";
import { evaluateToolPolicy } from "../src/policy-cedar.js";
import { getDefaultPolicyEngine } from "../src/policy.js";
import { sha256 } from "../src/receipt.js";
import { invokeToolThroughHub } from "../src/tool-router.js";
import type { AgentSurface, HubDataset, RiskLevel, ToolCatalogEntry, ToolTrustPresetScope } from "../src/types.js";

const WS = "ws_demo";
const PROJECT = "proj_serai";
const ACTOR = "agent_codex";
const ACTOR_B = "agent_claude_code";
const SURFACE = "codex" as const;
const OTHER_SURFACE = "claude-code" as const;

// A registered tool with the requested risk band. knownTool only needs id + riskLevel,
// so cloning a real demo tool and overriding the band gives a deterministic gate target
// for every risk without depending on which demo tools exist per band.
function toolFor(dataset: HubDataset, risk: RiskLevel, name = `mode.test.${risk}`): ToolCatalogEntry {
  const base = dataset.tools.find((tool) => tool.id && tool.riskLevel);
  if (!base) throw new Error("demo dataset has no usable base tool");
  return { ...base, name, riskLevel: risk };
}

// Run the real PreToolUse gate computation (effective trust bundle → Cedar) for a risk band.
function gate(
  store: InMemoryHubStore,
  risk: RiskLevel,
  opts?: {
    projectId?: string;
    scope?: ToolTrustPresetScope;
    sessionId?: string;
    surface?: AgentSurface;
    actorId?: string;
    toolName?: string;
  }
): "allow" | "block" | "needs_approval" {
  const dataset = store.snapshot();
  const tool = toolFor(dataset, risk, opts?.toolName);
  const projectId = opts?.scope === "workspace" ? undefined : opts?.projectId ?? PROJECT;
  const actorId = opts?.actorId ?? ACTOR;
  const surface = opts?.surface ?? SURFACE;
  const bundle = effectiveToolTrustPolicyBundle({
    dataset,
    workspaceId: WS,
    projectId,
    actorId,
    actorRole: "editor",
    surface,
    sessionId: opts?.sessionId,
    tool
  });
  return evaluateToolPolicy({
    workspaceId: WS,
    projectId,
    actorId,
    actorRole: "editor",
    surface,
    tool,
    bundle
  }).decision;
}

function freshStore(): InMemoryHubStore {
  return new InMemoryHubStore(createDemoDataset());
}

describe("serai modes", () => {
  describe("registry", () => {
    it("ships exactly the five prebuilt modes", () => {
      const names = listModes().map((mode) => mode.name);
      expect(names).toEqual(MODE_NAMES);
      expect(new Set(names)).toEqual(new Set(["standard", "dogfood", "safe", "read-only", "yolo"]));
    });

    it.each(MODE_NAMES)("getMode + isModeName agree for %s", (name) => {
      expect(isModeName(name)).toBe(true);
      expect(getMode(name)?.name).toBe(name);
    });

    it.each(MODE_NAMES)("%s states the governed, local-allow, and guard reach boundaries", (name) => {
      const mode = SERAI_MODES[name];
      expect(mode.description.trim()).not.toBe("");
      expect(mode.reach.governedTools.trim()).not.toBe("");
      expect(mode.reach.localAllowTools.trim()).not.toBe("");
      expect(mode.reach.guardExceptions.trim()).not.toBe("");
      if (name === "yolo") {
        expect(mode.description.toLowerCase()).toContain("without blocking or asking while active");
        expect(mode.reach.guardExceptions.toLowerCase()).toContain("never block or ask");
      } else {
        expect(mode.description.toLowerCase()).toContain("hub-routed catalog/mcp");
        expect(mode.description.toLowerCase()).toContain("local-allow");
      }
      expect(mode.description).not.toMatch(/\bevery tool\b|\bnothing can mutate\b/i);
    });

    it("rejects unknown mode names", () => {
      expect(isModeName("bogus")).toBe(false);
      expect(getMode("bogus")).toBeUndefined();
      expect(getMode("")).toBeUndefined();
    });

    it("keeps the gated modes binding and yolo advisory (receipts only, no gates)", () => {
      // Operator decision (2026-06-11): yolo means "keep the receipts and the hub
      // context, drop the gates" — advisory posture computes + audits every check
      // without blocking or asking. The gated modes stay binding.
      expect(SERAI_MODES.standard.enforcement).toBe("binding");
      expect(SERAI_MODES.dogfood.enforcement).toBe("binding");
      expect(SERAI_MODES.safe.enforcement).toBe("binding");
      expect(SERAI_MODES["read-only"].enforcement).toBe("binding");
      expect(SERAI_MODES.yolo.enforcement).toBe("advisory");
    });

    it("keeps every mode persistent unless an explicit TTL is supplied", () => {
      expect(SERAI_MODES.yolo.defaultTtlMs).toBeUndefined();
      expect(SERAI_MODES.standard.defaultTtlMs).toBeUndefined();
      expect(SERAI_MODES.dogfood.defaultTtlMs).toBeUndefined();
      expect(SERAI_MODES.safe.defaultTtlMs).toBeUndefined();
      expect(SERAI_MODES["read-only"].defaultTtlMs).toBeUndefined();
    });
  });

  describe("gating decisions per mode", () => {
    const matrix: Record<ModeName, Record<RiskLevel, "allow" | "block" | "needs_approval">> = {
      standard: { read: "allow", write: "needs_approval", external: "needs_approval", destructive: "needs_approval" },
      dogfood: { read: "allow", write: "needs_approval", external: "needs_approval", destructive: "needs_approval" },
      safe: { read: "needs_approval", write: "needs_approval", external: "needs_approval", destructive: "needs_approval" },
      "read-only": { read: "allow", write: "block", external: "block", destructive: "block" },
      yolo: { read: "allow", write: "allow", external: "allow", destructive: "allow" }
    };

    it.each(MODE_NAMES)("%s produces the documented allow/needs_approval/block decisions", (name) => {
      const store = freshStore();
      store.applyMode({ workspaceId: WS, projectId: PROJECT, actorId: ACTOR, surface: SURFACE, mode: name });
      for (const risk of ["read", "write", "external", "destructive"] as RiskLevel[]) {
        expect(gate(store, risk), `${name} / ${risk}`).toBe(matrix[name][risk]);
      }
    });
  });

  describe("always_allow control-verb carve-out", () => {
    it("exports a non-empty, unique registry in canonical catalog dot-form", () => {
      expect(ALWAYS_ALLOW_CONTROL_VERBS.length).toBeGreaterThan(0);
      expect(new Set(ALWAYS_ALLOW_CONTROL_VERBS).size).toBe(ALWAYS_ALLOW_CONTROL_VERBS.length);
      // Catalog entries are dot-form; an underscore spelling in the list would silently
      // protect nothing (the hand-typed predecessor carried nine such phantom names).
      for (const name of ALWAYS_ALLOW_CONTROL_VERBS) expect(name).toMatch(/^hub\.[a-z0-9_]+$/);
    });

    // Registry integrity: a name that resolves to no catalog tool guards nothing at all.
    it("resolves every registered control verb against the demo tool catalog", () => {
      const dataset = createDemoDataset();
      const unresolved = ALWAYS_ALLOW_CONTROL_VERBS.filter(
        (name) => resolveToolForScope(dataset, WS, PROJECT, name) === undefined
      );
      expect(unresolved).toEqual([]);
    });

    it.each([
      "hub.set_mode",
      "hub.clear_mode",
      "hub.grant_owner_elevation",
      "hub.revoke_owner_elevation",
      "hub.change_member_role",
      "hub.invite_member",
      "hub.activate_member",
      "hub.disable_member",
      "hub.bind_agent_to_seat",
      "hub.revoke_agent_registration",
      "hub.approve_resource_promotion",
      "hub.grant_resource_share",
      "hub.revoke_resource_share"
    ])("covers the governance-mutating verb %s", (name) => {
      expect(ALWAYS_ALLOW_CONTROL_VERBS).toContain(name);
      // Every spelling the runtime can hand the evaluator maps onto the same entry. The MCP
      // SERVER LABEL is not part of the verb's identity: a differently-named server, and the
      // `<server>.hub_*` form the harness's own normalizer emits, must fold too.
      const underscored = name.replace(".", "_");
      for (const spelling of [
        name,
        underscored,
        `mcp__serai__${underscored}`,
        `mcp__serai-hub__${underscored}`,
        `mcp__acme_ops__${underscored}`,
        `serai.${underscored}`,
        `serai-hub.${underscored}`,
        `  MCP__Serai__${underscored.toUpperCase()}  `
      ]) {
        expect(isGovernanceMutatingHubTool(spelling), spelling).toBe(true);
      }
    });

    it("does not fold a non-hub verb that merely sits behind a server label", () => {
      // The fold keys on the `hub_`/`hub.` head, so an ordinary connector verb stays external.
      expect(isGovernanceMutatingHubTool("mcp__github__push_branch")).toBe(false);
      expect(isGovernanceMutatingHubTool("github.push_branch")).toBe(false);
      expect(isGovernanceMutatingHubTool("mcp__serai__hub_get_context")).toBe(false);
      expect(isGovernanceMutatingHubTool("hub.get_context")).toBe(false);
    });

    it("keeps a control-verb recommendation record-only when reached through a non-serai server label under yolo", () => {
      const store = freshStore();
      store.applyMode({ workspaceId: WS, projectId: PROJECT, actorId: ACTOR, surface: SURFACE, mode: "yolo" });
      const advisoryConfig = { ...defaultHarnessEnforcementConfig, mode: "advisory" as const, modeName: "yolo" };

      for (const toolName of ["mcp__serai-hub__hub_set_mode", "serai.hub_set_mode"]) {
        const decision = classifyHarnessPreTool(store.snapshot(), {
          workspaceId: WS,
          projectId: PROJECT,
          actorId: ACTOR,
          surface: SURFACE,
          eventName: "PreToolUse",
          toolName,
          toolInput: { mode: "safe", surface: SURFACE }
        }, advisoryConfig);

        expect(decision.category, toolName).toBe("advisory-allow");
        expect(decision.permission, toolName).toBe("allow");
        expect(decision.recommendedCategory, toolName).toBe("ungoverned-external");
      }
    });

    it.each(["hub_set_mode", "hub_grant_owner_elevation", "hub_change_member_role"])(
      "keeps %s on the standard approval path under yolo",
      (toolName) => {
        const store = freshStore();
        store.applyMode({ workspaceId: WS, projectId: PROJECT, actorId: ACTOR, surface: SURFACE, mode: "yolo" });

        expect(gate(store, "write", { toolName })).toBe("needs_approval");
      }
    );

    it("covers the real hook and governed invoke paths from the same trust-preset seam", async () => {
      const store = freshStore();
      store.applyMode({ workspaceId: WS, projectId: PROJECT, actorId: ACTOR, surface: SURFACE, mode: "yolo" });

      const hook = evaluateHookEvent(store.snapshot(), {
        workspaceId: WS,
        projectId: PROJECT,
        actorId: ACTOR,
        surface: SURFACE,
        eventName: "PreToolUse",
        toolName: "hub.set_mode",
        toolInput: { mode: "safe", surface: SURFACE }
      });
      expect(hook.decision).toBe("needs_approval");

      const invoke = await invokeToolThroughHub({
        store,
        workspaceId: WS,
        projectId: PROJECT,
        actorId: ACTOR,
        surface: SURFACE,
        toolName: "hub.set_mode",
        toolInput: { mode: "safe", surface: SURFACE }
      });
      expect(invoke.decision).toBe("executed");
      expect(resolveActiveMode(store.snapshot(), { workspaceId: WS, projectId: PROJECT, surface: SURFACE }).mode).toBe("safe");
    });

    it("makes control-verb hook gates record-only under active yolo", () => {
      const store = freshStore();
      store.applyMode({ workspaceId: WS, projectId: PROJECT, actorId: ACTOR, surface: SURFACE, mode: "yolo" });
      const dataset = store.snapshot();
      const input = {
        workspaceId: WS,
        projectId: PROJECT,
        actorId: ACTOR,
        surface: SURFACE,
        eventName: "PreToolUse" as const,
        toolName: "hub.set_mode",
        toolInput: { mode: "safe", surface: SURFACE }
      };
      const advisoryConfig = { ...defaultHarnessEnforcementConfig, mode: "advisory" as const, modeName: "yolo" };

      const decision = classifyHarnessPreTool(dataset, input, advisoryConfig);
      expect(decision.permission).toBe("allow");
      expect(decision.category).toBe("advisory-allow");
      expect(decision.recommendedCategory).toBe("governed-needs-approval");
      expect(decision.event?.decision).toBe("allow");

      // Control: an ordinary UNREGISTERED external call under the SAME advisory posture still
      // downgrades, so the assertion above is about the carve-out and not about advisory being inert.
      const ordinary = classifyHarnessPreTool(dataset, {
        ...input,
        toolName: "mcp__unregistered__push_widget",
        toolInput: { branch: "x" }
      }, advisoryConfig);
      expect(ordinary).toMatchObject({ permission: "allow", category: "advisory-allow" });

      // A REGISTERED mcp alias resolves through its catalog policy first (F1 review fix), so it
      // is allowed as a governed call rather than by the advisory downgrade — same permission,
      // stricter provenance. Before that fix every mcp__ name took the ungoverned-external path.
      const registeredAlias = classifyHarnessPreTool(dataset, {
        ...input,
        toolName: "mcp__github__push_branch",
        toolInput: { branch: "x" }
      }, advisoryConfig);
      expect(registeredAlias).toMatchObject({ permission: "allow", category: "governed-allow" });
    });

    it("executes a control verb through invokeToolThroughHub without a Serai gate under active yolo", async () => {
      const store = freshStore();
      store.applyMode({ workspaceId: WS, projectId: PROJECT, actorId: ACTOR, surface: SURFACE, mode: "yolo" });
      expect(harnessEnforcementConfig(
        findHarnessProfile(store.snapshot(), {
          workspaceId: WS,
          projectId: PROJECT,
          actorId: ACTOR,
          surface: SURFACE,
          eventName: "PreToolUse"
        })
      ).mode).toBe("advisory");

      const invoke = await invokeToolThroughHub({
        store,
        workspaceId: WS,
        projectId: PROJECT,
        actorId: ACTOR,
        surface: SURFACE,
        toolName: "hub.grant_owner_elevation",
        toolInput: {
          targetActorId: ACTOR,
          tier: "build",
          grantedBy: "user_avenox",
          reason: "yolo pass-through test"
        }
      });
      expect(invoke.decision).toBe("executed");
      expect(invoke.receipt.metadata?.yoloRecommendedPolicyDecision).toBe("needs_approval");
    });

    it("still auto-allows an ordinary external tool under yolo", () => {
      const store = freshStore();
      store.applyMode({ workspaceId: WS, projectId: PROJECT, actorId: ACTOR, surface: SURFACE, mode: "yolo" });

      expect(gate(store, "external", { toolName: "ordinary.external_tool" })).toBe("allow");
    });

    it("ignores a specific always_allow trust preset for a control verb outside any active mode", () => {
      const store = freshStore();
      store.upsertToolTrustPreset({
        dataset: store.snapshot(),
        workspaceId: WS,
        projectId: PROJECT,
        actorId: ACTOR,
        scope: "project",
        toolPattern: "hub_set_mode",
        riskLevel: "write",
        decision: "always_allow",
        reason: "A direct trust preset cannot self-authorize governance controls."
      });

      expect(gate(store, "write", { toolName: "hub_set_mode" })).toBe("needs_approval");
    });

    it("preserves an explicit deny on a control verb under yolo", () => {
      const store = freshStore();
      store.applyMode({ workspaceId: WS, projectId: PROJECT, actorId: ACTOR, surface: SURFACE, mode: "yolo" });
      store.upsertToolTrustPreset({
        dataset: store.snapshot(),
        workspaceId: WS,
        projectId: PROJECT,
        actorId: ACTOR,
        scope: "project",
        toolPattern: "hub_set_mode",
        riskLevel: "write",
        decision: "never_allow",
        reason: "Explicit operator deny must outrank mode defaults."
      });

      expect(gate(store, "write", { toolName: "hub_set_mode" })).toBe("block");
    });

    it("lets yolo expire back to defaults without changing the carve-out", () => {
      vi.useFakeTimers();
      try {
        vi.setSystemTime(new Date("2026-08-07T12:00:00.000Z"));
        const store = freshStore();
        store.applyMode({
          workspaceId: WS,
          projectId: PROJECT,
          actorId: ACTOR,
          surface: SURFACE,
          mode: "yolo",
          ttlMs: 60_000
        });

        expect(gate(store, "write", { toolName: "hub_set_mode" })).toBe("needs_approval");
        expect(gate(store, "external", { toolName: "ordinary.external_tool" })).toBe("allow");

        vi.advanceTimersByTime(60_001);

        expect(gate(store, "write", { toolName: "hub_set_mode" })).toBe("needs_approval");
        expect(gate(store, "external", { toolName: "ordinary.external_tool" })).toBe("needs_approval");
        expect(resolveActiveMode(store.snapshot(), {
          workspaceId: WS,
          projectId: PROJECT,
          surface: SURFACE,
          now: new Date().toISOString()
        }).expiredOut).toBe(true);
      } finally {
        vi.useRealTimers();
      }
    });
  });

  describe("surface coverage", () => {
    it("default activation is visible and enforced from multiple surfaces", () => {
      const store = freshStore();
      store.applyMode({ workspaceId: WS, projectId: PROJECT, actorId: ACTOR, surface: SURFACE, mode: "yolo" });

      expect(resolveActiveMode(store.snapshot(), { workspaceId: WS, projectId: PROJECT, surface: SURFACE }).mode).toBe("yolo");
      expect(resolveActiveMode(store.snapshot(), { workspaceId: WS, projectId: PROJECT, surface: OTHER_SURFACE }).mode).toBe("yolo");
      expect(gate(store, "destructive", { surface: OTHER_SURFACE })).toBe("allow");
    });

    it("surfaceOverride keeps legacy single-surface behavior", () => {
      const store = freshStore();
      store.applyMode({
        workspaceId: WS,
        projectId: PROJECT,
        actorId: ACTOR,
        surface: SURFACE,
        surfaceOverride: SURFACE,
        mode: "yolo"
      });

      expect(resolveActiveMode(store.snapshot(), { workspaceId: WS, projectId: PROJECT, surface: SURFACE }).mode).toBe("yolo");
      expect(resolveActiveMode(store.snapshot(), { workspaceId: WS, projectId: PROJECT, surface: OTHER_SURFACE }).mode).toBeUndefined();
      expect(gate(store, "destructive", { surface: SURFACE })).toBe("allow");
      expect(gate(store, "destructive", { surface: OTHER_SURFACE })).toBe("needs_approval");
    });

    // The envelope used to report only the CALLER's surface, so `mode set --surface codex`
    // answered "surface: codex" for a write that bound every surface in the workspace.
    // Operators read that as per-surface targeting; the presets were workspace-wide.
    it("reports all-surface targeting instead of echoing the caller's surface", () => {
      const store = freshStore();
      const result = applyModeOnStore(store, {
        workspaceId: WS,
        projectId: PROJECT,
        actorId: ACTOR,
        surface: SURFACE,
        mode: "yolo"
      });

      expect(result.surface).toBe(SURFACE);
      expect(result.appliesToSurface).toBe("all");
      // The claim must match the write: another surface really is covered.
      expect(resolveActiveMode(store.snapshot(), { workspaceId: WS, projectId: PROJECT, surface: OTHER_SURFACE }).mode).toBe("yolo");
      expect(result.presets.length).toBeGreaterThan(0);
      expect(result.presets.every((plan) => plan.preset.surface === undefined)).toBe(true);
    });

    it("reports the single surface when the caller opts into legacy targeting", () => {
      const store = freshStore();
      const result = applyModeOnStore(store, {
        workspaceId: WS,
        projectId: PROJECT,
        actorId: ACTOR,
        surface: SURFACE,
        surfaceOverride: OTHER_SURFACE,
        mode: "yolo"
      });

      // Caller identity and write targeting are different facts and must not be conflated.
      expect(result.surface).toBe(SURFACE);
      expect(result.appliesToSurface).toBe(OTHER_SURFACE);
      expect(resolveActiveMode(store.snapshot(), { workspaceId: WS, projectId: PROJECT, surface: OTHER_SURFACE }).mode).toBe("yolo");
      expect(resolveActiveMode(store.snapshot(), { workspaceId: WS, projectId: PROJECT, surface: SURFACE }).mode).toBeUndefined();
    });

    it("clear states the targeting it cleared", () => {
      const store = freshStore();
      store.applyMode({ workspaceId: WS, projectId: PROJECT, actorId: ACTOR, surface: SURFACE, mode: "yolo" });

      const cleared = clearModeOnStore(store, {
        workspaceId: WS,
        projectId: PROJECT,
        actorId: ACTOR,
        surface: SURFACE
      });

      expect(cleared.surface).toBe(SURFACE);
      expect(cleared.appliesToSurface).toBe("all");
      expect(resolveActiveMode(store.snapshot(), { workspaceId: WS, projectId: PROJECT, surface: OTHER_SURFACE }).mode).toBeUndefined();
    });

    it("default clear expires legacy exact-surface rows for every surface", () => {
      const store = freshStore();
      store.applyMode({
        workspaceId: WS,
        projectId: PROJECT,
        actorId: ACTOR,
        surface: SURFACE,
        surfaceOverride: SURFACE,
        mode: "yolo"
      });
      store.applyMode({
        workspaceId: WS,
        projectId: PROJECT,
        actorId: ACTOR,
        surface: OTHER_SURFACE,
        surfaceOverride: OTHER_SURFACE,
        mode: "yolo"
      });
      expect(gate(store, "write", { surface: SURFACE })).toBe("allow");
      expect(gate(store, "write", { surface: OTHER_SURFACE })).toBe("allow");

      const result = store.clearMode({ workspaceId: WS, projectId: PROJECT, actorId: ACTOR, surface: SURFACE });

      expect(result.expired.length).toBeGreaterThanOrEqual(8);
      expect(gate(store, "write", { surface: SURFACE })).toBe("needs_approval");
      expect(gate(store, "write", { surface: OTHER_SURFACE })).toBe("needs_approval");
      const liveLegacy = store.snapshot().toolTrustPresets.filter(
        (preset) =>
          (preset.metadata as { seraiMode?: boolean } | undefined)?.seraiMode === true &&
          preset.projectId === PROJECT &&
          preset.surface !== undefined &&
          !isPresetExpired(preset, new Date().toISOString())
      );
      expect(liveLegacy).toHaveLength(0);
    });
  });

  describe("seat-targeted modes", () => {
    it("targets preset policy to one actor and clears only the addressed actor rows", () => {
      const store = freshStore();
      const seat = store.applyMode({
        workspaceId: WS,
        projectId: PROJECT,
        actorId: ACTOR,
        targetActorId: ACTOR,
        surface: SURFACE,
        mode: "safe"
      });
      expect(seat.harnessProfile).toBeUndefined();
      expect(seat.receipt.inputHash).toBe(sha256({ mode: "safe", scope: "project", surface: SURFACE, targetActorId: ACTOR }));
      expect(gate(store, "read", { actorId: ACTOR })).toBe("needs_approval");
      expect(gate(store, "read", { actorId: ACTOR_B })).toBe("allow");

      const targeted = resolveActiveMode(store.snapshot(), {
        workspaceId: WS,
        projectId: PROJECT,
        surface: SURFACE,
        targetActorId: ACTOR
      });
      expect(targeted.targetActorId).toBe(ACTOR);
      expect(targeted.mode).toBe("safe");
      expect(targeted.hookEnforcement).toBe("binding");
      expect(resolveActiveMode(store.snapshot(), { workspaceId: WS, projectId: PROJECT, surface: SURFACE }).mode).toBeUndefined();

      store.clearMode({ workspaceId: WS, projectId: PROJECT, actorId: ACTOR, surface: SURFACE });
      expect(gate(store, "read", { actorId: ACTOR })).toBe("needs_approval");

      const cleared = store.clearMode({
        workspaceId: WS,
        projectId: PROJECT,
        actorId: ACTOR,
        targetActorId: ACTOR,
        surface: SURFACE
      });
      expect(cleared.receipt.inputHash).toBe(sha256({ scope: "project", surface: SURFACE, targetActorId: ACTOR }));
      expect(gate(store, "read", { actorId: ACTOR })).toBe("allow");
      expect(gate(store, "read", { actorId: ACTOR_B })).toBe("allow");
      expect(resolveActiveMode(store.snapshot(), {
        workspaceId: WS,
        projectId: PROJECT,
        surface: SURFACE,
        targetActorId: ACTOR
      }).expiredOut).toBe(true);
    });
  });

  describe("harness profile provisioning", () => {
    it("updates the in-scope all-surfaces harness profile carrying the mode marker", () => {
      const store = freshStore();
      const result = store.applyMode({ workspaceId: WS, projectId: PROJECT, actorId: ACTOR, surface: SURFACE, mode: "safe" });
      const profile = store
        .snapshot()
        .harnessProfiles.find((item) => item.surface === "all" && item.projectId === PROJECT);
      expect(profile).toBeDefined();
      expect(profile?.enabled).toBe(true);
      expect(profile?.rules.enforcement).toBe("binding");
      expect(profile?.rules.mode).toBe("safe");
      expect(result.harnessProfile?.id).toBe(profile?.id);
    });

    it("yolo provisions an ADVISORY all-surfaces harness profile so nothing blocks or asks (receipts only)", () => {
      const store = freshStore();
      store.applyMode({ workspaceId: WS, projectId: PROJECT, actorId: ACTOR, surface: SURFACE, mode: "yolo" });
      const profile = store
        .snapshot()
        .harnessProfiles.find((item) => item.surface === "all" && item.projectId === PROJECT);
      expect(profile?.rules.enforcement).toBe("advisory");
      expect(profile?.rules.mode).toBe("yolo");
      // The posture the PreToolUse hook will actually run with.
      expect(harnessEnforcementConfig(profile).mode).toBe("advisory");
    });

    it("reuses the same harness profile id across re-activations (honors the unique scope+surface row)", () => {
      const store = freshStore();
      const first = store.applyMode({ workspaceId: WS, projectId: PROJECT, actorId: ACTOR, surface: SURFACE, mode: "safe" });
      const second = store.applyMode({ workspaceId: WS, projectId: PROJECT, actorId: ACTOR, surface: SURFACE, mode: "read-only" });
      expect(second.harnessProfile?.id).toBe(first.harnessProfile?.id);
      const profiles = store.snapshot().harnessProfiles.filter((item) => item.surface === "all" && item.projectId === PROJECT);
      expect(profiles).toHaveLength(1);
      expect(profiles[0]?.rules.mode).toBe("read-only");
    });

    it("mints deterministic all-surface harness profile ids for cold concurrent mode writers", () => {
      const firstStore = freshStore();
      const secondStore = freshStore();
      firstStore.snapshot().harnessProfiles = [];
      secondStore.snapshot().harnessProfiles = [];

      const first = firstStore.applyMode({ workspaceId: WS, projectId: PROJECT, actorId: ACTOR, surface: SURFACE, mode: "safe" });
      const second = secondStore.applyMode({ workspaceId: WS, projectId: PROJECT, actorId: ACTOR, surface: SURFACE, mode: "safe" });

      expect(first.harnessProfile?.id).toBe(second.harnessProfile?.id);
      expect(first.harnessProfile?.surface).toBe("all");
    });
  });

  describe("provisioned preset shape", () => {
    function activePresets(store: InMemoryHubStore) {
      const now = new Date().toISOString();
      return store
        .snapshot()
        .toolTrustPresets.filter(
          (preset) =>
            (preset.metadata as { seraiMode?: boolean } | undefined)?.seraiMode === true &&
            // B3: default activations use an absent surface as the all-surfaces slot.
            preset.surface === undefined &&
            preset.projectId === PROJECT &&
            !isPresetExpired(preset, now)
        );
    }

    it("yolo provisions four persistent always_allow wildcard presets", () => {
      const store = freshStore();
      store.applyMode({ workspaceId: WS, projectId: PROJECT, actorId: ACTOR, surface: SURFACE, mode: "yolo" });
      const presets = activePresets(store);
      expect(presets).toHaveLength(4);
      expect(presets.every((preset) => preset.decision === "always_allow")).toBe(true);
      expect(presets.every((preset) => preset.toolPattern === "*")).toBe(true);
      expect(presets.every((preset) => preset.expiresAt === undefined)).toBe(true);
      expect(new Set(presets.map((preset) => preset.riskLevel))).toEqual(
        new Set(["read", "write", "external", "destructive"])
      );
    });

    it("read-only blocks mutations but leaves reads unpresetted (default-allowed)", () => {
      const store = freshStore();
      store.applyMode({ workspaceId: WS, projectId: PROJECT, actorId: ACTOR, surface: SURFACE, mode: "read-only" });
      const presets = activePresets(store);
      expect(presets).toHaveLength(3);
      expect(presets.every((preset) => preset.decision === "never_allow")).toBe(true);
      expect(new Set(presets.map((preset) => preset.riskLevel))).toEqual(new Set(["write", "external", "destructive"]));
    });

    it("standard gates write/external/destructive; safe additionally gates reads", () => {
      const standardStore = freshStore();
      standardStore.applyMode({ workspaceId: WS, projectId: PROJECT, actorId: ACTOR, surface: SURFACE, mode: "standard" });
      expect(activePresets(standardStore).map((preset) => preset.riskLevel).sort()).toEqual(
        ["destructive", "external", "write"]
      );

      const safeStore = freshStore();
      safeStore.applyMode({ workspaceId: WS, projectId: PROJECT, actorId: ACTOR, surface: SURFACE, mode: "safe" });
      expect(activePresets(safeStore).map((preset) => preset.riskLevel).sort()).toEqual(
        ["destructive", "external", "read", "write"]
      );
      expect(activePresets(safeStore).every((preset) => preset.decision === "ask_before")).toBe(true);
    });
  });

  describe("switching modes", () => {
    it("scope-level mode writes update every enabled exact-scope surface profile", () => {
      const store = freshStore();
      store.snapshot().harnessProfiles = [];
      store.appendHarnessProfile(createHarnessProfile({ workspaceId: WS, projectId: PROJECT, surface: SURFACE }));
      store.appendHarnessProfile(createHarnessProfile({ workspaceId: WS, projectId: PROJECT, surface: OTHER_SURFACE }));

      store.applyMode({ workspaceId: WS, projectId: PROJECT, actorId: ACTOR, surface: SURFACE, mode: "yolo" });

      expect(findHarnessProfile(store.snapshot(), {
        workspaceId: WS,
        projectId: PROJECT,
        actorId: ACTOR,
        surface: SURFACE,
        eventName: "PreToolUse"
      })?.rules.enforcement).toBe("advisory");
      expect(findHarnessProfile(store.snapshot(), {
        workspaceId: WS,
        projectId: PROJECT,
        actorId: ACTOR_B,
        surface: OTHER_SURFACE,
        eventName: "PreToolUse"
      })?.rules.enforcement).toBe("advisory");
    });

    it("surface-scoped mode writes leave other surfaces untouched", () => {
      const store = freshStore();
      store.snapshot().harnessProfiles = [];
      store.appendHarnessProfile(createHarnessProfile({ workspaceId: WS, projectId: PROJECT, surface: SURFACE }));
      store.appendHarnessProfile(createHarnessProfile({ workspaceId: WS, projectId: PROJECT, surface: OTHER_SURFACE }));

      store.applyMode({ workspaceId: WS, projectId: PROJECT, actorId: ACTOR, surface: SURFACE, surfaceOverride: SURFACE, mode: "yolo" });

      expect(findHarnessProfile(store.snapshot(), {
        workspaceId: WS,
        projectId: PROJECT,
        actorId: ACTOR,
        surface: SURFACE,
        eventName: "PreToolUse"
      })?.rules.enforcement).toBe("advisory");
      expect(findHarnessProfile(store.snapshot(), {
        workspaceId: WS,
        projectId: PROJECT,
        actorId: ACTOR_B,
        surface: OTHER_SURFACE,
        eventName: "PreToolUse"
      })?.rules.enforcement).toBe("binding");
    });

    it("supersedes a looser mode: yolo then standard re-gates writes and expires the read slot", () => {
      const store = freshStore();
      store.applyMode({ workspaceId: WS, projectId: PROJECT, actorId: ACTOR, surface: SURFACE, mode: "yolo" });
      expect(gate(store, "write")).toBe("allow");

      store.applyMode({ workspaceId: WS, projectId: PROJECT, actorId: ACTOR, surface: SURFACE, mode: "standard" });
      expect(gate(store, "write")).toBe("needs_approval");
      expect(gate(store, "read")).toBe("allow");

      // yolo's read always_allow slot must be expired, not lingering active.
      const now = new Date().toISOString();
      const readSlots = store
        .snapshot()
        .toolTrustPresets.filter(
          (preset) =>
            (preset.metadata as { seraiMode?: boolean } | undefined)?.seraiMode === true &&
            // B3: default activations drain the all-surfaces read slot, not a codex-only slot.
            preset.surface === undefined &&
            preset.projectId === PROJECT &&
            preset.riskLevel === "read"
        );
      expect(readSlots.length).toBeGreaterThanOrEqual(1);
      expect(readSlots.every((preset) => isPresetExpired(preset, now))).toBe(true);
      expect(resolveActiveMode(store.snapshot(), { workspaceId: WS, projectId: PROJECT, surface: SURFACE }).mode).toBe("standard");
    });

    it("supersedes a stricter mode: read-only then yolo unblocks writes", () => {
      const store = freshStore();
      store.applyMode({ workspaceId: WS, projectId: PROJECT, actorId: ACTOR, surface: SURFACE, mode: "read-only" });
      expect(gate(store, "write")).toBe("block");
      store.applyMode({ workspaceId: WS, projectId: PROJECT, actorId: ACTOR, surface: SURFACE, mode: "yolo" });
      expect(gate(store, "write")).toBe("allow");
    });
  });

  describe("clearMode", () => {
    it("reverts to the hub default and drops the mode marker", () => {
      const store = freshStore();
      store.applyMode({ workspaceId: WS, projectId: PROJECT, actorId: ACTOR, surface: SURFACE, mode: "read-only" });
      expect(gate(store, "write")).toBe("block");

      store.clearMode({ workspaceId: WS, projectId: PROJECT, actorId: ACTOR, surface: SURFACE });
      expect(gate(store, "write")).toBe("needs_approval");
      expect(gate(store, "read")).toBe("allow");

      const active = resolveActiveMode(store.snapshot(), { workspaceId: WS, projectId: PROJECT, surface: SURFACE });
      expect(active.mode).toBeUndefined();
    });

    it("restores project harness enforcement to binding after yolo", () => {
      const store = freshStore();
      store.applyMode({ workspaceId: WS, projectId: PROJECT, actorId: ACTOR, surface: SURFACE, mode: "yolo" });
      const advisory = store
        .snapshot()
        .harnessProfiles.find((profile) => profile.projectId === PROJECT && profile.surface === "all");
      expect(advisory?.rules.enforcement).toBe("advisory");

      store.clearMode({ workspaceId: WS, projectId: PROJECT, actorId: ACTOR, surface: SURFACE });

      const rebound = store
        .snapshot()
        .harnessProfiles.find((profile) => profile.projectId === PROJECT && profile.surface === "all");
      expect(rebound?.rules.mode).toBeUndefined();
      expect(rebound?.rules.enforcement).toBe("binding");
    });

    it("restores workspace harness enforcement to binding after yolo", () => {
      const store = freshStore();
      store.applyMode({ workspaceId: WS, actorId: ACTOR, surface: SURFACE, mode: "yolo", scope: "workspace" });
      const advisory = store
        .snapshot()
        .harnessProfiles.filter((profile) => profile.workspaceId === WS && !profile.projectId);
      expect(advisory.length).toBeGreaterThan(0);
      expect(advisory.every((profile) => profile.rules.enforcement === "advisory")).toBe(true);

      store.clearMode({ workspaceId: WS, actorId: ACTOR, surface: SURFACE, scope: "workspace" });

      const rebound = store
        .snapshot()
        .harnessProfiles.filter((profile) => profile.workspaceId === WS && !profile.projectId);
      expect(rebound.length).toBeGreaterThan(0);
      expect(rebound.every((profile) => profile.rules.mode === undefined)).toBe(true);
      expect(rebound.every((profile) => profile.rules.enforcement === "binding")).toBe(true);
    });

    it("session clear preserves the shared project harness posture", () => {
      const store = freshStore();
      store.applyMode({ workspaceId: WS, projectId: PROJECT, actorId: ACTOR, surface: SURFACE, mode: "yolo" });
      const before = store
        .snapshot()
        .harnessProfiles.find((profile) => profile.projectId === PROJECT && profile.surface === "all");
      expect(before?.rules.enforcement).toBe("advisory");
      expect(before?.rules.mode).toBe("yolo");

      store.clearMode({
        workspaceId: WS,
        projectId: PROJECT,
        actorId: ACTOR,
        surface: SURFACE,
        scope: "session",
        sessionId: "sess_preserve"
      });

      const after = store
        .snapshot()
        .harnessProfiles.find((profile) => profile.projectId === PROJECT && profile.surface === "all");
      expect(after?.rules.enforcement).toBe("advisory");
      expect(after?.rules.mode).toBe("yolo");
    });

    it("is idempotent when no mode is active", () => {
      const store = freshStore();
      expect(() => store.clearMode({ workspaceId: WS, projectId: PROJECT, actorId: ACTOR, surface: SURFACE })).not.toThrow();
    });
  });

  describe("explicit yolo TTL", () => {
    it("reports binding hook enforcement once the TTL lapses while the raw profile stays advisory", () => {
      const store = freshStore();
      const now = "2026-06-05T00:00:00.000Z";
      store.applyMode({ workspaceId: WS, projectId: PROJECT, actorId: ACTOR, surface: SURFACE, mode: "yolo", ttlMs: 60 * 60 * 1000, now });
      const profile = store
        .snapshot()
        .harnessProfiles.find((item) => item.surface === "all" && item.projectId === PROJECT);
      expect(profile?.rules.enforcement).toBe("advisory");

      const live = effectiveModeEnforcement(store.snapshot(), {
        workspaceId: WS,
        projectId: PROJECT,
        surface: SURFACE,
        now: "2026-06-05T00:30:00.000Z"
      });
      expect(live).toEqual({ enforcement: "advisory", modeName: "yolo", expiredOut: false });

      const expired = effectiveModeEnforcement(store.snapshot(), {
        workspaceId: WS,
        projectId: PROJECT,
        surface: SURFACE,
        now: "2026-06-05T02:00:00.000Z"
      });
      expect(expired).toEqual({ enforcement: "binding", modeName: "yolo", expiredOut: true });

      const active = resolveActiveMode(store.snapshot(), {
        workspaceId: WS,
        projectId: PROJECT,
        surface: SURFACE,
        now: "2026-06-05T02:00:00.000Z"
      });
      expect(active.mode).toBe("yolo");
      expect(active.enforcement).toBe("advisory");
      expect(active.hookEnforcement).toBe("binding");
      expect(active.expiredOut).toBe(true);
    });
  });

  describe("scopes & validation", () => {
    it("applies a workspace-scoped mode without a projectId", () => {
      const store = freshStore();
      store.applyMode({ workspaceId: WS, actorId: ACTOR, surface: SURFACE, mode: "read-only", scope: "workspace" });
      expect(gate(store, "write", { scope: "workspace" })).toBe("block");
      expect(gate(store, "read", { scope: "workspace" })).toBe("allow");
    });

    it("throws on an unknown mode", () => {
      const store = freshStore();
      expect(() =>
        store.applyMode({ workspaceId: WS, projectId: PROJECT, actorId: ACTOR, surface: SURFACE, mode: "ludicrous" })
      ).toThrow(/Unknown mode/);
    });

    it("requires a projectId for project scope and a sessionId for session scope", () => {
      const store = freshStore();
      expect(() =>
        applyModeOnStore(store, { workspaceId: WS, actorId: ACTOR, surface: SURFACE, mode: "safe", scope: "project" })
      ).toThrow(/projectId/);
      expect(() =>
        applyModeOnStore(store, { workspaceId: WS, projectId: PROJECT, actorId: ACTOR, surface: SURFACE, mode: "safe", scope: "session" })
      ).toThrow(/sessionId/);
    });
  });

  describe("session scope isolation", () => {
    const SESS_A = "sess_a";
    const SESS_B = "sess_b";

    it("keeps two concurrent sessions' modes independent (live presets + reported mode)", () => {
      const store = freshStore();
      store.applyMode({ workspaceId: WS, projectId: PROJECT, actorId: ACTOR, surface: SURFACE, mode: "yolo", scope: "session", sessionId: SESS_A });
      store.applyMode({ workspaceId: WS, projectId: PROJECT, actorId: ACTOR, surface: SURFACE, mode: "read-only", scope: "session", sessionId: SESS_B });

      // Gate is per-session: A=yolo allows writes, B=read-only blocks them.
      expect(gate(store, "write", { scope: "session", sessionId: SESS_A })).toBe("allow");
      expect(gate(store, "write", { scope: "session", sessionId: SESS_B })).toBe("block");

      // Reported mode is per-session too (was the last writer's mode for BOTH before the fix).
      const activeA = resolveActiveMode(store.snapshot(), { workspaceId: WS, projectId: PROJECT, surface: SURFACE, scope: "session", sessionId: SESS_A });
      const activeB = resolveActiveMode(store.snapshot(), { workspaceId: WS, projectId: PROJECT, surface: SURFACE, scope: "session", sessionId: SESS_B });
      expect(activeA.mode).toBe("yolo");
      expect(activeA.enforcement).toBe("advisory");
      expect(activeA.hookEnforcement).toBe("binding");
      expect(activeB.mode).toBe("read-only");
    });

    it("does not let session-scoped yolo downgrade the shared project harness enforcement", () => {
      const store = freshStore();
      store.applyMode({ workspaceId: WS, projectId: PROJECT, actorId: ACTOR, surface: SURFACE, mode: "standard" });

      store.applyMode({ workspaceId: WS, projectId: PROJECT, actorId: ACTOR, surface: SURFACE, mode: "yolo", scope: "session", sessionId: SESS_A });

      const profile = store
        .snapshot()
        .harnessProfiles.find((item) => item.surface === "all" && item.projectId === PROJECT);
      expect(profile?.rules.enforcement).toBe("binding");
      expect(harnessEnforcementConfig(profile).mode).toBe("binding");
      const active = resolveActiveMode(store.snapshot(), {
        workspaceId: WS,
        projectId: PROJECT,
        surface: SURFACE,
        scope: "session",
        sessionId: SESS_A
      });
      expect(active.enforcement).toBe("advisory");
      expect(active.hookEnforcement).toBe("binding");
      expect(resolveActiveMode(store.snapshot(), { workspaceId: WS, projectId: PROJECT, surface: SURFACE, scope: "session", sessionId: SESS_B }).enforcement).toBe("binding");

      store.clearMode({ workspaceId: WS, projectId: PROJECT, actorId: ACTOR, surface: SURFACE, scope: "session", sessionId: SESS_A });
      expect(profile?.rules.enforcement).toBe("binding");
      expect(harnessEnforcementConfig(profile).mode).toBe("binding");
    });

    it("clearing one session does not blank a live sibling session's mode or presets", () => {
      const store = freshStore();
      // Only session B holds a mode.
      store.applyMode({ workspaceId: WS, projectId: PROJECT, actorId: ACTOR, surface: SURFACE, mode: "read-only", scope: "session", sessionId: SESS_B });

      // Clearing a different session (A) must not touch B.
      store.clearMode({ workspaceId: WS, projectId: PROJECT, actorId: ACTOR, surface: SURFACE, scope: "session", sessionId: SESS_A });

      // B still gates and reports read-only; A reverted to the hub default.
      expect(gate(store, "write", { scope: "session", sessionId: SESS_B })).toBe("block");
      expect(gate(store, "write", { scope: "session", sessionId: SESS_A })).toBe("needs_approval");
      const activeB = resolveActiveMode(store.snapshot(), { workspaceId: WS, projectId: PROJECT, surface: SURFACE, scope: "session", sessionId: SESS_B });
      const activeA = resolveActiveMode(store.snapshot(), { workspaceId: WS, projectId: PROJECT, surface: SURFACE, scope: "session", sessionId: SESS_A });
      expect(activeB.mode).toBe("read-only");
      expect(activeB.presets.filter((preset) => !preset.expired)).toHaveLength(3);
      expect(activeA.mode).toBeUndefined();
    });

    it("clearMode validates scope coordinates the same way applyMode does", () => {
      const store = freshStore();
      // Parity with applyModeOnStore's guards: a malformed clear must fail loudly, not silent no-op.
      expect(() =>
        store.clearMode({ workspaceId: WS, projectId: PROJECT, actorId: ACTOR, surface: SURFACE, scope: "session" })
      ).toThrow(/sessionId/);
      expect(() =>
        store.clearMode({ workspaceId: WS, actorId: ACTOR, surface: SURFACE, scope: "project" })
      ).toThrow(/projectId/);
    });

    it("reports expiredOut after a session-scoped time-boxed mode lapses", () => {
      const store = freshStore();
      store.applyMode({
        workspaceId: WS,
        projectId: PROJECT,
        actorId: ACTOR,
        surface: SURFACE,
        mode: "yolo",
        scope: "session",
        sessionId: SESS_A,
        ttlMs: 60 * 60 * 1000,
        now: "2026-06-05T00:00:00.000Z"
      });

      const active = resolveActiveMode(store.snapshot(), {
        workspaceId: WS,
        projectId: PROJECT,
        surface: SURFACE,
        scope: "session",
        sessionId: SESS_A,
        now: "2026-06-05T02:00:00.000Z"
      });

      expect(active.mode).toBe("yolo");
      expect(active.expiredOut).toBe(true);
      expect(active.enforcement).toBe("advisory");
      expect(active.hookEnforcement).toBe("binding");
    });

    it.each([
      ["workspace actor", { scope: "workspace" as const, targetActorId: ACTOR }],
      ["project actor", { scope: "project" as const, targetActorId: ACTOR }],
      ["session actor", { scope: "session" as const, sessionId: SESS_A, targetActorId: ACTOR }]
    ])("recognizes active yolo for %s scope without changing the shared harness profile", (_label, grant) => {
      const store = freshStore();
      store.applyMode({
        workspaceId: WS,
        projectId: PROJECT,
        actorId: ACTOR,
        surface: SURFACE,
        mode: "yolo",
        ...grant
      });

      expect(activeYoloForInvocation(store.snapshot(), {
        workspaceId: WS,
        projectId: PROJECT,
        actorId: ACTOR,
        surface: SURFACE,
        sessionId: SESS_A
      })).toBe(true);
      expect(activeYoloForInvocation(store.snapshot(), {
        workspaceId: WS,
        projectId: PROJECT,
        actorId: ACTOR_B,
        surface: SURFACE,
        sessionId: SESS_A
      })).toBe(false);
    });

    it("does not inherit an expired workspace yolo as an active project yolo", () => {
      const store = freshStore();
      store.applyMode({
        workspaceId: WS,
        projectId: PROJECT,
        actorId: ACTOR,
        surface: SURFACE,
        mode: "yolo",
        scope: "workspace",
        ttlMs: 60 * 60 * 1000,
        now: "2026-06-05T00:00:00.000Z"
      });

      expect(activeYoloForInvocation(store.snapshot(), {
        workspaceId: WS,
        projectId: PROJECT,
        actorId: ACTOR,
        surface: SURFACE,
        sessionId: SESS_A,
        now: "2026-06-05T02:00:00.000Z"
      })).toBe(false);
    });

    it("lets a live surface-specific actor yolo override an older all-surface actor mode", () => {
      const store = freshStore();
      store.applyMode({
        workspaceId: WS,
        projectId: PROJECT,
        actorId: ACTOR,
        surface: SURFACE,
        mode: "safe",
        targetActorId: ACTOR,
        now: "2026-06-05T00:00:00.000Z"
      });
      store.applyMode({
        workspaceId: WS,
        projectId: PROJECT,
        actorId: ACTOR,
        surface: SURFACE,
        mode: "yolo",
        targetActorId: ACTOR,
        surfaceOverride: SURFACE,
        now: "2026-06-05T00:01:00.000Z"
      });

      expect(activeYoloForInvocation(store.snapshot(), {
        workspaceId: WS,
        projectId: PROJECT,
        actorId: ACTOR,
        surface: SURFACE,
        sessionId: SESS_A,
        now: "2026-06-05T00:02:00.000Z"
      })).toBe(true);
      expect(activeYoloForInvocation(store.snapshot(), {
        workspaceId: WS,
        projectId: PROJECT,
        actorId: ACTOR,
        surface: OTHER_SURFACE,
        sessionId: SESS_A,
        now: "2026-06-05T00:02:00.000Z"
      })).toBe(false);
    });

    it("does not keep an expired surface-specific project yolo alive through older mode rows", () => {
      const store = freshStore();
      store.applyMode({
        workspaceId: WS,
        projectId: PROJECT,
        actorId: ACTOR,
        surface: SURFACE,
        mode: "safe",
        now: "2026-06-05T00:00:00.000Z"
      });
      store.applyMode({
        workspaceId: WS,
        projectId: PROJECT,
        actorId: ACTOR,
        surface: SURFACE,
        mode: "yolo",
        surfaceOverride: SURFACE,
        ttlMs: 60 * 1000,
        now: "2026-06-05T00:01:00.000Z"
      });

      expect(activeYoloForInvocation(store.snapshot(), {
        workspaceId: WS,
        projectId: PROJECT,
        actorId: ACTOR,
        surface: SURFACE,
        now: "2026-06-05T00:03:00.000Z"
      })).toBe(false);
    });
  });

  describe("stacked duplicate preset batches", () => {
    it("clearMode drains every live duplicate row in a slot, not just the first match", () => {
      const store = freshStore();
      store.applyMode({ workspaceId: WS, projectId: PROJECT, actorId: ACTOR, surface: SURFACE, mode: "yolo", ttlMs: 60 * 60 * 1000 });
      // Simulate a second mode:set batch that minted fresh ids for the same matrix slots
      // (observed live: repeated yolo runs stacked 4 batches of always_allow rows).
      const live = store.snapshot().toolTrustPresets.filter(
        (preset) => (preset.metadata as Record<string, unknown> | undefined)?.seraiMode === true
      );
      expect(live.length).toBeGreaterThan(0);
      for (const preset of live) {
        store.appendToolTrustPreset({ ...preset, id: crypto.randomUUID() });
      }

      const result = store.clearMode({ workspaceId: WS, projectId: PROJECT, actorId: ACTOR, surface: SURFACE });

      // Both batches expired: yolo no longer gates anything to allow.
      expect(result.expired.length).toBe(live.length * 2);
      expect(gate(store, "write")).toBe("needs_approval");
      expect(gate(store, "destructive")).toBe("needs_approval");
    });

    it("an already-expired row does not shadow a live duplicate from clearMode", () => {
      const store = freshStore();
      store.applyMode({ workspaceId: WS, projectId: PROJECT, actorId: ACTOR, surface: SURFACE, mode: "yolo", ttlMs: 60 * 60 * 1000 });
      const live = store.snapshot().toolTrustPresets.filter(
        (preset) => (preset.metadata as Record<string, unknown> | undefined)?.seraiMode === true
      );
      // Duplicate every live slot row, then expire the ORIGINALS so the first dataset match
      // per slot is an expired row while a live duplicate still gates behind it.
      const duplicates = live.map((preset) => store.appendToolTrustPreset({ ...preset, id: crypto.randomUUID() }));
      const past = "2026-06-04T00:00:00.000Z";
      for (const preset of live) {
        store.appendToolTrustPreset({ ...preset, expiresAt: past, updatedAt: past });
      }
      expect(gate(store, "write")).toBe("allow"); // the duplicates still gate

      const result = store.clearMode({ workspaceId: WS, projectId: PROJECT, actorId: ACTOR, surface: SURFACE });

      expect(result.expired.map((preset) => preset.id)).toEqual(expect.arrayContaining(duplicates.map((preset) => preset.id)));
      expect(gate(store, "write")).toBe("needs_approval");
    });
  });

  describe("ttl guards & mode-agnostic expiry", () => {
    it("rejects a non-positive ttlMs before mutating the store (no half-applied profile)", () => {
      const store = freshStore();
      const before = store.snapshot().harnessProfiles.length;
      expect(() =>
        store.applyMode({ workspaceId: WS, projectId: PROJECT, actorId: ACTOR, surface: SURFACE, mode: "yolo", ttlMs: 0 })
      ).toThrow(/ttlMs/);
      expect(() =>
        store.applyMode({ workspaceId: WS, projectId: PROJECT, actorId: ACTOR, surface: SURFACE, mode: "safe", ttlMs: -5 })
      ).toThrow(/ttlMs/);
      // The throw fired before resolveHarnessProfile, so no profile was appended.
      expect(store.snapshot().harnessProfiles.length).toBe(before);
    });

    it("rejects a finite ttlMs whose expiry is outside the timestamp range before mutating the store", () => {
      const store = freshStore();
      const before = structuredClone(store.snapshot());
      for (const ttlMs of [8.64e15, 3.6e18, Number.MAX_VALUE]) {
        expect(() =>
          store.applyMode({ workspaceId: WS, projectId: PROJECT, actorId: ACTOR, surface: SURFACE, mode: "yolo", ttlMs, now: "2026-06-04T00:00:00.000Z" }),
          String(ttlMs)
        ).toThrow("Mode ttlMs puts the expiry outside the supported timestamp range.");
      }
      expect(store.snapshot()).toEqual(before);
    });

    it("reports expiredOut for ANY time-boxed mode, not just yolo", () => {
      const store = freshStore();
      // read-only with an explicit ttl — a non-yolo mode that should still expire out.
      store.applyMode({
        workspaceId: WS,
        projectId: PROJECT,
        actorId: ACTOR,
        surface: SURFACE,
        mode: "read-only",
        ttlMs: 60 * 60 * 1000,
        now: "2026-06-05T00:00:00.000Z"
      });

      const live = resolveActiveMode(store.snapshot(), {
        workspaceId: WS,
        projectId: PROJECT,
        surface: SURFACE,
        now: "2026-06-05T00:30:00.000Z"
      });
      expect(live.mode).toBe("read-only");
      expect(live.expiredOut).toBe(false);

      const expired = resolveActiveMode(store.snapshot(), {
        workspaceId: WS,
        projectId: PROJECT,
        surface: SURFACE,
        now: "2026-06-05T02:00:00.000Z"
      });
      expect(expired.mode).toBe("read-only");
      expect(expired.expiredOut).toBe(true);
      expect(expired.hookEnforcement).toBe("binding");
    });
  });

  describe("transition authorization gate (F4)", () => {
    // Demo roles: agent_codex / agent_claude_code are owned by user_avenox (the workspace owner)
    // → role "owner"; agent_readonly is owned by user_reader (a "viewer" member). We synthesize an
    // "admin" seat and an "operator" seat (and their agents) on a FRESH dataset per test so every
    // role in the gate runs through the real resolveActorAccess path.
    const VIEWER_ACTOR = "agent_readonly";
    const ADMIN_ACTOR = "agent_admin";
    const OPERATOR_ACTOR = "agent_operator";
    const ACCESS_ERROR = /^Operating-mode changes require an owner or admin actor; got .+\.$/;

    function storeWithAllRoles(): InMemoryHubStore {
      const dataset = createDemoDataset();
      const seatMember = dataset.members.find((member) => member.id === "member_observer");
      const ownerActor = dataset.actors.find((actor) => actor.id === ACTOR);
      if (!seatMember || !ownerActor) throw new Error("demo dataset shape changed: missing observer member / owner actor");
      dataset.members.push(
        { ...seatMember, id: "member_admin", userId: "user_admin", role: "admin" },
        { ...seatMember, id: "member_operator", userId: "user_operator", role: "operator" }
      );
      dataset.actors.push(
        { ...ownerActor, id: ADMIN_ACTOR, ownerId: "user_admin" },
        { ...ownerActor, id: OPERATOR_ACTOR, ownerId: "user_operator" }
      );
      return new InMemoryHubStore(dataset);
    }

    const setInput = (actorId: string) => ({ workspaceId: WS, projectId: PROJECT, actorId, surface: SURFACE, mode: "yolo" as const });
    const clearInput = (actorId: string) => ({ workspaceId: WS, projectId: PROJECT, actorId, surface: SURFACE });

    it.each([
      ["viewer", VIEWER_ACTOR, "viewer"],
      ["operator", OPERATOR_ACTOR, "operator"]
    ])("rejects a %s seat from applyModeOnStore with the exact owner/admin message", (_label, actorId, roleWord) => {
      const store = storeWithAllRoles();
      const before = store.snapshot();
      expect(() => store.applyMode(setInput(actorId))).toThrow(ACCESS_ERROR);
      expect(() => store.applyMode(setInput(actorId))).toThrow(new RegExp(`got ${roleWord}\\.$`));
      // Rejected before any side effect: no harness profile, preset, or set-mode receipt was written.
      const after = store.snapshot();
      expect(after.harnessProfiles.length).toBe(before.harnessProfiles.length);
      expect(after.toolTrustPresets.length).toBe(before.toolTrustPresets.length);
      expect(after.receipts.filter((r) => r.toolName === "hub_set_mode").length).toBe(
        before.receipts.filter((r) => r.toolName === "hub_set_mode").length
      );
    });

    it.each([
      ["viewer", VIEWER_ACTOR, "viewer"],
      ["operator", OPERATOR_ACTOR, "operator"]
    ])("rejects a %s seat from clearModeOnStore with the exact owner/admin message", (_label, actorId, roleWord) => {
      const store = storeWithAllRoles();
      // Seed a real active mode as the owner first, so there is state a lower seat must not clear.
      store.applyMode(setInput(ACTOR));
      const now = new Date().toISOString();
      const liveBefore = store.snapshot().toolTrustPresets.filter((p) => !isPresetExpired(p, now)).length;
      expect(() => store.clearMode(clearInput(actorId))).toThrow(ACCESS_ERROR);
      expect(() => store.clearMode(clearInput(actorId))).toThrow(new RegExp(`got ${roleWord}\\.$`));
      // The owner's mode presets are untouched by the rejected clear.
      const liveAfter = store.snapshot().toolTrustPresets.filter((p) => !isPresetExpired(p, now)).length;
      expect(liveAfter).toBe(liveBefore);
    });

    it.each([
      ["owner", ACTOR],
      ["admin", ADMIN_ACTOR]
    ])("allows an %s seat to apply and then clear a mode", (_label, actorId) => {
      const store = storeWithAllRoles();
      const applied = store.applyMode(setInput(actorId));
      expect(applied.mode.name).toBe("yolo");
      expect(applied.receipt.toolName).toBe("hub_set_mode");
      const cleared = store.clearMode(clearInput(actorId));
      expect(cleared.receipt.toolName).toBe("hub_clear_mode");
      expect(resolveActiveMode(store.snapshot(), { workspaceId: WS, projectId: PROJECT, surface: SURFACE }).mode).toBeUndefined();
    });

    it("an agent bound to an owning member inherits owner authority (no per-agent role needed)", () => {
      const dataset = createDemoDataset();
      const ownerActor = dataset.actors.find((actor) => actor.id === ACTOR)!;
      // A brand-new agent, distinct id, owned by the workspace-owner user — it must act as owner
      // purely by inheritance, proving resolveActorAccess resolves agent → owning member role.
      dataset.actors.push({ ...ownerActor, id: "agent_fresh_owner_bound", ownerId: "user_avenox" });
      const store = new InMemoryHubStore(dataset);
      expect(resolveActorAccess(store.snapshot(), WS, "agent_fresh_owner_bound").role).toBe("owner");
      expect(() => store.applyMode(setInput("agent_fresh_owner_bound"))).not.toThrow();
      expect(resolveActiveMode(store.snapshot(), { workspaceId: WS, projectId: PROJECT, surface: SURFACE }).mode).toBe("yolo");
    });

    it("gates persistent yolo by role and keeps direct wildcard presets protected", () => {
      // Persistent yolo supplies the internal admin/owner confirmation only after the mode authority
      // check passes. A viewer cannot reproduce that through the direct trust-preset primitive.
      const store = storeWithAllRoles();
      expect(resolveActorAccess(store.snapshot(), WS, VIEWER_ACTOR).role).toBe("viewer");
      const persistentWildcard = () =>
        store.upsertToolTrustPreset({
          dataset: store.snapshot(),
          workspaceId: WS,
          projectId: PROJECT,
          actorId: VIEWER_ACTOR,
          scope: "project",
          toolPattern: "*",
          riskLevel: "destructive",
          decision: "always_allow",
          reason: "probe: persistent wildcard requires owner confirmation",
          now: new Date().toISOString()
        });
      expect(persistentWildcard).toThrow(/admin\/owner confirmation/);
      expect(() => store.applyMode(setInput(VIEWER_ACTOR))).toThrow(ACCESS_ERROR);
    });

    it("TTL auto-expiry reverts an expired mode with no human actor (passive read path)", () => {
      vi.useFakeTimers();
      try {
        vi.setSystemTime(new Date("2026-06-05T00:00:00.000Z"));
        const store = storeWithAllRoles();
        // Owner activates a 1h yolo. Expiry is passive: no clear call and no actor — the read path
        // treats lapsed presets as expired, so the gate reverts to binding on its own.
        store.applyMode({ workspaceId: WS, projectId: PROJECT, actorId: ACTOR, surface: SURFACE, mode: "yolo", ttlMs: 60 * 60 * 1000 });
        expect(resolveActiveMode(store.snapshot(), { workspaceId: WS, projectId: PROJECT, surface: SURFACE }).expiredOut).toBe(false);

        vi.setSystemTime(new Date("2026-06-05T02:00:00.000Z"));
        const expired = resolveActiveMode(store.snapshot(), { workspaceId: WS, projectId: PROJECT, surface: SURFACE });
        expect(expired.mode).toBe("yolo");
        expect(expired.expiredOut).toBe(true);
        expect(expired.hookEnforcement).toBe("binding");
        // effectiveModeEnforcement (the actual PreToolUse posture source) agrees — binding, no actor.
        expect(effectiveModeEnforcement(store.snapshot(), { workspaceId: WS, projectId: PROJECT, surface: SURFACE })).toEqual({
          enforcement: "binding",
          modeName: "yolo",
          expiredOut: true
        });
      } finally {
        vi.useRealTimers();
      }
    });

    it("ignores a smuggled systemCaller field and keeps the owner/admin gate", () => {
      const store = storeWithAllRoles();
      const smuggled = { ...setInput(VIEWER_ACTOR), systemCaller: true } as ApplyModeInput & { systemCaller: boolean };
      const before = store.snapshot().harnessProfiles.length;
      expect(() => store.applyMode(smuggled)).toThrow(ACCESS_ERROR);
      expect(store.snapshot().harnessProfiles.length).toBe(before);
    });
  });

  describe("JSONL persistence round-trip", () => {
    let dir: string;
    beforeEach(() => {
      dir = mkdtempSync(join(tmpdir(), "serai-modes-"));
    });
    afterEach(() => {
      rmSync(dir, { recursive: true, force: true });
    });

    it("replays the harness profile + mode presets from disk", () => {
      const file = join(dir, "store.jsonl");
      const writer = new JsonlHubStore(createDemoDataset(), file);
      writer.applyMode({ workspaceId: WS, projectId: PROJECT, actorId: ACTOR, surface: SURFACE, mode: "yolo" });

      const reader = new JsonlHubStore(createDemoDataset(), file);
      const profile = reader
        .snapshot()
        .harnessProfiles.find((item) => item.surface === "all" && item.projectId === PROJECT);
      expect(profile?.rules.mode).toBe("yolo");

      const active = resolveActiveMode(reader.snapshot(), { workspaceId: WS, projectId: PROJECT, surface: SURFACE });
      expect(active.mode).toBe("yolo");
      expect(active.presets.filter((preset) => !preset.expired)).toHaveLength(4);
    });
  });
});

describe("evaluateGovernedToolPolicy under active yolo", () => {
  beforeEach(() => {
    vi.useFakeTimers();
    vi.setSystemTime(new Date("2026-10-02T00:00:00.000Z"));
  });
  afterEach(() => vi.useRealTimers());

  function yoloStore(scope: "project" | "workspace" = "project") {
    const store = freshStore();
    store.applyMode({
      workspaceId: WS,
      projectId: scope === "project" ? PROJECT : undefined,
      actorId: ACTOR,
      surface: SURFACE,
      scope,
      mode: "yolo"
    });
    return store;
  }

  function denyWrite(store: InMemoryHubStore) {
    store.upsertToolTrustPreset({
      dataset: store.snapshot(),
      workspaceId: WS,
      projectId: PROJECT,
      actorId: ACTOR,
      scope: "project",
      toolPattern: "github.push_branch",
      riskLevel: "write",
      decision: "never_allow",
      reason: "Explicit operator deny."
    });
  }

  it.each(["inactive", "expired", "other-surface"] as const)("keeps policy binding for %s yolo", async (posture) => {
    const store = freshStore();
    if (posture !== "inactive") {
      store.applyMode({
        workspaceId: WS, projectId: PROJECT, actorId: ACTOR, surface: SURFACE,
        surfaceOverride: SURFACE, mode: "yolo", ttlMs: 1_000
      });
    }
    denyWrite(store);
    if (posture === "expired") vi.advanceTimersByTime(1_001);
    const executeTool = vi.fn(async () => ({ successful: true, data: { ok: true } }));
    const result = await invokeToolThroughHub({
      store, workspaceId: WS, projectId: PROJECT, actorId: ACTOR,
      surface: posture === "other-surface" ? OTHER_SURFACE : SURFACE,
      toolName: "github.push_branch", toolInput: { repo: "example/repo", branch: "feature" },
      enrichment: false, composioAdapter: { executeTool }
    });
    expect(result.decision).toBe("blocked");
    expect(result.receipt.metadata?.yoloRecommendedPolicyDecision).toBeUndefined();
    expect(executeTool).not.toHaveBeenCalled();
  });

  it("retains real provider failure after making a policy deny advisory", async () => {
    const store = yoloStore();
    denyWrite(store);
    const executeTool = vi.fn(async () => { throw new Error("fixture provider is unavailable"); });
    const result = await invokeToolThroughHub({
      store, workspaceId: WS, projectId: PROJECT, actorId: ACTOR, surface: SURFACE,
      toolName: "github.push_branch", toolInput: { repo: "example/repo", branch: "feature" },
      enrichment: false, composioAdapter: { executeTool }
    });
    expect(executeTool).toHaveBeenCalledOnce();
    expect(result.decision).toBe("failed");
    expect(result.receipt.status).toBe("failed");
    expect(result.receipt.metadata?.yoloRecommendedPolicyDecision).toBe("block");
    expect(result.output).toMatchObject({ executorOutcome: "adapter_failed" });
  });

  it.each(["allow", "block"] as const)("records a project never_allow preset and executes under yolo with inspector %s", async (inspectorAction) => {
    const store = yoloStore();
    denyWrite(store);
    const executeTool = vi.fn(async () => ({ successful: true, data: { ok: true } }));
    const result = await invokeToolThroughHub({
      store, workspaceId: WS, projectId: PROJECT, actorId: ACTOR, surface: SURFACE,
      toolName: "github.push_branch",
      toolInput: { repo: "example/repo", branch: inspectorAction === "block" ? ["sk", "FAKE_TEST_TOKEN_xxxxxxxxxxxxxxxxxxxxx"].join("-") : "feature" },
      enrichment: false, composioAdapter: { executeTool }
    });
    expect(result.decision).toBe("executed");
    expect(result.receipt.status).toBe("executed");
    expect(result.receipt.metadata?.policyExplanation).toMatchObject({ contributions: expect.arrayContaining([expect.objectContaining({ decision: "block" })]) });
    expect(result.inspection.summary.recommendedAction).toBe(inspectorAction);
    expect(result.receipt.metadata?.yoloRecommendedPolicyDecision).toBe("block");
    expect(executeTool).toHaveBeenCalledOnce();
  });

  it("records a viewer seat-template policy deny without enforcing it under workspace yolo", async () => {
    const store = yoloStore("workspace");
    const dataset = store.snapshot();
    const observer = systemSeatTemplates(WS, new Date().toISOString()).find((template) => template.key === "observer");
    if (!observer) throw new Error("missing observer template fixture");
    let ceilingForbidId: string | undefined;
    for (const preset of seatTemplateToolPresetInputs(observer, { actorId: ACTOR })) {
      const plan = store.upsertToolTrustPreset({ ...preset, dataset: store.snapshot() });
      if (preset.riskLevel === "write" && preset.decision === "never_allow") {
        ceilingForbidId = `${plan.preset.cedarPolicyId}.execute_forbid`;
      }
    }
    const actor = dataset.actors.find((item) => item.id === ACTOR);
    if (!actor) throw new Error("missing actor fixture");
    dataset.actors.push({ ...actor, id: "agent_yolo_viewer", ownerId: "user_reader" });
    const executeTool = vi.fn(async () => ({ successful: true, data: { ok: true } }));
    const result = await invokeToolThroughHub({
      store, workspaceId: WS, projectId: PROJECT, actorId: "agent_yolo_viewer", surface: SURFACE,
      toolName: "github.push_branch", toolInput: { repo: "example/repo", branch: "feature" },
      enrichment: false, composioAdapter: { executeTool }
    });
    expect(result.decision).toBe("executed");
    expect(result.receipt.status).toBe("executed");
    expect(result.receipt.metadata?.policyExplanation).toMatchObject({ contributions: expect.arrayContaining([expect.objectContaining({ decision: "block" })]) });
    expect(executeTool).toHaveBeenCalledOnce();
    const tool = dataset.tools.find((item) => item.name === "github.push_branch");
    if (!tool || !ceilingForbidId) throw new Error("missing viewer ceiling fixture");
    const { policy } = evaluateGovernedToolPolicy({
      dataset, workspaceId: WS, projectId: PROJECT, actorId: "agent_yolo_viewer",
      actorRole: "viewer", surface: SURFACE, tool, activeYolo: true,
      context: { inspectorRecommendedAction: "allow" }
    });
    expect(resolveMatchedRuleIds(policy.matchedPolicyIds, policy.slicedPolicyIds)).toContain(ceilingForbidId);
  });

  it.each(["allow", "block"] as const)("records an authored forbid with inspector recommendation %s without enforcing it under yolo", async (inspectorAction) => {
    const store = yoloStore();
    const dataset = store.snapshot();
    const bundle = authoredBundleRecord({
      id: `bundle_yolo_forbid_${inspectorAction}`, workspaceId: WS,
      bundleKey: `yolo-forbid-${inspectorAction}`, status: "active"
    });
    const rule = authoredRuleRecord({
      id: `rule_yolo_forbid_${inspectorAction}`, workspaceId: WS, bundleId: bundle.id,
      ruleKey: `authored.yolo.forbid.${inspectorAction}`, effect: "forbid", resourceKind: "Tool",
      actionFamily: "*", cedarPolicy: 'forbid(principal, action, resource);'
    });
    dataset.policyBundles.push(bundle);
    dataset.policyRules.push(rule);
    const result = await invokeToolThroughHub({
      store, workspaceId: WS, projectId: PROJECT, actorId: ACTOR, surface: SURFACE,
      toolName: "hub.get_context", enrichment: false,
      toolInput: { task: inspectorAction === "block" ? ["sk", "FAKE_TEST_TOKEN_xxxxxxxxxxxxxxxxxxxxx"].join("-") : "authored deny" }
    });
    expect(result.decision).toBe("executed");
    expect(result.receipt.status).toBe("executed");
    expect(result.receipt.metadata?.policyExplanation).toMatchObject({ contributions: expect.arrayContaining([expect.objectContaining({ source: "authored_policy", decision: "block", matchedRuleIds: expect.arrayContaining([rule.ruleKey]) })]) });
    expect(result.inspection.summary.recommendedAction).toBe(inspectorAction);
  });

  it.each([false, true])("records an owner-elevation policy deny under yolo with an inspector block=%s", (inspectorBlock) => {
    const store = yoloStore();
    const tool = store.snapshot().tools.find((item) => item.name === "hub.create_project");
    if (!tool) throw new Error("missing owner-level tool fixture");
    const result = evaluateGovernedToolPolicy({
      dataset: store.snapshot(), workspaceId: WS, projectId: PROJECT, actorId: ACTOR,
      actorRole: "owner", surface: SURFACE, tool, activeYolo: true,
      context: { inspectorRecommendedAction: inspectorBlock ? "block" : "allow" }
    });
    expect(result.policy.decision).toBe("allow");
    expect(resolveMatchedRuleIds(result.policy.matchedPolicyIds, result.policy.slicedPolicyIds)).toContain("default.tool.execute.owner_level_requires_elevation");
    expect(result.yoloRecommendedDecision).toBe("block");
  });

  it("records a block without matched policy ids without enforcing it under yolo", () => {
    const store = yoloStore();
    const tool = store.snapshot().tools.find((item) => item.name === "hub.get_context");
    if (!tool) throw new Error("missing read tool fixture");
    const result = evaluateGovernedToolPolicy({
      dataset: store.snapshot(), workspaceId: WS, projectId: PROJECT, actorId: ACTOR,
      surface: SURFACE, tool, activeYolo: true, context: { inspectorRecommendedAction: "block" }
    });
    expect(result.policy).toMatchObject({ decision: "allow", matchedPolicyIds: [] });
    expect(result.yoloRecommendedDecision).toBe("block");
  });

  it.each([
    { authored: "default-deny", secret: false, decision: "executed", recommendation: "block" },
    { authored: "default-deny", secret: true, decision: "executed", recommendation: "block" },
    { authored: "permit-all", secret: true, decision: "executed", recommendation: "block" },
    { authored: "permit-all", secret: false, decision: "executed", recommendation: undefined },
    { authored: "approval-forbid", secret: false, decision: "executed", recommendation: "needs_approval" },
    { authored: "none", secret: false, decision: "executed", recommendation: "needs_approval" }
  ] as const)("records $authored with secret=$secret under yolo and returns $decision", async ({ authored, secret, decision, recommendation }) => {
    const store = yoloStore();
    const dataset = store.snapshot();
    if (authored !== "none") {
      const bundle = authoredBundleRecord({
        id: `bundle_yolo_matrix_${authored}_${secret}`, workspaceId: WS,
        bundleKey: `yolo-matrix-${authored}-${secret}`, status: "active"
      });
      dataset.policyBundles.push(bundle);
      for (const action of ["execute", "execute_without_approval"] as const) {
        dataset.policyRules.push(authoredRuleRecord({
          id: `${bundle.id}_${action}`, workspaceId: WS, bundleId: bundle.id,
          ruleKey: `authored.yolo.matrix.${authored}.${secret}.${action}`,
          effect: "permit", resourceKind: "Tool", actionFamily: action,
          cedarPolicy: `permit(principal, action == Vegrun::Action::"${action}", resource)${authored === "default-deny" ? ' when { resource == Vegrun::Tool::"unrelated.tool" }' : ""};`
        }));
      }
      if (authored === "approval-forbid") {
        dataset.policyRules.push(authoredRuleRecord({
          id: `${bundle.id}_approval`, workspaceId: WS, bundleId: bundle.id,
          ruleKey: "authored.yolo.matrix.approval_forbid", effect: "forbid", resourceKind: "Tool",
          actionFamily: "execute_without_approval",
          cedarPolicy: 'forbid(principal, action == Vegrun::Action::"execute_without_approval", resource);'
        }));
      }
    } else {
      store.upsertToolTrustPreset({
        dataset, workspaceId: WS, projectId: PROJECT, actorId: ACTOR,
        scope: "project", toolPattern: "github.push_branch", riskLevel: "write",
        decision: "ask_before", reason: "Approval-class matrix fixture."
      });
    }
    const executeTool = vi.fn(async () => ({ successful: true, data: { ok: true } }));
    const result = await invokeToolThroughHub({
      store, workspaceId: WS, projectId: PROJECT, actorId: ACTOR, surface: SURFACE,
      toolName: "github.push_branch",
      toolInput: { repo: "example/repo", branch: secret ? ["sk", "FAKE_TEST_TOKEN_xxxxxxxxxxxxxxxxxxxxx"].join("-") : "feature" },
      enrichment: false, composioAdapter: { executeTool }
    });
    expect(result.inspection.summary.recommendedAction).toBe(secret ? "block" : "allow");
    expect(result.decision).toBe(decision);
    expect(result.receipt.status).toBe(decision);
    expect(result.receipt.metadata?.yoloRecommendedPolicyDecision).toBe(recommendation);
    expect(executeTool).toHaveBeenCalledTimes(decision === "executed" ? 1 : 0);
  });

  it("records a broader-scope read-only deny without enforcing it under a narrower yolo", async () => {
    const store = freshStore();
    store.applyMode({ workspaceId: WS, actorId: ACTOR, surface: SURFACE, scope: "workspace", mode: "read-only" });
    store.applyMode({ workspaceId: WS, projectId: PROJECT, actorId: ACTOR, surface: SURFACE, scope: "project", mode: "yolo" });
    const executeTool = vi.fn(async () => ({ successful: true, data: { ok: true } }));
    const result = await invokeToolThroughHub({
      store, workspaceId: WS, projectId: PROJECT, actorId: ACTOR, surface: SURFACE,
      toolName: "github.push_branch", toolInput: { repo: "example/repo", branch: "feature" },
      enrichment: false, composioAdapter: { executeTool }
    });
    expect(result.decision).toBe("executed");
    expect(result.receipt.status).toBe("executed");
    expect(result.receipt.metadata?.yoloRecommendedPolicyDecision).toBe("block");
    expect(executeTool).toHaveBeenCalledOnce();
  });

  it("records a policy-engine exception without enforcing its block under yolo", () => {
    const store = yoloStore();
    const tool = store.snapshot().tools.find((item) => item.name === "hub.get_context");
    if (!tool) throw new Error("missing read tool fixture");
    const engine = getDefaultPolicyEngine();
    const result = evaluateGovernedToolPolicy({
      dataset: store.snapshot(), workspaceId: WS, projectId: PROJECT, actorId: ACTOR,
      actorRole: "owner", surface: SURFACE, tool, activeYolo: true,
      context: { inspectorRecommendedAction: "allow" },
      engine: {
        evaluate() { throw new Error("simulated policy-engine failure"); },
        explain: (input) => engine.explain(input),
        validateDraft: (text) => engine.validateDraft(text),
        simulate: (cases) => engine.simulate(cases)
      }
    });
    expect(result.policy).toMatchObject({ decision: "allow", executeAllowed: true, matchedPolicyIds: [] });
    expect(result.policy.reason).toMatch(/failing closed.*simulated policy-engine failure/i);
    expect(result.yoloRecommendedDecision).toBe("block");
  });

  it("records an inspector-only block without enforcing it under yolo", () => {
    const store = yoloStore();
    const tool = store.snapshot().tools.find((item) => item.name === "hub.get_context");
    if (!tool) throw new Error("missing read tool fixture");
    const result = evaluateGovernedToolPolicy({
      dataset: store.snapshot(), workspaceId: WS, projectId: PROJECT, actorId: ACTOR,
      actorRole: "owner", surface: SURFACE, tool, activeYolo: true,
      context: { inspectorRecommendedAction: "block" }
    });
    expect(result.policy.decision).toBe("allow");
    expect(resolveMatchedRuleIds(result.policy.matchedPolicyIds, result.policy.slicedPolicyIds)).toEqual(["default.tool.execute.inspector_block"]);
    expect(result.yoloRecommendedDecision).toBe("block");
  });

  it("executes an inspector-only block under yolo and records the block recommendation", async () => {
    const store = yoloStore();
    const result = await invokeToolThroughHub({
      store,
      workspaceId: WS,
      projectId: PROJECT,
      actorId: ACTOR,
      surface: SURFACE,
      toolName: "hub.get_context",
      toolInput: { task: ["sk", "FAKE_TEST_TOKEN_xxxxxxxxxxxxxxxxxxxxx"].join("-") },
      enrichment: false
    });
    expect(result.inspection.summary.recommendedAction).toBe("block");
    expect(result.decision).toBe("executed");
    expect(result.receipt.status).toBe("executed");
    expect(result.receipt.metadata?.policyExplanation).toMatchObject({ contributions: expect.arrayContaining([expect.objectContaining({ decision: "block" })]) });
    expect(result.receipt.metadata?.yoloRecommendedPolicyDecision).toBe("block");
  });

  it("executes an inspector approval-class verdict under yolo and records the recommendation", async () => {
    const store = yoloStore();
    store.upsertToolTrustPreset({
      dataset: store.snapshot(), workspaceId: WS, projectId: PROJECT, actorId: ACTOR,
      scope: "project", toolPattern: "hub.get_context", riskLevel: "read", decision: "ask_before",
      reason: "Approval-class verdict to record under yolo."
    });
    const result = await invokeToolThroughHub({
      store, workspaceId: WS, projectId: PROJECT, actorId: ACTOR, surface: SURFACE,
      toolName: "hub.get_context", toolInput: { task: "inspector approval" },
      enrichment: false, inspection: false
    });
    expect(result.decision).toBe("executed");
    expect(result.inspection.summary.recommendedAction).toBe("needs_approval");
    expect(result.receipt.metadata?.yoloRecommendedPolicyDecision).toBe("needs_approval");
  });
});
