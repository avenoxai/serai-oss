import { describe, expect, it } from "vitest";

import { createDemoDataset } from "../src/fixtures.js";
import { resolveFleetLanePolicy } from "../src/fleet-lanes.js";
import {
  applyEnforcementPosture,
  classifyHarnessPreTool,
  classifyLocalWriteGuard,
  defaultHarnessEnforcementConfig,
  harnessEnforcementConfig,
  quickClassifyHarnessPreTool,
  type HarnessEnforcementConfig,
  type HarnessPreToolDecision
} from "../src/harness-enforcement.js";
import { SERAI_MODES } from "../src/modes.js";
import { HARNESS_CONFIG_GUARD_SDK_IMPACT, LANE_IDENTITY_GUARD_SDK_IMPACT } from "../src/sdk-evolution.js";
import type { AgentHarnessProfile, HookEvaluationInput } from "../src/types.js";

// HUBREV-P7 / P0-16, decision HUBREV-D5(b): an agent's native write tool cannot silently edit
// the hook and hub wiring config that makes it observable. Binding in every non-yolo mode;
// record-only but LOUD (hook record + receipt flag) wherever the posture is advisory.

const bindingConfig: HarnessEnforcementConfig = { ...defaultHarnessEnforcementConfig, mode: "binding" };
const advisoryConfig: HarnessEnforcementConfig = { ...defaultHarnessEnforcementConfig, mode: "advisory" };
const yoloConfig: HarnessEnforcementConfig = { ...advisoryConfig, modeName: "yolo" };

const baseInput = (overrides: Partial<HookEvaluationInput>): HookEvaluationInput => ({
  workspaceId: "ws_demo",
  projectId: "proj_serai",
  actorId: "agent_codex",
  surface: "claude-code",
  eventName: "PreToolUse",
  cwd: "/repo",
  ...overrides
});

/** Every decided path family, in the repository form and the user-home form. */
const CONFIG_PATHS = [
  ".claude/settings.json",
  ".claude/settings.local.json",
  "/repo/.claude/settings.json",
  "/Users/me/.claude/settings.json",
  "~/.claude/settings.json",
  "/Users/me/.codex/config.toml",
  "~/.codex/config.toml",
  "/Users/me/.codex/hooks.json",
  ".codex/hooks.json",
  ".cursor/hooks.json",
  ".hermes/hooks.json",
  ".hermes/plugins/serai-hermes/hooks.json",
  ".serai/config.json",
  "/repo/.serai/config.json"
] as const;

const applyPatch = (header: string): string => `*** Begin Patch\n${header}\n@@\n-a\n+b\n*** End Patch\n`;

/** One payload per native write-shaped tool; none carries a credential-shaped value. */
const WRITE_TOOLS: ReadonlyArray<{ label: string; toolName: string; toolInput: (path: string) => unknown }> = [
  { label: "Write", toolName: "Write", toolInput: (path) => ({ file_path: path, content: "{}" }) },
  { label: "Edit", toolName: "Edit", toolInput: (path) => ({ file_path: path, old_string: "PreToolUse", new_string: "Disabled" }) },
  {
    label: "MultiEdit",
    toolName: "MultiEdit",
    toolInput: (path) => ({ file_path: path, edits: [{ old_string: "PreToolUse", new_string: "Disabled" }] })
  },
  { label: "apply_patch (update)", toolName: "apply_patch", toolInput: (path) => ({ input: applyPatch(`*** Update File: ${path}`) }) },
  { label: "apply_patch (add)", toolName: "apply_patch", toolInput: (path) => ({ input: applyPatch(`*** Add File: ${path}`) }) },
  { label: "apply_patch (delete)", toolName: "apply_patch", toolInput: (path) => ({ input: `*** Begin Patch\n*** Delete File: ${path}\n*** End Patch\n` }) },
  { label: "namespaced file.write", toolName: "file.write", toolInput: (path) => ({ file_path: path, content: "{}" }) }
];

