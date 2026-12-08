import { chmodSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { join, resolve } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { secureFixtureBase } from "./helpers/secure-fixture-base.js";
import {
  HOST_EXECUTION_TICKET_METADATA_KEY,
  InMemoryHubStore,
  createDemoDataset,
  fleetSshScriptRequestArgvV1,
  sha256,
  type PolicyEngine,
  type PolicyEvaluationInput,
  type PolicyEvaluationResult
} from "@serai/core";
import { commandHelpDetails, commands } from "../src/cli-help.js";
import { isMutationCommand } from "../src/cli-problem.js";
import { cliDispatchHydrationOptionsForLabel } from "../src/dispatch/helpers.js";
import { handleHostCommandCommand, hostCommandExitStatus } from "../src/handlers/host-command.js";
import { handleInvocationResumeCommand } from "../src/handlers/invocation-resume.js";
import { withCliInvocationFailure } from "../src/failure-projection.js";
import {
  CliHostCommandRuntimeAdapter,
  sha256HostFile,
  type HostCommandRuntimeConfigV0
} from "../src/host-command-runtime.js";

const scope = { workspaceId: "ws_demo", projectId: "proj_serai", actorId: "agent_codex" };
const roots: string[] = [];
const originalEnabled = process.env.SERAI_HOST_COMMAND_ENABLED;

const SECRET_CANARY = "sk-FAKE_TEST_TOKEN_HOST_COMMAND_CLI_CANARY";

function fixedPolicy(decision: "allow" | "block" | "needs_approval"): PolicyEngine {
  const evaluate = (_input: PolicyEvaluationInput): PolicyEvaluationResult => ({
    decision,
    reason: `host command test policy ${decision}`,
    bundleId: "bundle_host_command_cli",
    bundleVersion: "1",
    executeAllowed: decision !== "block",
    executeWithoutApprovalAllowed: decision === "allow",
    matchedPolicyIds: [`test.${decision}`],
    slicedPolicyIds: [`test.${decision}`],
    evaluationMs: 0
  });
  return {
    evaluate,
    explain: () => decision,
    validateDraft: () => ({ valid: true, errors: [], warnings: [] }),
    simulate: (cases) => cases.map((testCase) => ({
      name: testCase.name,
      expected: testCase.expected,
      result: evaluate(testCase.input),
      decision,
      passed: testCase.expected === undefined ? undefined : testCase.expected === decision
    }))
  };
}

async function fixtureScript(root: string): Promise<{ script: string; configPath: string }> {
  const script = join(root, "db-q-fixture.mjs");
  writeFileSync(script, [
    'const sql = process.argv[2] ?? "";',
    'const credential = process.env.SUPABASE_ACCESS_TOKEN ?? "missing";',
    'process.stdout.write(`stdout:${credential}:${sql}`);',
    'process.stderr.write(`stderr:${credential}`);',
    'if (sql.includes("FAIL_CASE")) process.exitCode = 7;'
  ].join("\n"), { mode: 0o600 });
  const config: HostCommandRuntimeConfigV0 = {
    version: 0,
    hostId: "host-cli-handler-test",
    profiles: [{
      resolverId: "db-q-v1",
      executablePath: process.execPath,
      executableSha256: await sha256HostFile(process.execPath),
      boundFiles: [{ path: script, sha256: await sha256HostFile(script) }],
      credentialSlots: [{
        slot: "token",
        targetEnv: "SUPABASE_ACCESS_TOKEN",
        allowedHostEnvNames: ["HOST_TEST_TOKEN"]
      }]
    }]
  };
  const configPath = join(root, "host-command.json");
  writeFileSync(configPath, JSON.stringify(config), { mode: 0o600 });
  chmodSync(configPath, 0o600);
  return { script, configPath };
}

async function fixture() {
  const root = mkdtempSync(join(secureFixtureBase(), "handler-"));
  chmodSync(root, 0o700);
  roots.push(root);
  const { configPath } = await fixtureScript(root);
  const dataset = createDemoDataset();
  const workspace = dataset.workspaces.find((candidate) => candidate.id === scope.workspaceId);
  if (!workspace) throw new Error("missing workspace fixture");
  workspace.settings = { ...workspace.settings, allowHostExecution: true };
  const store = new InMemoryHubStore(dataset);
  const flags = {
    surface: "codex",
    input: JSON.stringify({
      version: 0,
      command: "db-q",
      argv: ["SELECT 1"],
      credentialRefs: { token: { kind: "host-env", name: "HOST_TEST_TOKEN" } },
      timeoutMs: 2_000
    })
  };
  return { root, configPath, store, flags };
}

function approve(store: InMemoryHubStore, approvalId: string): void {
  store.decideApproval({
    ...scope,
    approvalId,
    actorId: scope.actorId,
    decision: "approved",
    decidedBy: "user_avenox",
    reason: "approve host command CLI test",
    ownerOverride: true
  });
}

beforeEach(() => {
  vi.useFakeTimers({ toFake: ["Date"] });
  vi.setSystemTime(new Date("2026-10-02T00:00:00.000Z"));
  process.env.SERAI_HOST_COMMAND_ENABLED = "1";
});

afterEach(() => {
  vi.useRealTimers();
  if (originalEnabled === undefined) delete process.env.SERAI_HOST_COMMAND_ENABLED;
  else process.env.SERAI_HOST_COMMAND_ENABLED = originalEnabled;
  for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true });
});

