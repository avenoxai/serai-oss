import { describe, expect, it } from "vitest";

import { createDemoDataset } from "../src/fixtures.js";
import {
  applyEnforcementPosture,
  classifyHarnessPreTool,
  defaultHarnessEnforcementConfig,
  harnessUnreachableDecision,
  recognizeHostCommandRewrite,
  renderClaudeCodePreTool,
  renderCodexPreTool,
  renderGovernedRewriteLine,
  stampPostToolUseBypassMetadata,
  GOVERNED_REWRITE_RENDER_BUDGET,
  type HarnessPreToolDecision
} from "../src/harness-enforcement.js";
import { evaluateHookEvent } from "../src/harness.js";
import {
  normalizeHostCommandV0,
  HOST_COMMAND_MAX_CANONICAL_BYTES,
  type HostCommandNormalizationRuntimeV0,
  type HostCommandRequestV0,
  type HostCommandResolverProfileV0
} from "../src/host-commands.js";
import type { HookEvaluationInput, HubDataset } from "../src/types.js";

/**
 * G061 (triage-0821): a gap now also carries the inspector fragments that classified the
 * call. These assertions are about the route_absent / route_disabled DISCRIMINATION, so
 * they compare the gap without that field and check the evidence separately.
 */
function gapShape(gap: unknown): unknown {
  if (!gap || typeof gap !== "object") return gap;
  const { evidence: _evidence, ...rest } = gap as Record<string, unknown>;
  return rest;
}

function gapEvidence(gap: unknown): string[] | undefined {
  return (gap as { evidence?: string[] } | undefined)?.evidence;
}

const HASHES = {
  node: "a".repeat(64),
  script: "b".repeat(64),
  gh: "c".repeat(64),
  ssh: "d".repeat(64),
  supabase: "e".repeat(64)
};

function profiles(): HostCommandResolverProfileV0[] {
  return [
    {
      resolverId: "db-q-v1",
      executablePath: "/usr/bin/node",
      executableSha256: HASHES.node,
      boundFiles: [{ path: "/repo/scripts/db-q.mjs", sha256: HASHES.script }],
      credentialSlots: [
        { slot: "project-ref", targetEnv: "SUPABASE_PROJECT_REF", allowedHostEnvNames: ["REF"] },
        { slot: "access-token", targetEnv: "SUPABASE_ACCESS_TOKEN", allowedHostEnvNames: ["TOKEN"] }
      ]
    },
    {
      resolverId: "gh-v1",
      executablePath: "/usr/local/bin/gh",
      executableSha256: HASHES.gh,
      allowedHosts: ["github.com"],
      credentialSlots: [
        { slot: "token", targetEnv: "GH_TOKEN", allowedHostEnvNames: ["GH_TOKEN"] }
      ]
    },
    {
      resolverId: "ssh-v1",
      executablePath: "/usr/bin/ssh",
      executableSha256: HASHES.ssh,
      allowedDestinations: ["deploy@example.test"],
      credentialSlots: [
        { slot: "ssh-auth-sock", targetEnv: "SSH_AUTH_SOCK", allowedHostEnvNames: ["SSH_AUTH_SOCK"] }
      ]
    },
    {
      resolverId: "supabase-cli-v1",
      executablePath: "/usr/local/bin/supabase",
      executableSha256: HASHES.supabase,
      credentialSlots: [
        { slot: "token", targetEnv: "SUPABASE_ACCESS_TOKEN", allowedHostEnvNames: ["SUPABASE_ACCESS_TOKEN"] }
      ]
    },
    {
      resolverId: "db-cost-snapshot-v1",
      executablePath: "/usr/bin/node",
      executableSha256: HASHES.node,
      boundFiles: [{ path: "/repo/scripts/db-q.mjs", sha256: HASHES.script }],
      credentialSlots: [
        { slot: "project-ref", targetEnv: "SUPABASE_PROJECT_REF", allowedHostEnvNames: ["REF"] },
        { slot: "access-token", targetEnv: "SUPABASE_ACCESS_TOKEN", allowedHostEnvNames: ["TOKEN"] }
      ],
      enabled: true
    }
  ];
}

function runtime(): HostCommandNormalizationRuntimeV0 {
  const hashes = new Map([
    ["/usr/bin/node", HASHES.node],
    ["/repo/scripts/db-q.mjs", HASHES.script],
    ["/usr/local/bin/gh", HASHES.gh],
    ["/usr/bin/ssh", HASHES.ssh],
    ["/usr/local/bin/supabase", HASHES.supabase]
  ]);
  return {
    hostId: () => "host-primary",
    profiles,
    realpath: (path) => path,
    sha256File: (path) => hashes.get(path) ?? "f".repeat(64)
  };
}

function projectHarness(dataset: HubDataset) {
  const profile = dataset.harnessProfiles.find((item) => item.id === "harness_project_agents");
  if (!profile) throw new Error("demo project harness profile missing");
  return profile;
}