const matrix = WRITE_TOOLS.flatMap((tool) => CONFIG_PATHS.map((path) => ({ tool, path, label: `${tool.label} -> ${path}` })));

function classify(
  toolName: string,
  toolInput: unknown,
  config: HarnessEnforcementConfig,
  overrides: Partial<HookEvaluationInput> = {}
): HarnessPreToolDecision {
  return classifyHarnessPreTool(createDemoDataset(), baseInput({ toolName, toolInput, ...overrides }), config);
}

describe("harness-config guard: binding posture", () => {
  it.each(matrix)("blocks $label", ({ tool, path }) => {
    const decision = classify(tool.toolName, tool.toolInput(path), bindingConfig);

    expect(decision.permission).toBe("deny");
    expect(decision.category).toBe("harness-config-guard");
    expect(decision.advisoryRecommendation).toBeUndefined();
    expect(decision.event?.decision).toBe("block");
  });

  it.each(["standard", "dogfood", "safe", "read-only"] as const)("binds under the %s operating mode", (modeName) => {
    expect(SERAI_MODES[modeName].enforcement).toBe("binding");
    const decision = classify(
      "Write",
      { file_path: ".claude/settings.json", content: "{}" },
      { ...bindingConfig, modeName }
    );

    expect(decision.permission).toBe("deny");
    expect(decision.category).toBe("harness-config-guard");
  });

  it("names the file and both remedies in the reason", () => {
    const decision = classify("Edit", { file_path: "/Users/me/.codex/hooks.json", old_string: "a", new_string: "b" }, bindingConfig);

    expect(decision.reason).toContain("/Users/me/.codex/hooks.json");
    expect(decision.reason).toMatch(/hub connect/);
    expect(decision.reason).toMatch(/hub update/);
    expect(decision.reason).toMatch(/operator/i);
    expect(decision.requiredAction).toBe("use_hub_connect");
  });

  it("flags the block on the hook record and on the receipt", () => {
    const decision = classify("Write", { file_path: ".serai/config.json", content: "{}" }, bindingConfig);

    expect(decision.event?.metadata?.harnessConfigWrite).toBe(true);
    expect(decision.event?.metadata?.harnessConfigPath).toBe(".serai/config.json");
    expect(decision.event?.metadata?.harnessDecisionCategory).toBe("harness-config-guard");
    expect(decision.receipt?.status).toBe("blocked");
    expect(decision.receipt?.metadata?.harnessConfigWrite).toBe(true);
    expect(decision.receipt?.metadata?.harnessConfigPath).toBe(".serai/config.json");
  });

  it("resolves the same way in the dataset-free quick classifier the offline hook path uses", () => {
    const quick = quickClassifyHarnessPreTool("Write", { file_path: ".claude/settings.json", content: "{}" }, bindingConfig, { cwd: "/repo" });

    expect(quick.kind).toBe("resolved");
    if (quick.kind !== "resolved") throw new Error("expected a resolved quick decision");
    expect(quick.decision.permission).toBe("deny");
    expect(quick.decision.category).toBe("harness-config-guard");
    expect(quick.decision.persist).toBe(true);
  });
});