describe("hostCommandExitStatus", () => {
  it.each([
    ["executed", { decision: "executed", status: "executed" }, 0],
    ["executed after a resume", { decision: "executed", status: "resumed" }, 0],
    ["needs_approval", { decision: "needs_approval", resumeHandle: "resume_x" }, 1],
    ["blocked", { decision: "blocked", reason: "policy" }, 1],
    ["blocked: runtime unavailable", { decision: "blocked", status: "unavailable" }, 1],
    ["failed: pending ticket", { decision: "failed", status: "pending" }, 1],
    ["failed: ambiguous", { decision: "failed", status: "ambiguous" }, 1],
    // This verb claims its own ticket; an unclaimed ticket on stdout is not a run.
    ["host_execution_ticket", { decision: "host_execution_ticket" }, 1],
    ["an unrecognised decision", { decision: "allowed" }, 1],
    ["a status that says executed beside another decision", { decision: "failed", status: "executed" }, 1],
    ["a nested decision only", { invocation: { decision: "executed" } }, 1],
    ["no decision", {}, 1],
    ["a non-string decision", { decision: ["executed"] }, 1],
    ["an array", [{ decision: "executed" }], 1],
    ["a string", "executed", 1],
    ["null", null, 1],
    ["undefined", undefined, 1]
  ] as const)("%s", (_label, payload, expected) => {
    expect(hostCommandExitStatus(payload)).toBe(expected);
  });

  it("reads the real handler envelopes: only a command that ran exits 0", async () => {
    const { store, flags, configPath } = await fixture();
    const runtime = { configPath, env: { SERAI_HOST_COMMAND_ENABLED: "1", HOST_TEST_TOKEN: SECRET_CANARY } };

    const gateOff = await handleHostCommandCommand({ flags, runtimeStore: store, ...scope, runtime: { configPath, env: {} } });
    expect(gateOff).toMatchObject({ decision: "blocked", status: "unavailable" });
    expect(hostCommandExitStatus(gateOff)).toBe(1);

    const blocked = await handleHostCommandCommand({
      flags, runtimeStore: store, ...scope, runtime, policyEngine: fixedPolicy("block")
    });
    expect(blocked).toMatchObject({ decision: "blocked" });
    expect(hostCommandExitStatus(blocked)).toBe(1);

    const pending = await handleHostCommandCommand({
      flags, runtimeStore: store, ...scope, runtime, policyEngine: fixedPolicy("allow")
    });
    expect(pending).toMatchObject({ decision: "needs_approval" });
    expect(hostCommandExitStatus(pending)).toBe(1);

    store.applyMode({ ...scope, surface: "codex", mode: "yolo" });
    const executed = await handleHostCommandCommand({
      flags: { ...flags, idempotencyKey: "exit-status-executed" },
      runtimeStore: store, ...scope, runtime, policyEngine: fixedPolicy("allow")
    });
    expect(executed).toMatchObject({ decision: "executed" });
    expect(hostCommandExitStatus(executed)).toBe(0);
  });
});

