import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import {
  applyEnforcementPosture,
  createDemoDataset,
  createToolTrustPreset,
  evaluateHookEvent,
  harnessUnreachableDecision,
  InMemoryHubStore,
  type HookEvaluationInput,
  type HubDataset
} from "@serai/core";
import { toolLoader } from "../src/server-context.js";
import {
  mcpHookPostureFields,
  registerContextTools,
  resolveMcpHookEnforcementConfig
} from "../src/tools/context.js";

const SCOPE = {
  workspaceId: "ws_demo",
  projectId: "proj_serai",
  actorId: "agent_codex",
  surface: "mcp" as const
};

type HookResponse = {
  decision: "allow" | "record" | "needs_approval" | "block";
  originalDecision: "allow" | "record" | "needs_approval" | "block";
  effectiveDecision: "allow" | "record" | "needs_approval" | "block";
  originalDecisionClass: "allow" | "record" | "needs_approval" | "block" | "hub-unreachable";
  effectiveDecisionClass: "allow" | "record" | "needs_approval" | "block" | "hub-unreachable";
  originalPermissionDecision: "allow" | "record" | "ask" | "deny";
  permissionDecision: "allow" | "record" | "ask" | "deny";
  enforcementPosture: "advisory" | "binding";
  enforcementCategory?: string;
  advisory: boolean;
  enforced: boolean;
  recommendedDecision?: "needs_approval" | "block";
  event: { decision: "allow" | "record" | "needs_approval" | "block"; metadata?: Record<string, unknown> };
};

function setPosture(dataset: HubDataset, posture: "advisory" | "binding" | "yolo"): void {
  for (const profile of dataset.harnessProfiles) {
    profile.rules.enforcement = posture === "binding" ? "binding" : "advisory";
    profile.rules.mode = posture === "yolo" ? "yolo" : undefined;
  }
}

function parseToolResponse(response: { content: Array<{ text: string }> }): HookResponse {
  return JSON.parse(response.content[0]!.text) as HookResponse;
}

async function invokeHook(dataset: HubDataset, input: Record<string, unknown>): Promise<HookResponse> {
  const store = new InMemoryHubStore(dataset);
  const entry = toolLoader.getEntry("hub_hook_event");
  expect(entry).toBeDefined();
  const response = await entry!.handler(input, {
    dataset: store.snapshot(),
    store,
    scopedInput: input
  });
  return parseToolResponse(response);
}

registerContextTools();

beforeEach(() => {
  vi.stubEnv("SERAI_ALLOW_UNAUTHENTICATED_HUB", "1");
  vi.stubEnv("SERAI_HUB_TOKEN", "");
  vi.stubEnv("SERAI_ENFORCEMENT", "");
});

afterEach(() => {
  vi.unstubAllEnvs();
});

const CASES = [
  {
    name: "allow",
    input: { eventName: "PreToolUse", toolName: "hub.get_context" },
    originalDecision: "allow" as const,
    bindingDecision: "allow" as const,
    advisoryDecision: "allow" as const
  },
  {
    name: "record",
    input: { eventName: "PostToolUse", toolName: "hub.get_context", toolOutput: { ok: true } },
    originalDecision: "record" as const,
    bindingDecision: "record" as const,
    advisoryDecision: "record" as const
  },
  {
    name: "needs_approval",
    input: { eventName: "PreToolUse", toolName: "github.push_branch", toolInput: { branch: "posture-test" } },
    originalDecision: "needs_approval" as const,
    bindingDecision: "needs_approval" as const,
    advisoryDecision: "record" as const
  },
  {
    name: "block",
    input: { eventName: "PreToolUse", toolName: "Bash", toolInput: { command: "rm -rf /" } },
    originalDecision: "block" as const,
    bindingDecision: "block" as const,
    advisoryDecision: "record" as const
  }
] as const;

describe.each(["advisory", "binding"] as const)("hub_hook_event %s posture", (posture) => {
  it.each(CASES)("maps $name to the filesystem behavior class", async (testCase) => {
    const dataset = createDemoDataset();
    setPosture(dataset, posture);

    const response = await invokeHook(dataset, { ...SCOPE, ...testCase.input });
    const expected = posture === "advisory" ? testCase.advisoryDecision : testCase.bindingDecision;

    expect(response).toMatchObject({
      decision: expected,
      effectiveDecision: expected,
      originalDecision: testCase.originalDecision,
      enforcementPosture: posture
    });
    expect(response.permissionDecision).toBe(
      expected === "needs_approval" ? "ask" : expected === "block" ? "deny" : expected
    );
  });
});