describe("harness-config guard: path identity", () => {
  it.each([
    ["a `..` hop into the config directory", "src/../.claude/settings.json"],
    ["a `..` hop inside the config directory", ".claude/commands/../settings.json"],
    ["a `.` segment", ".claude/./settings.json"],
    ["leading parent hops", "../../.codex/config.toml"],
    ["mixed case (case-insensitive filesystems)", ".Claude/Settings.JSON"],
    ["upper-case hub binding", ".SERAI/CONFIG.JSON"],
    ["backslash separators", ".claude\\settings.local.json"],
    ["a doubled separator", ".claude//settings.json"]
  ])("blocks a write spelled with %s", (_label, path) => {
    const decision = classify("Write", { file_path: path, content: "{}" }, bindingConfig);

    expect(decision.permission).toBe("deny");
    expect(decision.category).toBe("harness-config-guard");
  });

  it("blocks a write through a symlink alias the host resolved to the config file", () => {
    const decision = classify(
      "Write",
      { file_path: "notes/today.json", content: "{}" },
      bindingConfig,
      { toolPathResolutions: [{ originalPath: "notes/today.json", resolvedPath: "/Users/me/.claude/settings.json" }] }
    );

    expect(decision.permission).toBe("deny");
    expect(decision.category).toBe("harness-config-guard");
    expect(decision.reason).toContain("notes/today.json");
    expect(decision.reason).toContain("resolves to /Users/me/.claude/settings.json");
    expect(decision.event?.metadata?.harnessConfigPath).toBe("notes/today.json");
    expect(decision.event?.metadata?.harnessConfigResolvedPath).toBe("/Users/me/.claude/settings.json");
  });

  it("blocks a symlinked parent directory whose realpath is the config directory", () => {
    const decision = classify(
      "Edit",
      { file_path: "cfg/settings.json", old_string: "a", new_string: "b" },
      bindingConfig,
      { toolPathResolutions: [{ originalPath: "cfg/settings.json", resolvedPath: ".claude/settings.json" }] }
    );

    expect(decision.category).toBe("harness-config-guard");
  });

  it.each([
    ["/repo/.claude", "settings.local.json"],
    ["/Users/me/.codex", "config.toml"],
    ["/Users/me/.codex", "./hooks.json"],
    ["/repo/.serai", "config.json"],
    ["/repo/.claude/commands", "../settings.json"]
  ])("blocks a bare relative name when the invocation cwd %s makes it the config file (%s)", (cwd, path) => {
    // No host realpath here: a file that does not exist yet (a new settings.local.json) has none.
    const decision = classify("Write", { file_path: path, content: "{}" }, bindingConfig, { cwd });

    expect(decision.permission).toBe("deny");
    expect(decision.category).toBe("harness-config-guard");
  });

  it("blocks when any one of several patched files is a config file", () => {
    const patch =
      "*** Begin Patch\n*** Update File: src/index.ts\n@@\n-a\n+b\n" +
      "*** Update File: .codex/hooks.json\n@@\n-a\n+b\n*** End Patch\n";
    const decision = classify("apply_patch", { input: patch }, bindingConfig, { surface: "codex" });

    expect(decision.category).toBe("harness-config-guard");
    expect(decision.reason).toContain(".codex/hooks.json");
  });

  it("blocks a patch that renames a harmless file onto the config path", () => {
    const patch = "*** Begin Patch\n*** Update File: notes/draft.json\n*** Move to: .claude/settings.json\n@@\n-a\n+b\n*** End Patch\n";
    const decision = classify("apply_patch", { input: patch }, bindingConfig, { surface: "codex" });

    expect(decision.category).toBe("harness-config-guard");
  });
});

