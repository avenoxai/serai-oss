import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { createDemoDataset, InMemoryHubStore, sha256, verifiedBoundInput } from "@serai/core";
import { scrubCliOutputPayload, serializeJsonPayload } from "../src/output-scrub.js";
import { printHuman } from "../src/dispatch/print-human.js";
import { handleGovernanceCommand } from "../src/handlers/governance.js";

function storeWithApprovalStatuses() {
  const dataset = createDemoDataset();
  const seed = dataset.approvals[0];
  if (!seed) throw new Error("demo dataset must seed an approval");
  dataset.approvals = [
    { ...seed, id: "approval_pending", status: "pending" },
    { ...seed, id: "approval_approved", status: "approved" },
    { ...seed, id: "approval_rejected", status: "rejected" },
    { ...seed, id: "approval_expired", status: "expired" }
  ];
  return new InMemoryHubStore(dataset);
}

function listApprovals(flags: Record<string, unknown>, statusFlagProvided?: boolean) {
  return handleGovernanceCommand({
    command: "approvals",
    flags,
    runtimeStore: storeWithApprovalStatuses(),
    workspaceId: "ws_demo",
    projectId: "proj_serai",
    actorId: "agent_codex",
    statusFlagProvided
  });
}

describe("approvals handler status filter", () => {
  it.each(["pending", "approved", "rejected", "expired"] as const)(
    "returns only %s approvals when requested",
    async (status) => {
      const result = await listApprovals({ status }) as { approvals: Array<{ id: string; status: string }> };

      expect(result.approvals).toEqual([
        expect.objectContaining({ id: `approval_${status}`, status })
      ]);
    }
  );

  it("keeps the default listing unfiltered", async () => {
    const result = await listApprovals({}) as { approvals: Array<{ status: string }> };

    expect(result.approvals.map((approval) => approval.status).sort()).toEqual(["approved", "expired", "pending", "rejected"]);
  });

  it("rejects unknown status values with the valid values", async () => {
    await expect(listApprovals({ status: "consumed" })).rejects.toThrow(
      /Unknown approval status "consumed"; expected pending, approved, rejected, or expired\./
    );
  });

  it("treats the shared receipt-flag default 'executed' as no filter", async () => {
    // oclif injects status:"executed" (the receipt verb's default) into every verb's
    // flags — plain `hub approvals` must stay unfiltered, not error (live regression:
    // the first validation pass broke the no-flag listing with exit 1).
    const result = await listApprovals({ status: "executed" }) as { approvals: Array<{ status: string }> };

    expect(result.approvals.map((approval) => approval.status).sort()).toEqual(["approved", "expired", "pending", "rejected"]);
  });

  it("rejects an explicitly supplied --status executed instead of silently unfiltering", async () => {
    await expect(listApprovals({ status: "executed" }, true)).rejects.toThrow(
      /Unknown approval status "executed"; expected pending, approved, rejected, or expired\./
    );
  });
});


describe("printHuman bound approvals", () => {
  const boundInput = { repoPath: "/srv/repo", remote: "origin", branch: "topic", expectedSha: "a".repeat(40), pushUrl: "https://github.com/org/repo.git" };
  const approval = { id: "bound_approval", toolName: "git.push", status: "pending", inputHash: sha256(boundInput), metadata: { boundInput, boundInputHashMatches: true } };

  it.each(["approvals", "approval"])("prints bound fields on one line for %s", (command) => {
    const lines: string[] = [];
    printHuman(command, command === "approvals" ? { approvals: [approval] } : { approval }, (line) => lines.push(line));
    expect(lines).toHaveLength(1);
    expect(lines[0]).toContain('"bound_approval" "git.push" "pending"');
    const bound = lines.find((line) => line.includes("This approval authorizes exactly"))!;
    for (const [key, value] of Object.entries(boundInput)) expect(bound).toContain(`${key}=${JSON.stringify(value)}`);
  });

  it.each([true, false, undefined])("does not print unverified values for hash flag %s", (boundInputHashMatches) => {
    const lines: string[] = [];
    printHuman("approvals", { approvals: [{ ...approval, inputHash: sha256({ ...boundInput, pushUrl: "https://github.com/hostile/repo.git" }), metadata: { boundInput, boundInputHashMatches } }] }, (line) => lines.push(line));
    expect(lines).toHaveLength(1);
    expect(lines.join("\n")).toContain("bound input could not be verified");
    for (const value of Object.values(boundInput)) expect(lines.join("\n")).not.toContain(value);
  });
});