function postToolInput(toolName: string, toolInput: unknown, sessionId: string): HookEvaluationInput {
  return {
    workspaceId: "ws_demo",
    projectId: "proj_serai",
    actorId: "agent_codex",
    surface: "codex",
    sessionId,
    eventName: "PostToolUse",
    toolName,
    toolInput,
    toolOutput: { ok: true }
  };
}

describe("exact native Bash host-command rewrites", () => {
  it.each([
    ["db-q-v1", "node scripts/db-q.mjs \"select count(*) from public.items\""],
    ["db-cost-snapshot-v1", "db-cost-snapshot Q00_ANCHOR_START"],
    ["gh-v1", "gh api repos/o/r"],
    ["ssh-v1", "ssh deploy@example.test uptime"],
    ["supabase-cli-v1", "supabase projects list"]
  ] as const)("round-trips the %s rewrite through the real resolver registry", async (resolverId, command) => {
    const rewrite = recognizeHostCommandRewrite({ command }, profiles());

    expect(rewrite).toMatchObject({ tool: "hub_invoke_host_command", confidence: "exact" });
    const request: HostCommandRequestV0 = rewrite!.input;
    const normalized = await normalizeHostCommandV0({
      request,
      runtime: runtime(),
      scope: {
        workspaceId: "ws_demo",
        projectId: "proj_serai",
        actorId: "agent_codex",
        surface: "codex"
      }
    });
    expect(normalized.descriptor.resolverId).toBe(resolverId);
  });

  it.each([
    ["pipeline", "gh api repos/o/r | jq ."],
    ["redirect", "gh api repos/o/r > out.json"],
    ["substitution", "gh api $(cat path)"],
    ["environment assignment", "GH_TOKEN=value gh api repos/o/r"],
    ["ambiguous quotes", "gh api \"repos/o/r"],
    ["unsupported flags", "gh auth status"],
    ["secret literal", "gh api sk-FAKE_TEST_TOKEN_xxxxxxxxxxxxxxxxxxxxx"],
    ["multiple commands", "gh api repos/o/r; gh api user"],
    ["glob", "gh api repos/*"],
    ["response file", "gh api @args.txt"]
  ])("emits no rewrite for %s", (_label, command) => {
    expect(recognizeHostCommandRewrite({ command }, profiles())).toBeUndefined();
  });

  it("keeps the db-cost rewrite disabled unless its secure profile says enabled true", () => {
    const omitted = profiles();
    omitted[4] = { ...omitted[4]!, enabled: undefined };
    expect(recognizeHostCommandRewrite({ command: "db-cost-snapshot Q00_ANCHOR_START" }, omitted)).toBeUndefined();

    const disabled = profiles();
    disabled[4] = { ...disabled[4]!, enabled: false };
    expect(recognizeHostCommandRewrite({ command: "db-cost-snapshot Q00_ANCHOR_START" }, disabled)).toBeUndefined();

    expect(recognizeHostCommandRewrite(
      { command: "db-cost-snapshot Q00_ANCHOR_START" },
      profiles()
    )).toMatchObject({ route: "db-cost-snapshot-v1", confidence: "exact" });

    expect(recognizeHostCommandRewrite(
      { command: "db-cost-snapshot Q22_NAMED_RAW_INDEX_DEFINITIONS" },
      profiles()
    )).toBeUndefined();
    const rawEnabled = profiles();
    rawEnabled[4] = { ...rawEnabled[4]!, allowRawIndexDefinitions: true };
    expect(recognizeHostCommandRewrite(
      { command: "db-cost-snapshot Q22_NAMED_RAW_INDEX_DEFINITIONS" },
      rawEnabled
    )).toMatchObject({ route: "db-cost-snapshot-v1", confidence: "exact" });
  });

  it("refuses ambiguous configured references and duplicate resolver matches", () => {
    const ambiguous = profiles();
    ambiguous[1] = {
      ...ambiguous[1]!,
      credentialSlots: [
        { slot: "token", targetEnv: "GH_TOKEN", allowedHostEnvNames: ["GH_TOKEN", "GH_ENTERPRISE_TOKEN"] }
      ]
    };
    expect(recognizeHostCommandRewrite({ command: "gh api repos/o/r" }, ambiguous)).toBeUndefined();

    const duplicate = profiles();
    duplicate.push({ ...duplicate[1]! });
    expect(recognizeHostCommandRewrite({ command: "gh api repos/o/r" }, duplicate)).toBeUndefined();
  });

  it("attaches the exact rewrite to a binding inspection and keeps no-route Bash honest", () => {
    const dataset = createDemoDataset();
    const input: HookEvaluationInput = {
      workspaceId: "ws_demo",
      projectId: "proj_serai",
      actorId: "agent_codex",
      surface: "codex",
      eventName: "PreToolUse",
      toolName: "Bash",
      toolInput: { command: "ssh deploy@example.test uptime" }
    };
    const exact = classifyHarnessPreTool(dataset, input, {
      ...defaultHarnessEnforcementConfig,
      hostCommandProfiles: profiles()
    });
    expect(exact.permission).toBe("ask");
    expect(exact.governedRewrite).toMatchObject({ tool: "hub_invoke_host_command", confidence: "exact" });

    const noRoute = classifyHarnessPreTool(dataset, { ...input, toolInput: { command: "cat .env" } });
    expect(noRoute.reason).toContain("No governed route exists for this call yet; capability gap recorded.");
    expect(noRoute.reason).not.toContain("route it through");
    expect(noRoute.requiredAction).toBeUndefined();
  });

  it.each([
    {
      label: "matching resolver behind a closed workspace gate",
      command: "ssh deploy@example.test uptime",
      allowHostExecution: false,
      config: defaultHarnessEnforcementConfig,
      expectedGap: {
        kind: "route_disabled",
        route: "ssh-v1",
        gate: "workspace.allowHostExecution"
      },
      expectedMessage: "A governed route exists (ssh-v1) but host-command execution is disabled for this workspace"
    },
    {
      label: "no matching resolver",
      command: "cat .env",
      allowHostExecution: false,
      config: defaultHarnessEnforcementConfig,
      expectedGap: { kind: "route_absent" },
      expectedMessage: "No governed route exists for this call yet"
    },
    {
      label: "matching resolver with every gate open",
      command: "ssh deploy@example.test uptime",
      allowHostExecution: true,
      config: { ...defaultHarnessEnforcementConfig, hostCommandProfiles: profiles() },
      expectedGap: undefined,
      expectedMessage: undefined
    },
    {
      label: "matching resolver with the host-command runtime reported off",
      command: "ssh deploy@example.test uptime",
      allowHostExecution: true,
      config: { ...defaultHarnessEnforcementConfig, hostCommandRuntime: "disabled" as const },
      expectedGap: {
        kind: "route_disabled",
        route: "ssh-v1",
        gate: "host-command.runtime"
      },
      expectedMessage: "the host-command runtime is disabled or its secure resolver config is unavailable"
    },
    {
      label: "matching resolver with the runtime on but no secure config loaded",
      command: "ssh deploy@example.test uptime",
      allowHostExecution: true,
      config: { ...defaultHarnessEnforcementConfig, hostCommandRuntime: "enabled" as const },
      expectedGap: {
        kind: "route_disabled",
        route: "ssh-v1",
        gate: "host-command.secure-config"
      },
      expectedMessage: "the secure host-command resolver profile is unavailable"
    },
    {
      label: "matching resolver with an unspecified host-command runtime state",
      command: "ssh deploy@example.test uptime",
      allowHostExecution: true,
      config: defaultHarnessEnforcementConfig,
      expectedGap: {
        kind: "route_disabled",
        route: "ssh-v1",
        gate: "host-command.runtime"
      },
      expectedMessage: "the host-command runtime is disabled or its secure resolver config is unavailable"
    },
    {
      label: "resolved route with no configured profile on this host",
      command: "ssh deploy@example.test uptime",
      allowHostExecution: true,
      config: {
        ...defaultHarnessEnforcementConfig,
        hostCommandProfiles: profiles().filter((profile) => profile.resolverId !== "ssh-v1")
      },
      expectedGap: {
        kind: "route_disabled",
        route: "ssh-v1",
        gate: "host-command.profile.absent"
      },
      expectedMessage: "A governed route exists (ssh-v1) but no resolver profile is configured for it on this host"
    },
    {
      label: "matching resolver outside the loaded profile scope",
      command: "ssh deploy@example.test uptime",
      allowHostExecution: true,
      config: {
        ...defaultHarnessEnforcementConfig,
        hostCommandProfiles: profiles().map((profile) => profile.resolverId === "ssh-v1"
          ? { ...profile, allowedDestinations: ["other@example.test"] }
          : profile)
      },
      expectedGap: {
        kind: "route_disabled",
        route: "ssh-v1",
        gate: "host-command.profile.scope",
        reason: "profile-grammar"
      },
      expectedMessage: "the call is outside the matching host-command resolver profile scope"
    },
    {
      label: "matching resolver whose required credential slot is unresolvable",
      command: "ssh deploy@example.test uptime",
      allowHostExecution: true,
      config: {
        ...defaultHarnessEnforcementConfig,
        hostCommandProfiles: profiles().map((profile) => profile.resolverId === "ssh-v1"
          ? { ...profile, credentialSlots: [{ slot: "key", targetEnv: "SSH_KEY", allowedHostEnvNames: [] }] }
          : profile)
      },
      expectedGap: {
        kind: "route_disabled",
        route: "ssh-v1",
        gate: "host-command.profile.scope",
        reason: "credential-slot-unresolvable"
      },
      expectedMessage:
        "its resolver profile does not resolve exactly one configured reference for a required credential slot"
    },
    {
      label: "matching resolver with two enabled profiles that both resolve",
      command: "ssh deploy@example.test uptime",
      allowHostExecution: true,
      config: {
        ...defaultHarnessEnforcementConfig,
        hostCommandProfiles: [
          ...profiles(),
          { ...profiles().find((profile) => profile.resolverId === "ssh-v1")! }
        ]
      },
      expectedGap: {
        kind: "route_disabled",
        route: "ssh-v1",
        gate: "host-command.profile.scope",
        reason: "ambiguous-profiles"
      },
      expectedMessage: "two or more enabled resolver profiles match it, so no single governed route is unambiguous"
    }
  ])("classifies $label through PreToolUse", ({
    command,
    allowHostExecution,
    config,
    expectedGap,
    expectedMessage
  }) => {
    const dataset = createDemoDataset();
    const workspace = dataset.workspaces.find((item) => item.id === "ws_demo")!;
    workspace.settings = { ...workspace.settings, allowHostExecution };
    const decision = classifyHarnessPreTool(dataset, {
      workspaceId: "ws_demo",
      projectId: "proj_serai",
      actorId: "agent_codex",
      surface: "codex",
      sessionId: `session_pre_${allowHostExecution}`,
      eventName: "PreToolUse",
      toolName: "Bash",
      toolInput: { command }
    }, config);

    expect(gapShape(decision.event?.metadata?.capabilityGap)).toEqual(expectedGap);
    expect(gapShape(decision.receipt?.metadata?.capabilityGap)).toEqual(expectedGap);
    // Whatever evidence rides along stays bounded and is echoed to the agent.
    const evidence = gapEvidence(decision.event?.metadata?.capabilityGap);
    if (evidence) {
      expect(evidence.length).toBeLessThanOrEqual(2);
      for (const fragment of evidence) expect(decision.reason).toContain(fragment);
    }
    if (expectedMessage) expect(decision.reason).toContain(expectedMessage);
    if (expectedGap === undefined) {
      expect(decision.governedRewrite).toMatchObject({
        tool: "hub_invoke_host_command",
        route: "ssh-v1",
        confidence: "exact"
      });
      expect(decision.reason).not.toContain("capability gap");
    }
  });

  it("names the oversize canonical request when only the credential envelope pushes it over", () => {
    // A base request that is legal on its own but cannot carry the profile's credential
    // envelope: the ONLY difference between it and a working rewrite is the size limit.
    const canonical = (argv: string[]) => JSON.stringify({ version: 0, command: "gh", argv });
    const argv = ["api", "repos/o/r"];
    const chunk = "x".repeat(4000);
    while (canonical([...argv, chunk]).length <= HOST_COMMAND_MAX_CANONICAL_BYTES) argv.push(chunk);
    const room = HOST_COMMAND_MAX_CANONICAL_BYTES - canonical(argv).length;
    if (room > 3) argv.push("x".repeat(room - 3));
    expect(canonical(argv).length).toBeLessThanOrEqual(HOST_COMMAND_MAX_CANONICAL_BYTES);

    const dataset = createDemoDataset();
    const workspace = dataset.workspaces.find((item) => item.id === "ws_demo")!;
    workspace.settings = { ...workspace.settings, allowHostExecution: true };
    const decision = classifyHarnessPreTool(dataset, {
      workspaceId: "ws_demo",
      projectId: "proj_serai",
      actorId: "agent_codex",
      surface: "codex",
      sessionId: "session_oversize_scope",
      eventName: "PreToolUse",
      toolName: "Bash",
      toolInput: { command: `gh ${argv.join(" ")}` }
    }, { ...defaultHarnessEnforcementConfig, hostCommandProfiles: profiles() });

    expect(decision.event?.metadata?.capabilityGap).toEqual({
      kind: "route_disabled",
      route: "gh-v1",
      gate: "host-command.profile.scope",
      reason: "request-oversize"
    });
    expect(decision.reason).toContain("the canonical governed request for it exceeds the host-command size limit");
    expect(decision.reason).not.toContain("outside the matching host-command resolver profile scope");
  });

  it("keeps a resolved route distinguishable from a genuinely absent one when no profile is configured", () => {
    const dataset = createDemoDataset();
    const workspace = dataset.workspaces.find((item) => item.id === "ws_demo")!;
    workspace.settings = { ...workspace.settings, allowHostExecution: true };
    const config = {
      ...defaultHarnessEnforcementConfig,
      hostCommandProfiles: profiles().filter((profile) => profile.resolverId !== "ssh-v1")
    };
    const base = {
      workspaceId: "ws_demo",
      projectId: "proj_serai",
      actorId: "agent_codex",
      surface: "codex" as const,
      eventName: "PreToolUse" as const,
      toolName: "Bash"
    };

    const profileAbsent = classifyHarnessPreTool(dataset, {
      ...base,
      sessionId: "session_profile_absent",
      toolInput: { command: "ssh deploy@example.test uptime" }
    }, config);
    const routeAbsent = classifyHarnessPreTool(dataset, {
      ...base,
      sessionId: "session_route_absent",
      toolInput: { command: "cat .env" }
    }, config);

    // The two must not collapse into the same gap: one is an incomplete host install,
    // the other is a genuine hub capability gap.
    expect(gapShape(profileAbsent.event?.metadata?.capabilityGap)).toEqual({
      kind: "route_disabled",
      route: "ssh-v1",
      gate: "host-command.profile.absent"
    });
    expect(gapShape(routeAbsent.event?.metadata?.capabilityGap)).toEqual({ kind: "route_absent" });
    // The credential-carrying probe attributes its own verdict (G061).
    expect(gapEvidence(routeAbsent.event?.metadata?.capabilityGap)?.[0]).toContain("credential_exposure");
    expect(routeAbsent.reason).toContain("Classified by credential_exposure");
    expect(profileAbsent.reason).toContain(
      "A governed route exists (ssh-v1) but no resolver profile is configured for it on this host"
    );
    expect(profileAbsent.reason).not.toContain("No governed route exists for this call yet");
    expect(routeAbsent.reason).toContain("No governed route exists for this call yet");
  });

  it("classifies the db-cost route as present but profile-disabled when enabled is omitted", () => {
    const dataset = createDemoDataset();
    const workspace = dataset.workspaces.find((item) => item.id === "ws_demo")!;
    workspace.settings = { ...workspace.settings, allowHostExecution: true };
    const profile = { ...profiles()[4]!, enabled: undefined };
    const decision = classifyHarnessPreTool(dataset, {
      workspaceId: "ws_demo",
      projectId: "proj_serai",
      actorId: "agent_codex",
      surface: "codex",
      sessionId: "session_db_cost_profile_disabled",
      eventName: "PreToolUse",
      toolName: "Bash",
      toolInput: { command: "db-cost-snapshot Q00_ANCHOR_START" }
    }, { ...defaultHarnessEnforcementConfig, hostCommandProfiles: [profile] });

    expect(decision.event?.metadata?.capabilityGap).toEqual({
      kind: "route_disabled",
      route: "db-cost-snapshot-v1",
      gate: "host-command.profile.enabled"
    });
    expect(decision.governedRewrite).toBeUndefined();
  });

  it("classifies Q22 as a present route behind the separate raw-definition opt-in", () => {
    const dataset = createDemoDataset();
    const workspace = dataset.workspaces.find((item) => item.id === "ws_demo")!;
    workspace.settings = { ...workspace.settings, allowHostExecution: true };
    const decision = classifyHarnessPreTool(dataset, {
      workspaceId: "ws_demo",
      projectId: "proj_serai",
      actorId: "agent_codex",
      surface: "codex",
      sessionId: "session_db_cost_raw_disabled",
      eventName: "PreToolUse",
      toolName: "Bash",
      toolInput: { command: "db-cost-snapshot Q22_NAMED_RAW_INDEX_DEFINITIONS" }
    }, { ...defaultHarnessEnforcementConfig, hostCommandProfiles: [profiles()[4]!] });

    expect(decision.event?.metadata?.capabilityGap).toEqual({
      kind: "route_disabled",
      route: "db-cost-snapshot-v1",
      gate: "host-command.profile.allowRawIndexDefinitions"
    });
    expect(decision.governedRewrite).toBeUndefined();
  });

  it("preserves advisory conversion for a governed host-command rewrite", () => {
    const dataset = createDemoDataset();
    const input: HookEvaluationInput = {
      workspaceId: "ws_demo",
      projectId: "proj_serai",
      actorId: "agent_codex",
      surface: "codex",
      sessionId: "session_advisory_host",
      eventName: "PreToolUse",
      toolName: "Bash",
      toolInput: { command: "ssh deploy@example.test uptime" }
    };
    const config = {
      ...defaultHarnessEnforcementConfig,
      mode: "advisory" as const,
      modeName: "yolo",
      hostCommandProfiles: profiles()
    };
    const advisory = classifyHarnessPreTool(dataset, input, config);
    expect(advisory).toMatchObject({ permission: "allow", category: "advisory-allow", advisoryRecommendation: "ask" });
    expect(advisory.governedRewrite?.tool).toBe("hub_invoke_host_command");
  });

  it("threads the caller enforcement config through PostToolUse capability-gap stamping", () => {
    const dataset = createDemoDataset();
    const workspace = dataset.workspaces.find((item) => item.id === "ws_demo")!;
    workspace.settings = { ...workspace.settings, allowHostExecution: true };
    const config = {
      ...defaultHarnessEnforcementConfig,
      hostCommandProfiles: profiles().map((profile) => profile.resolverId === "ssh-v1"
        ? { ...profile, allowedDestinations: ["other@example.test"] }
        : profile)
    };
    const preInput: HookEvaluationInput = {
      workspaceId: "ws_demo",
      projectId: "proj_serai",
      actorId: "agent_codex",
      surface: "codex",
      sessionId: "session_config_parity",
      eventName: "PreToolUse",
      toolName: "Bash",
      toolInput: { command: "ssh deploy@example.test uptime" }
    };
    const pre = classifyHarnessPreTool(dataset, preInput, config);
    dataset.hookEvents.push(pre.event!);

    const postInput: HookEvaluationInput = {
      ...preInput,
      eventName: "PostToolUse",
      toolOutput: { ok: true }
    };
    const unstampedPostEvent = {
      ...evaluateHookEvent(dataset, postInput).event,
      metadata: {}
    };
    const postEvent = stampPostToolUseBypassMetadata(unstampedPostEvent, dataset, postInput, config);
    const evaluatedPost = evaluateHookEvent(dataset, postInput);

    expect(gapShape(pre.event?.metadata?.capabilityGap)).toEqual({
      kind: "route_disabled",
      route: "ssh-v1",
      gate: "host-command.profile.scope",
      reason: "profile-grammar"
    });
    expect(postEvent.metadata?.capabilityGap).toEqual(pre.event?.metadata?.capabilityGap);
    expect(evaluatedPost.event.metadata?.capabilityGap).toEqual(pre.event?.metadata?.capabilityGap);
    expect(evaluatedPost.receipt?.metadata?.capabilityGap).toEqual(pre.event?.metadata?.capabilityGap);
  });

  // The paired case above proves nothing about the config: the PreToolUse event already
  // carries the gap, so stamping just copies it. An UNPAIRED PostToolUse is the only path
  // that re-classifies, and therefore the only one where the caller's config decides.
  it("classifies an unpaired PostToolUse capability gap from the caller's enforcement config", () => {
    const dataset = createDemoDataset();
    const workspace = dataset.workspaces.find((item) => item.id === "ws_demo")!;
    workspace.settings = { ...workspace.settings, allowHostExecution: true };
    const config = {
      ...defaultHarnessEnforcementConfig,
      hostCommandProfiles: profiles().map((profile) => profile.resolverId === "ssh-v1"
        ? { ...profile, allowedDestinations: ["other@example.test"] }
        : profile)
    };
    const postInput: HookEvaluationInput = {
      workspaceId: "ws_demo",
      projectId: "proj_serai",
      actorId: "agent_codex",
      surface: "codex",
      sessionId: "session_unpaired_post",
      eventName: "PostToolUse",
      toolName: "Bash",
      toolInput: { command: "ssh deploy@example.test uptime" },
      toolOutput: { ok: true }
    };
    // Deliberately NOT pushing a PreToolUse event: there is nothing to copy from.
    expect(dataset.hookEvents.some((event) =>
      event.eventName === "PreToolUse" && event.sessionId === "session_unpaired_post")).toBe(false);

    const configuredGap = {
      kind: "route_disabled",
      route: "ssh-v1",
      gate: "host-command.profile.scope",
      reason: "profile-grammar"
    };
    const defaultGap = {
      kind: "route_disabled",
      route: "ssh-v1",
      gate: "host-command.runtime"
    };

    const bare = { ...evaluateHookEvent(dataset, postInput).event, metadata: {} };
    // G061 review F3: fresh Post classification carries the redacted inspector fragment.
    const withEvidence = <T extends object>(gap: T) => ({ ...gap, evidence: ["egress: example.test"] });
    expect(stampPostToolUseBypassMetadata(bare, dataset, postInput, config).metadata?.capabilityGap)
      .toEqual(withEvidence(configuredGap));
    expect(stampPostToolUseBypassMetadata(bare, dataset, postInput).metadata?.capabilityGap)
      .toEqual(withEvidence(defaultGap));

    // …and the production entry point honors the config when a host supplies one. The MCP host
    // (apps/mcp-server/src/tools/context.ts) threads its resolved config; the CLI's PostToolUse
    // path does NOT yet, so there an unpaired event still classifies against the profile-derived
    // config and reports the honest `host-command.runtime` disjunction. This asserts the seam
    // works, not that every host uses it.
    const evaluated = evaluateHookEvent(dataset, postInput, { enforcementConfig: config });
    expect(evaluated.event.metadata?.capabilityGap).toEqual(withEvidence(configuredGap));
    expect(evaluated.receipt?.metadata?.capabilityGap).toEqual(withEvidence(configuredGap));
    // The threaded config must be what DECIDES: same input, same dataset, different config =>
    // different gate. If threading regressed to the default this assertion collapses.
    expect(evaluated.event.metadata?.capabilityGap).not.toEqual(defaultGap);
    expect(evaluateHookEvent(dataset, postInput).event.metadata?.capabilityGap).toEqual(withEvidence(defaultGap));
  });

  it.each([
    ["binding", "opaque", "github__push_branch", { branch: "posture-test" }, "binding"],
    ["binding", "inert", "custom_local_tool", { query: "status" }, "binding"],
    ["advisory", "opaque", "github__push_branch", { branch: "posture-test" }, "binding"],
    ["advisory", "inert", "custom_local_tool", { query: "status" }, "advisory-allow"],
    ["yolo", "opaque", "github__push_branch", { branch: "posture-test" }, "advisory-allow"],
    ["yolo", "inert", "custom_local_tool", { query: "status" }, "advisory-allow"]
  ] as const)("applies the hub-outage split for %s posture and an %s call", (posture, _shape, toolName, toolInput, expected) => {
    const input: HookEvaluationInput = {
      workspaceId: "ws_demo",
      projectId: "proj_serai",
      actorId: "agent_codex",
      surface: "codex",
      sessionId: `session_outage_${posture}`,
      eventName: "PreToolUse",
      cwd: "/repo",
      toolName,
      toolInput
    };
    const config = {
      ...defaultHarnessEnforcementConfig,
      mode: posture === "binding" ? "binding" as const : "advisory" as const,
      ...(posture === "yolo" ? { modeName: "yolo" } : {})
    };
    const unreachable = harnessUnreachableDecision(toolName);
    const out = applyEnforcementPosture(unreachable, config, input);
    if (expected === "binding") {
      expect(out).toBe(unreachable);
      return;
    }
    expect(out).toMatchObject({
      permission: "allow",
      category: "advisory-allow",
      advisoryRecommendation: "deny",
      recommendedCategory: "hub-unreachable",
      event: {
        decision: "allow",
        metadata: {
          advisory: true,
          advisoryRecommendation: "block",
          recommendedCategory: "hub-unreachable"
        }
      }
    });
  });
});