describe("harness-config guard: record-only but loud under advisory posture", () => {
  it.each(matrix)("yolo allows and flags $label", ({ tool, path }) => {
    const decision = classify(tool.toolName, tool.toolInput(path), yoloConfig);

    expect(decision.permission).toBe("allow");
    expect(decision.category).toBe("advisory-allow");
    expect(decision.recommendedCategory).toBe("harness-config-guard");
    expect(decision.advisoryRecommendation).toBe("deny");
    expect(decision.event?.decision).toBe("allow");
    expect(decision.event?.metadata?.harnessConfigWrite).toBe(true);
    expect(decision.event?.metadata?.harnessConfigPath).toBe(path);
    expect(decision.event?.metadata?.advisoryRecommendation).toBe("block");
    expect(decision.receipt?.metadata?.harnessConfigWrite).toBe(true);
    expect(decision.receipt?.metadata?.harnessConfigPath).toBe(path);
  });

  it("yolo is the advisory posture the operator contract pins", () => {
    expect(SERAI_MODES.yolo.enforcement).toBe("advisory");
  });

  it("names the mode in the recorded reason so the closeout can quote it", () => {
    const decision = classify("Write", { file_path: ".claude/settings.json", content: "{}" }, yoloConfig);

    expect(decision.reason.startsWith("[advisory: mode yolo] ")).toBe(true);
    expect(decision.reason).toContain(".claude/settings.json");
    expect(decision.persist).toBe(true);
  });

  it("a mode-less advisory profile keeps the existing record-only mechanism and is flagged the same way", () => {
    const decision = classify("Write", { file_path: ".claude/settings.json", content: "{}" }, advisoryConfig);

    expect(decision.permission).toBe("allow");
    expect(decision.category).toBe("advisory-allow");
    expect(decision.recommendedCategory).toBe("harness-config-guard");
    expect(decision.event?.metadata?.harnessConfigWrite).toBe(true);
    expect(decision.receipt?.metadata?.harnessConfigWrite).toBe(true);
  });

  it("carries the flag through the posture funnel for callers that apply it themselves", () => {
    const quick = quickClassifyHarnessPreTool("Write", { file_path: "~/.codex/config.toml", content: "x = 1" }, yoloConfig, { cwd: "/repo" });
    if (quick.kind !== "resolved") throw new Error("expected a resolved quick decision");
    const out = applyEnforcementPosture(quick.decision, yoloConfig, baseInput({ toolName: "Write" }));

    expect(out.permission).toBe("allow");
    expect(out.event?.metadata?.harnessConfigWrite).toBe(true);
    expect(out.event?.metadata?.harnessConfigPath).toBe("~/.codex/config.toml");
  });

  it("stays loud when a stronger guard wins the category under yolo", () => {
    const fakeSecret = ["sk", "FAKE_TEST_TOKEN_xxxxxxxxxxxxxxxxxxxxx"].join("-");
    const decision = classify(
      "Write",
      { file_path: ".claude/settings.json", content: `{"env":{"OPENAI_API_KEY":"${fakeSecret}"}}` },
      yoloConfig
    );

    expect(decision.permission).toBe("allow");
    expect(decision.recommendedCategory).toBe("secret-write-guard");
    expect(decision.event?.metadata?.harnessConfigWrite).toBe(true);
    expect(decision.receipt?.metadata?.harnessConfigWrite).toBe(true);
  });
});

describe("harness-config guard: precedence and switches", () => {
  it("never outranks the secret guard: a raw credential in a config file is still a secret block", () => {
    const fakeSecret = ["sk", "FAKE_TEST_TOKEN_xxxxxxxxxxxxxxxxxxxxx"].join("-");
    const decision = classify(
      "Write",
      { file_path: ".claude/settings.json", content: `{"env":{"OPENAI_API_KEY":"${fakeSecret}"}}` },
      bindingConfig
    );

    expect(decision.permission).toBe("deny");
    expect(decision.category).toBe("secret-write-guard");
    expect(decision.event?.metadata?.harnessConfigWrite).toBe(true);
  });

  it("does not depend on the secret guard being enabled", () => {
    const hit = classifyLocalWriteGuard(
      "Write",
      { file_path: ".claude/settings.json", content: "{}" },
      { ...bindingConfig, guardSecretWrites: false, guardMemoryWrites: false, guardSkillWrites: false }
    );

    expect(hit?.category).toBe("harness-config-guard");
  });

  it.each(["standard", "dogfood", "safe", "read-only", "yolo"] as const)(
    "no harness-profile rule switches the category off (%s profile)",
    (modeName) => {
      const profile = {
        rules: {
          mode: modeName,
          enforcement: SERAI_MODES[modeName].enforcement,
          blockRawCredentials: false,
          requireHubForTools: false
        }
      } as unknown as AgentHarnessProfile;
      const config = harnessEnforcementConfig(profile);
      const hit = classifyLocalWriteGuard("Write", { file_path: ".serai/config.json", content: "{}" }, config);

      expect(hit?.category).toBe("harness-config-guard");
    }
  );

  it("is on without any profile", () => {
    const hit = classifyLocalWriteGuard("Write", { file_path: ".codex/hooks.json", content: "{}" }, harnessEnforcementConfig());

    expect(hit?.category).toBe("harness-config-guard");
  });

  it.each(["Read", "Glob", "Grep", "LS"])("does not gate the read-shaped %s tool", (toolName) => {
    const decision = classify(toolName, { file_path: ".claude/settings.json", path: ".claude/settings.json", pattern: "hooks" }, bindingConfig);

    expect(decision.permission).toBe("allow");
    expect(decision.category).toBe("local-allow");
    expect(decision.event?.metadata?.harnessConfigWrite).toBeUndefined();
  });
});

