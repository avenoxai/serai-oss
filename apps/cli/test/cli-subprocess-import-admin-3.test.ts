import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { createHubToken } from "@serai/core";

import { runHub, parseJson } from "./cli-subprocess-helpers.js";

describe("owner-elevation ('sudo mode') commands", () => {
  const HUB_TOKEN_SECRET = "cli-owner-elevation-test-secret";
  const scope = ["--workspace", "ws_demo", "--project", "proj_serai"];

  async function approveElevation(
    args: string[], env: Record<string, string>, authorization: string[], enabledBefore: boolean
  ) {
    const pending = await runHub([...args, ...authorization], env);
    expect(pending.code, pending.stdout + pending.stderr).toBe(1);
    const request = parseJson(pending.stdout) as { decision: string; approval: { id: string } };
    expect(request.decision, pending.stdout + pending.stderr).toBe("needs_approval");
    expect(request.approval.id).toBeTruthy();
    // Neither requesting a grant nor requesting a revocation may change the live posture.
    const posture = await runHub(["elevation", "--json", ...authorization], env);
    expect(posture.code, posture.stdout + posture.stderr).toBe(0);
    expect(parseJson(posture.stdout)).toMatchObject({ enabled: enabledBefore });
    const decided = await runHub([
      "approval", "decide", "--json", "--approval", request.approval.id,
      "--decision", "approve", "--reason", "test owner elevation", "--ownerOverride",
      ...authorization
    ], env);
    expect(decided.code, decided.stdout + decided.stderr).toBe(0);
    const executed = await runHub([...args, "--approvalId", request.approval.id, ...authorization], env);
    expect(executed.code, executed.stdout + executed.stderr).toBe(0);
    expect(parseJson(executed.stdout)).toMatchObject({ decision: "executed" });
    return executed;
  }

  it("grants, reads, exercises, and revokes elevation through the JSONL runtime store", async () => {
    const tempDir = mkdtempSync(join(tmpdir(), "serai-cli-elevation-"));
    const storePath = join(tempDir, "store.jsonl");
    try {
      const env = { SERAI_STORE_PATH: storePath };
      const actor = [...scope, "--actor", "agent_codex", "--surface", "codex"];

      // Sudo mode is off by default.
      const before = await runHub(["elevation", "--json", ...actor], env);
      expect(before.code).toBe(0);
      const beforePosture = parseJson(before.stdout) as { enabled: boolean; tier: string | null; grants: unknown[] };
      expect(beforePosture.enabled).toBe(false);
      expect(beforePosture.tier).toBeNull();

      // An ungranted elevated op is hard-blocked by the store guard. With --json the CLI emits a
      // machine-readable { error } envelope on stdout and exits non-zero.
      const blocked = await runHub(["create-project", "--json", "--name", "Skunkworks", ...actor], env);
      expect(blocked.code).not.toBe(0);
      expect((parseJson(blocked.stdout) as { error: { message: string } }).error.message).toMatch(/sudo mode is disabled/);

      // Owner grants build-tier elevation only after deciding the governed request.
      const granted = await approveElevation([
        "elevation-grant", "--json", "--tier", "build", "--grantedBy", "user_avenox"
      ], env, actor, false);
      expect(granted.code).toBe(0);
      const grant = parseJson(granted.stdout) as { grant: { id: string; tier: string; status: string } };
      expect(grant.grant.tier).toBe("build");
      expect(grant.grant.status).toBe("active");

      // Posture now reports sudo mode on at build tier.
      const after = await runHub(["elevation", "--json", ...actor], env);
      const afterPosture = parseJson(after.stdout) as { enabled: boolean; tier: string | null; capabilities: string[] };
      expect(afterPosture.enabled).toBe(true);
      expect(afterPosture.tier).toBe("build");
      expect(afterPosture.capabilities).toContain("project.create");

      // The elevated op now succeeds and is owned by the workspace owner, not the agent.
      const created = await runHub(["create-project", "--json", "--name", "Skunk Works", ...actor], env);
      expect(created.code).toBe(0);
      const project = parseJson(created.stdout) as { project: { id: string; slug: string; ownerId: string }; receipt: { toolName: string } };
      expect(project.project.slug).toBe("skunk-works");
      expect(project.project.ownerId).toBe("user_avenox");
      expect(project.receipt.toolName).toBe("hub_create_project");

      // Revoke disables sudo mode; the elevated op is blocked again.
      const revoked = await approveElevation([
        "elevation-revoke", "--json", "--grantId", grant.grant.id, "--revokedBy", "user_avenox"
      ], env, actor, true);
      expect(revoked.code).toBe(0);
      expect((parseJson(revoked.stdout) as { grant: { status: string } }).grant.status).toBe("revoked");

      const reblocked = await runHub(["create-project", "--json", "--name", "After Revoke", ...actor], env);
      expect(reblocked.code).not.toBe(0);
      expect((parseJson(reblocked.stdout) as { error: { message: string } }).error.message).toMatch(/sudo mode is disabled/);
    } finally {
      rmSync(tempDir, { recursive: true, force: true });
    }
  });

  it("refuses a non-owner grantedBy at the owner-only chokepoint", async () => {
    const tempDir = mkdtempSync(join(tmpdir(), "serai-cli-elevation-guard-"));
    const storePath = join(tempDir, "store.jsonl");
    try {
      const env = { SERAI_STORE_PATH: storePath };
      const result = await runHub([
        "elevation-grant", "--json", "--tier", "root", "--grantedBy", "user_intruder",
        "--actor", "agent_codex", "--surface", "codex"
      ], env);
      expect(result.code).not.toBe(0);
      expect((parseJson(result.stdout) as { error: { message: string } }).error.message).toMatch(/workspace owner/);
    } finally {
      rmSync(tempDir, { recursive: true, force: true });
    }
  });

  it("binds grant authorization to the verified hub-token subject when auth is present", async () => {
    const tempDir = mkdtempSync(join(tmpdir(), "serai-cli-elevation-token-"));
    const storePath = join(tempDir, "store.jsonl");
    try {
      const ownerToken = createHubToken({
        secret: HUB_TOKEN_SECRET,
        userId: "user_avenox",
        workspaceId: "ws_demo",
        expiresInSeconds: 900
      }).token;
      const env = { SERAI_STORE_PATH: storePath, SERAI_HUB_TOKEN_SECRET: HUB_TOKEN_SECRET };
      const authorization = [...scope, "--surface", "codex", "--hubToken", ownerToken];
      const ownerGrant = await approveElevation([
        "elevation-grant", "--json", "--tier", "build",
        "--targetActor", "agent_codex"
      ], env, authorization, false);
      expect(ownerGrant.code).toBe(0);
      const grant = parseJson(ownerGrant.stdout) as { grant: { id: string; grantedBy: string } };
      expect(grant.grant.grantedBy).toBe("user_avenox");

      const revokeMismatch = await runHub([
        "elevation-revoke", "--json", "--grantId", grant.grant.id, "--revokedBy", "user_someone_else",
        "--surface", "codex", "--hubToken", ownerToken
      ], { SERAI_STORE_PATH: storePath, SERAI_HUB_TOKEN_SECRET: HUB_TOKEN_SECRET });
      expect(revokeMismatch.code).not.toBe(0);
      expect((parseJson(revokeMismatch.stdout) as { error: { message: string } }).error.message).toMatch(
        /--revokedBy must match the verified auth subject/
      );

      const nonOwnerToken = createHubToken({
        secret: HUB_TOKEN_SECRET,
        userId: "user_not_the_owner",
        workspaceId: "ws_demo",
        expiresInSeconds: 900
      }).token;
      const blocked = await runHub([
        "elevation-grant", "--json", "--tier", "build",
        "--targetActor", "agent_codex", "--surface", "codex", "--hubToken", nonOwnerToken
      ], { SERAI_STORE_PATH: storePath, SERAI_HUB_TOKEN_SECRET: HUB_TOKEN_SECRET });
      expect(blocked.code).not.toBe(0);
      expect(parseJson(blocked.stdout)).toMatchObject({
        error: { message: expect.stringMatching(/does not own resolved actor/) }
      });
    } finally {
      rmSync(tempDir, { recursive: true, force: true });
    }
  });

  it("parses tuning show and returns the effective default tuning summary", async () => {
    const result = await runHub([
      "tuning", "show", "--json",
      "--workspace", "ws_demo",
      "--project", "proj_serai",
      "--actor", "agent_codex",
      "--surface", "codex"
    ]);

    expect(result.code).toBe(0);
    const payload = parseJson(result.stdout) as { tuningVersion: string; activeRevision: unknown; knobCount: number };
    expect(payload.tuningVersion).toBe("1.0.0");
    expect(payload.activeRevision).toBeNull();
    expect(payload.knobCount).toBeGreaterThan(0);
  });
});