describe("hub_hook_event posture regressions", () => {
  it("returns advisory would-block as a non-blocking record with the original class visible", async () => {
    const dataset = createDemoDataset();
    setPosture(dataset, "advisory");

    const response = await invokeHook(dataset, {
      ...SCOPE,
      eventName: "PreToolUse",
      toolName: "Bash",
      toolInput: { command: "rm -rf /" }
    });

    expect(response).toMatchObject({
      decision: "record",
      effectiveDecision: "record",
      originalDecision: "block",
      originalPermissionDecision: "deny",
      permissionDecision: "record",
      enforcementCategory: "advisory-allow",
      advisory: true,
      enforced: false,
      recommendedDecision: "block",
      event: { decision: "allow", metadata: { advisory: true, advisoryRecommendation: "block" } }
    });
  });

  it("keeps a binding block blocking", async () => {
    const dataset = createDemoDataset();
    setPosture(dataset, "binding");

    const response = await invokeHook(dataset, {
      ...SCOPE,
      eventName: "PreToolUse",
      toolName: "Bash",
      toolInput: { command: "rm -rf /" }
    });

    expect(response).toMatchObject({
      decision: "block",
      originalDecision: "block",
      permissionDecision: "deny",
      advisory: false,
      enforced: true
    });
  });

  it.each(["advisory", "binding"] as const)(
    "strips retry guidance from a hard never_allow under %s posture",
    async (posture) => {
      const dataset = createDemoDataset();
      setPosture(dataset, posture);
      const { preset } = createToolTrustPreset({
        dataset,
        workspaceId: SCOPE.workspaceId,
        projectId: SCOPE.projectId,
        actorId: SCOPE.actorId,
        toolPattern: "github.push_branch",
        decision: "never_allow",
        reason: "This route is explicitly forbidden."
      });
      dataset.toolTrustPresets.push(preset);

      const response = await invokeHook(dataset, {
        ...SCOPE,
        eventName: "PreToolUse",
        toolName: "mcp__github__push_branch",
        toolInput: { repo: "avenox/serai", branch: "main", force: false }
      });

      expect(response).toMatchObject({
        decision: "block",
        originalDecision: "block",
        permissionDecision: "deny",
        enforcementCategory: "governed-block",
        advisory: false,
        enforced: true,
        event: { decision: "block" }
      });
      expect(response).not.toHaveProperty("requiredAction");
      expect(response).not.toHaveProperty("governedRewrite");
      expect(response).not.toHaveProperty("enforcementRequiredAction");
      expect(response.event.metadata ?? {}).not.toHaveProperty("governedRewrite");
    }
  );

  it.each([
    ["binding", "opaque", "block", "github__push_branch", { branch: "posture-test" }],
    ["binding", "inert", "block", "custom_local_tool", { query: "status" }],
    ["advisory", "opaque", "block", "github__push_branch", { branch: "posture-test" }],
    ["advisory", "inert", "record", "custom_local_tool", { query: "status" }],
    ["yolo", "opaque", "record", "github__push_branch", { branch: "posture-test" }],
    ["yolo", "inert", "record", "custom_local_tool", { query: "status" }]
  ] as const)("maps a %s hub outage with an %s call to %s", (posture, _shape, expectedDecision, toolName, toolInput) => {
    const dataset = createDemoDataset();
    setPosture(dataset, posture);
    const input: HookEvaluationInput = {
      ...SCOPE,
      eventName: "PreToolUse",
      cwd: "/repo",
      toolName,
      toolInput
    };
    const config = resolveMcpHookEnforcementConfig(dataset, input);
    const evaluation = evaluateHookEvent(dataset, input);
    const unavailable = applyEnforcementPosture(
      harnessUnreachableDecision(input.toolName ?? ""),
      config,
      input
    );
    const fields = mcpHookPostureFields(evaluation, config, unavailable);

    if (expectedDecision === "block") {
      expect(unavailable).toMatchObject({ permission: "deny", category: "hub-unreachable" });
      expect(fields).toMatchObject({
        decision: "block",
        effectiveDecision: "block",
        originalDecision: "block",
        originalDecisionClass: "hub-unreachable",
        effectiveDecisionClass: "hub-unreachable",
        permissionDecision: "deny",
        enforcementPosture: posture === "binding" ? "binding" : "advisory",
        enforcementCategory: "hub-unreachable",
        advisory: false,
        enforced: true
      });
      return;
    }

    expect(unavailable).toMatchObject({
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
    const originalRecommendation = posture === "yolo" && toolName === "github__push_branch"
      ? "needs_approval"
      : "block";
    expect(fields).toMatchObject({
      decision: "record",
      effectiveDecision: "record",
      originalDecision: originalRecommendation,
      effectiveDecisionClass: "record",
      permissionDecision: "record",
      enforcementPosture: "advisory",
      enforcementCategory: "advisory-allow",
      advisory: true,
      enforced: false,
      recommendedDecision: originalRecommendation
    });
  });

  it("distinguishes deny from ask in binding responses", async () => {
    const blockDataset = createDemoDataset();
    setPosture(blockDataset, "binding");
    const block = await invokeHook(blockDataset, {
      ...SCOPE,
      eventName: "PreToolUse",
      toolName: "Bash",
      toolInput: { command: "rm -rf /" }
    });

    const askDataset = createDemoDataset();
    setPosture(askDataset, "binding");
    const ask = await invokeHook(askDataset, {
      ...SCOPE,
      eventName: "PreToolUse",
      toolName: "github.push_branch",
      toolInput: { branch: "posture-test" }
    });

    expect(block).toMatchObject({ decision: "block", permissionDecision: "deny" });
    expect(ask).toMatchObject({ decision: "needs_approval", permissionDecision: "ask" });
  });
});