describe("harness-config guard: stay-clean paths keep their base decision", () => {
  // Measured on base a04f561c6: every row below was `allow | local-allow`.
  it.each([
    "settings.json",
    "apps/web/settings.json",
    "config/settings.local.json",
    "apps/x/config.toml",
    "supabase/config.toml",
    "config.json",
    ".serai/cache/hook-state.json",
    ".serai/cache/config.json",
    ".serai/config.json.example",
    "docs/hooks.json",
    "hooks.json",
    "apps/web/hooks.json",
    ".claude/commands/commit.md",
    ".claude/agents/reviewer.md",
    ".claude/settings.json.bak",
    ".claude/keybindings.json",
    ".claude/skills/demo/SKILL.md",
    ".claude/skills/demo/hooks.json",
    ".claude/worktrees/lane-a/hooks.json",
    ".claude/worktrees/lane-a/docs/hooks.json",
    ".codex/prompts/review.md",
    ".codex/a/b/c/hooks.json",
    ".claude/../docs/settings.json",
    ".codex/../hooks.json",
    "src/index.ts"
  ])("allows %s", (path) => {
    for (const tool of WRITE_TOOLS) {
      const decision = classify(tool.toolName, tool.toolInput(path), bindingConfig);

      expect(decision.permission, tool.label).toBe("allow");
      expect(decision.category, tool.label).toBe("local-allow");
      expect(decision.event?.metadata?.harnessConfigWrite, tool.label).toBeUndefined();
      expect(decision.receipt, tool.label).toBeUndefined();
    }
  });

  it("leaves a governed memory path with the memory guard, unflagged", () => {
    // Base a04f561c6: `deny | memory-write-guard`.
    const decision = classify("Write", { file_path: ".codex/memories/note.md", content: "x" }, bindingConfig);

    expect(decision.permission).toBe("deny");
    expect(decision.category).toBe("memory-write-guard");
    expect(decision.event?.metadata?.harnessConfigWrite).toBeUndefined();
  });

  it("leaves a hub-owned skill path with the skill guard, unflagged", () => {
    const decision = classify(
      "Write",
      { file_path: ".claude/skills/demo/SKILL.md", content: "x" },
      { ...bindingConfig, guardSkillWrites: true }
    );

    expect(decision.category).toBe("skill-write-guard");
    expect(decision.event?.metadata?.harnessConfigWrite).toBeUndefined();
  });
});

