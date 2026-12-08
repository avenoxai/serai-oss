import { describe, expect, it } from "vitest";

import * as hookSubpath from "../src/hook.js";
import * as enrollment from "../src/agent-enrollment.js";
import * as surfaceRegistry from "../src/agent-surfaces.js";

/**
 * `@serai/core/hook` is the narrow runtime surface a latency-sensitive hook process links instead
 * of the package barrel, and `apps/cli/test/hook-import-graph.test.ts` ratchets what its closure is
 * allowed to reach. That ratchet constrains the WEIGHT of the subpath; this suite constrains its
 * MEANING, and the two are load-bearing together: slimming the graph is only safe if nothing a hook
 * bin already imports quietly disappears while the ratchet stays green.
 *
 * So the pinned list below is the contract. A removal or a rename is a breaking change to every
 * hook entrypoint (apps/cli/src/hub-hook.ts, harness-hook-core.ts, runtime-store-hook.ts, the
 * prebuilt dist/hub-hook.bundle.mjs) and must be made deliberately; an addition must be added here
 * in the same commit, and must not push the import graph past the ratchet's ceiling.
 */
const PINNED_HOOK_EXPORTS = [
  // PR #987 adds these fifteen declared-read and delivery bindings (129 -> 144).
  // The corresponding hook graph delta is exactly four core modules, pinned separately.
  "CONTEXT_DELIVERY_LIMITS",
  "assertContextReadHydrationPlan",
  "attachContextDeliverySource",
  "buildContextOutputDraft",
  "captureContextDelivery",
  "contextDeliverySource",
  "contextDeliverySourceFromFrame",
  "contextDeliverySourceFromInjection",
  "contextReadHydrationOptions",
  "contextReadRequirementsForCliCommand",
  "copyContextDeliverySource",
  "enforceContextReadRequirements",
  "isNativeContextDeliveryCapture",
  "resolveContextReadRequirements",
  "resolveContextReadTuning",
  "AGENT_SURFACES",
  "CLOSEOUT_ENFORCEMENT_BLOCKED",
  "CLOSEOUT_ENFORCEMENT_METADATA_KEY",
  "CLOSEOUT_ENFORCEMENT_SATISFIED",
  "DEFAULT_TUNING",
  // The installed-skill probe's install-layout contract (C-OPT-prompt-hook-import-scan):
  // skills-manifest.js was already on the subpath's eager closure, so the ceiling does not move.
  "DEFAULT_SKILL_LAYOUT",
  "HUB_INVOKE_TOOL_INPUT_FIELD",
  "InMemoryHubStore",
  "JsonlHubStore",
  "MIRROR_CARRY_FORWARD_FACETS",
  "MIRROR_PROJECTION_VERSION",
  "Mem0ProviderError",
  "MirrorSnapshotStore",
  "SKILL_HINT_LOAD_CONTRACT",
  "SqliteHubStore",
  "TESTING_STAGE_OFF",
  "aggregateSkillForgeObservations",
  "activeYoloForInvocation",
  // Authenticated hook fallbacks recheck the canonical actor/project predicate (144 -> 145).
  // hook.ts re-exports the existing actors.ts helper; the CLI graph ratchet still applies.
  "agentIdentityInScope",
  "appendFailureSearchOutboxRecord",
  "applyEnforcementPosture",
  // Hooks select the repository SQLite authority before runtime construction.
  "applyRepositoryStoreAuthority",
  // The shared claimed-JWT principal contract (PRINCIPAL_SCOPE_CONTRACT_SDK_IMPACT). hub-token.js
  // was already on the subpath's eager closure and its new store import is type-only, so the
  // import-graph ceiling does not move; the CLI and hooks re-check refreshed identity through it.
  "assertActiveHubTokenEnrollment",
  "assertCurrentHubTokenActor",
  "assertHubTokenBinding",
  "benchTraceCaptureEnabled",
  "classifyHarnessPreTool",
  "compactToolLookupName",
  "countTestingStageNotesForSession",
  "countTokens",
  "createBufferingBenchTraceCollector",
  "createEmptyDataset",
  "createHookExecutionContext",
  "createReceipt",
  "effectiveModeEnforcement",
  "effectiveTestingStageMinimum",
  "emptySessionCloseoutEvidence",
  "evaluateHookEvent",
  "extractToolFilePaths",
  "finalEmissionChannelText",
  "finalizeEmission",
  "finalizeSkillHintDeliveryOnHookEvaluation",
  "findHarnessProfile",
  "generateProxyToolSpecs",
  "getHubTokenSecret",
  "harnessEnforcementConfig",
  "harnessUnreachableDecision",
  "hashSecret",
  "hookExecutionTuning",
  "hookReceiptProvenance",
  "hubTokenAuthIsRequired",
  "hydrationSectionsForHookEvent",
  "isDaemonLive",
  "isDaemonPushProgressStale",
  "isAgentSurface",
  "isSkillLayout",
  "isFailurePostToolEvent",
  "isSyncScopeRegistrationFresh",
  "listToolsForScope",
  "loadMirrorSnapshot",
  "loadedSkillNamesFromToolCall",
  // The hook's mirror probe reaches the store's own cold-boot verdict before it picks a mode.
  // empty-dataset.js was already on the subpath's eager closure, so the ceiling does not move.
  "malformedHubDatasetCollection",
  "mem0ProviderFailureReason",
  "nestedSubSkills",
  "mirrorSnapshotContractHash",
  "measureEmissionTokens",
  "measureExactEmissionTokens",
  "normalizeMem0ProviderResponse",
  "outboxPendingDepth",
  "ownResolvedTuningSnapshot",
  "parseEnforcementMode",
  "parseMem0SearchHits",
  "planHookEvaluation",
  "persistHookEvaluationOnHostStore",
  "persistMirrorSnapshot",
  "quickClassifyHarnessPreTool",
  "readDaemonPidRecord",
  "readMirrorSnapshotStaleFacets",
  "readSessionCloseoutOverlayOnStore",
  "readSessionCloseoutSignalsOnStore",
  "redactAgentVisibleText",
  "remoteSkillHintEmbeddingEnabled",
  // The spawn-stamp lock's conditional stale removal (sync-daemon-ensure.ts). file-lock.js was
  // already on the subpath's eager closure through sync-daemon.js, so the ceiling does not move.
  "removeLockFileIfStale",
  "renderClaudeCodeStop",
  "renderCodexPermissionRequest",
  "renderExternalMemoryDegradationHint",
  "renderHarnessContext",
  "renderPreToolOutput",
  "renderSkillAdvertisementBlock",
  "renderSoulInjection",
  "renderTestingStageCloseout",
  "renderTestingStageFrictionNudge",
  "renderTestingStageSessionStartLine",
  "resolveActorAccess",
  "resolveActorForSurface",
  "resolveCloseoutBlockDecision",
  "resolveEmissionProfile",
  "resolveEmissionRawTokenCap",
  "resolveHarnessTuningConsumer",
  "resolveMaterializedSkillLoadPath",
  "resolveMem0HostCredential",
  "resolveSessionCloseoutEvidence",
  "resolveSessionStartHubAdoptionWindowAuthorityCounts",
  "resolveSessionStartInjectionMaxTokens",
  "resolveSessionlessSkillOutcomes",
  "resolveSkillAdvertisementMode",
  "resolveSkillHintArmRequest",
  "resolveSkillHintPlan",
  "resolveTestingStage",
  "resolveToolForScope",
  "resolveWorkspaceTuning",
  "scratchpadSessionStartNote",
  "selectSkillHints",
  "sessionCloseoutSatisfied",
  "sha256",
  "skillInstallRelativeDir",
  "renderSkillHintEntryLine",
  "renderSkillHintLines",
  "skillHintAnnArmEnabled",
  "skillHintBodyTokens",
  "slugifySkillName",
  "stampSkillHintPlanTelemetryOnHookEvaluation",
  "storedSessionIntentFromValue",
  "testingStageActivityForSession",
  "toolNameAliases",
  "SYNC_DAEMON_MIRROR_PROTOCOL",
  "upsertSyncScope",
  "validateSkillOutcomes",
  "verifyHubToken",
  "withHookBenchTrace"
] as const;