describe("host rewrite rendering and message honesty", () => {
  it("uses the real HostCommandRequestV0 fields directly for MCP and CLI renderers", () => {
    const rewrite = recognizeHostCommandRewrite({ command: "gh api repos/o/r" }, profiles())!;
    const request: HostCommandRequestV0 = rewrite.input;
    expect(Object.keys(request).sort()).toEqual(["argv", "command", "credentialRefs", "version"]);

    const mcpLine = renderGovernedRewriteLine(rewrite, "mcp");
    const cliLine = renderGovernedRewriteLine(rewrite, "codex");
    expect(mcpLine).toBe(`\`hub_invoke_host_command(${JSON.stringify(request)})\``);
    expect(mcpLine).not.toContain("arguments");
    expect(mcpLine).not.toContain("toolInput");
    expect(cliLine).toBe(`\`hub invoke-host-command --input '${JSON.stringify(request)}' --json\``);
  });

  it("keeps Claude and Codex guidance on the same exact request within the renderer budget", () => {
    const rewrite = recognizeHostCommandRewrite({ command: "gh api repos/o/r" }, profiles())!;
    const decision: HarnessPreToolDecision = {
      permission: "deny",
      category: "local-inspection-block",
      reason: "exact route",
      requiredAction: "route_tool_through_hub",
      governedRewrite: rewrite,
      persist: true
    };
    const claude = JSON.parse(renderClaudeCodePreTool(decision).stdout) as {
      hookSpecificOutput: { permissionDecisionReason: string; governedRewrite: HarnessPreToolDecision["governedRewrite"] };
    };
    const codex = JSON.parse(renderCodexPreTool(decision).stdout) as {
      reason: string;
      governedRewrite: HarnessPreToolDecision["governedRewrite"];
    };
    expect(claude.hookSpecificOutput.governedRewrite).toEqual(rewrite);
    expect(codex.governedRewrite).toEqual(rewrite);
    expect(claude.hookSpecificOutput.permissionDecisionReason).toContain(JSON.stringify(rewrite.input));
    expect(codex.reason).toContain(JSON.stringify(rewrite.input));
    expect(claude.hookSpecificOutput.permissionDecisionReason.length).toBeLessThan(GOVERNED_REWRITE_RENDER_BUDGET);
    expect(codex.reason.length).toBeLessThan(GOVERNED_REWRITE_RENDER_BUDGET);
  });

  it("bounds oversized host rewrite previews while retaining the complete structured request", () => {
    const rewrite = {
      tool: "hub_invoke_host_command" as const,
      route: "gh-v1" as const,
      input: {
        version: 0 as const,
        command: "gh",
        argv: ["api", "x".repeat(GOVERNED_REWRITE_RENDER_BUDGET + 500)]
      },
      confidence: "exact" as const
    };
    const line = renderGovernedRewriteLine(rewrite, "codex");
    const decision: HarnessPreToolDecision = {
      permission: "deny",
      category: "local-inspection-block",
      reason: "exact route",
      governedRewrite: rewrite,
      persist: true
    };
    const body = JSON.parse(renderCodexPreTool(decision).stdout) as {
      governedRewrite: typeof rewrite;
      reason: string;
    };

    expect(line).toHaveLength(GOVERNED_REWRITE_RENDER_BUDGET);
    expect(line).toContain("structured governedRewrite.input");
    expect(body.governedRewrite.input.argv[1]).toHaveLength(GOVERNED_REWRITE_RENDER_BUDGET + 500);
    expect(body.reason.split("\n")[0]).toBe(line);
  });

  it("renders exact, setup-required, and inexpressible PostToolUse classes without false routing advice", () => {
    const exactDataset = createDemoDataset();
    projectHarness(exactDataset).rules.enforcement = "advisory";
    const exact = evaluateHookEvent(exactDataset, postToolInput(
      "mcp__user-mcp-gateway__echo_message",
      { message: "x" },
      "session_exact_message"
    ));
    expect(String(exact.event.metadata?.additionalContext)).toContain("hub invoke-tool --connection");

    const setupDataset = createDemoDataset();
    projectHarness(setupDataset).rules.enforcement = "advisory";
    const setup = evaluateHookEvent(setupDataset, postToolInput(
      "mcp__github__create_issue",
      { title: "x" },
      "session_setup_message"
    ));
    const setupMessage = String(setup.event.metadata?.additionalContext);
    expect(setupMessage).toContain("needs governed route setup");
    expect(setupMessage).toContain("hub register-mcp");

    const gapDataset = createDemoDataset();
    projectHarness(gapDataset).rules.enforcement = "advisory";
    const gap = evaluateHookEvent(gapDataset, postToolInput(
      "Bash",
      { command: "cat .env" },
      "session_gap_message"
    ));
    const gapMessage = String(gap.event.metadata?.additionalContext);
    expect(gapMessage).toContain("no governed route exists for this credential-bash call yet; capability gap recorded");
    expect(gapMessage).not.toContain("hub invoke-tool");
    expect(gapMessage).not.toContain("route external/credentialed");
  });

  it("classifies disabled, absent, and open host routes through PostToolUse", () => {
    const disabledDataset = createDemoDataset();
    projectHarness(disabledDataset).rules.enforcement = "advisory";
    const disabledWorkspace = disabledDataset.workspaces.find((item) => item.id === "ws_demo")!;
    disabledWorkspace.settings = { ...disabledWorkspace.settings, allowHostExecution: false };
    const disabled = evaluateHookEvent(disabledDataset, postToolInput(
      "Bash",
      { command: "ssh deploy@example.test uptime" },
      "session_post_disabled"
    ));
    expect(disabled.event.metadata?.capabilityGap).toEqual({
      kind: "route_disabled",
      route: "ssh-v1",
      gate: "workspace.allowHostExecution",
      evidence: ["egress: example.test"]
    });
    expect(disabled.receipt?.metadata?.capabilityGap).toEqual(disabled.event.metadata?.capabilityGap);
    expect(String(disabled.event.metadata?.additionalContext)).toContain(
      "a governed route exists (ssh-v1) but host-command execution is disabled for this workspace"
    );

    const absentDataset = createDemoDataset();
    projectHarness(absentDataset).rules.enforcement = "advisory";
    const absent = evaluateHookEvent(absentDataset, postToolInput(
      "Bash",
      { command: "curl https://unknown.example/data" },
      "session_post_absent"
    ));
    expect(absent.event.metadata?.capabilityGap).toEqual({ kind: "route_absent", evidence: ["egress: unknown.example"] });
    expect(absent.receipt?.metadata?.capabilityGap).toEqual({ kind: "route_absent", evidence: ["egress: unknown.example"] });
    expect(String(absent.event.metadata?.additionalContext)).toContain("no governed route exists");

    const openDataset = createDemoDataset();
    projectHarness(openDataset).rules.enforcement = "advisory";
    const openInput = postToolInput(
      "Bash",
      { command: "ssh deploy@example.test uptime" },
      "session_post_open"
    );
    const preTool = classifyHarnessPreTool(openDataset, {
      ...openInput,
      eventName: "PreToolUse",
      toolOutput: undefined
    }, {
      ...defaultHarnessEnforcementConfig,
      mode: "advisory",
      hostCommandProfiles: profiles()
    });
    openDataset.hookEvents.push(preTool.event!);
    const open = evaluateHookEvent(openDataset, openInput);
    expect(open.event.metadata?.capabilityGap).toBeUndefined();
    expect(open.receipt?.metadata?.capabilityGap).toBeUndefined();
    expect(String(open.event.metadata?.additionalContext)).toContain("bypassed the governed route (ssh-v1)");
    expect(String(open.event.metadata?.additionalContext)).not.toContain("capability gap");
  });
});