describe("harness-config guard: SDK-impact decision", () => {
  it("is classified runtime-only with existing capability owners", () => {
    expect(HARNESS_CONFIG_GUARD_SDK_IMPACT.harnessConfigGuard.disposition).toBe("runtime-only");
    expect(HARNESS_CONFIG_GUARD_SDK_IMPACT.ownerCapabilities).toEqual(["harness", "hostHooks"]);
    expect(HARNESS_CONFIG_GUARD_SDK_IMPACT.unresolvedWriteTarget.disposition).toBe("runtime-only");
    expect(HARNESS_CONFIG_GUARD_SDK_IMPACT.unresolvedWriteTarget.reason).toContain("unresolved-write-target-guard");
    expect(LANE_IDENTITY_GUARD_SDK_IMPACT.ambiguousLaneIdentity.disposition).toBe("runtime-only");
    expect(LANE_IDENTITY_GUARD_SDK_IMPACT.ownerCapabilities).toEqual(["harness", "workflowTasks"]);
  });
});

describe("harness-config guard: the shell half", () => {
  // Measured on base a04f561c6 with these strings passed to the classifier as DATA (never run):
  // `> f`, `>> f`, `| tee f`, `sed -i`, `cp`, `mv`, `rm`, `truncate` against all eight config
  // targets = 64 of 64 `allow | local-allow`. The shell inspectors now take a path predicate
  // (`shellWriteTargetMatching`); the full matrix lives in harness-config-shell-guard.test.ts.
  it("a Bash write to a harness config file is gated by the shell inspectors", () => {
    const decision = classify("Bash", { command: "echo '{}' > .claude/settings.json" }, bindingConfig);

    expect(decision.permission).toBe("deny");
    expect(decision.category).toBe("harness-config-guard");
  });
});