function actualExportNames(): string[] {
  return Object.keys(hookSubpath).sort();
}

describe("@serai/core/hook public surface", () => {
  it("shares the registry bindings with the compatible enrollment exports", () => {
    expect(enrollment.AGENT_SURFACES).toBe(surfaceRegistry.AGENT_SURFACES);
    expect(enrollment.isAgentSurface).toBe(surfaceRegistry.isAgentSurface);
    expect(hookSubpath.AGENT_SURFACES).toBe(surfaceRegistry.AGENT_SURFACES);
    expect(hookSubpath.isAgentSurface).toBe(surfaceRegistry.isAgentSurface);
  });

  it("exports exactly the pinned name set", () => {
    const actual = actualExportNames();
    const missing = PINNED_HOOK_EXPORTS.filter((name) => !actual.includes(name));
    const added = actual.filter((name) => !(PINNED_HOOK_EXPORTS as readonly string[]).includes(name));
    // Reported separately so a failure says WHICH direction moved: a missing name breaks a hook
    // bin at import time, an added one has to be justified against the import-graph ratchet.
    expect(missing, "removed from @serai/core/hook (breaks every hook entrypoint)").toEqual([]);
    expect(
      added,
      "added to @serai/core/hook — add it to PINNED_HOOK_EXPORTS and re-check " +
        "apps/cli/test/hook-import-graph.test.ts's module ceiling"
    ).toEqual([]);
  });

  it("resolves every pinned export to a real binding (no broken re-export chain)", () => {
    // Relocating a helper out of a heavy module and re-exporting it from its old home is exactly
    // how the graph was slimmed; a typo in one of those re-export hops shows up here as
    // `undefined` rather than at 3am inside a PreToolUse process.
    const unresolved = PINNED_HOOK_EXPORTS.filter(
      (name) => (hookSubpath as Record<string, unknown>)[name] === undefined
    );
    expect(unresolved).toEqual([]);
  });

  it("keeps the four store constructors a hook can build on the subpath", () => {
    // runtime-store-hook.ts constructs exactly these, by name, on the hot path. They are the
    // reason the subpath cannot be trimmed to pure functions.
    for (const ctor of ["InMemoryHubStore", "JsonlHubStore", "SqliteHubStore", "MirrorSnapshotStore"] as const) {
      expect(typeof hookSubpath[ctor], `${ctor} must stay constructible from @serai/core/hook`).toBe("function");
    }
  });

  it("does not re-export the package barrel through the hook subpath", () => {
    // The barrel's surface is an order of magnitude larger; if `export * from "./index.js"` ever
    // lands in hook.ts the name set explodes, and this is the cheap in-package canary for it
    // (the CLI ratchet is the graph-level one).
    expect(actualExportNames().length).toBe(PINNED_HOOK_EXPORTS.length);
  });
});