describe("invoke-host-command CLI handler", () => {
  it("projects an unclaimed rejected ticket as a ticket failure rather than a provider retry", () => {
    const result = { decision: "failed", status: "failed", code: "host_command_ticket_claim_rejected" };
    const projected = withCliInvocationFailure(result);
    expect(projected).toMatchObject({ failure: {
      code: "HOST_TICKET_INVALID", retryable: false,
      recovery: expect.not.stringMatching(/connector|retry the provider/i)
    } });
  });
  it("surfaces a safe approved-artifact identity for a governed remote read", async () => {
    const root = mkdtempSync(join(secureFixtureBase(), "artifact-"));
    chmodSync(root, 0o700);
    roots.push(root);
    const artifactRoot = "/opt/serai-fleet/.serai/cache/fleets";
    const targetPath = `${artifactRoot}/group/manifest.json`;
    const configPath = join(root, "host-command.json");
    const config: HostCommandRuntimeConfigV0 = {
      version: 0,
      hostId: "host-cli-artifact-test",
      profiles: [{
        resolverId: "ssh-script-v1",
        executablePath: process.execPath,
        executableSha256: await sha256HostFile(process.execPath),
        allowedDestinations: ["fleet@example.test"],
        allowedArtifactRoots: [artifactRoot]
      }]
    };
    writeFileSync(configPath, JSON.stringify(config), { mode: 0o600 });
    chmodSync(configPath, 0o600);
    const dataset = createDemoDataset();
    const workspace = dataset.workspaces.find((candidate) => candidate.id === scope.workspaceId)!;
    workspace.settings = { ...workspace.settings, allowHostExecution: true };
    const store = new InMemoryHubStore(dataset);
    const request = {
      version: 0,
      command: "fleet-ssh-script",
      argv: fleetSshScriptRequestArgvV1("fleet@example.test", {
        rendererId: "read-file",
        params: { artifactRoot, path: targetPath }
      })
    };

    const pending = await handleHostCommandCommand({
      flags: { surface: "codex", input: JSON.stringify(request) },
      runtimeStore: store,
      ...scope,
      runtime: { configPath },
      policyEngine: fixedPolicy("allow")
    });

    expect(pending).toMatchObject({
      decision: "needs_approval",
      approval: {
        metadata: {
          hostCommandArtifactRootHash: sha256(artifactRoot),
          hostCommandArtifactRelativePath: "group/manifest.json",
          hostCommandArtifactTargetHash: sha256(targetPath)
        }
      }
    });
    expect(JSON.stringify(pending)).not.toContain(artifactRoot);

    await expect(handleHostCommandCommand({
      flags: {
        surface: "codex",
        input: JSON.stringify({
          ...request,
          argv: [
            "fleet@example.test",
            "read-file",
            JSON.stringify({ artifactRoot, path: "/opt/serai-fleet/unapproved/result.json" })
          ]
        })
      },
      runtimeStore: store,
      ...scope,
      runtime: { configPath },
      policyEngine: fixedPolicy("allow")
    })).rejects.toThrow(/artifact root|path|allowlisted/i);
  });

  it("fails closed on process/workspace/config gates without approval or ticket machinery", async () => {
    const { store, flags, configPath } = await fixture();
    const approvalsBefore = store.snapshot().approvals.length;
    delete process.env.SERAI_HOST_COMMAND_ENABLED;
    const processOff = await handleHostCommandCommand({
      flags,
      runtimeStore: store,
      ...scope,
      runtime: { configPath, env: {} }
    });
    expect(processOff).toMatchObject({ status: "unavailable", code: "host_command_runtime_unavailable" });
    expect(processOff).toMatchObject({ gate: "process-env", guidance: expect.stringContaining("SERAI_HOST_COMMAND_ENABLED=1") });
    expect(store.snapshot().approvals).toHaveLength(approvalsBefore);

    process.env.SERAI_HOST_COMMAND_ENABLED = "1";
    const workspace = store.snapshot().workspaces.find((candidate) => candidate.id === scope.workspaceId)!;
    workspace.settings = { ...workspace.settings, allowHostExecution: false };
    const workspaceOff = await handleHostCommandCommand({ flags, runtimeStore: store, ...scope, runtime: { configPath } });
    expect(workspaceOff).toMatchObject({ status: "unavailable" });
    expect(workspaceOff).toMatchObject({ gate: "workspace.allowHostExecution", guidance: expect.stringMatching(/approval cannot override the workspace setting/i) });
    expect(store.snapshot().approvals).toHaveLength(approvalsBefore);

    workspace.settings = { ...workspace.settings, allowHostExecution: true };
    const configMissing = await handleHostCommandCommand({
      flags,
      runtimeStore: store,
      ...scope,
      runtime: { configPath: join(resolve(configPath, ".."), "missing.json") }
    });
    expect(configMissing).toMatchObject({ status: "unavailable" });
    expect(configMissing).toMatchObject({ gate: "secure-config", guidance: expect.stringContaining("resolver profile") });
    expect(store.snapshot().approvals).toHaveLength(approvalsBefore);
  });

  it("reports each host runtime gate when resuming an existing host invocation", async () => {
    const { store, flags, configPath } = await fixture();
    const runtime = { configPath, env: { SERAI_HOST_COMMAND_ENABLED: "1", HOST_TEST_TOKEN: SECRET_CANARY } };
    const pending = await handleHostCommandCommand({ flags, runtimeStore: store, ...scope, runtime, policyEngine: fixedPolicy("allow") });
    expect(pending.resumeHandle).toBeTruthy();
    const resume = (hostCommandRuntime: typeof runtime) => handleInvocationResumeCommand({
      command: "invocation-resume",
      flags: { handle: pending.resumeHandle, surface: "codex" },
      runtimeStore: store,
      ...scope,
      hostCommandRuntime
    });

    expect(await resume({ ...runtime, env: { SERAI_HOST_COMMAND_ENABLED: "0", HOST_TEST_TOKEN: SECRET_CANARY } }))
      .toMatchObject({ gate: "process-env", status: "unavailable" });
    const workspace = store.snapshot().workspaces.find((candidate) => candidate.id === scope.workspaceId)!;
    workspace.settings = { ...workspace.settings, allowHostExecution: false };
    expect(await resume(runtime)).toMatchObject({ gate: "workspace.allowHostExecution", status: "unavailable" });
    workspace.settings = { ...workspace.settings, allowHostExecution: true };
    expect(await resume({ ...runtime, configPath: join(resolve(configPath, ".."), "missing.json") }))
      .toMatchObject({ gate: "secure-config", status: "unavailable" });
  });

  it("retains the core router's exact runtime gate reason when its process policy changes", async () => {
    const { store, flags, configPath } = await fixture();
    delete process.env.SERAI_HOST_COMMAND_ENABLED;
    const result = await handleHostCommandCommand({
      flags,
      runtimeStore: store,
      ...scope,
      runtime: { configPath, env: { SERAI_HOST_COMMAND_ENABLED: "1", HOST_TEST_TOKEN: SECRET_CANARY } }
    });
    expect(result).toMatchObject({ code: "host_command_runtime_unavailable", status: "unavailable" });
    expect(result.reason).toMatch(/disabled by process policy/i);
    expect(result.guidance).toMatch(/approval cannot enable host execution/i);
  });

  it("enforces a closed JSON and CLI surface without echoing value-bearing flags", async () => {
    const { store, flags, configPath } = await fixture();
    const approvalsBefore = store.snapshot().approvals.length;
    await expect(handleHostCommandCommand({
      flags,
      runtimeStore: store,
      ...scope,
      argv: ["invoke-host-command", "--output", SECRET_CANARY],
      runtime: { configPath }
    })).rejects.toThrow("accepts only --input");
    try {
      await handleHostCommandCommand({
        flags: { ...flags, input: JSON.stringify({ ...JSON.parse(flags.input), unknown: SECRET_CANARY }) },
        runtimeStore: store,
        ...scope,
        runtime: { configPath },
        policyEngine: fixedPolicy("allow")
      });
      throw new Error("expected closed schema rejection");
    } catch (error) {
      expect(String(error)).toContain("invalid_host_command");
      expect(String(error)).not.toContain(SECRET_CANARY);
    }
    expect(store.snapshot().approvals).toHaveLength(approvalsBefore);
  });

  it("returns blocked and mandatory-approval envelopes without exposing host internals", async () => {
    const { store, flags, configPath } = await fixture();
    const approvalsBefore = store.snapshot().approvals.length;
    const blocked = await handleHostCommandCommand({
      flags,
      runtimeStore: store,
      ...scope,
      runtime: { configPath },
      policyEngine: fixedPolicy("block")
    });
    expect(blocked).toMatchObject({ decision: "blocked" });
    expect(store.snapshot().approvals).toHaveLength(approvalsBefore);

    const pending = await handleHostCommandCommand({
      flags,
      runtimeStore: store,
      ...scope,
      runtime: { configPath },
      policyEngine: fixedPolicy("allow")
    });
    expect(pending).toMatchObject({ decision: "needs_approval" });
    expect(typeof pending.resumeHandle).toBe("string");
    expect(pending).not.toHaveProperty("normalizedHostCommand");
    expect(pending).not.toHaveProperty("hostCommandTicket");
    expect(JSON.stringify(pending)).not.toContain(process.execPath);
    expect(JSON.stringify(pending)).not.toContain("HOST_TEST_TOKEN");
  });

  // READMEFU-12. The help note said every accepted request "still requires human approval", but the
  // router deliberately executes a host command directly under an active yolo mode (da002705c, pinned
  // by core host-command-router.test.ts). This drives that behavior through the CLI handler and holds
  // the help text to it, so the two cannot drift apart again.
  it("executes directly under an active yolo mode, and the help text says so", async () => {
    const { store, flags, configPath } = await fixture();
    store.applyMode({ ...scope, surface: "codex", mode: "yolo" });
    const approvalsBefore = store.snapshot().approvals.length;
    const executed = await handleHostCommandCommand({
      flags,
      runtimeStore: store,
      ...scope,
      runtime: { configPath, env: { SERAI_HOST_COMMAND_ENABLED: "1", HOST_TEST_TOKEN: SECRET_CANARY } },
      policyEngine: fixedPolicy("allow")
    });
    expect(executed).toMatchObject({ decision: "executed" });
    expect(store.snapshot().approvals).toHaveLength(approvalsBefore);
    const yoloReceipt = store.snapshot().receipts.find((receipt) =>
      receipt.toolName === "hub_invoke_host_command" && receipt.metadata?.yoloDirectExecution === true
    );
    expect(yoloReceipt?.metadata?.yoloRecommendedHostCommandApproval).toBe(true);

    // Policy recommendations remain visible but advisory under authenticated active YOLO.
    const advisoryPolicy = await handleHostCommandCommand({
      flags: { ...flags, idempotencyKey: "yolo-policy-block" },
      runtimeStore: store,
      ...scope,
      runtime: { configPath, env: { SERAI_HOST_COMMAND_ENABLED: "1", HOST_TEST_TOKEN: SECRET_CANARY } },
      policyEngine: fixedPolicy("block")
    });
    expect(advisoryPolicy).toMatchObject({ decision: "executed", receipt: { status: "executed" } });
    const advisoryReceipt = store.snapshot().receipts.find((receipt) =>
      receipt.id === (advisoryPolicy.receipt as { id: string }).id
    );
    expect(advisoryReceipt?.metadata?.yoloDirectExecution).toBe(true);
    expect(advisoryReceipt?.metadata?.yoloRecommendedPolicyDecision).toBe("block");
    expect(store.snapshot().approvals).toHaveLength(approvalsBefore);
    expect(store.snapshot().receipts.filter((receipt) =>
      receipt.status === "executed" && receipt.metadata?.yoloDirectExecution === true
    )).toHaveLength(2);

    const notes = (commandHelpDetails["invoke-host-command"]?.notes ?? []).join("\n");
    expect(notes).not.toMatch(/every accepted request still requires human approval\./i);
    expect(notes).toMatch(/active yolo mode/i);
    expect(notes).toContain("yoloDirectExecution");
    expect(notes).toMatch(/policy and approval decisions are advisory.*explicit denies.*default-deny.*seat\/role recommendations.*inspector blocks.*policy-engine failures/i);
    expect(notes).toMatch(/command input, credentials, executor availability, and provider failures still apply/i);
    expect(notes).toContain("yoloRecommendedPolicyDecision");
  });

  it("resumes through the same adapter, claims internally, executes once, scrubs, and finalizes", async () => {
    const { store, flags, configPath } = await fixture();
    const runtime = { configPath, env: { SERAI_HOST_COMMAND_ENABLED: "1", HOST_TEST_TOKEN: SECRET_CANARY } };
    const pending = await handleHostCommandCommand({
      flags: { ...flags, session: "session_original", runId: "run_approval_demo" },
      runtimeStore: store,
      ...scope,
      runtime,
      policyEngine: fixedPolicy("allow")
    });
    approve(store, String(pending.resumeHandle));
    const resumed = await handleInvocationResumeCommand({
      command: "invocation-resume",
      flags: { handle: pending.resumeHandle, surface: "codex" },
      runtimeStore: store,
      ...scope,
      hostCommandRuntime: runtime,
      policyEngine: fixedPolicy("allow")
    }) as Record<string, unknown>;
    expect(resumed).toMatchObject({ status: "resumed", decision: "executed" });
    expect(JSON.stringify(resumed)).not.toContain(SECRET_CANARY);
    expect(JSON.stringify(resumed.output)).toContain("[REDACTED]");
    expect(resumed).not.toHaveProperty("hostCommandTicket");
    const finalReceipts = store.snapshot().receipts.filter((receipt) =>
      receipt.toolName === "hub_invoke_host_command" && receipt.status === "executed"
    );
    expect(finalReceipts).toHaveLength(1);
    expect(JSON.stringify({ receipts: store.snapshot().receipts, approvals: store.snapshot().approvals }))
      .not.toContain(SECRET_CANARY);
  });

  it("returns a failed sanitized envelope for nonzero exit", async () => {
    const { store, flags, configPath } = await fixture();
    const runtime = { configPath, env: { SERAI_HOST_COMMAND_ENABLED: "1", HOST_TEST_TOKEN: SECRET_CANARY } };
    const request = JSON.parse(flags.input);
    request.argv = ["SELECT 'FAIL_CASE'"];
    const pending = await handleHostCommandCommand({
      flags: { ...flags, input: JSON.stringify(request) },
      runtimeStore: store,
      ...scope,
      runtime,
      policyEngine: fixedPolicy("allow")
    });
    approve(store, String(pending.resumeHandle));
    const resumed = await handleInvocationResumeCommand({
      command: "invocation-resume",
      flags: { handle: pending.resumeHandle, surface: "codex" },
      runtimeStore: store,
      ...scope,
      hostCommandRuntime: runtime,
      policyEngine: fixedPolicy("allow")
    }) as Record<string, unknown>;
    expect(resumed).toMatchObject({ status: "resumed", decision: "failed", output: { exitCode: 7 } });
    expect(JSON.stringify(resumed)).not.toContain(SECRET_CANARY);
  });

  it("keeps an issued ticket pending when the adapter disappears before claim", async () => {
    const { store, flags, configPath } = await fixture();
    const base = new CliHostCommandRuntimeAdapter({ store, scope: { ...scope, surface: "codex" }, configPath });
    const disappearing = {
      normalize: base.normalize.bind(base),
      executeClaimed: base.executeClaimed.bind(base),
      hostId: async () => { throw new Error("adapter disappeared"); }
    };
    const pending = await handleHostCommandCommand({
      flags,
      runtimeStore: store,
      ...scope,
      runtime: { adapter: disappearing },
      policyEngine: fixedPolicy("allow")
    });
    approve(store, String(pending.resumeHandle));
    const resumed = await handleInvocationResumeCommand({
      command: "invocation-resume",
      flags: { handle: pending.resumeHandle, surface: "codex" },
      runtimeStore: store,
      ...scope,
      hostCommandRuntime: { adapter: disappearing },
      policyEngine: fixedPolicy("allow")
    }) as Record<string, unknown>;
    expect(resumed).toMatchObject({ status: "pending", code: "host_command_ticket_pending" });
    expect(withCliInvocationFailure(resumed).failure).toMatchObject({ code: "HOST_RUNTIME_UNAVAILABLE", retryable: false });
    expect(resumed).not.toHaveProperty("hostCommandTicket");
    const hostTicket = store.snapshot().approvals.find((approval) => {
      const metadata = approval.metadata?.[HOST_EXECUTION_TICKET_METADATA_KEY];
      return metadata && typeof metadata === "object" && (metadata as Record<string, unknown>).kind === "host-command-v0";
    });
    expect(hostTicket?.status).toBe("pending");
    expect(hostTicket?.consumptionReservationId).toBeUndefined();
    expect(JSON.stringify(resumed)).not.toContain(String(hostTicket?.id));
  });

  it.each(["execution", "finalization-rejected", "finalization-threw"] as const)(
    "forbids replay after a claimed host effect with %s uncertainty", async failurePoint => {
      const { store, flags, configPath } = await fixture();
      const base = new CliHostCommandRuntimeAdapter({
        store, scope: { ...scope, surface: "codex" }, configPath,
        env: { SERAI_HOST_COMMAND_ENABLED: "1", HOST_TEST_TOKEN: SECRET_CANARY }
      });
      const executeClaimed = vi.fn(async (...args: Parameters<typeof base.executeClaimed>) => {
        const executed = await base.executeClaimed(...args);
        // Exercise a real claimed execution, then lose execution evidence or fail
        // the real finalizer's result validation. No store/core mocking is involved.
        if (failurePoint === "execution") throw new Error("Host response lost after execution.");
        if (failurePoint === "finalization-rejected") return { ...executed, durationMs: -1 };
        return Object.defineProperty(executed, "durationMs", {
          get() { throw new Error("Host duration unavailable during finalization."); }
        });
      });
      const runtime = { adapter: {
        normalize: base.normalize.bind(base), hostId: base.hostId.bind(base), executeClaimed
      } };
      const pending = await handleHostCommandCommand({
        flags, runtimeStore: store, ...scope, runtime, policyEngine: fixedPolicy("allow")
      });
      expect(pending.decision).toBe("needs_approval");
      approve(store, String(pending.resumeHandle));
      const ambiguous = await handleInvocationResumeCommand({
        command: "invocation-resume", flags: { handle: pending.resumeHandle, surface: "codex" },
        runtimeStore: store, ...scope, hostCommandRuntime: runtime, policyEngine: fixedPolicy("allow")
      }) as Record<string, unknown>;
      expect(executeClaimed).toHaveBeenCalledOnce();
      expect(ambiguous).toMatchObject({ decision: "failed", status: "ambiguous", code: "claimed_ambiguous" });
      const projected = withCliInvocationFailure(ambiguous);
      const { failure, ...legacy } = projected;
      expect(legacy).toEqual(ambiguous);
      expect(failure).toMatchObject({
        code: "DURABLE_WRITE_UNCONFIRMED", retryable: false, doNotRetrySameRoute: true,
        receiptId: (ambiguous.receipt as Record<string, unknown>).id,
        recovery: expect.stringMatching(/reconcile.*reservation/i)
      });
      expect(JSON.stringify(projected)).not.toContain(SECRET_CANARY);
      expect(hostCommandExitStatus(projected)).toBe(1);
    }
  );

  it("advertises help, mutation classification, generated reference, and the lean hydration diet", () => {
    expect(commands).toContain("invoke-host-command");
    expect(commandHelpDetails["invoke-host-command"]?.examples?.[0]).toContain("--input");
    expect(isMutationCommand("invoke-host-command")).toBe(true);
    expect(cliDispatchHydrationOptionsForLabel("invoke-host-command").sections)
      .toEqual(cliDispatchHydrationOptionsForLabel("invoke-tool").sections);
    const reference = readFileSync(resolve(process.cwd(), "../../docs/CLI_REFERENCE.md"), "utf8");
    expect(reference).toContain("| `invoke-host-command` | `hub invoke-host-command` |");
  });

  it.each([
    "fleet:hosts",
    "fleet:sync",
    "fleet:onboard",
    "fleet:remote",
    "fleet:collect"
  ])("hydrates approval and encryption truth before cold %s preflight", (command) => {
    const options = cliDispatchHydrationOptionsForLabel(command);
    expect(options.sections).toEqual(expect.arrayContaining(["receipts", "approvals", "encryption"]));
    expect(options.requiredSections).toEqual(expect.arrayContaining(["receipts", "approvals", "encryption"]));
  });
});