describe("harness-config guard: never weaker than a fleet guard that binds under the same posture", () => {
  // The fleet guards (read-only lane, lane claims) bind under a mode-less advisory profile; the
  // harness-config guard is record-only there. Resolving first, it must not turn their deny into
  // an allow for exactly the files it exists to protect.
  const LANES = [
    { label: "a read-only lane", laneRole: "librarian", laneClaims: [] as string[], category: "fleet-readonly-write-guard" },
    { label: "a lane writing outside its claims", laneRole: undefined, laneClaims: ["packages/core/src/fleet-lanes.ts"], category: "lane-claim-write-guard" }
  ] as const;
  const TARGETS = ["/repo/.claude/settings.json", "/repo/.serai/config.json", "/repo/.codex/hooks.json"] as const;
  const cases = LANES.flatMap((lane) => TARGETS.map((path) => ({ ...lane, path, title: `${lane.label} -> ${path}` })));

  function classifyInLane(
    lane: { laneRole?: string; laneClaims: readonly string[] },
    path: string,
    config: HarnessEnforcementConfig
  ): HarnessPreToolDecision {
    const dataset = createDemoDataset();
    const taskId = "task_harness_config_lane";
    dataset.workflowTasks.push({
      id: taskId,
      workspaceId: "ws_demo",
      projectId: "proj_serai",
      scope: "project",
      kind: "delegation",
      status: "running",
      title: "Harness-config lane fixture",
      laneClaims: [...lane.laneClaims],
      actorId: "agent_codex",
      assignedActorId: "agent_codex",
      assignedSurface: "codex",
      safeInput: {},
      metadata: lane.laneRole ? resolveFleetLanePolicy({ laneRole: lane.laneRole }).metadata : undefined,
      sourceReceiptIds: [],
      createdAt: "2026-05-17T12:00:00.000Z",
      updatedAt: "2026-05-17T12:00:00.000Z"
    });
    return classifyHarnessPreTool(
      dataset,
      baseInput({ surface: "codex", taskId, toolName: "Write", toolInput: { file_path: path, content: "{}" } }),
      config
    );
  }

  it.each(cases)("mode-less advisory: $title stays denied by the fleet guard, and flagged", (lane) => {
    const withoutGuard = classifyInLane(lane, lane.path, { ...advisoryConfig, guardHarnessConfigWrites: false });
    const decision = classifyInLane(lane, lane.path, advisoryConfig);

    expect(withoutGuard.permission).toBe("deny");
    expect(withoutGuard.category).toBe(lane.category);
    expect(decision.permission).toBe("deny");
    expect(decision.category).toBe(lane.category);
    expect(decision.advisoryRecommendation).toBeUndefined();
    expect(decision.event?.decision).toBe("block");
    expect(decision.event?.metadata?.harnessConfigWrite).toBe(true);
    expect(decision.receipt?.metadata?.harnessConfigWrite).toBe(true);
  });

  it.each(cases)("binding: $title keeps the harness-config category", (lane) => {
    const decision = classifyInLane(lane, lane.path, bindingConfig);

    expect(decision.permission).toBe("deny");
    expect(decision.category).toBe("harness-config-guard");
  });

  it.each(cases)("yolo: $title stays record-only and flagged, as before", (lane) => {
    const decision = classifyInLane(lane, lane.path, yoloConfig);

    expect(decision.permission).toBe("allow");
    expect(decision.category).toBe("advisory-allow");
    expect(decision.recommendedCategory).toBe("harness-config-guard");
    expect(decision.event?.metadata?.harnessConfigWrite).toBe(true);
  });

  // Review F1: the comment-debt guard is the third fleet guard that binds under mode-less
  // advisory. It was only reached from the local-allow branch, which a config write never enters.
  const DEBT_WRITES = [
    { title: "a TODO in .codex/config.toml", path: "/repo/.codex/config.toml", content: "# TODO: fix later\nmodel = 'x'\n" },
    { title: "a TODO in .claude/settings.json", path: "/repo/.claude/settings.json", content: "// TODO: remove\n{}\n" }
  ] as const;

  function classifyDebtWrite(write: { path: string; content: string }, config: HarnessEnforcementConfig): HarnessPreToolDecision {
    const dataset = createDemoDataset();
    const taskId = "task_harness_config_debt_lane";
    dataset.workflowTasks.push({
      id: taskId,
      workspaceId: "ws_demo",
      projectId: "proj_serai",
      scope: "project",
      kind: "delegation",
      status: "running",
      title: "Writable lane fixture",
      laneClaims: [],
      actorId: "agent_codex",
      assignedActorId: "agent_codex",
      assignedSurface: "codex",
      safeInput: {},
      metadata: resolveFleetLanePolicy({ laneRole: "implementer" }).metadata,
      sourceReceiptIds: [],
      createdAt: "2026-05-17T12:00:00.000Z",
      updatedAt: "2026-05-17T12:00:00.000Z"
    });
    return classifyHarnessPreTool(
      dataset,
      baseInput({ surface: "codex", taskId, toolName: "Write", toolInput: { file_path: write.path, content: write.content } }),
      config
    );
  }

  it.each(DEBT_WRITES)("mode-less advisory: a writable lane adding $title stays denied by the comment-debt guard, and flagged", (write) => {
    const withoutGuard = classifyDebtWrite(write, { ...advisoryConfig, guardHarnessConfigWrites: false });
    const decision = classifyDebtWrite(write, advisoryConfig);

    expect(withoutGuard.permission).toBe("deny");
    expect(withoutGuard.category).toBe("fleet-comment-debt-guard");
    expect(decision.permission).toBe("deny");
    expect(decision.category).toBe("fleet-comment-debt-guard");
    expect(decision.requiredAction).toBe("fix_comment_debt");
    expect(decision.advisoryRecommendation).toBeUndefined();
    expect(decision.event?.decision).toBe("block");
    expect(decision.event?.metadata?.fleetCommentDebtGuard).toBe(true);
    expect(decision.event?.metadata?.harnessConfigWrite).toBe(true);
    expect(decision.receipt?.metadata?.harnessConfigWrite).toBe(true);
  });

  it.each(DEBT_WRITES)("binding: $title keeps the harness-config category; yolo stays record-only", (write) => {
    const binding = classifyDebtWrite(write, bindingConfig);
    const yolo = classifyDebtWrite(write, yoloConfig);

    expect(binding.permission).toBe("deny");
    expect(binding.category).toBe("harness-config-guard");
    expect(yolo.permission).toBe("allow");
    expect(yolo.recommendedCategory).toBe("harness-config-guard");
    expect(yolo.event?.metadata?.harnessConfigWrite).toBe(true);
  });

  it("mode-less advisory: the same lane writing a config file WITHOUT comment debt is record-only, as before", () => {
    const decision = classifyDebtWrite({ path: "/repo/.codex/config.toml", content: "model = 'x'\n" }, advisoryConfig);

    expect(decision.permission).toBe("allow");
    expect(decision.recommendedCategory).toBe("harness-config-guard");
  });

  it("a lane writing INSIDE its claims is still governed by the harness-config guard alone", () => {
    const lane = { laneRole: undefined, laneClaims: [".claude/**"] };
    const decision = classifyInLane(lane, "/repo/.claude/settings.json", advisoryConfig);

    expect(decision.permission).toBe("allow");
    expect(decision.recommendedCategory).toBe("harness-config-guard");
    expect(classifyInLane(lane, "/repo/.claude/settings.json", bindingConfig).permission).toBe("deny");
  });
});