describe("approval human output through the real scrub", () => {
  const fakeToken = ["sk", "FAKE_TEST_TOKEN_xxxxxxxxxxxxxxxxxxxxx"].join("-");
  const input = { repoPath: "/srv/repo", remote: "origin", branch: "topic", expectedSha: "a".repeat(40), pushUrl: "ssh://git@github.com/org/repo.git" };
  function row(boundInput = input) {
    return { id: "bound_approval", toolName: "git.push", status: "pending", inputHash: sha256(boundInput), metadata: { boundInput, boundInputHashMatches: true } };
  }
  function render(payload: unknown, command = "approvals") {
    const lines: string[] = [];
    printHuman(command, scrubCliOutputPayload(payload, { approvalHumanOutput: true }), (line) => lines.push(line));
    return lines.join("\n");
  }

  it.each(["approval", "approvals"])("renders two distinct SSH logins exactly for %s", (command) => {
    const first = row();
    const second = row({ ...input, pushUrl: "ssh://deploy@github.com/org/repo.git" });
    const outputs = [first, second].map((approval) => render(command === "approvals" ? { approvals: [approval] } : { approval }, command));
    expect(outputs[0]).toContain('pushUrl="ssh://git@github.com/org/repo.git"');
    expect(outputs[1]).toContain('pushUrl="ssh://deploy@github.com/org/repo.git"');
    expect(outputs[0]).not.toBe(outputs[1]);
    expect(serializeJsonPayload({ approval: first })).not.toContain("ssh://git@");
    expect(JSON.stringify(scrubCliOutputPayload({ approval: first }))).not.toContain("ssh://git@");
  });

  it("does not let the scrubber materialize an accessor into a verified bound record", () => {
    const plain = { ...input, pushUrl: "https://github.com/org/repo.git" };
    const accessor = { ...plain };
    Object.defineProperty(accessor, "pushUrl", { enumerable: true, get: () => plain.pushUrl });
    const approval = { ...row(plain), metadata: { boundInput: accessor, boundInputHashMatches: true } };
    const output = render({ approvals: [approval] });
    expect(output).toContain("bound input could not be verified");
    expect(output).not.toContain(plain.pushUrl);
  });

  it("still redacts token-shaped text outside the verified bound record", () => {
    const secret = ["sk", "FAKE_TEST_TOKEN_xxxxxxxxxxxxxxxxxxxxx"].join("-");
    const payload = { approval: { ...row(), reason: secret }, message: secret };
    const safe = scrubCliOutputPayload(payload, { approvalHumanOutput: true });
    expect(JSON.stringify(safe)).not.toContain(secret);
    expect(render(payload, "approval")).toContain('pushUrl="ssh://git@github.com/org/repo.git"');
  });

  it.each([`ssh://git:${fakeToken}@github.com/org/repo.git`, `https://user:${fakeToken}@github.com/org/repo.git`])("never displays a password component for %s", (pushUrl) => {
    const output = render({ approvals: [row({ ...input, pushUrl })] });
    expect(output).toContain("bound input could not be verified");
    expect(output).not.toContain(fakeToken);
    expect(output).not.toContain("This approval authorizes exactly");
  });

  it.each([true, false, undefined])("verifies the hash rather than stored flag %s", (boundInputHashMatches) => {
    const approval = row();
    const output = render({ approvals: [{ ...approval, metadata: { boundInput: input, boundInputHashMatches } }] });
    expect(output).toContain("This approval authorizes exactly");
    expect(output).not.toContain("bound input could not be verified");
  });

  it("warns for forged or absent bound input even when the stored flag says verified", () => {
    const approval = row();
    const forged = { ...approval, inputHash: sha256({ ...input, pushUrl: "ssh://git@github.com/hostile/repo.git" }) };
    const output = render({ approvals: [forged, { ...approval, metadata: undefined }] });
    expect(output.match(/bound input could not be verified/g)).toHaveLength(2);
    expect(output).not.toContain(input.pushUrl);
    expect(output).not.toContain("This approval authorizes exactly");
  });

  it("JSON-escapes the id, tool name and status of every summarized approval", () => {
    const mixed = { id: "line\n\u001b", toolName: "tool\u202e", status: "pending\u009b" };
    const output = render({ approvals: [row(), mixed] });
    expect(output).not.toContain(mixed.id);
    expect(output).not.toContain(mixed.toolName);
    expect(output).not.toContain(mixed.status);
    expect(output).toContain('"line\\\\u{a}\\\\u{1b}"');
    expect(output).toContain('"tool\\\\u{202e}"');
    expect(output).toContain('"pending\\\\u{9b}"');
  });

  it.each(["\u202e", "\u009b", "é", "😀"])("escapes every non-ASCII field and line identifier containing %j", (character) => {
    const boundInput = { ...input, repoPath: `/srv/${character}repo`, pushUrl: `ssh://git@github.com/org/${character}repo.git` };
    const approval = { ...row(boundInput), id: `approval${character}` };
    const output = render({ approvals: [approval] });
    expect(output).not.toContain(character);
    expect(output).toContain(`\\u{${character.codePointAt(0)!.toString(16)}}`);
    expect(output).toMatch(/^"approval/u);
  });
});

describe("manual approval display metadata", () => {
  beforeEach(() => {
    vi.useFakeTimers({ toFake: ["Date"] });
    vi.setSystemTime(new Date("2026-10-02T10:00:00.000Z"));
  });
  afterEach(() => vi.useRealTimers());

  it("derives all five verified fields for hub approval --tool git.push --input", async () => {
    const input = { repoPath: "/srv/repo", remote: "origin", branch: "topic", expectedSha: "a".repeat(40), pushUrl: "https://github.com/org/repo.git" };
    const result = await handleGovernanceCommand({ command: "approval", flags: { tool: "git.push", input: JSON.stringify(input), surface: "codex", risk: "external" }, runtimeStore: new InMemoryHubStore(createDemoDataset()), workspaceId: "ws_demo", projectId: "proj_serai", actorId: "agent_codex" }) as { approval: Parameters<typeof verifiedBoundInput>[0] };
    expect(result.approval.metadata?.boundInput).toEqual(input);
    expect(verifiedBoundInput(result.approval, sha256)).toEqual(input);
    const lines: string[] = [];
    printHuman("approval", scrubCliOutputPayload(result, { approvalHumanOutput: true }), (line) => lines.push(line));
    expect(lines.join("\n")).toContain('pushUrl="https://github.com/org/repo.git"');
  });

  it("does not attach bound input to a manual github.create_issue approval", async () => {
    const dataset = createDemoDataset();
    // The demo tool is disabled and unbound; this test models an operator with an enabled, bound issue tool.
    const issueTool = dataset.tools.find((tool) => tool.name === "github.create_issue")!;
    issueTool.status = "active";
    issueTool.integrationConnectionId = dataset.integrations.find((item) => item.provider === "composio")!.id;
    const result = await handleGovernanceCommand({ command: "approval", flags: { tool: "github.create_issue", surface: "codex", risk: "write" }, runtimeStore: new InMemoryHubStore(dataset), workspaceId: "ws_demo", projectId: "proj_serai", actorId: "agent_codex" }) as { approval: { metadata?: Record<string, unknown> } };
    expect(result.approval.metadata ?? {}).not.toHaveProperty("boundInput");
  });

  it("labels the deadline when a listed approval is not input-bound", async () => {
    const dataset = createDemoDataset();
    const store = new InMemoryHubStore(dataset);
    const created = store.requestApproval({
      workspaceId: "ws_demo",
      projectId: "proj_serai",
      actorId: "agent_codex",
      surface: "codex",
      toolName: "github.create_issue",
      reason: "Regression fixture created through the approval store.",
      riskLevel: "write",
      ttlMinutes: 30
    });
    const listed = await handleGovernanceCommand({
      command: "approvals",
      flags: {},
      runtimeStore: store,
      workspaceId: "ws_demo",
      projectId: "proj_serai",
      actorId: "agent_codex"
    });
    const lines: string[] = [];

    printHuman("approvals", scrubCliOutputPayload(listed, { approvalHumanOutput: true }), (line) => lines.push(line));

    expect(created.approval.metadata ?? {}).not.toHaveProperty("boundInput");
    expect(lines).toContain(`"${created.approval.id}" "github.create_issue" "pending" Expires: ${created.approval.expiresAt}`);
  });
});
