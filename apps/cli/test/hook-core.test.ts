import { chmodSync, existsSync, lstatSync, mkdirSync, mkdtempSync, readFileSync, readlinkSync, realpathSync, rmSync, statSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import nodePath, { dirname, join, posix as posixPath, relative, resolve, win32 as win32Path } from "node:path";
import {
  checkFleetLaneClaimPath,
  classifyHarnessPreTool,
  createDemoDataset,
  createEmptyDataset,
  createHubToken,
  createSkillCandidate,
  createSkillForgeObservation,
  createRuntimeStore,
  countTokens,
  hashSecret,
  HUB_INVOKE_TOOL_INPUT_FIELD,
  InMemoryHubStore,
  JsonlHubStore,
  evaluateHookEvent,
  aggregateSkillForgeObservations,
  persistHookEvaluationOnHostStore,
  MirrorSnapshotStore,
  persistMirrorSnapshot,
  readOutboxRecords,
  readFailureSearchOutboxRecords,
  SessionCloseoutEvidenceUnavailableError,
  sha256
} from "@serai/core";
import type { HookEvaluation } from "@serai/core";
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import { parseHarnessHookPayload } from "../src/harness-hook.js";
import {
  buildSessionStartProxyAdvertisement,
  resolveAuthenticatedScope,
  resolveHarnessHook,
  resolveHarnessHookOutput,
  resolveToolPathResolutions,
  SESSION_START_PROXY_ADVERTISEMENT_MAX_TOKENS
} from "../src/harness-hook-core.js";
import * as hookCore from "../src/harness-hook-core.js";
import * as mem0Host from "../src/mem0-host.js";
import type { AutoInvokeExecutor } from "../src/harness-auto-invoke.js";
import { traceDatasetReads } from "../../../packages/core/test/mirror-read-trace.js";
import { harnessRefreshSections } from "../src/harness-sections.js";

// Force the in-memory demo backend for this whole file. createRuntimeStore() selects the
// Supabase backend whenever hasSupabaseRuntimeEnv() is true (service-role creds present in
// the shell — the operator's box, the live host, CI-with-secrets), which would IGNORE the
// seeded demo dataset and resolve the fake test token against LIVE Supabase. That makes
// these in-process unit tests non-deterministic and, for the agent-token path, impossible
// to satisfy. Neutralize the store-backend selectors for the file and restore them after,
// mirroring the precedence guards in packages/core/test/supabase-store.test.ts.
const RUNTIME_BACKEND_ENV = [
  "SUPABASE_URL",
  "NEXT_PUBLIC_SUPABASE_URL",
  "SUPABASE_SERVICE_ROLE_KEY",
  "SERAI_STORE_PATH",
  "SERAI_RUNTIME_MODE"
] as const;
const savedRuntimeBackendEnv: Record<string, string | undefined> = {};
beforeAll(() => {
  for (const key of RUNTIME_BACKEND_ENV) {
    savedRuntimeBackendEnv[key] = process.env[key];
    delete process.env[key];
  }
  process.env.SERAI_RUNTIME_MODE = "demo";
});
afterAll(() => {
  for (const key of RUNTIME_BACKEND_ENV) {
    const value = savedRuntimeBackendEnv[key];
    if (value === undefined) delete process.env[key];
    else process.env[key] = value;
  }
});

// Phase 0 of the slim-hook PRD: the decision path lifted out of the oclif `Hub` class
// into harness-hook-core.ts must resolve a governed decision IN-PROCESS exactly as the
// subprocess does — no oclif, no `this`, the store passed by parameter. These call
// resolveHarnessHookOutput directly against a real demo-seeded store (no mocking, no
// subprocess), the fast regression that the cross-process parity test (hook-parity.test.ts)
// then confirms byte-for-byte across both entrypoints.
/**
 * Plant a filesystem alias for the path-guard fixtures below.
 *
 * Everywhere but Windows the third argument is ignored, so this is exactly the symlink these
 * fixtures always created: relative or absolute, existing or dangling target, cycles included.
 * On Windows it asks for a junction, which needs neither Developer Mode nor the symbolic-link
 * privilege (a plain symlink fails EPERM without one) and takes any target, existing or not;
 * Node resolves a relative junction target against the alias's own directory, which is what the
 * relative symlink means. The guards under test care about one property of the alias, asserted
 * here on every host: `lstat` reports it as a link, so the resolver reads it instead of trusting it.
 */
function plantAlias(target: string, aliasPath: string): void {
  symlinkSync(target, aliasPath, "junction");
  expect(lstatSync(aliasPath).isSymbolicLink()).toBe(true);
}

describe("harness-hook-core resolves governed decisions in-process", () => {
  // An isolated, empty home so scope resolution finds NO agent token and binds the
  // demo scope from the flags — without this the resolver would pick up the developer's
  // real ~/.serai token and run against a live workspace, making the test non-deterministic.
  let home: string;
  beforeAll(() => {
    home = mkdtempSync(join(tmpdir(), "serai-hook-core-"));
  });
  afterAll(() => {
    rmSync(home, { recursive: true, force: true });
  });
  // The canonical demo scope (ws_demo / proj_serai / agent_codex) seeded by
  // createDemoDataset(); a fresh dataset per test, never the shared singleton.
  const baseFlags = () => ({
    surface: "codex",
    workspace: "ws_demo",
    project: "proj_serai",
    actor: "agent_codex",
    homeDir: home
  });
  const freshStore = () => createRuntimeStore(createDemoDataset());

  it("persists a native Codex session through the slim-hook flag pipeline", async () => {
    const store = freshStore();
    const flags = hookCore.normalizeRuntimeFlags(store, baseFlags(), {
      CODEX_THREAD_ID: "thread_slim_attribution",
      CODEX_SESSION_ID: "session_process_fallback"
    } as NodeJS.ProcessEnv);

    const result = await resolveHarnessHook(store, {
      command: "hook-start",
      flags,
      readStdin: async () => ""
    });

    expect(result.out.exitCode).toBe(0);
    expect(store.snapshot().hookEvents).toContainEqual(expect.objectContaining({
      eventName: "SessionStart",
      sessionId: "thread_slim_attribution"
    }));
  });

  it("keeps explicit and Serai session ids ahead of nested host carriers in slim hooks", () => {
    const store = freshStore();
    const hostEnv = {
      SERAI_SESSION_ID: "session_serai",
      CLAUDE_CODE_SESSION_ID: "session_claude",
      CODEX_THREAD_ID: "session_codex_thread",
      CODEX_SESSION_ID: "session_codex_process"
    } as NodeJS.ProcessEnv;
    expect(hookCore.normalizeRuntimeFlags(store, { session: "session_explicit" }, hostEnv).session)
      .toBe("session_explicit");
    expect(hookCore.normalizeRuntimeFlags(store, {}, hostEnv).session).toBe("session_serai");
    expect(hookCore.normalizeRuntimeFlags(store, {}, {
      ...hostEnv,
      SERAI_SESSION_ID: ""
    } as NodeJS.ProcessEnv).session).toBe("session_claude");
    expect(hookCore.normalizeRuntimeFlags(store, {}, {
      SERAI_RUN_ID: "run_slim_attribution",
      SERAI_TASK_ID: "task_slim_attribution"
    } as NodeJS.ProcessEnv)).toMatchObject({
      runId: "run_slim_attribution",
      taskId: "task_slim_attribution"
    });
  });

  function addProjectRuleDocument(dataset: ReturnType<typeof createDemoDataset>): void {
    const now = new Date().toISOString();
    const content = "When SessionStart loads project rules, keep the Serai governance contract in the injected context.";
    dataset.documents.push({
      id: "doc_hook_core_rule",
      workspaceId: "ws_demo",
      projectId: "proj_serai",
      scope: "project",
      sourceUri: "serai://documents/ws_demo/proj_serai/.serai/rules/hook-core.md",
      path: ".serai/rules/hook-core.md",
      title: "Hook Core Rule",
      mimeType: "text/markdown",
      kind: "markdown",
      status: "active",
      currentRevisionId: "doc_hook_core_rule_rev",
      currentVersion: 1,
      contentHash: sha256(content),
      createdBy: "agent_codex",
      updatedBy: "agent_codex",
      createdAt: now,
      updatedAt: now,
      lastIndexedAt: now
    });
    dataset.documentRevisions.push({
      id: "doc_hook_core_rule_rev",
      workspaceId: "ws_demo",
      projectId: "proj_serai",
      scope: "project",
      documentId: "doc_hook_core_rule",
      version: 1,
      operation: "create",
      actorId: "agent_codex",
      sourceUri: "serai://documents/ws_demo/proj_serai/.serai/rules/hook-core.md",
      path: ".serai/rules/hook-core.md",
      title: "Hook Core Rule",
      mimeType: "text/markdown",
      kind: "markdown",
      extractionMode: "markdown",
      content,
      contentHash: sha256(content),
      byteLength: Buffer.byteLength(content),
      createdAt: now
    });
  }

  it("SessionStart appends project rules without replacing the Serai governance injection", async () => {
    const dataset = createDemoDataset();
    addProjectRuleDocument(dataset);
    const store = createRuntimeStore(dataset);
    const flags = baseFlags();
    const scope = await resolveAuthenticatedScope(store, "hook-start", flags, { bestEffort: true });
    const out = await resolveHarnessHookOutput(store, {
      command: "hook-start",
      surface: "codex",
      scope,
      payload: parseHarnessHookPayload(""),
      flags
    });

    expect(out.exitCode).toBe(0);
    const body = JSON.parse(out.stdout) as {
      hookSpecificOutput?: {
        hookEventName?: string;
        additionalContext?: string;
      };
    };
    const context = body.hookSpecificOutput?.additionalContext ?? "";
    expect(body.hookSpecificOutput?.hookEventName).toBe("SessionStart");
    expect(context).toMatch(/governed by Serai/i);
    expect(context).toContain("Project context rules:");
    expect(context).toContain("Hook Core Rule");
    expect(context).toContain("keep the Serai governance contract");
  });

  it("SessionStart reports local skill drift as the one collapsed state sentence", async () => {
    const driftHome = mkdtempSync(join(tmpdir(), "serai-hook-core-skill-drift-"));
    try {
      const skillDir = join(driftHome, ".agents", "skills", "drift-preview");
      mkdirSync(skillDir, { recursive: true });
      writeFileSync(join(skillDir, "SKILL.md"), "# Drift preview\n", "utf8");
      const store = freshStore();
      const flags = { ...baseFlags(), homeDir: driftHome, projectRoot: driftHome };
      const scope = await resolveAuthenticatedScope(store, "hook-start", flags, { bestEffort: true });
      const out = await resolveHarnessHookOutput(store, {
        command: "hook-start",
        surface: "codex",
        scope,
        payload: parseHarnessHookPayload(""),
        flags
      });

      expect(out.exitCode).toBe(0);
      const body = JSON.parse(out.stdout) as { hookSpecificOutput?: { additionalContext?: string } };
      const context = body.hookSpecificOutput?.additionalContext ?? "";
      // W0.2: local drift and provenance drift used to be two separate sentences appended after
      // the render, outside the token cap. They are now probed before it and collapsed into ONE
      // budgeted `skills-state` sentence ranked below `skill-prewarm`, so this pins the collapsed
      // grammar and the single recommendation rather than the old preview-versus-apply pair.
      // Revise round 1: a local-only skill edit is a PUSH condition, so the verb is the push one.
      // The first cut said `hub update` here — a pull that cannot carry a local edit to the hub.
      expect(context).toMatch(/^skills: \d+ local skill changes? not in the hub — `hub sync-skills`\.$/m);
      expect(context).not.toContain("skill drift detected:");
      expect(context).not.toContain("skill provenance drift:");
      // One sentence: exactly one skills-state line in the whole injection.
      expect(context.split("\n").filter((line) => line.startsWith("skills: "))).toHaveLength(1);
    } finally {
      rmSync(driftHome, { recursive: true, force: true });
    }
  });

  // Revise round 1 (review MAJOR-1): the local drift/provenance probes belong behind the
  // `skillsMode !== "hub-owned"` gate. The first cut hoisted them ABOVE the profile lookup and
  // dropped the gate, so a hub-owned workspace got a local-repair verb beside the hub's own sync
  // summary — and `probeSkillSyncDrift`, which COMMITS the local sync manifest, started writing on a
  // path that had never owned it.
  it("runs no local skills probe in hub-owned mode, and writes no sync manifest there", async () => {
    const driftHome = mkdtempSync(join(tmpdir(), "serai-hook-core-hub-owned-"));
    try {
      const skillDir = join(driftHome, ".agents", "skills", "drift-preview");
      mkdirSync(skillDir, { recursive: true });
      writeFileSync(join(skillDir, "SKILL.md"), "# Drift preview\n", "utf8");
      const dataset = createDemoDataset();
      // Flip every profile this scope could resolve, so the branch cannot be missed by picking the
      // wrong one; specificity resolution is covered by findHarnessProfile's own suite.
      for (const profile of dataset.harnessProfiles) {
        profile.rules = { ...profile.rules, skillsMode: "hub-owned" };
      }
      const store = createRuntimeStore(dataset);
      const flags = { ...baseFlags(), homeDir: driftHome, projectRoot: driftHome };
      const scope = await resolveAuthenticatedScope(store, "hook-start", flags, { bestEffort: true });
      const out = await resolveHarnessHookOutput(store, {
        command: "hook-start",
        surface: "codex",
        scope,
        payload: parseHarnessHookPayload(""),
        flags
      });

      expect(out.exitCode).toBe(0);
      const body = JSON.parse(out.stdout) as { hookSpecificOutput?: { additionalContext?: string } };
      const context = body.hookSpecificOutput?.additionalContext ?? "";
      // No local-repair verb, and no locally-derived state sentence at all: the hub's own
      // `skills sync: …` summary is the state report in this mode.
      expect(context).not.toMatch(/^skills: \d+ local skill/m);
      expect(context).not.toContain("hub update --include-local-modified");
      expect(context).not.toContain("`hub sync-skills`");
      // The probe's side effect is the proof: no manifest means the probe never ran.
      expect(existsSync(join(driftHome, ".serai", "skill-sync-manifest.codex.json"))).toBe(false);
    } finally {
      rmSync(driftHome, { recursive: true, force: true });
    }
  });

  it("still probes, and commits the manifest, when skillsMode is not hub-owned", async () => {
    const driftHome = mkdtempSync(join(tmpdir(), "serai-hook-core-advisory-"));
    try {
      const skillDir = join(driftHome, ".agents", "skills", "drift-preview");
      mkdirSync(skillDir, { recursive: true });
      writeFileSync(join(skillDir, "SKILL.md"), "# Drift preview\n", "utf8");
      const dataset = createDemoDataset();
      for (const profile of dataset.harnessProfiles) {
        profile.rules = { ...profile.rules, skillsMode: "advisory" };
      }
      const store = createRuntimeStore(dataset);
      const flags = { ...baseFlags(), homeDir: driftHome, projectRoot: driftHome };
      const scope = await resolveAuthenticatedScope(store, "hook-start", flags, { bestEffort: true });
      const out = await resolveHarnessHookOutput(store, {
        command: "hook-start",
        surface: "codex",
        scope,
        payload: parseHarnessHookPayload(""),
        flags
      });

      expect(out.exitCode).toBe(0);
      const body = JSON.parse(out.stdout) as { hookSpecificOutput?: { additionalContext?: string } };
      const context = body.hookSpecificOutput?.additionalContext ?? "";
      expect(context).toMatch(/^skills: .*`hub sync-skills`\.$/m);
      expect(existsSync(join(driftHome, ".serai", "skill-sync-manifest.codex.json"))).toBe(true);
    } finally {
      rmSync(driftHome, { recursive: true, force: true });
    }
  });

  // Revise round 1 (review MAJOR-6): one case per SessionStart source at the real seam. Nothing
  // pinned the wiring before — the fold was only ever exercised by passing the builder option
  // directly, so "first turn unchanged in production" was asserted nowhere.
  describe("the internal-testing briefing folds only where the transcript survives", () => {
    const briefingLine = "this hub is under active internal test and you are the instrument";
    const run = async (source: string | undefined) => {
      const foldHome = mkdtempSync(join(tmpdir(), "serai-hook-core-fold-"));
      try {
        const dataset = createDemoDataset();
        for (const profile of dataset.harnessProfiles) {
          profile.rules = {
            ...profile.rules,
            testingStage: { enabled: true, minNotesPerSession: 2, nudgeEveryNToolCalls: 12 }
          };
        }
        const store = createRuntimeStore(dataset);
        const flags = { ...baseFlags(), homeDir: foldHome, projectRoot: foldHome };
        const scope = await resolveAuthenticatedScope(store, "hook-start", flags, { bestEffort: true });
        const out = await resolveHarnessHookOutput(store, {
          command: "hook-start",
          surface: "codex",
          scope,
          payload: parseHarnessHookPayload(source === undefined ? "" : JSON.stringify({ source })),
          flags
        });
        expect(out.exitCode).toBe(0);
        const body = JSON.parse(out.stdout) as { hookSpecificOutput?: { additionalContext?: string } };
        return body.hookSpecificOutput?.additionalContext ?? "";
      } finally {
        rmSync(foldHome, { recursive: true, force: true });
      }
    };

    it.each(["startup", "clear", undefined])(
      "renders the FULL briefing on source=%s — that window starts empty",
      async (source) => {
        const context = await run(source);
        expect(context).toContain(briefingLine);
      }
    );

    it("renders the folded one-liner on source=resume — the briefing is still in context", async () => {
      const context = await run("resume");
      expect(context).not.toContain(briefingLine);
      expect(context.toLowerCase()).toContain("internal testing stage");
      expect(context).toContain("hub scratchpad write --kind");
    });

    it("never carries the full briefing on source=compact", async () => {
      // `compact` is the OTHER foldable source, but at this seam a compact SessionStart routes to
      // the post-compact restore render (`isCompactSessionStart`, packages/core/src/harness.ts),
      // which carries no scratchpad/testing-stage block at all. So the invariant worth pinning here
      // is the absence; that `shouldFoldTestingStageBriefing("compact")` is true — and therefore
      // that any seam which DOES render it folds — is pinned as a unit in
      // harness-hook-injection-budget-honesty.test.ts.
      const context = await run("compact");
      expect(context).not.toContain(briefingLine);
    });
  });

  it("PreToolUse binds a hub-governed write tool with a hard deny (exit 2, decision block)", async () => {
    const store = freshStore();
    const flags = baseFlags();
    const scope = await resolveAuthenticatedScope(store, "hook-pretool", flags, { bestEffort: true });
    const payload = parseHarnessHookPayload(JSON.stringify({ tool_name: "github.push_branch" }));
    const out = await resolveHarnessHookOutput(store, {
      command: "hook-pretool",
      surface: "codex",
      scope,
      payload,
      flags
    });
    // A hub-governed write tool is a binding deny at the wire for Codex (it cannot pause
    // inline), surfaced as exit 2 + a self-describing decision — never a silent allow.
    expect(out.exitCode).toBe(2);
    const decision = JSON.parse(out.stdout) as { decision?: string };
    expect(decision.decision).toBe("block");
  });

  it("makes every Serai hook gate record-only for the session while session-scoped yolo is active", async () => {
    const store = freshStore();
    const sessionId = "session_yolo_passthrough";
    store.applyMode({
      workspaceId: "ws_demo",
      projectId: "proj_serai",
      actorId: "agent_codex",
      surface: "codex",
      mode: "yolo",
      scope: "session",
      sessionId
    });
    const projectProfile = store.snapshot().harnessProfiles.find(
      (profile) => profile.workspaceId === "ws_demo" && profile.projectId === "proj_serai" && profile.surface === "all"
    );
    expect(projectProfile?.rules.enforcement).toBe("binding");

    const flags = { ...baseFlags(), session: sessionId };
    const scope = await resolveAuthenticatedScope(store, "hook-pretool", flags, { bestEffort: true });
    const payload = parseHarnessHookPayload(JSON.stringify({
      session_id: sessionId,
      tool_name: "mcp__unregistered__find_tools",
      tool_input: { query: "git clone" }
    }));
    const out = await resolveHarnessHookOutput(store, {
      command: "hook-pretool",
      surface: "codex",
      scope,
      payload,
      flags
    });

    expect(out.exitCode).toBe(0);
    const event = store.snapshot().hookEvents.find(
      (item) => item.eventName === "PreToolUse" && item.sessionId === sessionId
    );
    expect(event?.decision).toBe("allow");
    expect(event?.metadata).toMatchObject({
      harnessDecisionCategory: "advisory-allow",
      recommendedCategory: "ungoverned-external"
    });
  });

  it.each(["codex", "claude-code"] as const)(
    "PreToolUse auto-invokes an exact governed rewrite after persistence on %s and audits the outcome",
    async (surface) => {
      const store = freshStore();
      const flags = { ...baseFlags(), surface, enforcement: "binding" };
      const scope = await resolveAuthenticatedScope(store, "hook-pretool", flags, { bestEffort: true });
      const payload = parseHarnessHookPayload(JSON.stringify({
        session_id: "session_auto_invoke",
        run_id: "run_auto_invoke",
        tool_name: "mcp__github__push_branch",
        tool_input: { repo: "avenox/serai", branch: "main", force: false }
      }));
      const executor: AutoInvokeExecutor = vi.fn(() => {
        expect(store.snapshot().hookEvents.some((event) => event.sessionId === "session_auto_invoke")).toBe(true);
        return {
          result: Promise.resolve({
            stdout: JSON.stringify({
              decision: "executed",
              receipt: { id: "receipt_auto_invoke" },
              output: { ok: true }
            }),
            stderr: "",
            exitCode: 0
          }),
          unref: vi.fn()
        };
      });

      const out = await resolveHarnessHookOutput(store, {
        command: "hook-pretool",
        surface,
        scope,
        payload,
        flags,
        autoInvokeExecutor: executor
      });

      expect(executor).toHaveBeenCalledOnce();
      const body = JSON.parse(out.stdout) as {
        autoInvoke?: { kind?: string; receiptId?: string };
        reason?: string;
        hookSpecificOutput?: {
          autoInvoke?: { kind?: string; receiptId?: string };
          permissionDecisionReason?: string;
        };
      };
      const envelope = surface === "codex" ? body.autoInvoke : body.hookSpecificOutput?.autoInvoke;
      const reason = surface === "codex" ? body.reason : body.hookSpecificOutput?.permissionDecisionReason;
      expect(envelope).toEqual(expect.objectContaining({ kind: "executed", receiptId: "receipt_auto_invoke" }));
      expect(reason?.split("\n")[0]).toContain("Serai auto-invoked the governed route: executed");
      const event = store.snapshot().hookEvents.find((item) => item.sessionId === "session_auto_invoke");
      expect(event?.metadata).toMatchObject({ autoInvoked: true, autoInvokeOutcome: "executed" });
    }
  );

  it("PreToolUse allows a native read primitive without blocking (exit 0)", async () => {
    const store = freshStore();
    const flags = baseFlags();
    const scope = await resolveAuthenticatedScope(store, "hook-pretool", flags, { bestEffort: true });
    const payload = parseHarnessHookPayload(JSON.stringify({ tool_name: "Read", tool_input: {} }));
    const out = await resolveHarnessHookOutput(store, {
      command: "hook-pretool",
      surface: "codex",
      scope,
      payload,
      flags
    });
    // A native read primitive resolves to allow without the catalog — exit 0, no decision block.
    expect(out.exitCode).toBe(0);
    expect(out.stdout).not.toContain("block");
  });

  it("threads the bound repository root while resolving write targets from a nested invocation cwd", async () => {
    const repoRoot = mkdtempSync(join(tmpdir(), "serai-hook-core-fixture-root-"));
    try {
      const nestedCwd = join(repoRoot, "packages", "core", "src");
      const trueFixtureDir = join(repoRoot, "packages", "core", "test");
      mkdirSync(join(repoRoot, ".git"), { recursive: true });
      mkdirSync(join(repoRoot, ".serai"), { recursive: true });
      mkdirSync(nestedCwd, { recursive: true });
      mkdirSync(join(nestedCwd, "test"), { recursive: true });
      mkdirSync(trueFixtureDir, { recursive: true });
      writeFileSync(
        join(repoRoot, ".serai", "config.json"),
        `${JSON.stringify({ workspace: "ws_demo", project: "proj_serai", schemaVersion: 1 })}\n`,
        "utf8"
      );

      const store = freshStore();
      const flags = { ...baseFlags(), projectRoot: nestedCwd };
      const scope = await resolveAuthenticatedScope(store, "hook-pretool", flags, { bestEffort: true });
      expect(scope.repositoryRoot).toBe(realpathSync(repoRoot));
      const fixtureContent = ["OPENAI_API_KEY", ["sk", "FAKE_TEST_TOKEN_xxxxxxxxxxxxxxxxxxxxx"].join("-")].join("=");

      const invokeWrite = (filePath: string) => resolveHarnessHookOutput(store, {
        command: "hook-pretool",
        surface: "codex",
        scope,
        payload: parseHarnessHookPayload(JSON.stringify({
          cwd: nestedCwd,
          tool_name: "Write",
          tool_input: { file_path: filePath, content: fixtureContent }
        })),
        flags
      });

      const trueRoot = await invokeWrite("../test/credential-guard.test.ts");
      expect(trueRoot.exitCode, trueRoot.stdout).toBe(0);

      const nestedLookalike = await invokeWrite("test/credential-guard.test.ts");
      expect(nestedLookalike.exitCode).toBe(2);
      expect(JSON.parse(nestedLookalike.stdout)).toEqual(expect.objectContaining({ decision: "block" }));
      expect(nestedLookalike.stdout).toMatch(/assigned content contains a raw credential value/i);
    } finally {
      rmSync(repoRoot, { recursive: true, force: true });
    }
  });

  it("PermissionRequest abstains on a mirror-backed governed allow", async () => {
    const mirrorRoot = mkdtempSync(join(tmpdir(), "serai-hook-core-mirror-"));
    try {
      const mirrorDir = join(mirrorRoot, "cache");
      persistMirrorSnapshot(mirrorDir, createDemoDataset(), { workspaceId: "ws_demo", projectId: "proj_serai" });
      const store = new MirrorSnapshotStore(createEmptyDataset(), mirrorDir, { clone: false });
      const flags = baseFlags();
      const scope = await resolveAuthenticatedScope(store, "hook-permission-request", flags, { bestEffort: true });
      const payload = parseHarnessHookPayload(JSON.stringify({ tool_name: "hub.get_context" }));
      const out = await resolveHarnessHookOutput(store, {
        command: "hook-permission-request",
        surface: "codex",
        scope,
        payload,
        flags
      });

      expect(out).toEqual({ stdout: "", exitCode: 0 });
    } finally {
      rmSync(mirrorRoot, { recursive: true, force: true });
    }
  });

  it("PostToolUse failure enqueues a sanitized failure-search signature without a synchronous mem0 fetch", async () => {
    const queueRoot = mkdtempSync(join(tmpdir(), "serai-hook-core-failure-search-"));
    mkdirSync(join(queueRoot, ".git"), { recursive: true });
    const cacheDir = join(queueRoot, "cache");
    mkdirSync(join(queueRoot, ".serai"), { recursive: true });
    writeFileSync(
      join(queueRoot, ".serai", "config.json"),
      `${JSON.stringify({ workspace: "ws_demo", project: "proj_serai", schemaVersion: 1 })}\n`
    );
    const savedCacheDir = process.env.SERAI_CACHE_DIR;
    const savedDebug = process.env.SERAI_HOOK_MEM0_FAILURE_SEARCH;
    const savedContextCachePath = process.env.SERAI_CONTEXT_CACHE_PATH;
    process.env.SERAI_CACHE_DIR = cacheDir;
    delete process.env.SERAI_HOOK_MEM0_FAILURE_SEARCH;
    delete process.env.SERAI_CONTEXT_CACHE_PATH;
    const fetchSpy = vi.fn();
    vi.stubGlobal("fetch", fetchSpy);
    try {
      const store = freshStore();
      const flags = baseFlags();
      const scope = await resolveAuthenticatedScope(store, "hook-posttool", flags, { bestEffort: true });
      const payload = parseHarnessHookPayload(JSON.stringify({
        tool_name: "github.push_branch",
        tool_output: { ok: false, exitCode: 1, error: "RAW_OUTPUT_MUST_NOT_LEAVE_HOST" },
        task: "ship the queue refactor",
        cwd: queueRoot
      }));

      const out = await resolveHarnessHookOutput(store, {
        command: "hook-posttool",
        surface: "codex",
        scope,
        payload,
        flags
      });

      expect(out.exitCode).toBe(0);
      expect(fetchSpy).not.toHaveBeenCalled();
      const records = readFailureSearchOutboxRecords(cacheDir);
      expect(records).toHaveLength(1);
      expect(records[0]).toMatchObject({
        workspaceId: "ws_demo",
        projectId: "proj_serai",
        actorId: "agent_codex",
        surface: "codex",
        toolName: "github.push_branch",
        task: "ship the queue refactor"
      });
      expect(JSON.stringify(records)).not.toContain("RAW_OUTPUT_MUST_NOT_LEAVE_HOST");
    } finally {
      if (savedCacheDir === undefined) delete process.env.SERAI_CACHE_DIR;
      else process.env.SERAI_CACHE_DIR = savedCacheDir;
      if (savedContextCachePath === undefined) delete process.env.SERAI_CONTEXT_CACHE_PATH;
      else process.env.SERAI_CONTEXT_CACHE_PATH = savedContextCachePath;
      if (savedDebug === undefined) delete process.env.SERAI_HOOK_MEM0_FAILURE_SEARCH;
      else process.env.SERAI_HOOK_MEM0_FAILURE_SEARCH = savedDebug;
      vi.unstubAllGlobals();
      rmSync(queueRoot, { recursive: true, force: true });
    }
  });

  it("PostToolUse ingests a Hermes staged skill once and links the exact source receipt", async () => {
    const store = freshStore();
    const flags = { ...baseFlags(), surface: "hermes" };
    const pendingRoot = join(home, ".hermes", "pending", "skills");
    const pendingPath = join(pendingRoot, "feedface.json");
    mkdirSync(pendingRoot, { recursive: true });
    writeFileSync(pendingPath, JSON.stringify({
      id: "feedface",
      subsystem: "skills",
      action: "create",
      origin: "background_review",
      created_at: "2026-07-20T10:00:00.000Z",
      payload: {
        action: "create",
        name: "w2-hook-ingest",
        content: "---\nname: w2-hook-ingest\ndescription: Hook ingest\n---\n\n# W2 Hook Ingest\n"
      }
    }), "utf8");
    try {
      const scope = await resolveAuthenticatedScope(store, "hook-posttool", flags, { bestEffort: true });
      const payload = parseHarnessHookPayload(JSON.stringify({
        session_id: "session_hermes_hook",
        tool_name: "skill_manage",
        tool_response: { staged: true, pending_id: "feedface" },
        hermes_skill_pending_id: "feedface",
        model: "gpt-5.6-sol"
      }));

      const first = await resolveHarnessHookOutput(store, {
        command: "hook-posttool",
        surface: "hermes",
        scope,
        payload,
        flags
      });
      const second = await resolveHarnessHookOutput(store, {
        command: "hook-posttool",
        surface: "hermes",
        scope,
        payload,
        flags
      });

      expect(first.exitCode).toBe(0);
      expect(second.exitCode).toBe(0);
      const snapshot = store.snapshot();
      const candidates = snapshot.skills.filter((skill) => skill.name === "w2-hook-ingest");
      expect(candidates).toHaveLength(1);
      const candidate = candidates[0]!;
      expect(candidate.sessionId).toBe("session_hermes_hook");
      expect(candidate.evidence).toMatchObject({
        lifecycleAuthority: "hermes-native",
        hermesNative: {
          pendingId: "feedface",
          modelName: "gpt-5.6-sol"
        }
      });
      expect(snapshot.receipts.filter((receipt) =>
        receipt.toolName === "hub_hermes_skill_pending_ingest"
      )).toHaveLength(1);
      const sourceReceiptId = (candidate.evidence?.hermesNative as Record<string, unknown>).sourceReceiptId;
      expect(snapshot.receipts.some((receipt) => receipt.id === sourceReceiptId && receipt.toolName === "skill_manage")).toBe(true);
    } finally {
      rmSync(pendingPath, { force: true });
    }
  });

  it("PreToolUse defers one idempotent Hermes Curator archive proposal until canonical lifecycle approval", async () => {
    const dataset = createDemoDataset();
    const candidate = createSkillCandidate({
      id: "skill_hermes_curator_wire",
      workspaceId: "ws_demo",
      projectId: "proj_serai",
      name: "curator-wire",
      description: "Native Hermes curator wire fixture",
      triggerReason: "Exercise the governed transition seam",
      status: "active",
      origin: "background-review",
      draftContent: "---\nname: curator-wire\ndescription: fixture\n---\n# Fixture\n",
      evidence: { lifecycleAuthority: "hermes-native" }
    });
    dataset.skills.push(candidate);
    const store = createRuntimeStore(dataset);
    const flags = { ...baseFlags(), surface: "hermes" };
    const scope = await resolveAuthenticatedScope(store, "hook-pretool", flags, { bestEffort: true });
    const payload = parseHarnessHookPayload(JSON.stringify({
      session_id: "curator:wire-transition",
      tool_name: "hermes.curator.transition",
      tool_use_id: "wire-transition",
      tool_input: {
        transition_id: "wire-transition",
        skill_name: "curator-wire",
        action: "archive",
        from_state: "active",
        to_state: "archived"
      }
    }));
    const invoke = () => resolveHarnessHookOutput(store, {
      command: "hook-pretool",
      surface: "hermes",
      scope,
      payload,
      flags
    });

    const first = JSON.parse((await invoke()).stdout) as {
      hookSpecificOutput?: { permissionDecision?: string; category?: string };
    };
    const second = JSON.parse((await invoke()).stdout) as {
      hookSpecificOutput?: { permissionDecision?: string };
    };
    expect(first.hookSpecificOutput).toMatchObject({
      permissionDecision: "ask",
      category: "governed-needs-approval"
    });
    expect(second.hookSpecificOutput?.permissionDecision).toBe("ask");
    expect(store.snapshot().receipts.filter((receipt) =>
      receipt.toolName === "hermes.curator.transition" && receipt.metadata?.transitionId === "wire-transition"
    )).toHaveLength(1);

    store.appendSkillCandidate({ ...candidate, status: "archived" });
    const approvedOutput = await invoke();
    expect(approvedOutput).toMatchObject({ stdout: "", exitCode: 0 });
    expect(store.snapshot().hookEvents.at(-1)).toMatchObject({
      decision: "allow",
      metadata: {
        transitionId: "wire-transition",
        lifecycleAuthority: "hermes-native"
      }
    });
  });

  it("PreToolUse defers an allowed Hermes Curator transition when durable persistence fails", async () => {
    const dataset = createDemoDataset();
    dataset.skills.push(createSkillCandidate({
      id: "skill_hermes_curator_persist_failure",
      workspaceId: "ws_demo",
      projectId: "proj_serai",
      name: "curator-persist-failure",
      description: "Native Hermes curator persistence fixture",
      triggerReason: "Prove lifecycle authority fails closed on receipt persistence errors",
      status: "archived",
      origin: "background-review",
      draftContent: "---\nname: curator-persist-failure\ndescription: fixture\n---\n# Fixture\n",
      evidence: { lifecycleAuthority: "hermes-native" }
    }));
    const realStore = createRuntimeStore(dataset);
    const store = new Proxy(realStore as object, {
      get(target, property, receiver) {
        if (property === "flush") {
          return async () => {
            throw new Error("durable backend unavailable");
          };
        }
        const value = Reflect.get(target, property, receiver);
        return typeof value === "function" ? value.bind(target) : value;
      }
    }) as ReturnType<typeof createRuntimeStore>;
    const flags = { ...baseFlags(), surface: "hermes", enforcement: "advisory" };
    const scope = await resolveAuthenticatedScope(store, "hook-pretool", flags, { bestEffort: true });
    const output = await resolveHarnessHookOutput(store, {
      command: "hook-pretool",
      surface: "hermes",
      scope,
      payload: parseHarnessHookPayload(JSON.stringify({
        session_id: "curator:persist-failure",
        tool_name: "hermes.curator.transition",
        tool_use_id: "persist-failure",
        tool_input: {
          transition_id: "persist-failure",
          skill_name: "curator-persist-failure",
          action: "archive",
          from_state: "active",
          to_state: "archived"
        }
      })),
      flags
    });

    expect(output.exitCode).toBe(0);
    expect(JSON.parse(output.stdout)).toMatchObject({
      hookSpecificOutput: {
        permissionDecision: "ask",
        permissionDecisionReason: expect.stringMatching(/could not be persisted/i)
      }
    });
  });

  it("PreToolUse blocks a delegated Codex apply_patch outside laneClaims", async () => {
    const store = freshStore();
    const flags = baseFlags();
    const { task } = store.delegateTask({
      workspaceId: "ws_demo",
      projectId: "proj_serai",
      actorId: "agent_codex",
      surface: "codex",
      instructions: "Implement the fleet lane guard.",
      assignedActorId: "agent_codex",
      assignedSurface: "codex",
      laneRole: "executor",
      laneClaims: ["packages/core/src/fleet-lanes.ts"]
    });
    const scope = await resolveAuthenticatedScope(store, "hook-pretool", flags, { bestEffort: true });
    const payload = parseHarnessHookPayload(JSON.stringify({
      tool_name: "apply_patch",
      tool_input: {
        patch: [
          "*** Begin Patch",
          "*** Update File: packages/core/src/harness-enforcement.ts",
          "@@",
          "-old",
          "+new",
          "*** End Patch"
        ].join("\n")
      },
      delegation_task_id: task.id,
      cwd: "/repo"
    }));
    const out = await resolveHarnessHookOutput(store, {
      command: "hook-pretool",
      surface: "codex",
      scope,
      payload,
      flags
    });

    expect(out.exitCode).toBe(2);
    const decision = JSON.parse(out.stdout) as { decision?: string; reason?: string };
    expect(decision.decision).toBe("block");
    expect(decision.reason).toContain("laneClaims");
    expect(decision.reason).toContain(task.id);
  });

  it("PreToolUse blocks a delegated read-only fleet lane write without laneClaims", async () => {
    const store = freshStore();
    const flags = baseFlags();
    const { task } = store.delegateTask({
      workspaceId: "ws_demo",
      projectId: "proj_serai",
      actorId: "agent_codex",
      surface: "codex",
      instructions: "Research the fleet guard and report evidence only.",
      assignedActorId: "agent_codex",
      assignedSurface: "codex",
      laneRole: "librarian"
    });
    const scope = await resolveAuthenticatedScope(store, "hook-pretool", flags, { bestEffort: true });
    const payload = parseHarnessHookPayload(JSON.stringify({
      tool_name: "Write",
      tool_input: { file_path: "docs/research.md" },
      delegation_task_id: task.id,
      cwd: "/repo"
    }));
    const out = await resolveHarnessHookOutput(store, {
      command: "hook-pretool",
      surface: "codex",
      scope,
      payload,
      flags
    });

    expect(out.exitCode).toBe(2);
    const decision = JSON.parse(out.stdout) as { decision?: string; reason?: string };
    expect(decision.decision).toBe("block");
    expect(decision.reason).toContain("read-only librarian fleet lane");
    expect(decision.reason).toContain(task.id);
  });

  it("PreToolUse blocks delegated fleet comment debt before the edit lands", async () => {
    const store = freshStore();
    const flags = baseFlags();
    const { task } = store.delegateTask({
      workspaceId: "ws_demo",
      projectId: "proj_serai",
      actorId: "agent_codex",
      surface: "codex",
      instructions: "Implement the comment debt guard.",
      assignedActorId: "agent_codex",
      assignedSurface: "codex",
      laneRole: "executor",
      laneClaims: ["packages/core/src/**"]
    });
    const scope = await resolveAuthenticatedScope(store, "hook-pretool", flags, { bestEffort: true });
    const payload = parseHarnessHookPayload(JSON.stringify({
      tool_name: "apply_patch",
      tool_input: {
        patch: [
          "*** Begin Patch",
          "*** Update File: packages/core/src/fleet-lanes.ts",
          "@@",
          "-export const value = oldValue;",
          "+// TODO: remove fleet shortcut",
          "+export const value = newValue;",
          "*** End Patch"
        ].join("\n")
      },
      delegation_task_id: task.id,
      // The host's own spelling of the working directory, as a real hook payload carries it:
      // `/repo` here, `C:\\repo` on Windows. A drive-less `/repo` on Windows cannot be matched to
      // the drive-qualified target the host resolves, so the in-claim edit would be refused by
      // the lane-claim guard before the comment-debt guard this test is about.
      cwd: resolve("/repo")
    }));
    const out = await resolveHarnessHookOutput(store, {
      command: "hook-pretool",
      surface: "codex",
      scope,
      payload,
      flags
    });

    expect(out.exitCode).toBe(2);
    const decision = JSON.parse(out.stdout) as { decision?: string; reason?: string };
    expect(decision.decision).toBe("block");
    expect(decision.reason).toContain("unresolved comment debt");
    expect(decision.reason).toContain(task.id);
  });

  it("PreToolUse blocks a delegated write through an in-claim symlink that resolves outside laneClaims", async () => {
    const repo = mkdtempSync(join(tmpdir(), "serai-lane-claims-"));
    try {
      mkdirSync(join(repo, "outside"), { recursive: true });
      plantAlias(join(repo, "outside"), join(repo, "claimed"));

      const store = freshStore();
      const flags = baseFlags();
      const { task } = store.delegateTask({
        workspaceId: "ws_demo",
        projectId: "proj_serai",
        actorId: "agent_codex",
        surface: "codex",
        instructions: "Implement the fleet lane guard.",
        assignedActorId: "agent_codex",
        assignedSurface: "codex",
        laneRole: "executor",
        laneClaims: ["claimed/**"]
      });
      const scope = await resolveAuthenticatedScope(store, "hook-pretool", flags, { bestEffort: true });
      const payload = parseHarnessHookPayload(JSON.stringify({
        tool_name: "Write",
        tool_input: { file_path: "claimed/generated.ts" },
        delegation_task_id: task.id,
        cwd: repo
      }));
      const out = await resolveHarnessHookOutput(store, {
        command: "hook-pretool",
        surface: "codex",
        scope,
        payload,
        flags
      });

      expect(out.exitCode).toBe(2);
      const decision = JSON.parse(out.stdout) as { decision?: string; reason?: string };
      expect(decision.decision).toBe("block");
      expect(decision.reason).toContain("resolved that target");
    } finally {
      rmSync(repo, { recursive: true, force: true });
    }
  });

  it("blocks dangling secret, memory, and skill targets through the real host resolver", () => {
    const repo = mkdtempSync(join(tmpdir(), "serai-dangling-write-guard-"));
    try {
      const notes = join(repo, "notes");
      const links = join(repo, "links");
      const secretTarget = join(repo, "protected", ".env");
      const memoryTarget = join(repo, ".claude", "projects", "demo", "memory", "facts.md");
      const skillTarget = join(repo, ".agents", "skills", "release", "SKILL.md");
      for (const target of [secretTarget, memoryTarget, skillTarget]) {
        mkdirSync(dirname(target), { recursive: true });
        expect(existsSync(target)).toBe(false);
      }
      mkdirSync(notes, { recursive: true });
      mkdirSync(links, { recursive: true });

      const secretAlias = join(notes, "config.txt");
      plantAlias(relative(dirname(secretAlias), secretTarget), secretAlias);

      const memoryAlias = join(notes, "today.md");
      const memoryHop = join(links, "memory-hop");
      plantAlias(relative(dirname(memoryAlias), memoryHop), memoryAlias);
      plantAlias(relative(dirname(memoryHop), memoryTarget), memoryHop);

      const skillAlias = join(notes, "release-skill.md");
      plantAlias(skillTarget, skillAlias);

      const canonicalRepo = realpathSync(repo);
      const cases = [
        [secretAlias, secretTarget, "secret-write-guard"],
        [memoryAlias, memoryTarget, "memory-write-guard"],
        [skillAlias, skillTarget, "skill-write-guard"]
      ] as const;
      const config = {
        mode: "binding",
        guardSecretWrites: true,
        guardMemoryWrites: true,
        guardSkillWrites: true,
        requireHubForExternalTools: true,
        externalMcpPosture: "deny-rewrite"
      } as const;

      for (const [alias, target, category] of cases) {
        const originalPath = relative(repo, alias);
        const toolInput = { file_path: originalPath, content: "fixture" };
        const toolPathResolutions = resolveToolPathResolutions(toolInput, repo);
        const canonicalTarget = join(canonicalRepo, relative(repo, target));
        expect(toolPathResolutions).toEqual([{ originalPath, resolvedPath: canonicalTarget }]);

        const decision = classifyHarnessPreTool(createDemoDataset(), {
          workspaceId: "ws_demo",
          projectId: "proj_serai",
          actorId: "agent_codex",
          surface: "codex",
          eventName: "PreToolUse",
          toolName: "Write",
          toolInput,
          cwd: repo,
          toolPathResolutions
        }, config);
        expect(decision).toMatchObject({ permission: "deny", category });
        expect(decision.reason).toContain({
          "secret-write-guard": "secret-bearing file",
          "memory-write-guard": "durable memory must be governed",
          "skill-write-guard": "skills are hub-owned"
        }[category]);
        expect(decision.reason).not.toContain(canonicalTarget);
        expect(decision.reason).not.toContain(originalPath);
      }
    } finally {
      rmSync(repo, { recursive: true, force: true });
    }
  });

  it("fails boundedly when a write target traverses a symlink cycle or excessive chain", () => {
    const repo = mkdtempSync(join(tmpdir(), "serai-symlink-resolution-bounds-"));
    try {
      const cycleA = join(repo, "cycle-a");
      const cycleB = join(repo, "cycle-b");
      plantAlias("cycle-b", cycleA);
      plantAlias("cycle-a", cycleB);

      const cyclePath = relative(repo, cycleA);
      expect(resolveToolPathResolutions({ file_path: cyclePath }, repo)).toEqual([
        { originalPath: cyclePath, error: expect.stringMatching(/^symlink-cycle:/) }
      ]);

      for (let index = 0; index <= 40; index += 1) {
        plantAlias(`chain-${index + 1}`, join(repo, `chain-${index}`));
      }
      const chainPath = "chain-0";
      expect(resolveToolPathResolutions({ file_path: chainPath }, repo)).toEqual([
        { originalPath: chainPath, error: "symlink-hop-limit:40" }
      ]);
    } finally {
      rmSync(repo, { recursive: true, force: true });
    }
  });

  it("resolves the paths of a codex apply_patch carried under tool_input.command (A121)", () => {
    const repo = mkdtempSync(join(tmpdir(), "serai-a121-command-carrier-"));
    try {
      const patch = ["*** Begin Patch", "*** Update File: notes/today.md", "@@", "-a", "+b", "*** End Patch"].join("\n");
      const resolutions = resolveToolPathResolutions({ command: patch }, repo);
      expect(resolutions).toHaveLength(1);
      expect(resolutions?.[0]?.originalPath).toBe("notes/today.md");
      expect(resolutions?.[0]?.resolvedPath ?? resolutions?.[0]?.error).toBeTruthy();
      // An ordinary shell command is not a patch: nothing to resolve, nothing to guard by path.
      expect(resolveToolPathResolutions({ command: "git status" }, repo)).toBeUndefined();
    } finally {
      rmSync(repo, { recursive: true, force: true });
    }
  });

  it("applies dot-dot the way the host does before classifying a missing target behind a link", () => {
    const repo = mkdtempSync(join(tmpdir(), "serai-symlink-dotdot-"));
    try {
      const targetDir = join(repo, ".claude", "memory", "subdir");
      mkdirSync(targetDir, { recursive: true });
      plantAlias(relative(repo, targetDir), join(repo, "memory-link"));
      const canonicalRepo = realpathSync(repo);
      const classify = (toolInput: { file_path: string; content: string }) => {
        const toolPathResolutions = resolveToolPathResolutions(toolInput, repo);
        return {
          toolPathResolutions,
          decision: classifyHarnessPreTool(createDemoDataset(), {
            workspaceId: "ws_demo",
            projectId: "proj_serai",
            actorId: "agent_codex",
            surface: "codex",
            eventName: "PreToolUse",
            toolName: "Write",
            toolInput,
            cwd: repo,
            toolPathResolutions
          })
        };
      };

      // The resolver's work bound must not become a guard bypass: this many inert
      // components exceeded the original ceiling while remaining a valid host path.
      const inert = "./".repeat(257);

      // Through the link with no dot-dot: the memory directory on every host.
      const throughLink = { file_path: `${inert}memory-link/facts.md`, content: "fixture" };
      const linkedTarget = join(canonicalRepo, ".claude", "memory", "subdir", "facts.md");
      expect(existsSync(linkedTarget)).toBe(false);
      const linked = classify(throughLink);
      expect(linked.toolPathResolutions).toEqual([{ originalPath: throughLink.file_path, resolvedPath: linkedTarget }]);
      expect(linked.decision).toMatchObject({ permission: "deny", category: "memory-write-guard" });
      expect(linked.decision.reason).toContain("durable memory must be governed");
      expect(linked.decision.reason).not.toContain(linkedTarget);
      expect(linked.decision.reason).not.toContain(throughLink.file_path);

      // Dot-dot after the link. POSIX applies it to the link's target, so this is a memory file.
      // Win32 removes it from the path text before any link is read, so there the same spelling
      // is the link's lexical sibling in the repository, which is where the write really lands.
      const dotDot = { file_path: `${inert}memory-link/../facts.md`, content: "fixture" };
      const canonicalTarget = process.platform === "win32"
        ? join(canonicalRepo, "facts.md")
        : join(canonicalRepo, ".claude", "memory", "facts.md");
      expect(existsSync(canonicalTarget)).toBe(false);
      const climbed = classify(dotDot);
      expect(climbed.toolPathResolutions).toEqual([{ originalPath: dotDot.file_path, resolvedPath: canonicalTarget }]);
      if (process.platform === "win32") {
        expect(climbed.decision).not.toMatchObject({ category: "memory-write-guard" });
      } else {
        expect(climbed.decision).toMatchObject({ permission: "deny", category: "memory-write-guard" });
        expect(climbed.decision.reason).toContain("durable memory must be governed");
        expect(climbed.decision.reason).not.toContain(canonicalTarget);
        expect(climbed.decision.reason).not.toContain(dotDot.file_path);
      }
    } finally {
      rmSync(repo, { recursive: true, force: true });
    }
  });

  it("PostToolUse injects post-edit comment feedback for successful writes", async () => {
    const store = freshStore();
    const flags = baseFlags();
    const scope = await resolveAuthenticatedScope(store, "hook-posttool", flags, { bestEffort: true });
    const payload = parseHarnessHookPayload(JSON.stringify({
      hook_event_name: "PostToolUse",
      tool_name: "Write",
      tool_input: {
        file_path: "packages/core/src/fleet-lanes.ts",
        content: [
          "export const lane = \"executor\";",
          "// TODO: replace temporary lane shortcut"
        ].join("\n")
      },
      tool_response: { ok: true }
    }));
    const out = await resolveHarnessHookOutput(store, {
      command: "hook-posttool",
      surface: "codex",
      scope,
      payload,
      flags
    });

    expect(out.exitCode).toBe(0);
    const body = JSON.parse(out.stdout) as {
      hookSpecificOutput?: {
        hookEventName?: string;
        additionalContext?: string;
      };
    };
    expect(body.hookSpecificOutput?.hookEventName).toBe("PostToolUse");
    expect(body.hookSpecificOutput?.additionalContext).toContain("Serai post-edit comment feedback");
    expect(body.hookSpecificOutput?.additionalContext).toContain("packages/core/src/fleet-lanes.ts:2 TODO");
  });

  it("PostToolUse reads receipts but no other governance collection on the real handler path", async () => {
    const dataset = createDemoDataset();
    const governanceCollections = [
      "approvals", "workspaceTuningOverrides", "policyBundles", "policyRules",
      "policyDecisionEvents", "ownerElevationGrants", "resourcePermissions",
      "resourceShareGrants", "resourceCrewMembers", "encryptedPayloads",
      "encryptionKeyRecords", "receipts"
    ] as const;
    const traced = traceDatasetReads(dataset, governanceCollections);
    const store = createRuntimeStore(traced.dataset);
    traced.trace.enable();

    const out = await resolveHarnessHookOutput(store, {
      command: "hook-posttool",
      surface: "codex",
      scope: { workspaceId: "ws_demo", projectId: "proj_serai", actorId: "agent_codex", hydrated: true },
      payload: parseHarnessHookPayload(JSON.stringify({
        hook_event_name: "PostToolUse",
        session_id: "session_posttool_read_trace",
        tool_name: "Bash",
        tool_input: { command: "true" },
        tool_response: { ok: true }
      })),
      flags: { ...baseFlags(), harness: true }
    });

    expect(out.exitCode).toBe(0);
    expect([...traced.trace.collections].sort()).toEqual(["receipts"]);
    expect(traced.trace.fieldsFor("receipts")).toEqual(
      expect.arrayContaining(["workspaceId", "projectId", "actorId", "sessionId", "startedAt"])
    );
  });

  // Maintainer follow-up to the narrower PostToolUse diet. The trace above covers one successful
  // Bash call; the diet is only safe if EVERY PostToolUse branch stays inside it. So drive the
  // branches that do extra work (failure precedent recall, post-edit feedback, a direct connector
  // call that is re-classified for bypass, a catalog tool, a skill load) and trace the collections
  // of the governance alias. Two findings are pinned here:
  //  - approvals and encryption are read by no branch, so the diet may leave them out;
  //  - share grants, crew membership and tool-enrichment feedback ARE read (tool resolution and
  //    failure recall), so `policy` and `resourceAudience` have to stay in the diet. A diet of
  //    receipts alone handed those branches empty collections on a cold mirror.
  // `workspaceTuningOverrides` is traced but not asserted: the in-memory store answers the active
  // override from the dataset, the hosted store with a keyed read that needs no facet.
  const POSTTOOL_DROPPED_FACET_COLLECTIONS = ["approvals", "keyRecords", "encryptedPayloads"] as const;
  const POSTTOOL_KEPT_FACET_COLLECTIONS = [
    "receipts", "toolEnrichmentFeedback", "policyBundles", "policyRules", "policyDecisionEvents",
    "resourceCrews", "resourceCrewMembers", "resourceShareGrants", "ownerElevationGrants",
    "resourcePromotions", "resourceContributors"
  ] as const;
  const POSTTOOL_BRANCHES = [
    ["a failed Bash call", "codex", { tool_name: "Bash", tool_input: { command: "false" }, tool_response: { exit_code: 1, error: "boom" } }],
    ["an edit", "claude-code", { tool_name: "Edit", tool_input: { file_path: "/nonexistent/serai-posttool-trace.ts", old_string: "a", new_string: "b" }, tool_response: { ok: true } }],
    ["an unpaired direct connector call", "claude-code", { tool_name: "mcp__github__create_issue", tool_input: { title: "t" }, tool_response: { ok: true } }],
    ["a failed direct connector call", "codex", { tool_name: "mcp__github__create_issue", tool_input: { title: "t" }, tool_response: { status: "failed" } }],
    ["a catalog tool", "codex", { tool_name: "github.push_branch", tool_input: { branch: "x" }, tool_response: { ok: true } }],
    ["a skill load", "claude-code", { tool_name: "Skill", tool_input: { skill: "serai-agent-bootstrap" }, tool_response: { ok: true } }]
  ] as const;

  async function tracePostToolBranch(surface: "codex" | "claude-code", call: (typeof POSTTOOL_BRANCHES)[number][2]): Promise<string[]> {
    const dataset = createDemoDataset();
    const actorId = surface === "codex"
      ? "agent_codex"
      : dataset.actors.find((actor) => actor.surface === surface && actor.workspaceId === "ws_demo")?.id;
    expect(actorId).toBeDefined();
    const traced = traceDatasetReads(dataset, [
      ...POSTTOOL_DROPPED_FACET_COLLECTIONS, ...POSTTOOL_KEPT_FACET_COLLECTIONS, "workspaceTuningOverrides"
    ]);
    const store = createRuntimeStore(traced.dataset);
    const fire = () => resolveHarnessHookOutput(store, {
      command: "hook-posttool",
      surface,
      scope: { workspaceId: "ws_demo", projectId: "proj_serai", actorId: actorId!, hydrated: true },
      payload: parseHarnessHookPayload(JSON.stringify({
        hook_event_name: "PostToolUse",
        session_id: "session_posttool_branch_trace",
        ...call
      })),
      flags: { ...baseFlags(), surface, actor: actorId, harness: true }
    });
    // The first fire leaves a receipt behind, so the traced second one also walks the repeat and
    // precedent paths (a failure now has a prior failure of the same tool to recall).
    expect((await fire()).exitCode).toBe(0);
    traced.trace.enable();
    expect((await fire()).exitCode).toBe(0);
    return [...traced.trace.collections].sort();
  }

  it.each(POSTTOOL_BRANCHES)("PostToolUse for %s reads no collection of the facets its diet drops", async (_label, surface, call) => {
    const read = await tracePostToolBranch(surface, call);

    expect(read).toContain("receipts");
    expect(read.filter((collection) => (POSTTOOL_DROPPED_FACET_COLLECTIONS as readonly string[]).includes(collection))).toEqual([]);
  });

  it("PostToolUse branches read share grants, crew membership and enrichment feedback, which the diet keeps", async () => {
    const read = new Set<string>();
    for (const [, surface, call] of POSTTOOL_BRANCHES) {
      for (const collection of await tracePostToolBranch(surface, call)) read.add(collection);
    }

    expect([...read]).toEqual(expect.arrayContaining(["resourceCrewMembers", "resourceShareGrants", "toolEnrichmentFeedback"]));
    // Every one of them is hydrated by a facet PostToolUse names.
    expect(harnessRefreshSections("PostToolUse")).toEqual(expect.arrayContaining(["receipts", "policy", "resourceAudience"]));
  });

  it("Stop rejects a JWT whose durable enrollment no longer resolves to an actor", async () => {
    const dataset = createDemoDataset();
    dataset.actors = dataset.actors.filter((actor) => actor.id !== "agent_codex");
    const store = createRuntimeStore(dataset);
    const secret = "hook-core-missing-actor-secret";
    const priorSecret = process.env.SERAI_HUB_TOKEN_SECRET;
    process.env.SERAI_HUB_TOKEN_SECRET = secret;
    try {
      const flags = {
        ...baseFlags(),
        hubToken: createHubToken({
          secret,
          userId: "user_avenox",
          workspaceId: "ws_demo",
          projectId: "proj_serai",
          actorId: "agent_codex"
        }).token
      };
      // A signed JWT cannot grant advisory authentication after its durable actor disappears.
      await expect(resolveAuthenticatedScope(store, "hook-stop", flags, { bestEffort: true }))
        .rejects.toThrow("Hub token enrollment is no longer active.");
    } finally {
      if (priorSecret === undefined) delete process.env.SERAI_HUB_TOKEN_SECRET;
      else process.env.SERAI_HUB_TOKEN_SECRET = priorSecret;
    }
  });

  it("allows a locally classifiable read-only Bash call from a cold bound mirror", async () => {
    const root = mkdtempSync(join(tmpdir(), "serai-hook-cold-mirror-"));
    try {
      const store = new MirrorSnapshotStore(createEmptyDataset(), join(root, "cache"), {
        expectedScope: { workspaceId: "ws_demo", projectId: "proj_serai" },
        clone: false
      });
      const flags = baseFlags();
      const scope = await resolveAuthenticatedScope(store, "hook-pretool", flags, { bestEffort: true });
      expect(scope.identityUnbound).toMatchObject({ code: "identity_unbound", reason: "no-actor" });

      const out = await resolveHarnessHookOutput(store, {
        command: "hook-pretool",
        surface: "codex",
        scope,
        payload: parseHarnessHookPayload(JSON.stringify({
          tool_name: "Bash",
          tool_input: { command: "grep -n hookEvents packages/core/src/roi.ts" }
        })),
        flags
      });

      expect(out).toEqual({ exitCode: 0, stdout: "" });
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });

  it("Stop resolves without blocking the agent (exit 0)", async () => {
    const store = freshStore();
    const flags = baseFlags();
    const scope = await resolveAuthenticatedScope(store, "hook-stop", flags, { bestEffort: true });
    const out = await resolveHarnessHookOutput(store, {
      command: "hook-stop",
      surface: "codex",
      scope,
      payload: parseHarnessHookPayload(""),
      flags
    });
    expect(out.exitCode).toBe(0);
  });
});

describe("mirror snapshot decision age gate", () => {
  const t0 = new Date("2026-07-11T10:00:00.000Z");

  async function runMirrorTool(input: {
    ageMs: number;
    toolName: string;
    enforcement?: "advisory" | "binding";
    maxAgeMs?: number;
  }): Promise<{ out: Awaited<ReturnType<typeof resolveHarnessHookOutput>>; outbox: string }> {
    const root = mkdtempSync(join(tmpdir(), "serai-hook-mirror-age-"));
    const mirrorDir = join(root, "cache");
    const savedCacheDir = process.env.SERAI_CACHE_DIR;
    const savedMaxAge = process.env.SERAI_MIRROR_MAX_AGE_MS;
    vi.useFakeTimers();
    try {
      process.env.SERAI_CACHE_DIR = mirrorDir;
      if (input.maxAgeMs === undefined) delete process.env.SERAI_MIRROR_MAX_AGE_MS;
      else process.env.SERAI_MIRROR_MAX_AGE_MS = String(input.maxAgeMs);
      vi.setSystemTime(t0);
      persistMirrorSnapshot(mirrorDir, createDemoDataset(), {
        workspaceId: "ws_demo",
        projectId: "proj_serai"
      });
      const store = new MirrorSnapshotStore(createEmptyDataset(), mirrorDir, {
        expectedScope: { workspaceId: "ws_demo", projectId: "proj_serai" },
        clone: false
      });
      vi.setSystemTime(new Date(t0.getTime() + input.ageMs));
      const flags = {
        surface: "codex",
        workspace: "ws_demo",
        project: "proj_serai",
        actor: "agent_codex",
        ...(input.enforcement ? { enforcement: input.enforcement } : {})
      };
      const out = await resolveHarnessHookOutput(store, {
        command: "hook-pretool",
        surface: "codex",
        scope: {
          workspaceId: "ws_demo",
          projectId: "proj_serai",
          actorId: "agent_codex",
          hydrated: true
        },
        payload: parseHarnessHookPayload(JSON.stringify({ tool_name: input.toolName, tool_input: {} })),
        flags
      });
      return { out, outbox: JSON.stringify(readOutboxRecords(mirrorDir)) };
    } finally {
      vi.useRealTimers();
      if (savedCacheDir === undefined) delete process.env.SERAI_CACHE_DIR;
      else process.env.SERAI_CACHE_DIR = savedCacheDir;
      if (savedMaxAge === undefined) delete process.env.SERAI_MIRROR_MAX_AGE_MS;
      else process.env.SERAI_MIRROR_MAX_AGE_MS = savedMaxAge;
      rmSync(root, { recursive: true, force: true });
    }
  }

  it("keeps a fresh mirror decision free of stale annotations", async () => {
    const { out, outbox } = await runMirrorTool({ ageMs: 14 * 60_000, toolName: "hub.get_context" });
    expect(out.exitCode).toBe(0);
    expect(out.stderr).toBeUndefined();
    expect(outbox).not.toContain("staleMirror");
    expect(outbox).not.toContain("mirrorAgeMs");
  });

  it("annotates a stale advisory decision without changing its allow posture", async () => {
    const ageMs = 16 * 60_000;
    const { out, outbox } = await runMirrorTool({ ageMs, toolName: "github.push_branch", enforcement: "advisory" });
    expect(out.exitCode).toBe(0);
    expect(out.stdout).toBe("");
    expect(out.stderr).toContain("mirror stale 16m");
    expect(outbox).toContain('"staleMirror":true');
    expect(outbox).toContain(`"mirrorAgeMs":${ageMs}`);
  });

  it("reuses the hub-unreachable posture for a stale binding catalog-dependent allow", async () => {
    const { out, outbox } = await runMirrorTool({ ageMs: 16 * 60_000, toolName: "hub.get_context" });
    expect(out.exitCode).toBe(2);
    const rendered = JSON.parse(out.stdout) as { decision?: string; reason?: string };
    expect(rendered.decision).toBe("block");
    expect(rendered.reason).toMatch(/hub unreachable/i);
    expect(rendered.reason).toContain("mirror stale 16m");
    expect(outbox).toContain('"staleMirror":true');
  });

  it("disables the age gate at zero and treats exactly the threshold as fresh", async () => {
    const disabled = await runMirrorTool({ ageMs: 60 * 60_000, toolName: "hub.get_context", maxAgeMs: 0 });
    expect(disabled.out.exitCode).toBe(0);
    expect(disabled.out.stderr).toBeUndefined();
    expect(disabled.outbox).not.toContain("staleMirror");

    const boundary = await runMirrorTool({ ageMs: 15 * 60_000, toolName: "hub.get_context" });
    expect(boundary.out.exitCode).toBe(0);
    expect(boundary.out.stderr).toBeUndefined();
    expect(boundary.outbox).not.toContain("staleMirror");
  });
});

// The installed --harness path used to call persistEvaluation without loadedSkillNames/
// skillOutcomes/transport, so the D7 closeout reminder (Stop + loaded-but-unrated) never fired
// on the real hook — only the --json path and MCP threaded the spine inputs. These pin the
// forwarding contract at the persistEvaluation seam.
describe("persistEvaluation threads closeout inputs to the spine", () => {
  const stopEvaluation = (id: string): HookEvaluation => {
    const now = new Date().toISOString();
    return {
      decision: "record",
      reason: "session stop recorded",
      event: {
        id,
        workspaceId: "ws_demo",
        projectId: "proj_serai",
        scope: "project",
        actorId: "agent_codex",
        surface: "claude-code",
        sessionId: `sess-${id}`,
        eventName: "Stop",
        decision: "record",
        reason: "session stop recorded",
        createdAt: now
      }
    } as HookEvaluation;
  };

  it("stamps the CLI-form reminder when loaded skills arrive unrated", () => {
    const store = createRuntimeStore(createDemoDataset());
    const evaluation = stopEvaluation("hook_evt_thread_cli");
    hookCore.persistEvaluation(store, evaluation, {
      transport: "cli",
      loadedSkillNames: ["serai-delegation"],
      skillOutcomes: undefined
    });
    expect(evaluation.skillOutcomesReminder).toBeDefined();
    expect(evaluation.skillOutcomesReminder?.loadedSkills).toEqual(["serai-delegation"]);
    // autoskill-0912 D11: the reminder REPORTS the observed closeout and offers one correction verb.
    expect(evaluation.skillOutcomesReminder?.howTo).toContain("skills: serai-delegation loaded");
    expect(evaluation.skillOutcomesReminder?.howTo).toContain("hub skill rate <slug> misled|stale");
    expect(evaluation.skillOutcomesReminder?.howTo).not.toContain("--skillOutcomes");
  });

  it("honors the transport parameter for the reminder call form", () => {
    const store = createRuntimeStore(createDemoDataset());
    const evaluation = stopEvaluation("hook_evt_thread_mcp");
    hookCore.persistEvaluation(store, evaluation, {
      transport: "mcp",
      loadedSkillNames: ["serai-delegation"]
    });
    expect(evaluation.skillOutcomesReminder?.howTo).toContain("hub_hook_event");
  });

  it("emits no reminder when the spine inputs are not threaded (the pre-fix shape)", () => {
    const store = createRuntimeStore(createDemoDataset());
    const evaluation = stopEvaluation("hook_evt_thread_none");
    hookCore.persistEvaluation(store, evaluation);
    expect(evaluation.skillOutcomesReminder).toBeUndefined();
  });

  it("suppresses the reminder when outcomes were rated alongside the loads", () => {
    const store = createRuntimeStore(createDemoDataset());
    const evaluation = stopEvaluation("hook_evt_thread_rated");
    hookCore.persistEvaluation(store, evaluation, {
      transport: "cli",
      loadedSkillNames: ["serai-delegation"],
      skillOutcomes: [{ slug: "serai-delegation", outcome: "helped" }]
    });
    expect(evaluation.skillOutcomesReminder).toBeUndefined();
  });
});

describe("shared Skill Forge observation persistence", () => {
  function observation(id: string, sessionId: string) {
    return {
      ...createSkillForgeObservation({
        workspaceId: "ws_demo",
        projectId: "proj_serai",
        actorId: "agent_codex",
        sessionId,
        surface: "codex",
        eventName: "PostToolUse",
        task: "repeat the shared observation persistence workflow",
        toolName: "pnpm.test",
        signalKinds: ["tool-sequence"],
        sourceReceiptIds: []
      }),
      id,
      workflowFingerprint: "wf_shared_observation_persistence",
      summary: "Repeat the shared observation persistence workflow",
      embedding: [1, 0],
      createdAt: `2026-07-30T00:0${id.endsWith("a") ? "0" : id.endsWith("b") ? "1" : "2"}:00.000Z`
    };
  }

  it("mirror store persists the observation pending-only and skips the discarded re-aggregation", () => {
    vi.useFakeTimers();
    vi.setSystemTime(new Date("2026-07-30T01:00:00.000Z"));
    const dir = mkdtempSync(join(tmpdir(), "serai-mirror-forge-skip-"));
    try {
      const dataset = createDemoDataset();
      dataset.skillForgeObservations = [0, 1, 2].map((index) => ({
        ...observation(`obs_mirror_${index}`, `sess_mirror_${index}`),
        workflowFingerprint: "a".repeat(64), embedding: undefined, embeddingProvenance: undefined, mintInputHash: undefined
      }));
      dataset.skillForgeClusters = [];
      const mirror = new MirrorSnapshotStore(dataset, dir);
      const operations: string[] = [];
      const tracked = {
        capabilities: mirror.capabilities,
        appendSkillForgeObservation(item: Parameters<InMemoryHubStore["appendSkillForgeObservation"]>[0]) {
          operations.push("append");
          return mirror.appendSkillForgeObservation(item);
        },
        snapshot() { operations.push("aggregate snapshot"); return mirror.snapshot(); },
        appendSkillForgeCluster(item: Parameters<InMemoryHubStore["appendSkillForgeCluster"]>[0]) {
          operations.push("cluster"); return mirror.appendSkillForgeCluster(item);
        }
      };
      const pending = { ...dataset.skillForgeObservations[0]!, id: "obs_mirror_pending", sourceObservationId: "obs_mirror_pending" };
      hookCore.persistSkillForgeObservationOnStore(tracked, pending);
      expect(operations).toEqual(["append"]);
      expect(mirror.snapshot().skillForgeObservations).toEqual(dataset.skillForgeObservations);
      expect(mirror.snapshot().skillForgeClusters).toEqual([]);
      expect(readOutboxRecords(dir).map(({ method, args }) => ({ method, args }))).toEqual([
        { method: "appendSkillForgeObservation", args: [pending] }
      ]);
    } finally {
      vi.useRealTimers();
      rmSync(dir, { recursive: true, force: true });
    }
  });
  it.each(["in-memory", "jsonl"] as const)("non-mirror %s stores still aggregate after append in order", (backend) => {
    vi.useFakeTimers();
    vi.setSystemTime(new Date("2026-07-30T01:00:00.000Z"));
    const dir = mkdtempSync(join(tmpdir(), "serai-forge-order-"));
    try {
      const dataset = createDemoDataset();
      dataset.skillForgeObservations = [observation("obs_shared_a", "sess_shared_a"), observation("obs_shared_b", "sess_shared_b")];
      dataset.skillForgeClusters = [];
      const backing = backend === "jsonl" ? new JsonlHubStore(dataset, join(dir, "store.jsonl")) : new InMemoryHubStore(dataset);
      const operations: string[] = [];
      hookCore.persistSkillForgeObservationOnStore({
        capabilities: backing.capabilities,
        appendSkillForgeObservation(item) { operations.push("append"); return backing.appendSkillForgeObservation(item); },
        snapshot() { operations.push("snapshot"); return backing.snapshot(); },
        appendSkillForgeCluster(cluster) { operations.push("cluster"); return backing.appendSkillForgeCluster(cluster); }
      }, observation("obs_shared_c", "sess_shared_c"));
      expect(operations).toEqual(["append", "snapshot", "cluster"]);
      expect(backing.snapshot().skillForgeClusters[0]?.observationIds).toEqual(["obs_shared_a", "obs_shared_b", "obs_shared_c"]);
    } finally {
      vi.useRealTimers();
      rmSync(dir, { recursive: true, force: true });
    }
  });
  it("Stop keeps exactly one opportunistic aggregation and the cross-actor recommendation", () => {
    vi.useFakeTimers();
    vi.setSystemTime(new Date("2026-10-02T00:00:00.000Z"));
    const dir = mkdtempSync(join(tmpdir(), "serai-mirror-stop-forge-"));
    try {
      const dataset = createDemoDataset();
      dataset.skillForgeObservations = Array.from({ length: 6 }, (_, index) => ({
        ...observation(`obs_stop_${index}`, `sess_stop_${index}`),
        actorId: index % 2 ? "agent_readonly" : "agent_codex",
        workflowFingerprint: "a".repeat(64), summary: "shared cross actor deploy verify harden pnpm.test",
        createdAt: "2026-10-01T00:00:00.000Z"
      }));
      dataset.skillForgeClusters = [];
      dataset.receipts = [];
      const store = new MirrorSnapshotStore(dataset, dir);
      const operations: string[] = [];
      const clusterWrites: Array<{ id: string; receiptId: unknown; actorIds: string[] }> = [];
      const appendCluster = store.appendSkillForgeCluster.bind(store);
      store.appendSkillForgeCluster = (cluster) => {
        operations.push("cluster");
        clusterWrites.push({ id: cluster.id, receiptId: cluster.metadata?.crossActorRecommendationReceiptId, actorIds: cluster.actorIds });
        return appendCluster(cluster);
      };
      const appendObservation = store.appendSkillForgeObservation.bind(store);
      store.appendSkillForgeObservation = (item) => { operations.push("observation"); return appendObservation(item); };
      const pending = {
        ...dataset.skillForgeObservations[0]!, id: "obs_stop_pending", sourceObservationId: "obs_stop_pending",
        eventName: "Stop" as const, embedding: undefined, embeddingProvenance: undefined, mintInputHash: undefined
      };
      const evaluation: HookEvaluation = {
        decision: "record", reason: "stop recorded", skillForgeObservation: pending,
        event: {
          id: "hook_stop_single_aggregation", workspaceId: "ws_demo", projectId: "proj_serai",
          scope: "project", actorId: "agent_codex", surface: "codex", eventName: "Stop",
          decision: "record", reason: "stop recorded", createdAt: "2026-10-02T00:00:00.000Z"
        }
      };
      hookCore.persistEvaluation(store, evaluation);
      expect(evaluation.opportunisticSkillForgeAggregation).toMatchObject({ triggered: true, persisted: 1, crossActorRecommendations: 1 });
      // One aggregation write, then the emission marker on that same cluster (so a second actor's
      // Stop cannot emit the recommendation again), then the observation.
      expect(operations).toEqual(["cluster", "cluster", "observation"]);
      const receipts = readOutboxRecords(dir).filter(({ method }) => method === "appendReceipt");
      expect(receipts).toHaveLength(1);
      expect(clusterWrites[0]?.receiptId).toBeUndefined();
      expect(clusterWrites[1]).toEqual({
        id: clusterWrites[0]?.id, receiptId: (receipts[0]?.args[0] as { id: string }).id,
        actorIds: ["agent_codex", "agent_readonly"]
      });
      expect(receipts[0]?.args[0]).toMatchObject({
        metadata: { verdict: null, recommendedAction: "create-cross-actor-skill", actorCount: 2 }
      });
      expect(receipts[0]?.args[0]).not.toHaveProperty("metadata.actorIds");
      expect(JSON.stringify(receipts[0]?.args[0])).not.toContain('"actorIds"');
      expect(JSON.stringify(receipts[0]?.args[0])).not.toContain("agent_readonly");
    } finally {
      vi.useRealTimers();
      rmSync(dir, { recursive: true, force: true });
    }
  });
  it("appends the observation before snapshotting and persists clusters idempotently", () => {
    vi.useFakeTimers();
    vi.setSystemTime(new Date("2026-07-30T01:00:00.000Z"));
    try {
      const dataset = createDemoDataset();
      dataset.skillForgeObservations = [
        observation("obs_shared_a", "sess_shared_a"),
        observation("obs_shared_b", "sess_shared_b")
      ];
      dataset.skillForgeClusters = [];
      const backing = new InMemoryHubStore(dataset);
      const operations: string[] = [];
      const trackedStore = {
        appendSkillForgeObservation(item: Parameters<InMemoryHubStore["appendSkillForgeObservation"]>[0]) {
          operations.push(`observation:${item.id}`);
          return backing.appendSkillForgeObservation(item);
        },
        snapshot() {
          const snapshot = backing.snapshot();
          operations.push(`snapshot:${snapshot.skillForgeObservations.length}`);
          return snapshot;
        },
        appendSkillForgeCluster(item: Parameters<InMemoryHubStore["appendSkillForgeCluster"]>[0]) {
          operations.push(`cluster:${item.observationIds.join(",")}`);
          return backing.appendSkillForgeCluster(item);
        }
      };
      // Three distinct sessions, deliberately. Same-session repeats of one workflow fingerprint now
      // coalesce at ingest (packages/core/src/skill-forge/observation-ingest.ts), which is real
      // evidence-shaping, not a persistence-order concern: this case owns append-before-snapshot
      // ordering and cluster idempotency, so its fixture has to be three genuine evidence rows.
      // The coalescing itself is pinned by the sibling case below.
      const third = observation("obs_shared_c", "sess_shared_c");

      hookCore.persistSkillForgeObservationOnStore(trackedStore, third);

      expect(operations).toEqual([
        "observation:obs_shared_c",
        "snapshot:3",
        "cluster:obs_shared_a,obs_shared_b,obs_shared_c"
      ]);
      expect(backing.snapshot().skillForgeObservations).toHaveLength(3);
      expect(backing.snapshot().skillForgeClusters).toHaveLength(1);

      operations.length = 0;
      hookCore.persistSkillForgeObservationOnStore(trackedStore, third);

      expect(operations).toEqual([
        "observation:obs_shared_c",
        "snapshot:3",
        "cluster:obs_shared_a,obs_shared_b,obs_shared_c"
      ]);
      expect(backing.snapshot().skillForgeObservations).toHaveLength(3);
      expect(backing.snapshot().skillForgeClusters).toHaveLength(1);
    } finally {
      vi.useRealTimers();
    }
  });

  // W0.8 — the sibling of the case above: what a same-session REPEAT does on the hook ingest
  // entry point. `persistSkillForgeObservationOnStore` is the one seam every installed hook and
  // every CLI hook-event path funnels observations through, so the dedupe has to be observable
  // here and not only inside the store helper.
  it("folds a same-session repeat into its canonical row instead of inflating cluster evidence", () => {
    vi.useFakeTimers();
    vi.setSystemTime(new Date("2026-07-30T01:00:00.000Z"));
    try {
      const dataset = createDemoDataset();
      dataset.skillForgeObservations = [
        { ...observation("obs_repeat_a", "sess_repeat_a"), sourceReceiptIds: ["receipt_repeat_a"] },
        { ...observation("obs_repeat_b", "sess_repeat_b"), sourceReceiptIds: ["receipt_repeat_b"] }
      ];
      dataset.skillForgeClusters = [];
      const store = new InMemoryHubStore(dataset);
      const repeat = {
        ...observation("obs_repeat_c", "sess_repeat_b"),
        sourceReceiptIds: ["receipt_repeat_c"],
        createdAt: "2026-07-30T00:03:00.000Z"
      };

      hookCore.persistSkillForgeObservationOnStore(store, repeat);

      const observations = store.snapshot().skillForgeObservations;
      expect(observations.map((item) => item.id)).toEqual(["obs_repeat_a", "obs_repeat_b"]);
      const canonical = observations.find((item) => item.id === "obs_repeat_b")!;
      expect(canonical.metadata?.occurrenceCount).toBe(2);
      expect(canonical.metadata?.lastSeenAt).toBe("2026-07-30T00:03:00.000Z");
      // Provenance is unioned, never dropped: the swallowed emission carried its own tool-call
      // receipt, and a receipts-first hub cannot lose the pointer to it.
      expect(canonical.sourceReceiptIds).toEqual(["receipt_repeat_b", "receipt_repeat_c"]);
      // Two rows across two sessions is below SKILL_FORGE_CLUSTER_EVIDENCE_FLOOR (3 observations),
      // so the repeat must NOT manufacture a cluster.
      expect(store.snapshot().skillForgeClusters).toHaveLength(0);
    } finally {
      vi.useRealTimers();
    }
  });

  it("keeps a differing event name as separate evidence for the same workflow", () => {
    const dataset = createDemoDataset();
    dataset.skillForgeObservations = [observation("obs_event_a", "sess_event_shared")];
    dataset.skillForgeClusters = [];
    const store = new InMemoryHubStore(dataset);
    // `workflowFingerprint` hashes {surface, task, toolName, summary} and never the event name, so
    // without an explicit eventName clause a Stop emission would be swallowed by the PostToolUse
    // row — taking its signalKinds and its embedding-persist class with it.
    const stopEmission = {
      ...observation("obs_event_b", "sess_event_shared"),
      eventName: "Stop" as const,
      signalKinds: ["receipt-threshold" as const],
      createdAt: "2026-07-30T00:03:00.000Z"
    };

    hookCore.persistSkillForgeObservationOnStore(store, stopEmission);

    const observations = store.snapshot().skillForgeObservations;
    expect(observations.map((item) => item.id)).toEqual(["obs_event_a", "obs_event_b"]);
    expect(observations.map((item) => item.eventName)).toEqual(["PostToolUse", "Stop"]);
  });

  it("keeps installed-hook event then observation then cluster persistence order", () => {
    class OrderedStore extends InMemoryHubStore {
      readonly operations: string[] = [];

      override appendHookEvent(event: Parameters<InMemoryHubStore["appendHookEvent"]>[0]) {
        this.operations.push(`event:${event.id}`);
        return super.appendHookEvent(event);
      }

      override appendSkillForgeObservation(item: Parameters<InMemoryHubStore["appendSkillForgeObservation"]>[0]) {
        this.operations.push(`observation:${item.id}`);
        return super.appendSkillForgeObservation(item);
      }

      override appendSkillForgeCluster(item: Parameters<InMemoryHubStore["appendSkillForgeCluster"]>[0]) {
        this.operations.push(`cluster:${item.observationIds.join(",")}`);
        return super.appendSkillForgeCluster(item);
      }
    }

    const dataset = createDemoDataset();
    dataset.skillForgeObservations = [
      observation("obs_installed_a", "sess_installed_a"),
      observation("obs_installed_b", "sess_installed_b")
    ];
    dataset.skillForgeClusters = [];
    const store = new OrderedStore(dataset);
    // Distinct session for the same reason as the case above: this pins event→observation→cluster
    // write ORDER, so its three fixtures must survive ingest coalescing as three rows.
    const third = observation("obs_installed_c", "sess_installed_c");
    const evaluation = {
      decision: "record",
      reason: "post-tool recorded",
      event: {
        id: "hook_evt_installed_observation",
        workspaceId: "ws_demo",
        projectId: "proj_serai",
        scope: "project",
        actorId: "agent_codex",
        surface: "codex",
        sessionId: "sess_installed_c",
        eventName: "PostToolUse",
        decision: "record",
        reason: "post-tool recorded",
        createdAt: "2026-07-30T00:02:00.000Z"
      },
      skillForgeObservation: third
    } as HookEvaluation;

    hookCore.persistEvaluation(store, evaluation);

    expect(store.operations).toEqual([
      "event:hook_evt_installed_observation",
      "observation:obs_installed_c",
      "cluster:obs_installed_a,obs_installed_b,obs_installed_c"
    ]);
  });

  it("preserves append-first failure behavior when the aggregation snapshot fails", () => {
    const appendedObservations: string[] = [];
    const appendedClusters: string[] = [];
    const item = observation("obs_failure_order", "sess_failure_order");

    expect(() => hookCore.persistSkillForgeObservationOnStore({
      appendSkillForgeObservation(observationToAppend) {
        appendedObservations.push(observationToAppend.id);
        return observationToAppend;
      },
      snapshot() {
        throw new Error("snapshot unavailable");
      },
      appendSkillForgeCluster(cluster) {
        appendedClusters.push(cluster.id);
        return cluster;
      }
    }, item)).toThrow(/snapshot unavailable/);
    expect(appendedObservations).toEqual(["obs_failure_order"]);
    expect(appendedClusters).toEqual([]);
  });
});

// skills.continuous-learning.v1 D9 — bounded blocking Stop on claude-code. The default stays
// non-blocking (doctrine: closeout is a nudge); block_once is the opt-in exception whose block
// fires at most once per session, guarded by stop_hook_active AND the persisted marker.
describe("claude-code Stop closeout enforcement (block_once)", () => {
  let home: string;
  beforeAll(() => {
    home = mkdtempSync(join(tmpdir(), "serai-hook-enforce-"));
  });
  afterAll(() => {
    rmSync(home, { recursive: true, force: true });
  });
  const SESSION = "sess-cc-enforce";
  const ccFlags = () => ({
    surface: "claude-code",
    workspace: "ws_demo",
    project: "proj_serai",
    actor: "agent_codex",
    homeDir: home
  });

  /**
   * autoskill-0912 D11: "loaded but unrated" no longer blocks a Stop — the hub records what it
   * observed (`closeoutBasis: "observed"`). The ONE surviving block condition is a loaded skill
   * whose own named tool then FAILED with no rating, so every block assertion below seeds it.
   */
  function withUnratedLinkedFailure<T extends ReturnType<typeof createDemoDataset>>(dataset: T): T {
    dataset.skills.push({
      id: "skill_serai_delegation",
      workspaceId: "ws_demo",
      projectId: "proj_serai",
      scope: "project",
      name: "Serai Delegation",
      description: "Delegate a lane, then github.push_branch the result.",
      triggerReason: "delegation lanes",
      status: "active",
      origin: "human",
      sourceReceiptIds: [],
      evidence: {},
      draftContent: "Run github.push_branch once the lane reports green.",
      createdAt: "2026-07-15T00:00:00.000Z",
      updatedAt: "2026-07-15T00:00:00.000Z"
    } as Parameters<typeof dataset.skills.push>[0]);
    dataset.receipts.push({
      id: "rcpt_cc_push_failed",
      workspaceId: "ws_demo",
      projectId: "proj_serai",
      actorId: "agent_codex",
      sessionId: SESSION,
      toolName: "github.push_branch",
      riskLevel: "write",
      inputHash: "hash_cc_push",
      status: "failed",
      startedAt: "2026-07-16T08:00:30.000Z",
      completedAt: "2026-07-16T08:00:30.000Z"
    } as Parameters<typeof dataset.receipts.push>[0]);
    return dataset;
  }

  function enforcementDataset(mode?: unknown) {
    const dataset = createDemoDataset();
    if (mode !== undefined) {
      const workspace = dataset.workspaces.find((item) => item.id === "ws_demo");
      if (!workspace) throw new Error("demo dataset missing ws_demo");
      workspace.settings = { ...(workspace.settings ?? {}), skillForge: { closeoutEnforcement: mode } };
    }
    // The session's load evidence lives in hook-event metadata (the Claude Code Stop payload
    // carries no loaded_skill_names) — seed a PostToolUse load under the exact session scope.
    dataset.hookEvents.push({
      id: "hook_evt_cc_load",
      workspaceId: "ws_demo",
      projectId: "proj_serai",
      scope: "project",
      actorId: "agent_codex",
      surface: "claude-code",
      sessionId: SESSION,
      eventName: "PostToolUse",
      decision: "record",
      reason: "tool recorded",
      createdAt: "2026-07-16T08:00:00.000Z",
      metadata: { loadedSkillNames: ["serai-delegation"] }
    } as Parameters<typeof dataset.hookEvents.push>[0], {
      id: "hook_evt_cc_work_after_load",
      workspaceId: "ws_demo",
      projectId: "proj_serai",
      scope: "project",
      actorId: "agent_codex",
      surface: "claude-code",
      sessionId: SESSION,
      eventName: "PostToolUse",
      decision: "record",
      reason: "work recorded after skill load",
      createdAt: "2026-07-16T08:01:00.000Z",
      metadata: {}
    } as Parameters<typeof dataset.hookEvents.push>[0]);
    return dataset;
  }

  async function runStop(store: ReturnType<typeof createRuntimeStore>, payloadJson: string) {
    const flags = ccFlags();
    const scope = await resolveAuthenticatedScope(store, "hook-stop", flags, { bestEffort: true });
    return resolveHarnessHookOutput(store, {
      command: "hook-stop",
      surface: "claude-code",
      scope,
      payload: parseHarnessHookPayload(payloadJson),
      flags
    });
  }
  async function runPreCompact(store: ReturnType<typeof createRuntimeStore>, payloadJson: string) {
    const flags = ccFlags();
    const scope = await resolveAuthenticatedScope(store, "hook-precompact", flags, { bestEffort: true });
    return resolveHarnessHookOutput(store, {
      command: "hook-precompact",
      surface: "claude-code",
      scope,
      payload: parseHarnessHookPayload(payloadJson),
      flags
    });
  }
  const stopPayload = (extra: Record<string, unknown> = {}) => JSON.stringify({ session_id: SESSION, ...extra });
  /**
   * autoskill-0912 D11: what the agent actually SEES at a non-blocking Stop. It used to be the
   * ~300-character `--skillOutcomes '[{"slug":…,"outcome":"helped|…"}]'` prefill; it is now the
   * observed report plus one correction verb, and it names no session id at all.
   */
  const expectRenderedReminder = (out: { stdout: string; exitCode: number }) => {
    expect(out.exitCode).toBe(0);
    const body = JSON.parse(out.stdout) as { hookSpecificOutput?: { hookEventName?: string; additionalContext?: string } };
    expect(body.hookSpecificOutput?.hookEventName).toBe("Stop");
    const context = body.hookSpecificOutput?.additionalContext ?? "";
    expect(context).toContain("Serai closeout reminder:");
    expect(context).toContain("skills: serai-delegation loaded");
    expect(context).toContain("hub skill rate <slug> misled|stale");
    for (const ceremony of ["--skillOutcomes", "helped", `--session ${SESSION}`]) {
      expect(context, `rendered Stop still teaches ${ceremony}`).not.toContain(ceremony);
    }
    return context;
  };

  it("stays non-blocking under the default remind mode and renders the computed ratings reminder", async () => {
    vi.useFakeTimers();
    vi.setSystemTime(new Date("2026-07-16T08:02:00.000Z"));
    try {
      const store = createRuntimeStore(enforcementDataset());
      const out = await runStop(store, stopPayload());
      const additionalContext = expectRenderedReminder(out);
      expect(additionalContext).toContain("Skill Forge aggregation:");
      expect(countTokens(additionalContext, "mixed")).toBeLessThanOrEqual(400);
    } finally {
      vi.useRealTimers();
    }
  });

  // Regression (2026-08-13, operator-reported): under the default remind mode the ratings reminder
  // re-fired on EVERY subsequent Stop of a session that had already rated its skills, so a closed-out
  // session kept being asked to close out. The debt is once-per-session, not once-per-Stop.
  it("stops reminding once the session has rated its outcomes", async () => {
    vi.useFakeTimers();
    vi.setSystemTime(new Date("2026-07-16T08:02:00.000Z"));
    try {
      const store = createRuntimeStore(enforcementDataset());

      const rating = await runStop(store, stopPayload({
        skill_outcomes: [{ slug: "serai-delegation", outcome: "helped" }]
      }));
      expect(rating.exitCode).toBe(0);
      // Durable satisfaction evidence — this is what a later Stop reads to know the debt is paid.
      const satisfaction = store.snapshot();
      const satisfiedDurably =
        satisfaction.skillOutcomeEvents.some((event) => event.sessionId === SESSION) ||
        satisfaction.hookEvents.some((event) =>
          event.sessionId === SESSION && event.metadata?.closeoutEnforcement === "satisfied"
        );
      expect(satisfiedDurably).toBe(true);

      const afterRating = await runStop(store, stopPayload());
      expect(afterRating.exitCode).toBe(0);
      expect(afterRating.stdout).toBe("");
    } finally {
      vi.useRealTimers();
    }
  });

  // Regression (live 2026-08-14, session 5eaf4b96): the same-store case above was already covered,
  // but every installed hook is a FRESH process reading a lagging local mirror — the rating that
  // paid the debt lived in the outbox/durable store, not in this process's snapshot. The reminder
  // re-fired on three consecutive Stops. A store that reports satisfaction through its bounded
  // point read must silence the reminder even when its own snapshot shows the debt unpaid.
  it("stops reminding when only the store's session point read knows the debt is paid", async () => {
    vi.useFakeTimers();
    vi.setSystemTime(new Date("2026-07-16T08:02:00.000Z"));
    try {
      const store = createRuntimeStore(enforcementDataset());
      // Precondition: this process's snapshot carries NO satisfaction evidence for the session.
      expect(store.snapshot().skillOutcomeEvents.some((event) => event.sessionId === SESSION)).toBe(false);
      expect(store.snapshot().hookEvents.some((event) =>
        event.sessionId === SESSION && event.metadata?.closeoutEnforcement === "satisfied"
      )).toBe(false);

      (store as typeof store & { readSessionCloseoutSignals: () => Promise<unknown> }).readSessionCloseoutSignals =
        async () => ({
          authoritative: true,
          blockedMarkerPresent: false,
          satisfiedMarkerPresent: true,
          ratedOutcomesPresent: true
        });

      const out = await runStop(store, stopPayload());
      expect(out.exitCode).toBe(0);
      expect(out.stdout).toBe("");
    } finally {
      vi.useRealTimers();
    }
  });

  it("control: the same fresh process still reminds when the point read reports nothing", async () => {
    vi.useFakeTimers();
    vi.setSystemTime(new Date("2026-07-16T08:02:00.000Z"));
    try {
      const store = createRuntimeStore(enforcementDataset());
      (store as typeof store & { readSessionCloseoutSignals: () => Promise<unknown> }).readSessionCloseoutSignals =
        async () => ({
          authoritative: false,
          blockedMarkerPresent: false,
          satisfiedMarkerPresent: false,
          ratedOutcomesPresent: false
        });

      expectRenderedReminder(await runStop(store, stopPayload()));
    } finally {
      vi.useRealTimers();
    }
  });

  it("fails closed when every durable closeout-evidence replica is unavailable", async () => {
    const store = createRuntimeStore(enforcementDataset());
    (store as typeof store & { readSessionCloseoutSignals: () => Promise<unknown> }).readSessionCloseoutSignals =
      async () => {
        throw new SessionCloseoutEvidenceUnavailableError("both evidence replicas are corrupt");
      };

    const out = await runStop(store, stopPayload());
    expect(out.exitCode).toBe(1);
    expect(out.stdout).toBe("");
    expect(out.stderr).toContain("both evidence replicas are corrupt");
  });

  it("keeps ordinary transient closeout point-read failures non-blocking", async () => {
    const store = createRuntimeStore(enforcementDataset());
    (store as typeof store & { readSessionCloseoutSignals: () => Promise<unknown> }).readSessionCloseoutSignals =
      async () => {
        throw new Error("temporary point-read outage");
      };

    expectRenderedReminder(await runStop(store, stopPayload()));
  });

  it("block_once blocks the first Stop with an instructive reason and persists the marker", async () => {
    const store = createRuntimeStore(withUnratedLinkedFailure(enforcementDataset("block_once")));
    const out = await runStop(store, stopPayload());
    expect(out.exitCode).toBe(0);
    const body = JSON.parse(out.stdout) as { decision?: string; reason?: string };
    expect(body.decision).toBe("block");
    expect(body.reason).toContain("serai-delegation \u2192 github.push_branch failed");
    // The ceremony is gone: one verb the agent owns, no JSON array, no scope flags.
    expect(body.reason).toContain("hub skill rate <slug> misled|stale");
    expect(body.reason).not.toContain("--skillOutcomes");
    expect(body.reason).not.toContain("helped");
    const stopEvent = store.snapshot().hookEvents.find(
      (event) => event.eventName === "Stop" && event.sessionId === SESSION
    );
    expect(stopEvent?.metadata?.closeoutEnforcement).toBe("blocked");
  });

  it("keeps block_once record-only while active yolo applies to the session", async () => {
    const store = createRuntimeStore(withUnratedLinkedFailure(enforcementDataset("block_once")));
    store.applyMode({
      workspaceId: "ws_demo",
      projectId: "proj_serai",
      actorId: "agent_codex",
      surface: "claude-code",
      mode: "yolo",
      scope: "session",
      sessionId: SESSION
    });

    const out = await runStop(store, stopPayload());
    expect(out.exitCode).toBe(0);
    const body = out.stdout ? JSON.parse(out.stdout) as { decision?: string } : {};
    expect(body.decision).not.toBe("block");
    const stopEvent = store.snapshot().hookEvents.find(
      (event) => event.eventName === "Stop" && event.sessionId === SESSION
    );
    expect(stopEvent?.metadata?.closeoutEnforcement).not.toBe("blocked");
  });

  it("defers a preload-only first boundary without satisfying the debt, then blocks after later work", async () => {
    const dataset = enforcementDataset("block_once");
    dataset.hookEvents = dataset.hookEvents.filter((event) => event.id !== "hook_evt_cc_work_after_load");
    const store = createRuntimeStore(dataset);

    const first = await runStop(store, stopPayload());
    expect(first.stdout).toBe("");
    const firstStop = store.snapshot().hookEvents.find(
      (event) => event.eventName === "Stop" && event.sessionId === SESSION
    );
    expect(firstStop?.metadata?.closeoutEnforcement).toBeUndefined();

    store.appendHookEvent({
      id: "hook_evt_cc_later_work",
      workspaceId: "ws_demo",
      projectId: "proj_serai",
      scope: "project",
      actorId: "agent_codex",
      surface: "claude-code",
      sessionId: SESSION,
      eventName: "PostToolUse",
      decision: "record",
      reason: "work after preload",
      createdAt: "2026-07-16T08:01:00.000Z",
      metadata: {}
    } as Parameters<typeof store.appendHookEvent>[0]);
    withUnratedLinkedFailure(store.snapshot());

    const second = await runStop(store, stopPayload());
    expect(JSON.parse(second.stdout)).toMatchObject({ decision: "block" });
  });

  it("the second Stop of the same session passes (persisted marker bounds the block)", async () => {
    const store = createRuntimeStore(withUnratedLinkedFailure(enforcementDataset("block_once")));
    const first = await runStop(store, stopPayload());
    expect(JSON.parse(first.stdout).decision).toBe("block");
    const second = await runStop(store, stopPayload());
    expectRenderedReminder(second);
  });

  it("treats a satisfied marker for the explicit session as authoritative across actor and surface bindings", async () => {
    const satisfiedElsewhere = {
      id: "hook_evt_explicit_session_satisfied_elsewhere",
      workspaceId: "ws_demo",
      projectId: "proj_serai",
      scope: "project",
      actorId: "agent_claude",
      surface: "codex",
      sessionId: SESSION,
      eventName: "Stop",
      decision: "record",
      reason: "manual closeout paid explicit session debt",
      createdAt: "2026-07-16T08:02:00.000Z",
      metadata: { closeoutEnforcement: "satisfied" }
    };
    const dataset = withUnratedLinkedFailure(enforcementDataset("block_once"));
    dataset.hookEvents.push(satisfiedElsewhere as Parameters<typeof dataset.hookEvents.push>[0]);
    const store = createRuntimeStore(dataset);

    const out = await runStop(store, stopPayload());

    // The session's debt is already paid, so BOTH pressure channels go quiet: no block (the
    // marker is authoritative across the actor/surface binding that recorded it) and no ratings
    // reminder (the closeout is once-per-session debt, not a per-Stop ritual — re-firing it after
    // the rating landed is what made the reminder loop forever).
    expect(out.exitCode).toBe(0);
    expect(out.stdout).toBe("");

    // Control: the satisfied marker is what did the work. Without it the same session blocks.
    const unsatisfied = createRuntimeStore(withUnratedLinkedFailure(enforcementDataset("block_once")));
    const blocked = await runStop(unsatisfied, stopPayload());
    expect(JSON.parse(blocked.stdout)).toMatchObject({ decision: "block" });
  });

  // STOP-REM-1 (2026-09-18): this case used to assert the ratings reminder still RENDERED on a
  // re-fire, as the proxy for "did not block". The advisory reminder leaves on
  // `additionalContext`, which Claude Code answers as a NEW turn — rendering it on a re-fire is
  // exactly what sustained the observed Stop loop. The invariant this case exists for is
  // unchanged and is now asserted directly (no block decision), plus the re-wake bound.
  it("emits nothing on a stop_hook_active re-fire", async () => {
    const store = createRuntimeStore(enforcementDataset("block_once"));
    const out = await runStop(store, stopPayload({ stop_hook_active: true }));
    expect(out.exitCode).toBe(0);
    expect(out.stdout).not.toContain('"decision":"block"');
    expect(out.stdout).toBe("");
  });

  // The case above runs on a fixture with no armed block condition, so "did not block" was free.
  // Arm it: guard 1 is what keeps the re-fire unblocked, proved by the control that blocks.
  it("never blocks a stop_hook_active re-fire even when the block condition is armed", async () => {
    const store = createRuntimeStore(withUnratedLinkedFailure(enforcementDataset("block_once")));
    const out = await runStop(store, stopPayload({ stop_hook_active: true }));
    expect(out.exitCode).toBe(0);
    expect(out.stdout).toBe("");

    const control = createRuntimeStore(withUnratedLinkedFailure(enforcementDataset("block_once")));
    const blocked = await runStop(control, stopPayload());
    expect(JSON.parse(blocked.stdout)).toMatchObject({ decision: "block" });
  });

  /**
   * STOP-REM-1 end to end on the advisory path: the default remind mode owes this session a
   * reminder, and the hub renders it on the FIRST Stop. Claude Code answers that
   * `additionalContext` as a new turn, which ends, which fires Stop again with
   * `stop_hook_active: true` — and that Stop must say nothing, or the loop never terminates.
   */
  it("bounds the advisory Stop reminder to one turn on a stop_hook_active re-fire", async () => {
    vi.useFakeTimers();
    vi.setSystemTime(new Date("2026-07-16T08:02:00.000Z"));
    try {
      const reFired = await runStop(
        createRuntimeStore(enforcementDataset()),
        stopPayload({ stop_hook_active: true })
      );
      expect(reFired.exitCode).toBe(0);
      expect(reFired.stdout).toBe("");

      // Control: the identical payload with the flag false is the session's FIRST Stop, and it
      // still gets its one reminder — the bound is one turn, not zero.
      const firstStop = await runStop(
        createRuntimeStore(enforcementDataset()),
        stopPayload({ stop_hook_active: false })
      );
      expectRenderedReminder(firstStop);
    } finally {
      vi.useRealTimers();
    }
  });

  it("payload outcomes clear the debt on the blocking path too", async () => {
    const store = createRuntimeStore(enforcementDataset("block_once"));
    const out = await runStop(store, stopPayload({ skill_outcomes: [{ slug: "serai-delegation", outcome: "helped" }] }));
    expect(out.stdout).toBe("");
    expect(out.exitCode).toBe(0);
  });

  it("sessionless Stop stays non-blocking because block_once cannot be bounded", async () => {
    const dataset = enforcementDataset("block_once");
    const loadEvent = dataset.hookEvents.find((event) => event.id === "hook_evt_cc_load");
    if (!loadEvent) throw new Error("test fixture missing loaded-skill event");
    loadEvent.sessionId = undefined;
    const store = createRuntimeStore(dataset);
    const out = await runStop(store, JSON.stringify({}));
    expect(out.stdout).toBe("");
    expect(out.exitCode).toBe(0);
  });

  it.each([
    ["Stop", runStop],
    ["PreCompact", runPreCompact]
  ] as const)("sessionless %s refuses ratings but persists the lifecycle event", async (eventName, runLifecycle) => {
    const store = createRuntimeStore(enforcementDataset());
    const before = store.snapshot();
    const counts = {
      usage: before.skillUsage.length,
      outcomes: before.skillOutcomeEvents.length,
      attribution: before.skillAttributionEvents.length
    };

    const out = await runLifecycle(store, JSON.stringify({
      skill_outcomes: [{ slug: "serai-skill-forge", outcome: "helped" }]
    }));

    expect(out.exitCode).toBe(0);
    expect(out.stderr).toContain(`ignored skill_outcomes at ${eventName}`);
    expect(out.stderr).toContain("no session_id");
    const after = store.snapshot();
    expect(after.skillUsage).toHaveLength(counts.usage);
    expect(after.skillOutcomeEvents).toHaveLength(counts.outcomes);
    expect(after.skillAttributionEvents).toHaveLength(counts.attribution);
    expect(after.hookEvents.some((event) => event.eventName === eventName && event.sessionId === undefined)).toBe(true);
  });

  it.each([
    ["Stop", runStop],
    ["PreCompact", runPreCompact]
  ] as const)("session-scoped %s preserves rating persistence", async (eventName, runLifecycle) => {
    const store = createRuntimeStore(enforcementDataset());
    const before = store.snapshot();
    const counts = {
      outcomes: before.skillOutcomeEvents.length,
      attribution: before.skillAttributionEvents.length
    };
    const out = await runLifecycle(store, stopPayload({
      skill_outcomes: [{ slug: "serai-skill-forge", outcome: "helped" }]
    }));

    expect(out.exitCode).toBe(0);
    expect(out.stderr).toBeUndefined();
    const after = store.snapshot();
    expect(after.skillOutcomeEvents.length).toBe(counts.outcomes + 1);
    expect(after.skillAttributionEvents.length).toBeGreaterThan(counts.attribution);
    expect(after.hookEvents.some((event) => event.eventName === eventName && event.sessionId === SESSION)).toBe(true);
  });

  it("off stays non-blocking", async () => {
    const store = createRuntimeStore(enforcementDataset("off"));
    const out = await runStop(store, stopPayload());
    expect(out.stdout).toBe("");
    expect(out.exitCode).toBe(0);
  });

  it("malformed settings fail open to remind (non-blocking)", async () => {
    const store = createRuntimeStore(enforcementDataset("hard_block"));
    const out = await runStop(store, stopPayload());
    expectRenderedReminder(out);
  });

  /**
   * DEC0924-C-NEW-2 through the surface that produced 257 of 257 live fact-bearing closeouts: the
   * installed claude-code `hook-stop`. The core suite drives `evaluateHookEvent` directly; this pins
   * that the CLI path (hydration diet, local overlay, deferral, bounded eligibility) still delivers
   * the observed rows to the store, exactly once, under every enforcement mode, and never a rating.
   */
  describe("observed closeout evidence through the CLI Stop", () => {
    const SKILL_ID = "skill_serai_delegation";
    function withDelegationSkill<T extends ReturnType<typeof createDemoDataset>>(dataset: T): T {
      if (!dataset.skills.some((skill) => skill.id === SKILL_ID)) {
        dataset.skills.push({
          id: SKILL_ID,
          workspaceId: "ws_demo",
          projectId: "proj_serai",
          scope: "project",
          name: "Serai Delegation",
          description: "Delegate a lane, then github.push_branch the result.",
          triggerReason: "delegation lanes",
          status: "active",
          origin: "human",
          sourceReceiptIds: [],
          evidence: {},
          draftContent: "Run github.push_branch once the lane reports green.",
          createdAt: "2026-07-15T00:00:00.000Z",
          updatedAt: "2026-07-15T00:00:00.000Z"
        } as Parameters<typeof dataset.skills.push>[0]);
      }
      return dataset;
    }
    const observed = (store: ReturnType<typeof createRuntimeStore>) => store.snapshot().skillAttributionEvents
      .filter((event) => event.skillId === SKILL_ID && event.metadata?.evidenceKind === "observed");
    const sessionRatings = (store: ReturnType<typeof createRuntimeStore>) => store.snapshot().skillOutcomeEvents
      .filter((event) => event.sessionId === SESSION);

    it.each(["off", "remind", "block_once"] as const)(
      "persists the observed pair once under %s, writes no rating, and leaves the Stop output unchanged",
      async (mode) => {
        vi.useFakeTimers();
        vi.setSystemTime(new Date("2026-07-16T08:02:00.000Z"));
        try {
          const store = createRuntimeStore(withDelegationSkill(enforcementDataset(mode)));

          const first = await runStop(store, stopPayload());
          expect(first.exitCode).toBe(0);
          if (mode === "off") expect(first.stdout).toBe("");
          else expectRenderedReminder(first);
          expect(observed(store).map((event) => event.eventKind).sort()).toEqual(["application", "verified_outcome"]);
          for (const event of observed(store)) {
            expect(event.sessionId).toBe(SESSION);
            expect(event.metadata).not.toHaveProperty("outcome");
            expect(event.polarity).toBe("neutral");
          }
          expect(sessionRatings(store)).toEqual([]);

          vi.setSystemTime(new Date("2026-07-16T08:03:00.000Z"));
          const second = await runStop(store, stopPayload());
          expect(second.exitCode).toBe(0);
          expect(observed(store)).toHaveLength(2);
          expect(sessionRatings(store)).toEqual([]);
        } finally {
          vi.useRealTimers();
        }
      }
    );

    it("keeps the pre-existing block_once linked-failure block and still records the failure as an observation", async () => {
      vi.useFakeTimers();
      vi.setSystemTime(new Date("2026-07-16T08:02:00.000Z"));
      try {
        const store = createRuntimeStore(withUnratedLinkedFailure(enforcementDataset("block_once")));

        const out = await runStop(store, stopPayload());

        const body = JSON.parse(out.stdout) as { decision?: string; reason?: string };
        expect(body.decision).toBe("block");
        expect(body.reason).toContain("serai-delegation → github.push_branch failed");
        const outcome = observed(store).find((event) => event.eventKind === "verified_outcome");
        expect(outcome?.polarity).toBe("neutral");
        expect(outcome?.metadata).toMatchObject({ observation: "linked-failure", linkedFailure: { toolName: "github.push_branch" } });
        expect(sessionRatings(store)).toEqual([]);
      } finally {
        vi.useRealTimers();
      }
    });

    /**
     * FU1 (wave-vq-0924): the one verdict the Stop asks for, for a skill the gardener repaired and
     * awaits ratings on. Driven through the real CLI Stop so the rendered text, the block protocol
     * and the persisted once-per-session marker are the ones the installed hook produces.
     */
    function withAwaitingRepair<T extends ReturnType<typeof createDemoDataset>>(dataset: T): T {
      dataset.skillImprovements = [...(dataset.skillImprovements ?? []), {
        id: "skill_improve_serai_delegation",
        workspaceId: "ws_demo",
        projectId: "proj_serai",
        scope: "project",
        skillId: SKILL_ID,
        skillName: "Serai Delegation",
        sources: [{
          kind: "low-effectiveness",
          detail: "recorded outcomes indicate review is needed (misled 3, stale 1)",
          verification: {
            checkedAt: "2026-07-10T00:00:00.000Z",
            result: "pending-outcome-window",
            detail: "Low-effectiveness needs future outcome data after the repair before it can be confirmed.",
            pendingUntil: "2026-07-24T00:00:00.000Z"
          }
        }],
        verdict: null,
        status: "resolved",
        resolvedAt: "2026-07-10T00:00:00.000Z",
        createdAt: "2026-07-01T00:00:00.000Z",
        updatedAt: "2026-07-10T00:00:00.000Z"
      }];
      return dataset;
    }
    const ASK = "repaired skill awaits a verdict (only if you used it): hub skill rate serai-delegation helped|neutral|misled|stale";
    const askMarkers = (store: ReturnType<typeof createRuntimeStore>) => store.snapshot().hookEvents
      .filter((event) => event.sessionId === SESSION && event.eventName === "Stop")
      .map((event) => event.metadata?.skillRepairConfirmationAsked)
      .filter((asked) => asked !== undefined);
    const stopContext = (out: { stdout: string }) => out.stdout
      ? (JSON.parse(out.stdout) as { hookSpecificOutput?: { additionalContext?: string } }).hookSpecificOutput?.additionalContext ?? ""
      : "";

    it("asks for a repaired skill's verdict once through the real CLI Stop, and never as a block", async () => {
      vi.useFakeTimers();
      vi.setSystemTime(new Date("2026-07-16T08:02:00.000Z"));
      try {
        const store = createRuntimeStore(withAwaitingRepair(withDelegationSkill(enforcementDataset("remind"))));

        const first = await runStop(store, stopPayload());

        expect(first.exitCode).toBe(0);
        expect(JSON.parse(first.stdout)).not.toHaveProperty("decision");
        const context = stopContext(first);
        expect(context).toContain(ASK);
        // The correction sentence is still the final reminder line.
        const reminderLines = context.split("\n").filter((line) => !line.startsWith("Skill Forge aggregation:"));
        expect(reminderLines.at(-1)).toContain("correct it only if wrong: hub skill rate <slug> misled|stale");
        expect(askMarkers(store)).toEqual([["serai-delegation"]]);
        expect(sessionRatings(store)).toEqual([]);
        // B-SKILLEV-ASK-CAP: the delivered ask is also the first entry of this actor's history.
        const history = store.snapshot().skillUsage.find((record) => record.skillId === SKILL_ID)?.metadata?.repairConfirmationAsks as
          Record<string, { repairKey: string; asks: Array<{ sessionId: string }> }> | undefined;
        expect(history?.agent_codex?.repairKey).toBe("skill_improve_serai_delegation:2026-07-10T00:00:00.000Z");
        expect(history?.agent_codex?.asks.map((ask) => ask.sessionId)).toEqual([SESSION]);

        vi.setSystemTime(new Date("2026-07-16T08:03:00.000Z"));
        const second = await runStop(store, stopPayload());
        expect(second.exitCode).toBe(0);
        expect(stopContext(second)).not.toContain("helped");
        expect(askMarkers(store)).toEqual([["serai-delegation"]]);
      } finally {
        vi.useRealTimers();
      }
    });

    it("asks nothing under off, and nothing for a worked skill that awaits no repair confirmation", async () => {
      vi.useFakeTimers();
      vi.setSystemTime(new Date("2026-07-16T08:02:00.000Z"));
      try {
        const off = createRuntimeStore(withAwaitingRepair(withDelegationSkill(enforcementDataset("off"))));
        expect((await runStop(off, stopPayload())).stdout).toBe("");
        expect(askMarkers(off)).toEqual([]);

        const plain = createRuntimeStore(withDelegationSkill(enforcementDataset("remind")));
        expectRenderedReminder(await runStop(plain, stopPayload()));
        expect(askMarkers(plain)).toEqual([]);
      } finally {
        vi.useRealTimers();
      }
    });

    it("asks about a repaired skill loaded after the session's first closeout, once, through the real CLI Stop (review D4)", async () => {
      vi.useFakeTimers();
      vi.setSystemTime(new Date("2026-07-16T08:02:00.000Z"));
      try {
        const dataset = withDelegationSkill(enforcementDataset("remind"));
        const repaired = { ...dataset.skills.find((item) => item.id === SKILL_ID)!, id: "skill_serai_repaired", name: "Serai Repaired" };
        dataset.skills.push(repaired);
        const awaiting = withAwaitingRepair(createDemoDataset()).skillImprovements.at(-1)!;
        dataset.skillImprovements = [...(dataset.skillImprovements ?? []), { ...awaiting, id: "skill_improve_serai_repaired", skillId: repaired.id, skillName: repaired.name }];
        const store = createRuntimeStore(dataset);

        // Stop 1: only serai-delegation (nothing to confirm) was loaded — the report, no ask.
        const first = await runStop(store, stopPayload());
        expect(stopContext(first)).toContain("skills: serai-delegation loaded");
        expect(stopContext(first)).not.toContain("helped");
        expect(askMarkers(store)).toEqual([]);

        // The repaired skill loads mid-session and governed work follows it.
        for (const [id, at, metadata] of [
          ["hook_evt_cc_load_repaired", "2026-07-16T08:03:00.000Z", { loadedSkillNames: ["serai-repaired"] }],
          ["hook_evt_cc_work_after_repaired", "2026-07-16T08:04:00.000Z", {}]
        ] as const) {
          store.appendHookEvent({
            id,
            workspaceId: "ws_demo",
            projectId: "proj_serai",
            scope: "project",
            actorId: "agent_codex",
            surface: "claude-code",
            sessionId: SESSION,
            eventName: "PostToolUse",
            decision: "record",
            reason: "fixture",
            createdAt: at,
            metadata
          } as Parameters<typeof store.appendHookEvent>[0]);
        }
        vi.setSystemTime(new Date("2026-07-16T08:05:00.000Z"));
        const second = await runStop(store, stopPayload());

        expect(second.exitCode).toBe(0);
        expect(JSON.parse(second.stdout)).not.toHaveProperty("decision");
        expect(stopContext(second)).toContain(
          "repaired skill awaits a verdict (only if you used it): hub skill rate serai-repaired helped|neutral|misled|stale"
        );
        expect(askMarkers(store)).toEqual([["serai-repaired"]]);
        expect(sessionRatings(store)).toEqual([]);

        vi.setSystemTime(new Date("2026-07-16T08:06:00.000Z"));
        const third = await runStop(store, stopPayload());
        expect(stopContext(third)).not.toContain("helped");
        expect(askMarkers(store)).toEqual([["serai-repaired"]]);
      } finally {
        vi.useRealTimers();
      }
    });

    it.each(["codex", "hermes"] as const)(
      "does not mark the ask on a %s harness Stop, which the CLI answers with empty output (review D5)",
      async (surface) => {
        vi.useFakeTimers();
        vi.setSystemTime(new Date("2026-07-16T08:02:00.000Z"));
        try {
          const dataset = withAwaitingRepair(withDelegationSkill(enforcementDataset("remind")));
          dataset.hookEvents = dataset.hookEvents.map((event) => event.sessionId === SESSION ? { ...event, surface } : event);
          const store = createRuntimeStore(dataset);
          const flags = { ...ccFlags(), surface, harness: true };
          const scope = await resolveAuthenticatedScope(store, "hook-stop", flags, { bestEffort: true });

          const out = await resolveHarnessHookOutput(store, {
            command: "hook-stop",
            surface,
            scope,
            payload: parseHarnessHookPayload(stopPayload({ cwd: home })),
            flags
          });

          expect(out.stdout).toBe("");
          expect(askMarkers(store)).toEqual([]);
        } finally {
          vi.useRealTimers();
        }
      }
    );

    // B-SKILLEV-ASK-CAP NIT(1): a bare codex hook-stop (no --harness, a payload with no harness
    // telemetry) is answered with empty stdout too, but carried nothing the core could tell that from,
    // so it spent the session's ask unseen.
    it.each(["codex", "hermes"] as const)(
      "does not mark the ask on a bare %s hook-stop with no harness telemetry",
      async (surface) => {
        vi.useFakeTimers();
        vi.setSystemTime(new Date("2026-07-16T08:02:00.000Z"));
        try {
          const dataset = withAwaitingRepair(withDelegationSkill(enforcementDataset("remind")));
          dataset.hookEvents = dataset.hookEvents.map((event) => event.sessionId === SESSION ? { ...event, surface } : event);
          const store = createRuntimeStore(dataset);
          const flags = { ...ccFlags(), surface };
          const scope = await resolveAuthenticatedScope(store, "hook-stop", flags, { bestEffort: true });

          const out = await resolveHarnessHookOutput(store, {
            command: "hook-stop",
            surface,
            scope,
            payload: parseHarnessHookPayload(stopPayload()),
            flags
          });

          expect(out.stdout).toBe("");
          expect(askMarkers(store)).toEqual([]);
          const usage = store.snapshot().skillUsage.find((record) => record.skillId === SKILL_ID);
          expect(usage?.metadata?.repairConfirmationAsks).toBeUndefined();
        } finally {
          vi.useRealTimers();
        }
      }
    );

    it("keeps the ask out of a block_once block and out of a re-fired Stop, spending it on neither", async () => {
      vi.useFakeTimers();
      vi.setSystemTime(new Date("2026-07-16T08:02:00.000Z"));
      try {
        const store = createRuntimeStore(withAwaitingRepair(withUnratedLinkedFailure(enforcementDataset("block_once"))));

        const blocked = await runStop(store, stopPayload());
        const body = JSON.parse(blocked.stdout) as { decision?: string; reason?: string };
        expect(body.decision).toBe("block");
        expect(body.reason).not.toContain("helped");
        expect(askMarkers(store)).toEqual([]);

        vi.setSystemTime(new Date("2026-07-16T08:02:30.000Z"));
        const refired = await runStop(store, stopPayload({ stop_hook_active: true }));
        expect(refired.stdout).toBe("");
        expect(askMarkers(store)).toEqual([]);
      } finally {
        vi.useRealTimers();
      }
    });
  });
});

// dogfood C2: a stale ~/.serai/agent.json actorId (or a wrong --actor) used to throw a
// hard "conflicts with resolved agent token actor" error, forcing a "drop --actor and
// retry" loop. The agent token is authoritative for identity, so resolveAuthenticatedScope
// must WARN and proceed with the token-resolved actor instead of hard-failing.
describe("resolveAuthenticatedScope agent-token actor conflict (dogfood C2)", () => {
  it("warns and keeps the token-resolved actor instead of hard-failing on a conflicting --actor", async () => {
    const TOKEN = "sat_FAKE_TEST_TOKEN_c2_xxxxxxxxxxxxxxxxxxxx";
    // A demo enrollment for agent_codex whose secret hash matches our token, so the
    // file-based agent-token path resolves the session identity to agent_codex.
    const dataset = createDemoDataset();
    const enrollment = dataset.agentEnrollments[0];
    if (!enrollment) throw new Error("demo dataset is missing the seeded agent enrollment");
    enrollment.agentId = "agent_codex";
    enrollment.tokenHash = hashSecret(TOKEN);
    enrollment.status = "claimed";
    enrollment.claimedBy = "user_avenox";
    enrollment.claimedWorkspaceId = "ws_demo";
    const store = createRuntimeStore(dataset);
    const tmpHome = mkdtempSync(join(tmpdir(), "serai-c2-"));

    // actorFlagWasProvided()/surfaceFlagWasProvided() read process.argv; the file-based
    // token path reads SERAI_AGENT_TOKEN. Force both for this in-process call, restore after.
    const savedArgv = process.argv;
    const savedAgentToken = process.env.SERAI_AGENT_TOKEN;
    const savedHubToken = process.env.SERAI_HUB_TOKEN;
    process.argv = [...savedArgv, "--actor", "--surface"];
    process.env.SERAI_AGENT_TOKEN = TOKEN;
    delete process.env.SERAI_HUB_TOKEN;
    const stderrSpy = vi.spyOn(process.stderr, "write").mockReturnValue(true);
    try {
      const scope = await resolveAuthenticatedScope(
        store,
        "identify-agent",
        {
          workspace: "ws_demo",
          project: "proj_serai",
          actor: "agent_claude_code",
          surface: "codex",
          homeDir: tmpHome,
          projectRoot: tmpHome
        },
        {}
      );
      // The token actor wins — a conflicting --actor must NOT throw and must NOT swap identity.
      expect(scope.actorId).toBe("agent_codex");
      const warned = stderrSpy.mock.calls.map((call) => String(call[0])).join("");
      expect(warned).toContain("does not match the resolved agent token actor");
      expect(warned).toContain("agent_claude_code");
    } finally {
      stderrSpy.mockRestore();
      process.argv = savedArgv;
      if (savedAgentToken === undefined) delete process.env.SERAI_AGENT_TOKEN;
      else process.env.SERAI_AGENT_TOKEN = savedAgentToken;
      if (savedHubToken === undefined) delete process.env.SERAI_HUB_TOKEN;
      else process.env.SERAI_HUB_TOKEN = savedHubToken;
      rmSync(tmpHome, { recursive: true, force: true });
    }
  });
});

// A-2: the binding PreToolUse hook persists its decision through the mirror outbox,
// which packages/core/src/store/mirror.ts calls "the durability boundary for
// hook-originated writes" — recordOutbox THROWS when the append cannot reach the
// durable local outbox. Before the fix, resolveHarnessPreTool's persist catch always
// returned the decision UNCHANGED, so a possibly-governed ALLOW survived even though its
// attempt record was lost. The fix fails closed: under BINDING posture a would-be allow
// becomes a DENY when the append boundary throws; advisory and active YOLO stay record-only
// (a plain allow and an advisory-allow both proceed); a deny stays a deny. We drive the REAL resolveHarnessPreTool against a
// real demo-seeded store whose append boundary throws the real outbox-durability error —
// no mocking of @serai/core internals.
describe("PreToolUse fails closed when the binding outbox append throws (A-2)", () => {
  let home: string;
  beforeAll(() => {
    home = mkdtempSync(join(tmpdir(), "serai-hook-core-outbox-"));
  });
  afterAll(() => {
    rmSync(home, { recursive: true, force: true });
  });

  const baseFlags = (extra: Record<string, unknown> = {}) => ({
    surface: "codex",
    workspace: "ws_demo",
    project: "proj_serai",
    actor: "agent_codex",
    homeDir: home,
    ...extra
  });

  // The exact failure shape the mirror store throws from recordOutbox (mirror.ts) when the
  // outbox append boundary cannot durably record a hook-originated write. We re-create that
  // failure at the store's append methods (appendReceipt / appendHookEvent) — the boundary
  // the mirror outbox capture wraps — rather than mocking any core internal. Everything else
  // (snapshot, capabilities, refresh, flush, the real classifier + posture funnel) is the
  // real store / real @serai/core.
  const OUTBOX_DURABILITY_ERROR = "Mirror outbox append failed for appendReceipt: ENOSPC: no space left on device";
  // `seams` / `thrown` default to the original outbox-append shape; the C2 cases below throw
  // other wordings (and a non-Error value) at other audit seams, including the flush.
  function storeWithThrowingOutboxAppend(
    dataset: ReturnType<typeof createDemoDataset>,
    options: { seams?: readonly string[]; thrown?: unknown; onThrow?: () => void } = {}
  ) {
    const real = createRuntimeStore(dataset);
    const seams = options.seams ?? ["appendReceipt", "appendHookEvent"];
    const thrown = "thrown" in options ? options.thrown : new Error(OUTBOX_DURABILITY_ERROR);
    return new Proxy(real as object, {
      get(target, prop, receiver) {
        if (typeof prop === "string" && seams.includes(prop)) {
          return () => {
            options.onThrow?.();
            throw thrown;
          };
        }
        const value = Reflect.get(target, prop, receiver);
        return typeof value === "function" ? value.bind(target) : value;
      }
    }) as ReturnType<typeof createRuntimeStore>;
  }

  async function run(store: ReturnType<typeof createRuntimeStore>, flags: Record<string, unknown>, payloadJson: string) {
    const scope = await resolveAuthenticatedScope(store as never, "hook-pretool", flags, { bestEffort: true });
    return resolveHarnessHookOutput(store as never, {
      command: "hook-pretool",
      surface: "codex",
      scope,
      payload: parseHarnessHookPayload(payloadJson),
      flags
    });
  }

  it("(a) BINDING: a would-be governed ALLOW becomes a DENY when the append boundary throws", async () => {
    // hub.get_context is a no-approval read-risk catalog tool: under binding posture it
    // resolves to a governed-allow that PERSISTS. With a healthy outbox this is exit 0
    // (allow). With the append boundary throwing, the pre-fix code returned that allow
    // UNCHANGED (the failing-before assertion); the fix downgrades it to the audit-failure
    // deny — which Codex renders as a binding block (exit 2).
    const store = storeWithThrowingOutboxAppend(createDemoDataset());
    const out = await run(store, baseFlags(), JSON.stringify({ tool_name: "hub.get_context" }));
    expect(out.exitCode).toBe(2);
    const decision = JSON.parse(out.stdout) as { decision?: string; reason?: string };
    expect(decision.decision).toBe("block");
    // The reason names the real cause (the audit write), not a hub outage: the hub was reachable
    // and classified the call.
    expect(decision.reason).toMatch(/could not durably record .*audit write failed/i);
  });

  // C2 (GPF salvage wave 1). The fail-closed branch used to match the literal
  // "Mirror outbox append failed" prefix, so an audit write that failed with ANY other wording —
  // a JSONL or Supabase append, a flush that never landed — left the binding allow standing even
  // though its attempt record was lost. The downgrade now keys on the audit-persist OUTCOME (the
  // append + flush step did not complete), so neither the wording nor the thrown type matters.
  it.each([
    { seam: "appendHookEvent", thrown: new Error("fixture persistence unavailable") },
    { seam: "flush", thrown: new Error("fixture flush rejected: upstream 503") },
    { seam: "appendHookEvent", thrown: "fixture non-Error rejection" }
  ])("(a2) BINDING: a $seam failure worded without the outbox prefix still becomes a DENY", async ({ seam, thrown }) => {
    let throws = 0;
    const store = storeWithThrowingOutboxAppend(createDemoDataset(), {
      seams: [seam],
      thrown,
      onThrow: () => { throws += 1; }
    });
    const out = await run(store, baseFlags(), JSON.stringify({ tool_name: "hub.get_context" }));
    // The seam really failed; otherwise the assertion below would pass for the wrong reason.
    expect(throws).toBeGreaterThan(0);
    expect(out.exitCode).toBe(2);
    const decision = JSON.parse(out.stdout) as { decision?: string; reason?: string };
    expect(decision.decision).toBe("block");
    expect(decision.reason).toMatch(/could not durably record .*audit write failed/i);
  });

  it("(a3) BINDING: a healthy audit write keeps the governed allow (the downgrade is failure-only)", async () => {
    const store = storeWithThrowingOutboxAppend(createDemoDataset(), { seams: [] });
    const out = await run(store, baseFlags(), JSON.stringify({ tool_name: "hub.get_context" }));
    expect(out.exitCode).toBe(0);
    expect(out.stdout).not.toContain("block");
  });

  it.each(["appendHookEvent", "flush"])("(d) active YOLO stays record-only after a generic %s failure", async (seam) => {
    const source = createRuntimeStore(createDemoDataset());
    const sessionId = `yolo-audit-${seam}`;
    source.applyMode({
      workspaceId: "ws_demo",
      projectId: "proj_serai",
      actorId: "agent_codex",
      surface: "codex",
      mode: "yolo",
      scope: "session",
      sessionId
    });
    let throws = 0;
    const store = storeWithThrowingOutboxAppend(source.snapshot(), {
      seams: [seam],
      thrown: new Error("fixture persistence unavailable"),
      onThrow: () => { throws += 1; }
    });
    const out = await run(
      store,
      baseFlags({ session: sessionId }),
      JSON.stringify({ session_id: sessionId, tool_name: "hub.get_context" })
    );
    expect(throws).toBeGreaterThan(0);
    expect(out.exitCode).toBe(0);
    expect(out.stdout).not.toContain("\"block\"");
  });

  it("(b) ADVISORY: an advisory-allow STAYS allow when the append boundary throws (never escalated)", async () => {
    // Under advisory posture github.push_branch (a governed write gate) downgrades to an
    // advisory-allow that PERSISTS. When the append boundary throws, advisory must NOT be
    // escalated to a deny — advisory means "Serai adds nothing, native permissions apply".
    // So this stays exit 0 (no block).
    const store = storeWithThrowingOutboxAppend(createDemoDataset());
    const out = await run(store, baseFlags({ enforcement: "advisory" }), JSON.stringify({ tool_name: "github.push_branch" }));
    expect(out.exitCode).toBe(0);
    expect(out.stdout).not.toContain("block");
  });

  // Review F1 (wave-vq-0924). The audit-failure downgrade is BINDING-only (d25a5812e). Routing
  // advisory through the outage funnel denied an opaque PLAIN allow (a no-approval read) while a
  // governed write's advisory-allow proceeded — an inversion. Advisory records and proceeds.
  it.each([
    { label: "a generic appendHookEvent failure", options: { seams: ["appendHookEvent"], thrown: new Error("fixture persistence unavailable") } },
    { label: "the mirror outbox wording", options: {} }
  ])("(b2) ADVISORY: a plain allow proceeds after $label, while binding denies the same call", async ({ options }) => {
    for (const enforcement of ["advisory", "binding"] as const) {
      let throws = 0;
      const store = storeWithThrowingOutboxAppend(createDemoDataset(), { ...options, onThrow: () => { throws += 1; } });
      const out = await run(store, baseFlags({ enforcement }), JSON.stringify({ tool_name: "hub.get_context" }));
      expect(throws).toBeGreaterThan(0);
      if (enforcement === "advisory") {
        expect(out.exitCode).toBe(0);
        expect(out.stdout).not.toContain("\"block\"");
      } else {
        expect(out.exitCode).toBe(2);
        expect((JSON.parse(out.stdout) as { decision?: string }).decision).toBe("block");
      }
    }
  });

  it("(c) a DENY stays a deny under both binding and advisory when the append boundary throws", async () => {
    // A secret-write guard binds under EVERY posture (raw credential writes are never
    // silently allowed). It persists, so the append boundary throws on it — but a deny is
    // already fail-closed, so the decision is unchanged: exit 2 block in both postures.
    for (const enforcement of [undefined, "advisory"] as const) {
      const store = storeWithThrowingOutboxAppend(createDemoDataset());
      const flags = enforcement ? baseFlags({ enforcement }) : baseFlags();
      const out = await run(
        store,
        flags,
        JSON.stringify({ tool_name: "Write", tool_input: { file_path: ".env" } })
      );
      expect(out.exitCode).toBe(2);
      const decision = JSON.parse(out.stdout) as { decision?: string; reason?: string };
      expect(decision.decision).toBe("block");
      expect(decision.reason).toMatch(/secret-bearing|vault/i);
    }
  });
});

describe("harness-hook-core mem0 helpers are the single mem0-host source", () => {
  it("re-exports the same function references as ./mem0-host (no divergent copy)", () => {
    // After the extraction, harness-hook-core kept byte-identical copies of these
    // three helpers. They are now re-exported from the single source, so the export
    // surface must be reference-identical to mem0-host's — not a forked duplicate.
    expect(hookCore.fetchMem0SearchHits).toBe(mem0Host.fetchMem0SearchHits);
    expect(hookCore.parseMem0SearchHits).toBe(mem0Host.parseMem0SearchHits);
    expect(hookCore.resolveMem0HostCredential).toBe(mem0Host.resolveMem0HostCredential);
  });

  it("resolveMem0HostCredential gates on the vault://mem0/ credentialRef prefix", () => {
    const savedSerai = process.env.SERAI_MEM0_API_KEY;
    const savedMem0 = process.env.MEM0_API_KEY;
    try {
      process.env.SERAI_MEM0_API_KEY = "sk-FAKE_TEST_TOKEN_xxxxxxxxxxxxxxxxxxxxx";
      delete process.env.MEM0_API_KEY;
      expect(hookCore.resolveMem0HostCredential("vault://mem0/default")).toBe(
        "sk-FAKE_TEST_TOKEN_xxxxxxxxxxxxxxxxxxxxx"
      );
      expect(hookCore.resolveMem0HostCredential("vault://other/default")).toBeUndefined();
      expect(hookCore.resolveMem0HostCredential(undefined)).toBeUndefined();
    } finally {
      if (savedSerai === undefined) delete process.env.SERAI_MEM0_API_KEY;
      else process.env.SERAI_MEM0_API_KEY = savedSerai;
      if (savedMem0 === undefined) delete process.env.MEM0_API_KEY;
      else process.env.MEM0_API_KEY = savedMem0;
    }
  });
});

// F3 sibling (security audit 2026-07-06): the harness hook auth path must bind a hub JWT to its
// project claim exactly like the dispatch path (apps/cli/src/index.ts authenticateRequest). This
// scope drives PreToolUse policy evaluation AND persistence, so a project-scoped token must not
// act in a different project (explicit disagreement = reject) nor workspace-global (--global =
// reject); when the caller omits --project — or carries only a config-derived ambient project —
// the token claim is authoritative. All in-process against a real demo-seeded store.
describe("harness-hook-core binds hub JWTs to their project claim (F3 sibling)", () => {
  const F3_SECRET = "hook-core-f3-project-binding-secret-xxxxxxxx";
  let home: string;
  let savedSecret: string | undefined;
  let savedRuntimeMode: string | undefined;
  beforeAll(() => {
    home = mkdtempSync(join(tmpdir(), "serai-hook-core-jwt-"));
    savedSecret = process.env.SERAI_HUB_TOKEN_SECRET;
    savedRuntimeMode = process.env.SERAI_RUNTIME_MODE;
    process.env.SERAI_RUNTIME_MODE = "demo";
    process.env.SERAI_HUB_TOKEN_SECRET = F3_SECRET;
  });
  afterAll(() => {
    rmSync(home, { recursive: true, force: true });
    if (savedSecret === undefined) delete process.env.SERAI_HUB_TOKEN_SECRET;
    else process.env.SERAI_HUB_TOKEN_SECRET = savedSecret;
    if (savedRuntimeMode === undefined) delete process.env.SERAI_RUNTIME_MODE;
    else process.env.SERAI_RUNTIME_MODE = savedRuntimeMode;
  });

  const mintToken = (projectId?: string) =>
    createHubToken({
      secret: F3_SECRET,
      userId: "user_avenox",
      workspaceId: "ws_demo",
      projectId,
      actorId: "agent_codex",
      expiresInSeconds: 900
    }).token;

  const jwtFlags = (token: string, overrides: Record<string, unknown> = {}) => ({
    surface: "codex",
    workspace: "ws_demo",
    actor: "agent_codex",
    homeDir: home,
    projectRoot: home,
    hubToken: token,
    ...overrides
  });

  /** Simulates an EXPLICIT caller flag: projectFlagWasProvided() reads process.argv, so a
   *  flags-object value alone is AMBIENT (config-derived), not an explicit override. */
  async function withArgvFlag<T>(arg: string, run: () => Promise<T>): Promise<T> {
    process.argv.push(arg);
    try {
      return await run();
    } finally {
      const index = process.argv.lastIndexOf(arg);
      if (index >= 0) process.argv.splice(index, 1);
    }
  }

  it("rejects an EXPLICIT --project that disagrees with the token's project claim", async () => {
    const store = createRuntimeStore(createDemoDataset());
    const flags = jwtFlags(mintToken("proj_serai"), { project: "proj_avenoxos" });
    await withArgvFlag("--project=proj_avenoxos", async () => {
      await expect(resolveAuthenticatedScope(store, "hook-pretool", flags, { bestEffort: true }))
        .rejects.toThrow(/^Hub token project mismatch: token is bound to proj_serai, but repository\/CLI scope resolves proj_avenoxos\.$/);
    });
  });

  it("accepts an EXPLICIT --project that matches the token's project claim", async () => {
    const store = createRuntimeStore(createDemoDataset());
    const flags = jwtFlags(mintToken("proj_serai"), { project: "proj_serai" });
    await withArgvFlag("--project=proj_serai", async () => {
      const scope = await resolveAuthenticatedScope(store, "hook-pretool", flags, { bestEffort: true });
      expect(scope.projectId).toBe("proj_serai");
      expect(scope.workspaceId).toBe("ws_demo");
    });
  });

  it("derives the effective project from the token claim when --project is omitted", async () => {
    // Pre-fix the hook kept the caller/flags project (undefined here) and verified the token
    // with { workspaceId, actorId } only, so the claim never constrained the decision scope.
    const store = createRuntimeStore(createDemoDataset());
    const scope = await resolveAuthenticatedScope(store, "hook-pretool", jwtFlags(mintToken("proj_serai")), { bestEffort: true });
    expect(scope.projectId).toBe("proj_serai");
    expect(scope.workspaceId).toBe("ws_demo");
    expect(scope.actorId).toBe("agent_codex");
  });

  it("an AMBIENT flags.project (config-derived, not on argv) yields to the token claim", async () => {
    // Wired hooks can carry a project merged from .serai/config.json. That is not an explicit
    // caller override, so the token-bound project wins for policy + persistence scope.
    const store = createRuntimeStore(createDemoDataset());
    const flags = jwtFlags(mintToken("proj_serai"), { project: "proj_avenoxos" });
    const scope = await resolveAuthenticatedScope(store, "hook-pretool", flags, { bestEffort: true });
    expect(scope.projectId).toBe("proj_serai");
  });

  it("rejects --global for a project-scoped hub JWT", async () => {
    const store = createRuntimeStore(createDemoDataset());
    const flags = jwtFlags(mintToken("proj_serai"), { global: true });
    await expect(resolveAuthenticatedScope(store, "hook-pretool", flags, { bestEffort: true }))
      .rejects.toThrow(/^--global conflicts with hub token project proj_serai\. Use a workspace-scoped hub token for global commands\.$/);
  });

  it("keeps a workspace-scoped hub JWT on an explicit flag matching its durable project", async () => {
    const store = createRuntimeStore(createDemoDataset());
    const flags = jwtFlags(mintToken(undefined), { project: "proj_serai" });
    await withArgvFlag("--project=proj_serai", async () => {
      const scope = await resolveAuthenticatedScope(store, "hook-pretool", flags, { bestEffort: true });
      expect(scope.projectId).toBe("proj_serai");
    });
  });

  it("rejects a workspace-scoped JWT used outside its durable enrollment project", async () => {
    const store = createRuntimeStore(createDemoDataset());
    const flags = jwtFlags(mintToken(undefined), { project: "proj_avenoxos" });
    await withArgvFlag("--project=proj_avenoxos", async () => {
      await expect(resolveAuthenticatedScope(store, "hook-pretool", flags, { bestEffort: true }))
        .rejects.toThrow("Hub token durable project binding changed.");
    });
  });

  it("a binding rejection surfaces through the hook's fail-closed channel, never a crash", async () => {
    // resolveHarnessHook wraps scope resolution in the same catch that handles any bad hub
    // token (renderHarnessInternalError): on the codex surface a PreToolUse internal-error
    // "ask" renders as a binding block (exit 2), so governed calls stay fail-closed while the
    // hook never throws or prints a stack trace.
    const store = createRuntimeStore(createDemoDataset());
    const flags = jwtFlags(mintToken("proj_serai"), { global: true });
    const { out } = await resolveHarnessHook(store, {
      command: "hook-pretool",
      flags,
      readStdin: async () => JSON.stringify({ tool_name: "github.push_branch" })
    });
    expect(out.exitCode).toBe(2);
    const body = JSON.parse(out.stdout) as { decision?: string; reason?: string };
    expect(body.decision).toBe("block");
    expect(body.reason).toContain("--global conflicts with hub token project proj_serai");
  });

  it("bound repo rejects matching explicit sibling workspace/project before hook context or persistence", async () => {
    const repoRoot = mkdtempSync(join(tmpdir(), "serai-hook-core-f3-bound-repo-"));
    const sibling = {
      workspaceId: "ws_f3_sibling",
      projectId: "proj_f3_sibling",
      actorId: "agent_f3_sibling"
    };
    try {
      mkdirSync(join(repoRoot, ".git"), { recursive: true });
      mkdirSync(join(repoRoot, ".serai"), { recursive: true });
      writeFileSync(
        join(repoRoot, ".serai", "config.json"),
        `${JSON.stringify({ workspace: "ws_demo", project: "proj_serai", schemaVersion: 1 })}\n`,
        "utf8"
      );

      const dataset = createDemoDataset();
      const createdAt = new Date().toISOString();
      dataset.workspaces.push({
        id: sibling.workspaceId,
        ownerId: "user_avenox",
        slug: "f3-sibling",
        name: "F3 sibling workspace",
        defaultSharingMode: "private",
        createdAt
      });
      dataset.members.push({
        id: "member_f3_sibling_owner",
        workspaceId: sibling.workspaceId,
        userId: "user_avenox",
        role: "owner",
        status: "active",
        createdAt
      });
      dataset.projects.push({
        id: sibling.projectId,
        workspaceId: sibling.workspaceId,
        ownerId: "user_avenox",
        slug: "f3-sibling-project",
        name: "F3 sibling project",
        createdAt
      });
      dataset.actors.push({
        id: sibling.actorId,
        workspaceId: sibling.workspaceId,
        projectId: sibling.projectId,
        ownerId: "user_avenox",
        surface: "codex",
        label: "F3 sibling actor",
        displayName: "F3 sibling actor",
        runtimeFamily: "coding-agent",
        connectionMode: "cli",
        capabilities: ["context-read", "receipt-write"]
      });
      const store = createRuntimeStore(dataset);
      const snapshotBefore = JSON.stringify(store.snapshot());
      const token = createHubToken({
        secret: F3_SECRET,
        userId: "user_avenox",
        workspaceId: sibling.workspaceId,
        projectId: sibling.projectId,
        actorId: sibling.actorId,
        expiresInSeconds: 900
      }).token;
      const flags = jwtFlags(token, {
        workspace: sibling.workspaceId,
        project: sibling.projectId,
        actor: sibling.actorId,
        projectRoot: repoRoot
      });

      await withArgvFlag(`--workspace=${sibling.workspaceId}`, async () => {
        await withArgvFlag(`--project=${sibling.projectId}`, async () => {
          const { out, mirrorScope } = await resolveHarnessHook(store, {
            command: "hook-pretool",
            flags,
            readStdin: async () => JSON.stringify({
              cwd: repoRoot,
              tool_name: "github.push_branch"
            })
          });
          expect(out.exitCode).toBe(2);
          const body = JSON.parse(out.stdout) as { decision?: string; reason?: string; additionalContext?: unknown };
          expect(body.decision).toBe("block");
          expect(body.reason).toContain(
            `--workspace ${sibling.workspaceId} conflicts with repo binding workspace ws_demo. ` +
            "Repository-local config is authoritative; re-run `hub connect` to change it."
          );
          expect(body.additionalContext).toBeUndefined();
          expect(mirrorScope).toBeUndefined();
        });
      });

      expect(JSON.stringify(store.snapshot())).toBe(snapshotBefore);
    } finally {
      rmSync(repoRoot, { recursive: true, force: true });
    }
  });
});

describe("session closeout point-read and satisfied-marker regressions", () => {
  const SESSION = "sess-closeout-point-read";
  let home: string;

  beforeAll(() => {
    home = mkdtempSync(join(tmpdir(), "serai-hook-closeout-point-read-"));
  });
  afterAll(() => {
    rmSync(home, { recursive: true, force: true });
  });

  function closeoutDataset() {
    const dataset = createDemoDataset();
    const workspace = dataset.workspaces.find((item) => item.id === "ws_demo");
    if (!workspace) throw new Error("demo dataset missing ws_demo");
    workspace.settings = { ...(workspace.settings ?? {}), skillForge: { closeoutEnforcement: "block_once" } };
    dataset.hookEvents.push({
      id: "hook_evt_point_read_load",
      workspaceId: "ws_demo",
      projectId: "proj_serai",
      scope: "project",
      actorId: "agent_codex",
      surface: "claude-code",
      sessionId: SESSION,
      eventName: "PostToolUse",
      decision: "record",
      reason: "tool recorded",
      createdAt: new Date().toISOString(),
      metadata: { loadedSkillNames: ["serai-delegation"] }
    } as Parameters<typeof dataset.hookEvents.push>[0]);
    return dataset;
  }

  async function runLifecycle(eventName: "Stop" | "PreCompact", extra: Record<string, unknown> = {}) {
    const store = createRuntimeStore(closeoutDataset());
    const flags = {
      surface: "claude-code",
      workspace: "ws_demo",
      project: "proj_serai",
      actor: "agent_codex",
      homeDir: home
    };
    const command = eventName === "Stop" ? "hook-stop" : "hook-precompact";
    const scope = await resolveAuthenticatedScope(store, command, flags, { bestEffort: true });
    const out = await resolveHarnessHookOutput(store, {
      command,
      surface: "claude-code",
      scope,
      payload: parseHarnessHookPayload(JSON.stringify({ session_id: SESSION, ...extra })),
      flags
    });
    return { store, out };
  }

  it("uses authoritative session point-read signals when the prior marker is absent from the hydrated snapshot", async () => {
    const store = createRuntimeStore(closeoutDataset());
    const readSignals = vi.fn(async () => ({
      authoritative: true,
      blockedMarkerPresent: true,
      satisfiedMarkerPresent: false,
      ratedOutcomesPresent: false
    }));
    (store as typeof store & { readSessionCloseoutSignals: typeof readSignals }).readSessionCloseoutSignals = readSignals;
    const flags = {
      surface: "claude-code",
      workspace: "ws_demo",
      project: "proj_serai",
      actor: "agent_codex",
      homeDir: home
    };
    const scope = await resolveAuthenticatedScope(store, "hook-stop", flags, { bestEffort: true });

    const out = await resolveHarnessHookOutput(store, {
      command: "hook-stop",
      surface: "claude-code",
      scope,
      payload: parseHarnessHookPayload(JSON.stringify({ session_id: SESSION })),
      flags
    });

    expect(out.stdout).toBe("");
    expect(readSignals).toHaveBeenCalledWith({ workspaceId: "ws_demo", sessionId: SESSION });
  });

  it.each(["Stop", "PreCompact"] as const)("persists a satisfied marker for a rated %s closeout", async (eventName) => {
    const { store, out } = await runLifecycle(eventName, {
      skill_outcomes: [{ slug: "serai-skill-forge", outcome: "helped" }]
    });

    expect(out.exitCode).toBe(0);
    const event = store.snapshot().hookEvents.find((item) => item.eventName === eventName && item.sessionId === SESSION);
    expect(event?.metadata?.closeoutEnforcement).toBe("satisfied");
  });

  it("pins a later lifecycle hook to the surface established at SessionStart", async () => {
    const sessionId = "sess_surface_drift_regression";
    const dataset = createDemoDataset();
    dataset.hookEvents.push({
      id: "hook_evt_surface_drift_session_start",
      workspaceId: "ws_demo",
      projectId: "proj_serai",
      scope: "project",
      actorId: "agent_claude_code",
      surface: "claude-code",
      sessionId,
      eventName: "SessionStart",
      decision: "record",
      reason: "session established by Claude Code",
      createdAt: "2026-08-17T12:00:00.000Z"
    } as Parameters<typeof dataset.hookEvents.push>[0]);
    const store = createRuntimeStore(dataset);
    const { out, surface } = await resolveHarnessHook(store, {
      command: "hook-stop",
      flags: {
        surface: "codex",
        workspace: "ws_demo",
        project: "proj_serai",
        homeDir: home,
        projectRoot: home
      },
      readStdin: async () => JSON.stringify({ session_id: sessionId })
    });

    expect(out.exitCode).toBe(0);
    expect(surface).toBe("claude-code");
    expect(store.snapshot().hookEvents).toContainEqual(expect.objectContaining({
      actorId: "agent_claude_code",
      surface: "claude-code",
      sessionId,
      eventName: "Stop"
    }));
  });

  it("keys the session surface pin on the fleet scope, not the hosting harness payload session", async () => {
    // Regression: in a detached fleet lane the payload carries the HOSTING harness's native
    // session id while every hook event persists under fleetHookScope().sessionId (the lane's
    // --session). Keying the pin on payload.sessionId made a Codex lane inherit its Claude host's
    // surface, overriding both the explicit --surface codex AND the lane's own codex history.
    const laneSession = "sess_serai_fleet_lane";
    const nativeParentSession = "sess_native_claude_parent";
    const dataset = createDemoDataset();
    dataset.hookEvents.push({
      id: "hook_evt_fleet_lane_session_start",
      workspaceId: "ws_demo",
      projectId: "proj_serai",
      scope: "project",
      actorId: "agent_codex",
      surface: "codex",
      sessionId: laneSession,
      eventName: "SessionStart",
      decision: "record",
      reason: "lane established by Codex",
      createdAt: "2026-08-17T12:00:00.000Z"
    } as Parameters<typeof dataset.hookEvents.push>[0]);
    dataset.hookEvents.push({
      id: "hook_evt_fleet_native_parent_session_start",
      workspaceId: "ws_demo",
      projectId: "proj_serai",
      scope: "project",
      actorId: "agent_claude_code",
      surface: "claude-code",
      sessionId: nativeParentSession,
      eventName: "SessionStart",
      decision: "record",
      reason: "host session established by Claude Code",
      createdAt: "2026-08-17T12:00:00.000Z"
    } as Parameters<typeof dataset.hookEvents.push>[0]);
    const store = createRuntimeStore(dataset);
    vi.stubEnv("SERAI_FLEET_MANIFEST", join(home, "fleet-manifest.json"));
    try {
      const { out, surface } = await resolveHarnessHook(store, {
        command: "hook-stop",
        flags: {
          surface: "codex",
          session: laneSession,
          workspace: "ws_demo",
          project: "proj_serai",
          homeDir: home,
          projectRoot: home
        },
        readStdin: async () => JSON.stringify({ session_id: nativeParentSession })
      });

      expect(out.exitCode).toBe(0);
      expect(surface).toBe("codex");
      expect(store.snapshot().hookEvents).toContainEqual(expect.objectContaining({
        surface: "codex",
        sessionId: laneSession,
        eventName: "Stop"
      }));
    } finally {
      vi.unstubAllEnvs();
    }
  });

  it("names the actual lifecycle hook in the --strictSurface mismatch error", async () => {
    const sessionId = "sess_strict_surface_message";
    const dataset = createDemoDataset();
    dataset.hookEvents.push({
      id: "hook_evt_strict_surface_session_start",
      workspaceId: "ws_demo",
      projectId: "proj_serai",
      scope: "project",
      actorId: "agent_claude_code",
      surface: "claude-code",
      sessionId,
      eventName: "SessionStart",
      decision: "record",
      reason: "session established by Claude Code",
      createdAt: "2026-08-17T12:00:00.000Z"
    } as Parameters<typeof dataset.hookEvents.push>[0]);
    const store = createRuntimeStore(dataset);
    const { out } = await resolveHarnessHook(store, {
      command: "hook-stop",
      flags: {
        surface: "codex",
        strictSurface: true,
        workspace: "ws_demo",
        project: "proj_serai",
        homeDir: home,
        projectRoot: home
      },
      readStdin: async () => JSON.stringify({ session_id: sessionId })
    });

    expect(out.exitCode).toBe(1);
    expect(out.stderr).toContain("but hook-stop requested codex");
    expect(out.stderr).not.toContain("hook-start requested");
  });
});

describe("SessionStart governed proxy advertisement", () => {
  let home: string;

  beforeAll(() => {
    home = mkdtempSync(join(tmpdir(), "serai-hook-proxy-advertisement-"));
  });
  afterAll(() => {
    rmSync(home, { recursive: true, force: true });
  });

  function datasetWithProxies(count = 1) {
    const dataset = createDemoDataset();
    for (let index = 0; index < count; index += 1) {
      dataset.mcpConnections.push({
        id: `conn-${index}`,
        workspaceId: "ws_demo",
        projectId: "proj_serai",
        scope: "project",
        ownerId: "user_avenox",
        name: `connection-${index}`,
        transport: "stdio",
        enabled: true,
        createdAt: "2026-07-16T00:00:00.000Z"
      });
      dataset.tools.push({
        id: `tool_session_proxy_${index}`,
        workspaceId: "ws_demo",
        projectId: "proj_serai",
        scope: "project",
        provider: "manual",
        connectionId: `conn-${index}`,
        providerToolSlug: `tool-${index}`,
        name: `github.issue_${index}`,
        namespace: "github",
        description: `Create issue ${index}.`,
        riskLevel: "write",
        requiresApproval: true,
        status: "active",
        inputSchema: { type: "object", properties: { title: { type: "string" } } }
      });
    }
    return dataset;
  }

  const scope = (surface: "claude-code" | "codex") => ({
    workspaceId: "ws_demo",
    projectId: "proj_serai",
    actorId: "agent_codex",
    surface
  });

  it("advertises at most eight always-callable governed passthroughs within 300 tokens", () => {
    const advertisement = buildSessionStartProxyAdvertisement(
      createRuntimeStore(datasetWithProxies(12)),
      scope("claude-code")
    );
    const lines = advertisement.split("\n");

    expect(lines.filter((line) => line.startsWith("call: hub_invoke_tool("))).toHaveLength(8);
    expect(advertisement).not.toContain("call via the serai MCP server:");
    expect(advertisement).toContain('connectionRef:"conn-0"');
    expect(advertisement).toContain('providerToolName:"tool-0"');
    expect(advertisement).toContain(`${HUB_INVOKE_TOOL_INPUT_FIELD}:{...}`);
    expect(advertisement).not.toContain("arguments:{...}");
    expect(countTokens(advertisement, "mixed")).toBeLessThanOrEqual(SESSION_START_PROXY_ADVERTISEMENT_MAX_TOKENS);
  });

  it("injects nothing when the catalog has zero eligible proxies or advertisement reads fail", () => {
    const baseline = buildSessionStartProxyAdvertisement(createRuntimeStore(createDemoDataset()), scope("claude-code"));
    const failed = buildSessionStartProxyAdvertisement({ snapshot: () => { throw new Error("store unavailable"); } }, scope("claude-code"));

    expect(baseline).toBe("");
    expect(failed).toBe(baseline);
  });

  it("keeps a zero-eligible SessionStart free of proxy advertisement noise", async () => {
    const store = createRuntimeStore(createDemoDataset());
    const surface = "claude-code" as const;
    const flags = { surface, workspace: "ws_demo", project: "proj_serai", actor: "agent_codex", homeDir: home };
    const authenticated = await resolveAuthenticatedScope(store, "hook-start", flags, { bestEffort: true });
    const out = await resolveHarnessHookOutput(store, {
      command: "hook-start",
      surface,
      scope: authenticated,
      payload: parseHarnessHookPayload(JSON.stringify({ source: "startup" })),
      flags
    });

    expect(out.stdout).not.toContain("call via the serai MCP server:");
    expect(out.stdout).not.toContain("call: hub_invoke_tool(");
  });

  it("renders the same proxy calls in Claude Code additionalContext and Codex SessionStart stdout", async () => {
    const expected = buildSessionStartProxyAdvertisement(createRuntimeStore(datasetWithProxies(2)), scope("codex"));
    const observed: string[] = [];
    for (const surface of ["claude-code", "codex"] as const) {
      const store = createRuntimeStore(datasetWithProxies(2));
      const flags = { surface, workspace: "ws_demo", project: "proj_serai", actor: "agent_codex", homeDir: home };
      const authenticated = await resolveAuthenticatedScope(store, "hook-start", flags, { bestEffort: true });
      const out = await resolveHarnessHookOutput(store, {
        command: "hook-start",
        surface,
        scope: authenticated,
        payload: parseHarnessHookPayload(JSON.stringify({ source: "startup" })),
        flags
      });
      const body = JSON.parse(out.stdout) as { hookSpecificOutput?: { additionalContext?: string } };
      const context = body.hookSpecificOutput?.additionalContext ?? "";
      expect(out.exitCode).toBe(0);
      expect(context).toContain(expected);
      observed.push(context.slice(context.indexOf("call: hub_invoke_tool(")));
    }

    expect(observed[1]).toContain(expected);
    expect(observed[0]).toContain(expected);
  });
});

describe("UserPromptSubmit mirror approval parse reuse", () => {
  it.each(["decideApproval", "element replacement"] as const)(
    "renders disk-equivalent approvals after %s changes a row in place",
    async (mutation) => {
      const root = mkdtempSync(join(tmpdir(), "serai-hook-approval-mutation-"));
      const savedCacheDir = process.env.SERAI_CACHE_DIR;
      const scope = { workspaceId: "ws_demo", projectId: "proj_serai" };
      vi.useFakeTimers();
      vi.setSystemTime(new Date("2026-10-02T00:00:00.000Z"));
      try {
        process.env.SERAI_CACHE_DIR = root;
        const dataset = createDemoDataset();
        const base = dataset.approvals[0];
        if (!base) throw new Error("Demo dataset must include an approval.");
        dataset.approvals = [{ ...base, status: "pending", requestedAt: "2026-10-01T00:00:00.000Z", expiresAt: "2026-10-01T00:00:00.000Z" }];
        persistMirrorSnapshot(root, dataset, scope);
        const store = new MirrorSnapshotStore(createEmptyDataset(), root, { expectedScope: scope });
        const approvals = store.snapshot().approvals;
        const row = approvals[0]!;
        // The row is aged past its TTL on purpose (that is what the staleness line reports). A lapsed
        // pending approval can no longer be GRANTED (B-C3-LAPSED-APPROVAL-DECISION), so the store's own
        // in-place mutation here is the decision that is still allowed on it: a rejection.
        if (mutation === "decideApproval") store.decideApproval({
          ...scope, actorId: "agent_codex", approvalId: row.id, decision: "rejected",
          decidedBy: "user_avenox", ownerOverride: true
        });
        else approvals[0] = { ...row, status: "approved" };
        expect(store.snapshot().approvals).toBe(approvals);
        expect(approvals).toHaveLength(1);
        expect(approvals[0]?.status).toBe(mutation === "decideApproval" ? "rejected" : "approved");
        const input = { ...scope, actorId: "agent_codex", surface: "codex" as const, eventName: "UserPromptSubmit" as const, prompt: "continue the task" };
        const fallback = Object.create(store) as MirrorSnapshotStore;
        Object.defineProperty(fallback, "adoptedMirrorApprovals", { value: undefined });
        const baseline = await hookCore.evaluateHookWithExternalAntiPatterns(fallback, input);
        const actual = await hookCore.evaluateHookWithExternalAntiPatterns(store, input);
        expect(baseline.event.metadata?.agedPendingApprovals).toBe(1);
        expect(baseline.event.metadata?.additionalContext).toBe("Serai staleness check:\n- 1 pending approval(s) aged past TTL; resolve or explicitly continue with the default.");
        expect(actual.event.metadata?.agedPendingApprovals).toBe(baseline.event.metadata?.agedPendingApprovals);
        expect(actual.event.metadata?.additionalContext).toBe(baseline.event.metadata?.additionalContext);
        expect(store.adoptedMirrorApprovals(scope)).toBeUndefined();
      } finally {
        vi.useRealTimers();
        if (savedCacheDir === undefined) delete process.env.SERAI_CACHE_DIR;
        else process.env.SERAI_CACHE_DIR = savedCacheDir;
        rmSync(root, { recursive: true, force: true });
      }
    }
  );

  it("parses snapshot.json once and re-reads newer approvals after a peer publish", async () => {
    const root = mkdtempSync(join(tmpdir(), "serai-hook-prompt-reuse-"));
    const savedCacheDir = process.env.SERAI_CACHE_DIR;
    const scope = { workspaceId: "ws_demo", projectId: "proj_serai" };
    vi.useFakeTimers();
    vi.setSystemTime(new Date("2026-10-02T00:00:00.000Z"));
    const originalParse = JSON.parse;
    const parsedSnapshots: unknown[] = [];
    const parse = vi.spyOn(JSON, "parse").mockImplementation((...args: Parameters<typeof JSON.parse>) => {
      const result = originalParse(...args);
      if (result && typeof result === "object" && "dataset" in result && "syncedAt" in result) parsedSnapshots.push(result);
      return result;
    });
    try {
      process.env.SERAI_CACHE_DIR = root;
      const dataset = createDemoDataset();
      dataset.approvals = dataset.approvals.map((approval) => ({ ...approval, status: "pending", requestedAt: "2026-10-01T00:00:00.000Z" }));
      persistMirrorSnapshot(root, dataset, scope);
      parsedSnapshots.length = 0;
      const store = new MirrorSnapshotStore(createEmptyDataset(), root, { expectedScope: scope });
      const input = { ...scope, actorId: "agent_codex", surface: "codex" as const, eventName: "UserPromptSubmit" as const, prompt: "continue the task" };
      const first = await hookCore.evaluateHookWithExternalAntiPatterns(store, input);
      expect(parsedSnapshots).toHaveLength(1);
      // A capability-less reuse method models the former unconditional loader path.
      const fallback = Object.create(store) as MirrorSnapshotStore;
      Object.defineProperty(fallback, "adoptedMirrorApprovals", { value: undefined });
      const baseline = await hookCore.evaluateHookWithExternalAntiPatterns(fallback, input);
      expect(first.event.metadata?.agedPendingApprovals).toBeGreaterThan(0);
      expect(first.event.metadata?.additionalContext).toEqual(baseline.event.metadata?.additionalContext);
      const newer = createDemoDataset();
      newer.approvals = [...dataset.approvals, {
        ...dataset.approvals[0]!, id: "approval_newer_peer", requestHash: "new_peer_request"
      }];
      persistMirrorSnapshot(root, newer, scope);
      parsedSnapshots.length = 0;
      const afterPeer = await hookCore.evaluateHookWithExternalAntiPatterns(store, input);
      expect(parsedSnapshots).toHaveLength(1);
      const peerBaseline = await hookCore.evaluateHookWithExternalAntiPatterns(fallback, input);
      expect(afterPeer.event.metadata?.agedPendingApprovals).toBe(Number(first.event.metadata?.agedPendingApprovals) + 1);
      expect(afterPeer.event.metadata?.additionalContext).toEqual(peerBaseline.event.metadata?.additionalContext);
      expect(store.snapshot().approvals).toEqual(dataset.approvals);
      writeFileSync(join(root, "snapshot.json"), JSON.stringify({ dataset }));
      parsedSnapshots.length = 0;
      const missingHeader = await hookCore.evaluateHookWithExternalAntiPatterns(store, input);
      expect(missingHeader.event.metadata?.agedPendingApprovals).toBe(0);
      const missingBaseline = await hookCore.evaluateHookWithExternalAntiPatterns(fallback, input);
      expect(missingHeader.event.metadata?.additionalContext).toBe(missingBaseline.event.metadata?.additionalContext);

    } finally {
      parse.mockRestore();
      vi.useRealTimers();
      if (savedCacheDir === undefined) delete process.env.SERAI_CACHE_DIR;
      else process.env.SERAI_CACHE_DIR = savedCacheDir;
      rmSync(root, { recursive: true, force: true });
    }
  });
});

describe("mirror hook observation aggregation parity", () => {
  it.each(["PostToolUse", "UserPromptSubmit", "Stop"] as const)(
    "%s keeps hook output and outbox method/args identical to the former per-observation pass",
    async (eventName) => {
      vi.useFakeTimers();
      vi.setSystemTime(new Date("2026-10-02T00:00:00.000Z"));
      const firstDir = mkdtempSync(join(tmpdir(), "serai-forge-parity-current-"));
      const oldDir = mkdtempSync(join(tmpdir(), "serai-forge-parity-old-"));
      const savedCacheDir = process.env.SERAI_CACHE_DIR;
      try {
        const dataset = createDemoDataset();
        const base = dataset.skillForgeObservations[0];
        if (!base) throw new Error("Demo dataset must include a Skill Forge observation.");
        dataset.skillForgeObservations = Array.from({ length: 6 }, (_, index) => ({
          ...base, id: `obs_parity_${index}`, sourceObservationId: `obs_parity_${index}`,
          actorId: "agent_codex", sessionId: `session_parity_${index}`,
          workflowFingerprint: "a".repeat(64), sourceReceiptIds: [], embedding: [1, 0],
          createdAt: "2026-10-01T00:00:00.000Z"
        }));
        dataset.skillForgeClusters = [];
        const current = new MirrorSnapshotStore(structuredClone(dataset), firstDir);
        const former = new MirrorSnapshotStore(structuredClone(dataset), oldDir);
        const input = {
          workspaceId: "ws_demo", projectId: "proj_serai", actorId: "agent_codex",
          surface: "codex" as const, eventName, sessionId: "session_hook_parity",
          task: "repeat shared deploy verify workflow", toolName: "pnpm.test", toolInput: {}
        };
        const evaluation = evaluateHookEvent(dataset, input);
        // Reuse one real evaluation, including its generated identities, so exact byte comparisons
        // cover persistence changes without mocking crypto or comparing unrelated random ids.
        const persist = (store: MirrorSnapshotStore, old: boolean) => {
          const copy = structuredClone(evaluation);
          persistHookEvaluationOnHostStore({
            store, evaluation: copy, ...input, materializeWarRoom: true,
            onSkillForgeObservation: (item) => hookCore.persistSkillForgeObservationOnStore(old ? {
              appendSkillForgeObservation: (observation) => store.appendSkillForgeObservation(observation),
              snapshot: () => store.snapshot(),
              appendSkillForgeCluster: (cluster) => store.appendSkillForgeCluster(cluster)
            } : store, item)
          });
          return copy;
        };
        const nowEvaluation = persist(current, false);
        const oldEvaluation = persist(former, true);
        expect(JSON.stringify(nowEvaluation)).toBe(JSON.stringify(oldEvaluation));
        const bytes = (dir: string) => JSON.stringify(readOutboxRecords(dir).map(({ method, args }) => ({ method, args })));
        expect(bytes(firstDir)).toBe(bytes(oldDir));
        const outputStore = new MirrorSnapshotStore(structuredClone(dataset), firstDir);
        const formerOutputStore = new MirrorSnapshotStore(structuredClone(dataset), oldDir);
        const formerAppend = formerOutputStore.appendSkillForgeObservation.bind(formerOutputStore);
        formerOutputStore.appendSkillForgeObservation = (item) => {
          const result = formerAppend(item);
          for (const cluster of aggregateSkillForgeObservations({
            dataset: formerOutputStore.snapshot(), workspaceId: item.workspaceId, projectId: item.projectId
          })) formerOutputStore.appendSkillForgeCluster(cluster);
          return result;
        };
        const command = eventName === "PostToolUse" ? "hook-posttool" : eventName === "UserPromptSubmit" ? "hook-prompt" : "hook-stop";
        const params = {
          command, surface: "codex" as const,
          scope: { workspaceId: input.workspaceId, projectId: input.projectId, actorId: input.actorId, hydrated: true },
          payload: parseHarnessHookPayload(JSON.stringify({ session_id: input.sessionId, tool_name: input.toolName, tool_input: {}, prompt: input.task })),
          flags: { surface: "codex", workspace: input.workspaceId, project: input.projectId, actor: input.actorId, homeDir: firstDir }
        };
        process.env.SERAI_CACHE_DIR = firstDir;
        const currentOutput = await resolveHarnessHookOutput(outputStore, params);
        process.env.SERAI_CACHE_DIR = oldDir;
        const formerOutput = await resolveHarnessHookOutput(formerOutputStore, { ...params, flags: { ...params.flags, homeDir: oldDir } });
        expect(currentOutput.exitCode).toBe(0);
        expect(formerOutput.exitCode).toBe(0);
        expect(currentOutput.stdout).toBe(formerOutput.stdout);
        if (eventName === "Stop") {
          expect(nowEvaluation.opportunisticSkillForgeAggregation?.triggered).toBe(true);
          expect(nowEvaluation.opportunisticSkillForgeAggregation?.persisted).toBeGreaterThan(0);
        }
      } finally {
        if (savedCacheDir === undefined) delete process.env.SERAI_CACHE_DIR;
        else process.env.SERAI_CACHE_DIR = savedCacheDir;
        vi.useRealTimers();
        rmSync(firstDir, { recursive: true, force: true });
        rmSync(oldDir, { recursive: true, force: true });
      }
    }
  );
});

// REFRESH-TIMEOUT-0925 F4: the SessionStart seed's publish verdict. Namespace access keeps the rest
// of this file importable on a tree that predates the helper.
describe("sessionStartMirrorPublishWithheld", () => {
  const scope = { workspaceId: "ws_demo", projectId: "proj_serai" };
  const since = "2026-09-25T14:00:00.000Z";
  let cacheDir: string;

  beforeAll(() => {
    cacheDir = mkdtempSync(join(tmpdir(), "serai-hook-core-withheld-"));
  });

  afterAll(() => {
    rmSync(cacheDir, { recursive: true, force: true });
  });

  function withheld(store: { lastHydrationDegrade?: { facets?: readonly string[] } }, dir = cacheDir): string | undefined {
    return hookCore.sessionStartMirrorPublishWithheld(store, dir);
  }

  it("allows the publish for a clean hydration and no snapshot on disk", () => {
    expect(withheld({}, join(cacheDir, "absent"))).toBeUndefined();
    expect(withheld({ lastHydrationDegrade: { facets: [] } }, join(cacheDir, "absent"))).toBeUndefined();
  });

  it("withholds after a degraded hydration, naming each degraded facet once in a stable order", () => {
    expect(withheld({ lastHydrationDegrade: { facets: ["retrieval", "documents", "retrieval"] } }, join(cacheDir, "absent")))
      .toBe("SessionStart kept the mirror snapshot: hydration degraded documents,retrieval.");
  });

  it("withholds while the snapshot header marks a carry-forward facet, and ignores other stale marks", () => {
    persistMirrorSnapshot(cacheDir, createEmptyDataset(), scope, {
      staleFacets: [
        { facet: "receipts", since },
        { facet: "skillForgeObservationWindow", since },
        { facet: "documents", since }
      ]
    });
    expect(withheld({})).toBe(
      "SessionStart kept the mirror snapshot: it carries documents,skillForgeObservationWindow forward until the sync daemon reads them."
    );

    persistMirrorSnapshot(cacheDir, createEmptyDataset(), scope, { staleFacets: [{ facet: "receipts", since }] });
    expect(withheld({})).toBeUndefined();
  });

  it("reports the degrade before the carried facets when both apply", () => {
    persistMirrorSnapshot(cacheDir, createEmptyDataset(), scope, { staleFacets: [{ facet: "retrieval", since }] });
    expect(withheld({ lastHydrationDegrade: { facets: ["memory"] } }))
      .toBe("SessionStart kept the mirror snapshot: hydration degraded memory.");
  });
});

describe("hook phase profile (B-HOOK-prompt-profile)", () => {
  async function promptFire(dir: string): Promise<{ exitCode: number }> {
    const dataset = createDemoDataset();
    persistMirrorSnapshot(dir, dataset, { workspaceId: "ws_demo", projectId: "proj_serai" });
    const store = new MirrorSnapshotStore(createEmptyDataset(), dir, { expectedScope: { workspaceId: "ws_demo", projectId: "proj_serai" } });
    const savedCacheDir = process.env.SERAI_CACHE_DIR;
    process.env.SERAI_CACHE_DIR = dir;
    try {
      return await resolveHarnessHookOutput(store, {
        command: "hook-prompt",
        surface: "codex",
        scope: { workspaceId: "ws_demo", projectId: "proj_serai", actorId: "agent_codex", hydrated: true },
        payload: parseHarnessHookPayload(JSON.stringify({ session_id: "session_hook_profile", prompt: "summarize the open hook latency risks" })),
        flags: { surface: "codex", workspace: "ws_demo", project: "proj_serai", actor: "agent_codex", homeDir: dir }
      });
    } finally {
      if (savedCacheDir === undefined) delete process.env.SERAI_CACHE_DIR;
      else process.env.SERAI_CACHE_DIR = savedCacheDir;
    }
  }

  it("times an armed prompt fire by phase, partitioning the fire's wall time", async () => {
    const dir = mkdtempSync(join(tmpdir(), "serai-hook-profile-"));
    try {
      expect(hookCore.startHookProfile({ [hookCore.HOOK_PROFILE_ENV]: "1" }, performance.now())).toBe(true);
      const out = await promptFire(dir);
      expect(out.exitCode).toBe(0);
      const line = hookCore.takeHookProfile({ command: "hook-prompt", surface: "codex", exitCode: out.exitCode });
      if (!line) throw new Error("an armed profile must yield a line");
      expect(line).toMatchObject({ command: "hook-prompt", surface: "codex", exitCode: 0 });
      // The prompt path's own phases, in the order they end.
      const phases = Object.keys(line.phases);
      for (const phase of ["plan", "closeout-overlay", "evaluate", "closeout-decision", "render", "persist"]) {
        expect(phases, phase).toContain(phase);
      }
      expect(phases.indexOf("plan")).toBeLessThan(phases.indexOf("evaluate"));
      expect(phases.indexOf("evaluate")).toBeLessThan(phases.indexOf("persist"));
      for (const ms of Object.values(line.phases)) {
        expect(Number.isFinite(ms)).toBe(true);
        expect(ms).toBeGreaterThanOrEqual(0);
      }
      // Marks partition the fire: the phases sum to the total (each value rounded to 0.1 ms).
      const sum = Object.values(line.phases).reduce((acc, ms) => acc + ms, 0);
      expect(Math.abs(sum - line.totalMs)).toBeLessThanOrEqual(0.1 * (phases.length + 1));
      // Taken once: the profile is disarmed afterwards.
      expect(hookCore.takeHookProfile({ command: "hook-prompt" })).toBeUndefined();
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it.each([{}, { SERAI_HOOK_PROFILE: "0" }, { SERAI_HOOK_PROFILE: "true" }, { SERAI_HOOK_PROFILE: "" }])(
    "records nothing for an unarmed fire (%j)",
    async (env) => {
      const dir = mkdtempSync(join(tmpdir(), "serai-hook-profile-off-"));
      try {
        expect(hookCore.startHookProfile(env as NodeJS.ProcessEnv)).toBe(false);
        await promptFire(dir);
        expect(hookCore.takeHookProfile({ command: "hook-prompt" })).toBeUndefined();
        expect(existsSync(join(dir, hookCore.HOOK_PROFILE_LEDGER_REL))).toBe(false);
      } finally {
        rmSync(dir, { recursive: true, force: true });
      }
    }
  );

  it("appends one owner-only JSON line per profiled fire and never throws on an unwritable home", () => {
    const home = mkdtempSync(join(tmpdir(), "serai-hook-profile-ledger-"));
    try {
      const line = { at: "2026-10-03T00:00:00.000Z", command: "hook-prompt", totalMs: 12.5, phases: { startup: 4, evaluate: 8.5 } };
      hookCore.appendHookProfileLine(home, line);
      hookCore.appendHookProfileLine(home, { ...line, totalMs: 7 });
      const path = join(home, hookCore.HOOK_PROFILE_LEDGER_REL);
      const lines = readFileSync(path, "utf8").split("\n").filter(Boolean).map((raw) => JSON.parse(raw) as { totalMs: number });
      expect(lines.map((entry) => entry.totalMs)).toEqual([12.5, 7]);
      const mode = statSync(path).mode & 0o777;
      if (process.platform === "win32") {
        // NTFS privacy lives in the ACL, which stat() cannot see: Node projects only the read-only
        // attribute into the mode (0o666 writable, 0o444 read-only). What remains checkable is
        // that the ledger stays readable and appendable by its owner.
        expect(mode & 0o600).toBe(0o600);
      } else {
        expect(mode).toBe(0o600);
      }
      const fileAsHome = join(home, "file");
      writeFileSync(fileAsHome, "not a directory");
      expect(() => hookCore.appendHookProfileLine(fileAsHome, line)).not.toThrow();
    } finally {
      rmSync(home, { recursive: true, force: true });
    }
  });

  it("is a no-op mark when nothing is armed", () => {
    hookCore.startHookProfile({});
    expect(() => hookCore.markHookPhase("evaluate")).not.toThrow();
    expect(hookCore.takeHookProfile({ command: "hook-prompt" })).toBeUndefined();
  });
});

// The resolver walks a tool path component by component so a link in the middle is read before a
// following `..` applies. What counts as a component boundary is the host's grammar: Windows
// accepts `/` and `\` interchangeably, POSIX only `/`. These cases drive the Windows grammar through
// the resolver's host seam (`path.win32` over a described filesystem), so they run on every host;
// the real-filesystem cases above keep covering the host's own grammar.
describe("resolveToolPathResolutions path grammar", () => {
  type ToolPathHost = NonNullable<Parameters<typeof resolveToolPathResolutions>[2]>;
  type Entry = { kind: "directory" | "file" } | { kind: "link"; target: string };

  function describedHost(path: typeof win32Path, entries: Record<string, Entry>, caseInsensitive: boolean): ToolPathHost {
    const key = (value: string) => caseInsensitive ? path.normalize(value).toLowerCase() : path.normalize(value);
    const table = new Map(Object.entries(entries).map(([name, entry]) => [key(name), { name, entry }]));
    const find = (value: string) => {
      const found = table.get(key(value));
      if (!found) throw Object.assign(new Error(`ENOENT: no such file or directory, lstat '${value}'`), { code: "ENOENT" });
      return found;
    };
    return {
      path,
      lstatSync: (value) => { const { entry } = find(value); return { isSymbolicLink: () => entry.kind === "link" }; },
      // Only ever called on a non-link whose parents are already resolved: its canonical spelling.
      realpathSync: (value) => find(value).name,
      readlinkSync: (value) => {
        const { entry } = find(value);
        if (entry.kind !== "link") throw Object.assign(new Error(`EINVAL: invalid argument, readlink '${value}'`), { code: "EINVAL" });
        return entry.target;
      }
    };
  }

  const windowsEntries: Record<string, Entry> = {
    "C:\\": { kind: "directory" },
    "C:\\repo": { kind: "directory" },
    "C:\\repo\\notes": { kind: "directory" },
    "C:\\outside": { kind: "directory" },
    "C:\\outside\\sub": { kind: "directory" },
    "D:\\": { kind: "directory" },
    // A junction, as Windows reports it: absolute, backslashes.
    "C:\\repo\\claimed": { kind: "link", target: "C:\\outside" },
    // A relative symbolic link whose stored target is spelled with forward slashes.
    "C:\\repo\\notes\\deep": { kind: "link", target: "../../outside/sub" },
    // A link reached through the junction, whose stored target climbs out of the junction's target.
    "C:\\outside\\up": { kind: "link", target: "..\\repo\\notes" },
    // Rooted link targets that name no drive, one on each drive.
    "C:\\repo\\rooted": { kind: "link", target: "\\outside\\sub" },
    "D:\\proj": { kind: "directory" },
    "D:\\proj\\r": { kind: "link", target: "/outside/sub" }
  };
  const windowsHost = describedHost(win32Path, windowsEntries, true);
  const resolveOnWindows = (originalPath: string, cwd = "C:\\repo") =>
    resolveToolPathResolutions({ file_path: originalPath }, cwd, windowsHost);

  it.each([
    ["backslash", "claimed\\generated.ts"],
    ["forward-slash", "claimed/generated.ts"],
    ["mixed-separator", ".\\claimed/sub\\../generated.ts"],
    ["absolute backslash", "C:\\repo\\claimed\\generated.ts"],
    ["absolute forward-slash", "C:/repo/claimed/generated.ts"],
    ["absolute mixed-separator", "C:/repo\\claimed/generated.ts"],
    ["doubled separator", "claimed//generated.ts"],
    ["drive-relative on the working directory's drive", "c:claimed/generated.ts"]
  ])("resolves a %s path through an alias to the alias's target on Windows", (_label, originalPath) => {
    expect(resolveOnWindows(originalPath)).toEqual([{ originalPath, resolvedPath: "C:\\outside\\generated.ts" }]);
  });

  it.each([
    ["backslash", "claimed\\..\\generated.ts"],
    ["forward-slash", "claimed/../generated.ts"],
    ["mixed-separator", "claimed/..\\generated.ts"]
  ])("applies dot-dot to the path text, before any alias is read, for a %s path on Windows", (_label, originalPath) => {
    // Win32 removes `..` from the path before the filesystem sees a component, so the write lands
    // beside the alias (C:\repo), not in the parent of the alias's target (C:\). This is the
    // opposite of POSIX, and it is where Node's own fs opens the file: see the next case.
    expect(resolveOnWindows(originalPath)).toEqual([{ originalPath, resolvedPath: "C:\\repo\\generated.ts" }]);
    expect(win32Path.toNamespacedPath(win32Path.resolve("C:\\repo", originalPath))).toBe("\\\\?\\C:\\repo\\generated.ts");
  });

  it("still follows an alias that only appears once the path text's dot-dot is removed on Windows", () => {
    // Textually C:\repo\claimed\x.ts, which is the junction. Walking `notes\deep\..\..` through
    // the `deep` link first would leave the repository and never read `claimed`.
    for (const originalPath of ["notes\\deep\\..\\..\\claimed\\x.ts", "notes/deep/../../claimed/x.ts", "..\\..\\..\\repo/claimed\\x.ts", "c:..\\repo\\claimed/x.ts"]) {
      expect(resolveOnWindows(originalPath), originalPath).toEqual([{ originalPath, resolvedPath: "C:\\outside\\x.ts" }]);
    }
  });

  it("applies a dot-dot stored in a link target to the link's real location on Windows", () => {
    // C:\repo\claimed is C:\outside, and C:\outside\up is `..\repo\notes` read from C:\outside.
    // Read against the typed spelling it would be C:\repo\repo\notes.
    for (const originalPath of ["claimed\\up\\x.md", "claimed/up/x.md"]) {
      expect(resolveOnWindows(originalPath)).toEqual([{ originalPath, resolvedPath: "C:\\repo\\notes\\x.md" }]);
    }
  });

  it.each([
    ["backslash", "\\repo\\claimed\\x.ts"],
    ["forward-slash", "/repo/claimed/x.ts"]
  ])("reads a rooted %s path with no drive on the working directory's drive on Windows", (_label, originalPath) => {
    expect(resolveOnWindows(originalPath, "C:\\repo\\notes")).toEqual([{ originalPath, resolvedPath: "C:\\outside\\x.ts" }]);
    expect(resolveOnWindows(originalPath, "D:\\proj")).toEqual([{ originalPath, resolvedPath: "D:\\repo\\claimed\\x.ts" }]);
  });

  it("reads a rooted link target with no drive on the link's own drive on Windows", () => {
    expect(resolveOnWindows("rooted/y.ts")).toEqual([{ originalPath: "rooted/y.ts", resolvedPath: "C:\\outside\\sub\\y.ts" }]);
    // The same stored target from a link on D: stays on D:, whatever drive C: holds.
    expect(resolveOnWindows("r\\z.ts", "D:\\proj")).toEqual([{ originalPath: "r\\z.ts", resolvedPath: "D:\\outside\\sub\\z.ts" }]);
  });

  it.each([
    ["backslash", "notes\\deep\\new.md"],
    ["forward-slash", "notes/deep/new.md"],
    ["mixed-separator", "notes/deep\\new.md"]
  ])("follows a link target spelled with forward slashes for a %s path on Windows", (_label, originalPath) => {
    expect(resolveOnWindows(originalPath)).toEqual([{ originalPath, resolvedPath: "C:\\outside\\sub\\new.md" }]);
  });

  it("gives every spelling of one Windows path the same resolution as its backslash form", () => {
    const backslash = resolveOnWindows("notes\\deep\\..\\..\\claimed\\sub\\x.ts")?.[0]?.resolvedPath;
    expect(backslash).toBe("C:\\outside\\sub\\x.ts");
    for (const spelling of ["notes/deep/../../claimed/sub/x.ts", "notes\\deep/..\\../claimed/sub\\x.ts"]) {
      expect(resolveOnWindows(spelling)?.[0]?.resolvedPath, spelling).toBe(backslash);
    }
  });

  it("resolves a drive-relative path on another drive from that drive's root, not as a file name", () => {
    expect(resolveOnWindows("D:generated.ts")).toEqual([{ originalPath: "D:generated.ts", resolvedPath: "D:\\generated.ts" }]);
    expect(resolveOnWindows("D:a/b\\c.ts")).toEqual([{ originalPath: "D:a/b\\c.ts", resolvedPath: "D:\\a\\b\\c.ts" }]);
  });

  it("keeps a path without an alias where it is on Windows, whichever separator spells it", () => {
    for (const originalPath of ["notes\\today.md", "notes/today.md"]) {
      expect(resolveOnWindows(originalPath)).toEqual([{ originalPath, resolvedPath: "C:\\repo\\notes\\today.md" }]);
    }
  });

  // Win32 reads these spellings as a different object than their text names, and the write guards
  // classify by name, so the resolver reports them as unresolvable instead of walking them.
  it.each([
    ["a file name ending in a dot", "notes\\secrets.env.", "trailing-dot-or-space"],
    ["a file name ending in a space", "notes/today.md ", "trailing-dot-or-space"],
    ["a directory name ending in a dot", "notes.\\today.md", "trailing-dot-or-space"],
    ["a directory name ending in a space", "C:\\repo\\notes \\today.md", "trailing-dot-or-space"],
    ["a dot-dot followed by a space", "notes\\.. \\today.md", "trailing-dot-or-space"],
    ["a run of three dots", "notes/.../today.md", "trailing-dot-or-space"],
    ["a segment that a dot-dot would remove", "gone.\\..\\notes\\today.md", "trailing-dot-or-space"],
    ["an alternate data stream on a file", "notes\\today.md:stream", "colon-past-drive"],
    ["an alternate data stream with a type", "C:\\repo\\notes\\today.md::$DATA", "colon-past-drive"],
    ["an alternate data stream on a directory", "notes:stream\\today.md", "colon-past-drive"],
    ["a colon after a drive-relative prefix", "C:notes\\today.md:stream", "colon-past-drive"],
    ["a second drive inside the path", "C:\\repo\\D:\\today.md", "colon-past-drive"],
    ["a colon in a share root", "\\\\server\\share:x\\today.md", "colon-past-drive"],
    ["a file namespace prefix", "\\\\?\\C:\\repo\\notes\\today.md", "device-namespace"],
    ["a file namespace prefix spelled with forward slashes", "//?/C:/repo/notes/today.md", "device-namespace"],
    ["a device namespace prefix", "\\\\.\\C:\\repo\\notes\\today.md", "device-namespace"],
    ["a bare device namespace", "\\\\.\\", "device-namespace"],
    ["an object-manager prefix", "\\??\\C:\\repo\\notes\\today.md", "device-namespace"]
  ])("reports %s as unresolvable on Windows", (_label, originalPath, why) => {
    expect(resolveOnWindows(originalPath)).toEqual([{ originalPath, error: `windows-path-not-literal:${why}` }]);
  });

  it("reports an unresolvable Windows spelling even where a literal walk would cross an alias", () => {
    // `claimed` is the junction to C:\outside. Each spelling reaches it, or a stream of it.
    for (const originalPath of ["claimed.\\generated.ts", "claimed \\generated.ts", "claimed\\generated.ts.", "claimed:s\\generated.ts"]) {
      const [resolution] = resolveOnWindows(originalPath)!;
      expect(resolution, originalPath).toEqual({ originalPath, error: expect.stringMatching(/^windows-path-not-literal:/) });
      expect(resolution).not.toHaveProperty("resolvedPath");
    }
  });

  it("judges each path of one call on its own on Windows", () => {
    const patch = ["*** Begin Patch", "*** Update File: notes/today.md", "@@", "-a", "+b", "*** Update File: notes/today.md.", "@@", "-a", "+b", "*** End Patch"].join("\n");
    expect(resolveToolPathResolutions({ command: patch }, "C:\\repo", windowsHost)).toEqual([
      { originalPath: "notes/today.md", resolvedPath: "C:\\repo\\notes\\today.md" },
      { originalPath: "notes/today.md.", error: "windows-path-not-literal:trailing-dot-or-space" }
    ]);
  });

  it.each([
    ["dots inside a name", "notes\\a.b.c.md", "C:\\repo\\notes\\a.b.c.md"],
    ["a leading dot", "notes\\.env.example", "C:\\repo\\notes\\.env.example"],
    ["a space inside a name", "notes\\to day.md", "C:\\repo\\notes\\to day.md"],
    ["a leading space", "notes\\ today.md", "C:\\repo\\notes\\ today.md"],
    ["plain dot and dot-dot steps", ".\\notes\\..\\notes\\.\\today.md", "C:\\repo\\notes\\today.md"],
    ["a trailing separator", "notes\\", "C:\\repo\\notes"],
    ["a share root", "\\\\server\\share\\today.md", "\\\\server\\share\\today.md"],
    ["a question mark that is not a namespace prefix", "\\\\server\\?\\today.md", "\\\\server\\?\\today.md"]
  ])("still resolves %s literally on Windows", (_label, originalPath, resolvedPath) => {
    expect(resolveOnWindows(originalPath)).toEqual([{ originalPath, resolvedPath }]);
  });

  // A reserved DOS device name as a path segment opens the device, whatever directory and extension
  // the text gives it, so there is no file identity for a write guard to classify.
  it.each([
    ["NUL", "notes\\NUL"],
    ["nul in lower case", "notes/nul"],
    ["NUL with an extension", "notes\\NUL.txt"],
    ["NUL with two extensions", "notes\\nul.tar.gz"],
    ["NUL with a space before the extension", "notes\\nul .txt"],
    ["CON", "CON"],
    ["CON in mixed case with an extension", "notes\\Con.ts"],
    ["PRN", "C:\\repo\\notes\\PRN"],
    ["AUX with an extension", "notes/aux.env"],
    ["COM1", "notes\\COM1"],
    ["COM9 with an extension", "notes\\com9.log"],
    ["COM0", "notes\\COM0"],
    ["COM with a superscript digit", "notes\\COM\u00b9"],
    ["LPT1", "notes\\LPT1"],
    ["LPT9 with an extension", "notes\\lpt9.md"],
    ["LPT with a superscript digit", "notes\\lpt\u00b3.txt"],
    ["CONIN$", "notes\\CONIN$"],
    ["CONOUT$ in lower case with an extension", "notes\\conout$.txt"],
    ["a device name as a directory segment", "notes\\nul\\today.md"],
    ["a device name as the first segment of an absolute path", "C:\\aux\\today.md"],
    ["a device name after a drive-relative prefix", "C:nul"],
    ["a device name behind the junction", "claimed\\nul.ts"],
    ["a device name that a dot-dot would remove", "nul\\..\\notes\\today.md"]
  ])("reports %s as unresolvable on Windows", (_label, originalPath) => {
    const resolutions = resolveOnWindows(originalPath)!;
    expect(resolutions).toEqual([{ originalPath, error: "windows-path-not-literal:reserved-device-name" }]);
    expect(resolutions[0]).not.toHaveProperty("resolvedPath");
  });

  it.each([
    ["a longer name starting with a device name", "notes\\console.log", "C:\\repo\\notes\\console.log"],
    ["a device name with a suffix before the extension", "notes\\nul-data.txt", "C:\\repo\\notes\\nul-data.txt"],
    ["a device name as an extension", "notes\\today.nul", "C:\\repo\\notes\\today.nul"],
    ["a dot file named after a device", "notes\\.nul", "C:\\repo\\notes\\.nul"],
    ["a two-digit COM port", "notes\\COM10", "C:\\repo\\notes\\COM10"],
    ["a two-digit LPT port with an extension", "notes\\lpt12.txt", "C:\\repo\\notes\\lpt12.txt"],
    ["COM without a digit", "notes\\com.txt", "C:\\repo\\notes\\com.txt"],
    ["LPT without a digit", "notes\\LPT", "C:\\repo\\notes\\LPT"],
    ["CONIN without the dollar sign", "notes\\conin", "C:\\repo\\notes\\conin"],
    ["a device name with a leading space", "notes\\ nul", "C:\\repo\\notes\\ nul"],
    ["a device name followed by an underscore", "notes\\aux_", "C:\\repo\\notes\\aux_"]
  ])("still resolves %s literally on Windows", (_label, originalPath, resolvedPath) => {
    expect(resolveOnWindows(originalPath)).toEqual([{ originalPath, resolvedPath }]);
  });

  it("keeps the earlier refusals' reasons for a device name that also trips them", () => {
    expect(resolveOnWindows("notes\\nul.")).toEqual([{ originalPath: "notes\\nul.", error: "windows-path-not-literal:trailing-dot-or-space" }]);
    expect(resolveOnWindows("notes\\nul ")).toEqual([{ originalPath: "notes\\nul ", error: "windows-path-not-literal:trailing-dot-or-space" }]);
    expect(resolveOnWindows("notes\\nul:x")).toEqual([{ originalPath: "notes\\nul:x", error: "windows-path-not-literal:colon-past-drive" }]);
    expect(resolveOnWindows("\\\\.\\NUL")).toEqual([{ originalPath: "\\\\.\\NUL", error: "windows-path-not-literal:device-namespace" }]);
  });

  it("judges a device name and an ordinary path of one call on their own on Windows", () => {
    const patch = ["*** Begin Patch", "*** Update File: notes/today.md", "@@", "-a", "+b", "*** Update File: notes/nul.md", "@@", "-a", "+b", "*** End Patch"].join("\n");
    expect(resolveToolPathResolutions({ command: patch }, "C:\\repo", windowsHost)).toEqual([
      { originalPath: "notes/today.md", resolvedPath: "C:\\repo\\notes\\today.md" },
      { originalPath: "notes/nul.md", error: "windows-path-not-literal:reserved-device-name" }
    ]);
  });

  it("leaves a device-named file an ordinary file under the POSIX grammar", () => {
    const host = describedHost(posixPath as typeof win32Path, {
      "/": { kind: "directory" },
      "/repo": { kind: "directory" },
      "/repo/notes": { kind: "directory" }
    }, false);
    for (const name of ["NUL", "nul.txt", "CON", "aux.env", "COM1", "lpt9.md", "CONIN$", "conout$.txt"]) {
      expect(resolveToolPathResolutions({ file_path: `notes/${name}` }, "/repo", host), name).toEqual([
        { originalPath: `notes/${name}`, resolvedPath: `/repo/notes/${name}` }
      ]);
    }
  });

  // The lane-claim reader in core carries its own copy of the device-name rule. A name one side
  // refuses and the other admits would be a write the claim guard and the write guards judge
  // differently, so one table holds both to the same answer.
  it.each([
    ["nul", true], ["NUL", true], ["Nul.txt", true], ["nul.tar.gz", true], ["nul .txt", true], ["nul  .txt", true],
    ["con", true], ["CON.ts", true], ["prn", true], ["PRN.pdf", true], ["aux", true], ["AUX.env", true],
    ["com0", true], ["COM1", true], ["com9.log", true], ["COM\u00b9", true], ["com\u00b2.txt", true], ["COM\u00b3", true],
    ["lpt0", true], ["LPT1", true], ["lpt9.md", true], ["LPT\u00b9", true], ["lpt\u00b2", true], ["lpt\u00b3.txt", true],
    ["conin$", true], ["CONIN$.txt", true], ["conout$", true], ["CONOUT$.log", true],
    ["null", false], ["nul-data.txt", false], ["nul_", false], ["today.nul", false], [".nul", false], [" nul", false],
    ["console.log", false], ["cons", false], ["printer", false], ["auxiliary.ts", false],
    ["com", false], ["com.txt", false], ["COM10", false], ["com1x", false], ["comA", false],
    ["lpt", false], ["LPT10.txt", false], ["lpt1x", false],
    ["conin", false], ["conout", false], ["conin$x", false], ["$conin$", false], ["CONERR$", false]
  ])("agrees with the lane-claim reader that %j is a device name: %s", (name, isDevice) => {
    const [resolution] = resolveOnWindows(`notes\\${name}`)!;
    const claim = checkFleetLaneClaimPath({
      filePath: `C:\\repo\\notes\\${name}`,
      laneClaims: ["notes/**"],
      cwd: "C:\\repo",
      platform: "win32"
    });
    if (isDevice) {
      expect(resolution).toEqual({ originalPath: `notes\\${name}`, error: "windows-path-not-literal:reserved-device-name" });
    } else {
      expect(resolution).toEqual({ originalPath: `notes\\${name}`, resolvedPath: `C:\\repo\\notes\\${name}` });
    }
    expect(claim.allowed).toBe(!isDevice);
  });

  it("does not apply the Windows name rules to a link target read from the filesystem", () => {
    const host = describedHost(win32Path, {
      "C:\\": { kind: "directory" },
      "C:\\repo": { kind: "directory" },
      "C:\\repo\\alias": { kind: "link", target: "C:\\store.\\data" }
    }, true);
    expect(resolveToolPathResolutions({ file_path: "alias\\x.ts" }, "C:\\repo", host)).toEqual([
      { originalPath: "alias\\x.ts", resolvedPath: "C:\\store.\\data\\x.ts" }
    ]);
  });

  it("keeps every such spelling an ordinary file name under the POSIX grammar", () => {
    const host = describedHost(posixPath as typeof win32Path, { "/": { kind: "directory" }, "/repo": { kind: "directory" } }, false);
    const resolveOnPosix = (originalPath: string) => resolveToolPathResolutions({ file_path: originalPath }, "/repo", host);
    for (const [originalPath, resolvedPath] of [
      ["notes/secrets.env.", "/repo/notes/secrets.env."],
      ["notes/today.md ", "/repo/notes/today.md "],
      ["notes./today.md", "/repo/notes./today.md"],
      ["notes/.../today.md", "/repo/notes/.../today.md"],
      ["notes/today.md:stream", "/repo/notes/today.md:stream"],
      ["//?/C:/repo/today.md", "/?/C:/repo/today.md"],
      ["//./pipe/x", "/pipe/x"],
      ["/??/C:/x", "/??/C:/x"]
    ] as const) {
      expect(resolveOnPosix(originalPath), originalPath).toEqual([{ originalPath, resolvedPath }]);
    }
  });

  it("still bounds a link cycle reached through a forward-slash path on Windows", () => {
    const host = describedHost(win32Path, {
      "C:\\": { kind: "directory" },
      "C:\\repo": { kind: "directory" },
      "C:\\repo\\a": { kind: "link", target: "b" },
      "C:\\repo\\b": { kind: "link", target: "a" }
    }, true);
    expect(resolveToolPathResolutions({ file_path: "a/x.ts" }, "C:\\repo", host)).toEqual([
      { originalPath: "a/x.ts", error: expect.stringMatching(/^symlink-cycle:/) }
    ]);
  });

  it("treats a backslash as an ordinary file-name character under the POSIX grammar", () => {
    const host = describedHost(posixPath as typeof win32Path, {
      "/": { kind: "directory" },
      "/repo": { kind: "directory" },
      "/outside": { kind: "directory" },
      "/repo/claimed": { kind: "link", target: "/outside" }
    }, false);
    const resolveOnPosix = (originalPath: string) => resolveToolPathResolutions({ file_path: originalPath }, "/repo", host);
    expect(resolveOnPosix("claimed/generated.ts")).toEqual([{ originalPath: "claimed/generated.ts", resolvedPath: "/outside/generated.ts" }]);
    expect(resolveOnPosix("claimed/../generated.ts")).toEqual([{ originalPath: "claimed/../generated.ts", resolvedPath: "/generated.ts" }]);
    // One component named `claimed\generated.ts`: no alias is crossed and nothing is split.
    expect(resolveOnPosix("claimed\\generated.ts")).toEqual([{ originalPath: "claimed\\generated.ts", resolvedPath: "/repo/claimed\\generated.ts" }]);
    expect(resolveOnPosix("C:generated.ts")).toEqual([{ originalPath: "C:generated.ts", resolvedPath: "/repo/C:generated.ts" }]);
  });
});


// An unresolved write target denies the write, on every Write and Edit of every user. These pin,
// against a real filesystem, which targets the resolver reports as unresolved and which it does
// not: a target that is merely not there yet must resolve as spelled.
describe.skipIf(process.platform === "win32")("resolveToolPathResolutions on a real POSIX filesystem", () => {
  type ToolPathHost = NonNullable<Parameters<typeof resolveToolPathResolutions>[2]>;
  let root = "";
  const at = (...segments: string[]) => join(root, ...segments);
  const resolveReal = (originalPath: string, host?: ToolPathHost) =>
    resolveToolPathResolutions({ file_path: originalPath }, root, host)![0]!;
  // Root ignores directory modes, so the permission rows prove nothing there.
  const modesApply = typeof process.getuid === "function" && process.getuid() !== 0;

  beforeAll(() => {
    root = realpathSync(mkdtempSync(join(tmpdir(), "serai-tool-path-posix-")));
    mkdirSync(at("dir"));
    writeFileSync(at("dir", "existing.ts"), "x");
    mkdirSync(at("write-only"));
    writeFileSync(at("write-only", "existing.ts"), "x");
    chmodSync(at("write-only"), 0o300);
    mkdirSync(at("read-only"));
    chmodSync(at("read-only"), 0o500);
    mkdirSync(at("no-search", "sub"), { recursive: true });
    chmodSync(at("no-search"), 0o600);
    symlinkSync(at("dir", "not-yet.ts"), at("dangling"));
    symlinkSync(at("missing", "deep", "x.ts"), at("dangling-deep"));
    symlinkSync(at("dir"), at("dir-link"));
    symlinkSync(at("no-search", "sub"), at("into-no-search"));
    symlinkSync(at("cycle-b"), at("cycle-a"));
    symlinkSync(at("cycle-a"), at("cycle-b"));
    symlinkSync(at("self"), at("self"));
  });

  afterAll(() => {
    for (const name of ["write-only", "read-only", "no-search"]) chmodSync(at(name), 0o700);
    rmSync(root, { recursive: true, force: true });
  });

  it.each([
    ["a new file in an existing directory", ["dir", "new.ts"], ["dir", "new.ts"]],
    ["an existing file", ["dir", "existing.ts"], ["dir", "existing.ts"]],
    ["a file under directories that do not exist yet", ["a", "b", "c", "new.ts"], ["a", "b", "c", "new.ts"]],
    ["a path through a regular file", ["dir", "existing.ts", "child.ts"], ["dir", "existing.ts", "child.ts"]],
    ["a dangling link as the final component", ["dangling"], ["dir", "not-yet.ts"]],
    ["a dangling link whose target's parents are missing", ["dangling-deep"], ["missing", "deep", "x.ts"]],
    ["a new file reached through a directory link and a parent step", ["dir-link", "..", "dir", "new.ts"], ["dir", "new.ts"]],
    ["a new file in a directory that may not be created in", ["read-only", "new.ts"], ["read-only", "new.ts"]]
  ])("resolves %s without an error", (_label, target, expected) => {
    expect(resolveReal(at(...target))).toEqual({ originalPath: at(...target), resolvedPath: at(...expected) });
  });

  it("resolves a relative new file against the working directory", () => {
    expect(resolveReal("dir/new.ts")).toEqual({ originalPath: "dir/new.ts", resolvedPath: at("dir", "new.ts") });
  });

  it.skipIf(!modesApply).each([
    ["a new file", "new.ts"],
    ["an existing file", "existing.ts"]
  ])("resolves %s in a directory that can be written but not listed", (_label, name) => {
    expect(resolveReal(at("write-only", name))).toEqual({ originalPath: at("write-only", name), resolvedPath: at("write-only", name) });
  });

  it.skipIf(!modesApply).each([
    ["a directory without search permission", ["no-search", "sub", "new.ts"]],
    ["a link into a directory without search permission", ["into-no-search", "new.ts"]]
  ])("reports a target under %s as unresolved: the write could not reach it either", (_label, target) => {
    expect(resolveReal(at(...target))).toEqual({ originalPath: at(...target), error: expect.stringMatching(/^EACCES\b/) });
  });

  it.each([
    ["a two-link cycle", ["cycle-a"], /^symlink-cycle:/],
    ["a cycle with a tail after it", ["cycle-a", "x.ts"], /^symlink-cycle:/],
    ["a link to itself", ["self"], /^symlink-cycle:/],
    ["a component longer than any filesystem name", ["dir", `${"n".repeat(4096)}.ts`], /^ENAMETOOLONG\b/],
    ["a path longer than any filesystem path", [...Array.from({ length: 400 }, () => "d".repeat(40)), "x.ts"], /^ENAMETOOLONG\b/]
  ])("reports %s as unresolved", (_label, target, error) => {
    expect(resolveReal(at(...target))).toEqual({ originalPath: at(...target), error: expect.stringMatching(error) });
  });

  it("reports a path containing a NUL as unresolved", () => {
    const originalPath = at("dir", "a\0b.ts");
    const resolution = resolveReal(originalPath);
    expect(resolution.resolvedPath).toBeUndefined();
    expect(resolution.error).toMatch(/null bytes/);
  });

  it.each(["EIO", "ESTALE", "EPERM", "EACCES", "ELOOP"])("reports a component the host fails to stat with %s as unresolved", (code) => {
    const host: ToolPathHost = {
      path: nodePath,
      realpathSync,
      readlinkSync,
      lstatSync: (value) => {
        if (value === at("mount")) throw Object.assign(new Error(`${code}: simulated, lstat '${value}'`), { code });
        return lstatSync(value);
      }
    };
    expect(resolveReal(at("mount", "x.ts"), host)).toEqual({ originalPath: at("mount", "x.ts"), error: expect.stringMatching(new RegExp(`^${code}\\b`)) });
  });

  // An editor that replaces a file, or a build that removes its output, can take the component
  // away between the two reads. It is then missing, like a file that never existed: not an error.
  it.each(["ENOENT", "ENOTDIR"])("resolves a component that vanishes after it was stat-ed (%s) as spelled", (code) => {
    const host: ToolPathHost = {
      path: nodePath,
      lstatSync,
      readlinkSync,
      realpathSync: (value) => {
        if (value === at("dir", "existing.ts")) throw Object.assign(new Error(`${code}: simulated, realpath '${value}'`), { code });
        return realpathSync(value);
      }
    };
    expect(resolveReal(at("dir", "existing.ts"), host)).toEqual({ originalPath: at("dir", "existing.ts"), resolvedPath: at("dir", "existing.ts") });
  });

  it("resolves a link that vanishes before it is read as spelled", () => {
    const host: ToolPathHost = {
      path: nodePath,
      lstatSync,
      realpathSync,
      readlinkSync: (value) => {
        if (value === at("dangling")) throw Object.assign(new Error(`ENOENT: simulated, readlink '${value}'`), { code: "ENOENT" });
        return readlinkSync(value);
      }
    };
    expect(resolveReal(at("dangling"), host)).toEqual({ originalPath: at("dangling"), resolvedPath: at("dangling") });
  });

  it("still reports a realpath failure that is not a missing component", () => {
    const host: ToolPathHost = {
      path: nodePath,
      lstatSync,
      readlinkSync,
      realpathSync: (value) => {
        if (value === at("dir", "existing.ts")) throw Object.assign(new Error(`EIO: simulated, realpath '${value}'`), { code: "EIO" });
        return realpathSync(value);
      }
    };
    expect(resolveReal(at("dir", "existing.ts"), host)).toEqual({ originalPath: at("dir", "existing.ts"), error: expect.stringMatching(/^EIO\b/) });
  });
});