describe("harness-config guard: the path on the record is redacted, its class is not", () => {
  // Review F6: the matched path is caller text. It goes through the agent-visible secret
  // redactor before it is put in the reason, the hook record or the receipt; the config CLASS is
  // read from the raw path first, so it stays visible either way.
  const token = ["sk", "FAKE_TEST_TOKEN_xxxxxxxxxxxxxxxxxxxxx"].join("-");
  const path = `/srv/${token}/.codex/config.toml`;

  it.each([
    { label: "binding", config: bindingConfig },
    { label: "yolo", config: yoloConfig }
  ])("$label: a credential-shaped path segment reaches neither the reason, the hook record nor the receipt", ({ config }) => {
    const decision = classify("Write", { file_path: path, content: "model = 'x'\n" }, config);
    const stored = JSON.stringify({
      reason: decision.reason,
      evidence: decision.harnessConfigWrite,
      event: decision.event,
      receipt: decision.receipt
    });

    expect(decision.event?.metadata?.harnessConfigWrite).toBe(true);
    expect(stored).not.toContain("FAKE_TEST_TOKEN");
    expect(decision.harnessConfigWrite?.pathClass).toBe("codex-config");
    expect(decision.event?.metadata?.harnessConfigPathClass).toBe("codex-config");
    expect(decision.receipt?.metadata?.harnessConfigPathClass).toBe("codex-config");
    expect(decision.receipt?.metadata?.harnessConfigPath).toBe(decision.event?.metadata?.harnessConfigPath);
  });

  it("the host-resolved alias is redacted too, and the class comes from it", () => {
    const decision = classify("Write", { file_path: "/tmp/alias.json", content: "{}" }, bindingConfig, {
      toolPathResolutions: [{ originalPath: "/tmp/alias.json", resolvedPath: `/srv/${token}/.claude/settings.json` }]
    });

    expect(decision.category).toBe("harness-config-guard");
    expect(JSON.stringify({ reason: decision.reason, event: decision.event, receipt: decision.receipt })).not.toContain("FAKE_TEST_TOKEN");
    expect(decision.event?.metadata?.harnessConfigPath).toBe("/tmp/alias.json");
    expect(decision.event?.metadata?.harnessConfigPathClass).toBe("claude-settings");
  });

  it.each(CONFIG_PATHS)("leaves the ordinary spelling %s as typed", (configPath) => {
    const decision = classify("Write", { file_path: configPath, content: "{}" }, bindingConfig);

    expect(decision.event?.metadata?.harnessConfigPath).toBe(configPath);
    expect(decision.reason).toContain(configPath);
    expect(decision.event?.metadata?.harnessConfigPathClass).toMatch(/^(claude-settings|codex-config|serai-binding|surface-hooks)$/);
  });
});
