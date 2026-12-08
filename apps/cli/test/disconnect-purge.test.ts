import { existsSync, mkdirSync, mkdtempSync, rmSync, utimesSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { hashSecret } from "@serai/core";

import { agentConfigPath, listAgentConfigs, writeAgentConfig, type AgentConfig } from "../src/agent-config.js";
import { purgeAgentIdentities } from "../src/disconnect-purge.js";

const homes: string[] = [];
afterEach(() => {
  for (const home of homes.splice(0)) rmSync(home, { recursive: true, force: true });
});

function fakeToken(label: string): string {
  return ["sat", `FAKE_TEST_TOKEN_${label}_xxxxxxxxxxxxxxxx`].join("_");
}

function freshHome(): string {
  const home = mkdtempSync(join(tmpdir(), "serai-disconnect-purge-"));
  homes.push(home);
  return home;
}

function identity(surface: string, token: string, enrollmentId: string): AgentConfig {
  return {
    token,
    agentId: `agent_${surface}`,
    enrollmentId,
    surface,
    hubUrl: "http://127.0.0.1:0",
    createdAt: "2026-10-04T00:00:00.000Z"
  };
}

function withoutEnrollmentId(home: string, token: string) {
  return { surface: "codex", path: agentConfigPath(home, "codex"), config: { token, enrollmentId: "" } };
}

interface RevokeCall {
  enrollmentId: string;
  token: string;
  tokenHash: string;
}

/** A store double at the injected seam: revokes what it knows, refuses the rest. */
function store(options: { known?: string[]; failing?: Record<string, string>; byTokenHash?: Record<string, string> } = {}) {
  const calls: RevokeCall[] = [];
  return {
    calls,
    resolveEnrollment: async (tokenHash: string) => {
      const enrollmentId = options.byTokenHash?.[tokenHash];
      return enrollmentId ? { enrollmentId } : undefined;
    },
    revokeEnrollment: async (input: RevokeCall) => {
      calls.push(input);
      const failure = options.failing?.[input.enrollmentId];
      if (failure) throw new Error(failure);
      if (options.known && !options.known.includes(input.enrollmentId)) throw new Error("Enrollment not found.");
      return { id: input.enrollmentId, status: "revoked" };
    }
  };
}

describe("purgeAgentIdentities", () => {
  it("revokes every cached identity and then removes its file", async () => {
    const home = freshHome();
    writeAgentConfig(home, identity("codex", fakeToken("a"), "enr_a"));
    writeAgentConfig(home, identity("claude-code", fakeToken("b"), "enr_b"));
    const backend = store();

    const result = await purgeAgentIdentities({ home, cached: listAgentConfigs(home), ...backend });

    expect(result.problem).toBeUndefined();
    expect(result.keptIdentityFiles).toEqual([]);
    expect(result.agentConfigRemoved).toBe(true);
    expect(result.revokedEnrollments.map((item) => [item.source, item.enrollmentId, item.status]).sort()).toEqual([
      ["disk", "enr_a", "revoked"],
      ["disk", "enr_b", "revoked"]
    ]);
    expect(result.revoked?.status).toBe("revoked");
    expect(listAgentConfigs(home)).toEqual([]);
    // The revoke is proven with the token's own hash.
    for (const call of backend.calls) expect(call.tokenHash).toBe(hashSecret(call.token));
  });

  it("keeps the identity file when its revoke throws, and says which file and what to do", async () => {
    const home = freshHome();
    writeAgentConfig(home, identity("codex", fakeToken("a"), "enr_a"));
    const backend = store({ failing: { enr_a: "database is locked" } });

    const result = await purgeAgentIdentities({ home, cached: listAgentConfigs(home), ...backend });

    const kept = agentConfigPath(home, "codex");
    expect(existsSync(kept)).toBe(true);
    expect(result.agentConfigRemoved).toBe(false);
    expect(result.keptIdentityFiles).toEqual([kept]);
    expect(result.revokedEnrollments).toEqual([{ source: "disk", enrollmentId: "enr_a", error: "database is locked" }]);
    expect(result.revoked).toEqual({ source: "disk", enrollmentId: "enr_a", error: "database is locked" });
    expect(result.problem).toMatchObject({ code: "enrollment_revoke_failed", retryable: false });
    expect(result.problem?.message).toMatch(/did not revoke an enrollment \(enr_a: database is locked\)\./);
    expect(result.problem?.message).toContain(`Kept the identity file ${kept} so the revoke can be retried.`);
    expect(result.problem?.hint).toMatch(/re-run `hub disconnect --purge`/);
    expect(result.problem?.hint).toContain(`delete ${kept} by hand`);
    expect(JSON.stringify(result)).not.toContain(fakeToken("a"));
  });

  it("removes only the files whose revoke succeeded when one of several fails", async () => {
    const home = freshHome();
    writeAgentConfig(home, identity("codex", fakeToken("a"), "enr_a"));
    writeAgentConfig(home, identity("claude-code", fakeToken("b"), "enr_b"));
    const backend = store({ known: ["enr_b"] });

    const result = await purgeAgentIdentities({ home, cached: listAgentConfigs(home), ...backend });

    expect(existsSync(agentConfigPath(home, "codex"))).toBe(true);
    expect(existsSync(agentConfigPath(home, "claude-code"))).toBe(false);
    expect(result.agentConfigRemoved).toBe(true);
    expect(result.keptIdentityFiles).toEqual([agentConfigPath(home, "codex")]);
    expect(result.revoked).toMatchObject({ enrollmentId: "enr_b", status: "revoked" });
    expect(result.problem?.message).toMatch(/enr_a: Enrollment not found\./);
    expect(result.problem?.message).not.toContain("enr_b");
  });

  it("treats surfaces that share one token as one enrollment: one revoke, both files follow its outcome", async () => {
    const shared = fakeToken("shared");
    const home = freshHome();
    writeAgentConfig(home, identity("codex", shared, "enr_shared"));
    writeAgentConfig(home, identity("claude-code", shared, "enr_shared"));

    const failing = store({ failing: { enr_shared: "store unreachable" } });
    const failed = await purgeAgentIdentities({ home, cached: listAgentConfigs(home), ...failing });
    expect(failing.calls).toHaveLength(1);
    expect(failed.keptIdentityFiles.sort()).toEqual([agentConfigPath(home, "claude-code"), agentConfigPath(home, "codex")].sort());
    expect(failed.problem?.message).toMatch(/Kept the identity files /);
    expect(listAgentConfigs(home)).toHaveLength(2);

    const working = store();
    const retried = await purgeAgentIdentities({ home, cached: listAgentConfigs(home), ...working });
    expect(working.calls).toHaveLength(1);
    expect(retried.problem).toBeUndefined();
    expect(listAgentConfigs(home)).toEqual([]);
  });

  it("keeps a file whose token resolves to no enrollment", async () => {
    const home = freshHome();
    // `listAgentConfigs` never yields a record without an enrollment id; the purge still has to
    // hold the line if one is handed in, so the entry is built by hand.
    writeAgentConfig(home, identity("codex", fakeToken("legacy"), ""));
    const backend = store();

    const result = await purgeAgentIdentities({ home, cached: [withoutEnrollmentId(home, fakeToken("legacy"))], ...backend });

    expect(backend.calls).toEqual([]);
    expect(existsSync(agentConfigPath(home, "codex"))).toBe(true);
    expect(result.revokedEnrollments).toEqual([{ source: "disk", error: "No enrollment resolved for active agent token." }]);
    expect(result.problem?.message).toMatch(/the cached token: No enrollment resolved for active agent token\./);
  });

  it("resolves a record without an enrollment id by token hash and removes it once revoked", async () => {
    const home = freshHome();
    const token = fakeToken("legacy");
    writeAgentConfig(home, identity("codex", token, ""));
    const backend = store({ byTokenHash: { [hashSecret(token)]: "enr_resolved" } });

    const result = await purgeAgentIdentities({ home, cached: [withoutEnrollmentId(home, token)], ...backend });

    expect(backend.calls.map((call) => call.enrollmentId)).toEqual(["enr_resolved"]);
    expect(result.problem).toBeUndefined();
    expect(existsSync(agentConfigPath(home, "codex"))).toBe(false);
  });

  it("revokes an env-only token; a failure there has no file to keep but still fails the purge", async () => {
    const home = freshHome();
    const token = fakeToken("env");
    const ok = store({ byTokenHash: { [hashSecret(token)]: "enr_env" } });
    const revoked = await purgeAgentIdentities({ home, cached: [], envToken: `  ${token}  `, ...ok });
    expect(revoked).toMatchObject({
      agentConfigRemoved: false,
      keptIdentityFiles: [],
      revoked: { source: "env", enrollmentId: "enr_env", status: "revoked" }
    });
    expect(revoked.problem).toBeUndefined();

    const unknown = store();
    const failed = await purgeAgentIdentities({ home, cached: [], envToken: token, ...unknown });
    expect(failed.keptIdentityFiles).toEqual([]);
    expect(failed.problem?.message).toMatch(/the SERAI_AGENT_TOKEN token: No enrollment resolved for active agent token\.\)\. The rest of the purge completed/);
    expect(failed.problem?.hint).toMatch(/unset the variable/);
    expect(JSON.stringify(failed)).not.toContain(token);
  });

  it("revokes an env token that is also cached only once", async () => {
    const home = freshHome();
    const token = fakeToken("both");
    writeAgentConfig(home, identity("codex", token, "enr_both"));
    const backend = store({ byTokenHash: { [hashSecret(token)]: "enr_both" } });

    const result = await purgeAgentIdentities({ home, cached: listAgentConfigs(home), envToken: token, ...backend });

    expect(backend.calls).toHaveLength(1);
    expect(result.revokedEnrollments).toEqual([{ source: "env", enrollmentId: "enr_both", status: "revoked" }]);
    expect(listAgentConfigs(home)).toEqual([]);
  });

  it.each([
    ["no identity at all", undefined],
    ["a blank env token", "   "]
  ])("is a clean no-op with %s", async (_label, envToken) => {
    const home = freshHome();
    const backend = store();

    const result = await purgeAgentIdentities({ home, cached: [], envToken, ...backend });

    expect(result).toEqual({ revokedEnrollments: [], revoked: undefined, agentConfigRemoved: false, keptIdentityFiles: [] });
    expect(backend.calls).toEqual([]);
  });

  // Review fix A6: the failure text has to say what the purge still did, what it kept, which store
  // to point at, and the manual way out when the enrollment is gone everywhere.
  describe("failure message", () => {
    it("says the rest of the purge completed and that only the identity was kept", async () => {
      const home = freshHome();
      writeAgentConfig(home, identity("codex", fakeToken("a"), "enr_a"));

      const result = await purgeAgentIdentities({ home, cached: listAgentConfigs(home), ...store({ failing: { enr_a: "database is locked" } }) });

      expect(result.problem?.message).toMatch(/The rest of the purge completed \(repo binding, memory blocks, client MCP entries, global hooks and the harness record are removed\); only the identity was kept\./);
    });

    it("names the local store that issued the kept identity, with the env to export for the retry", async () => {
      const home = freshHome();
      const storePath = join(home, "store.sqlite");
      writeAgentConfig(home, {
        ...identity("codex", fakeToken("a"), "enr_a"),
        localStore: { mode: "sqlite", path: storePath, workspaceId: "ws_local" }
      });

      const result = await purgeAgentIdentities({ home, cached: listAgentConfigs(home), ...store({ failing: { enr_a: "Enrollment not found." } }) });

      expect(result.problem?.hint).toContain(`SERAI_STORE_MODE=sqlite SERAI_STORE_PATH=${storePath}`);
      expect(result.problem?.hint).toMatch(/re-run `hub disconnect --purge`/);
    });

    it("names a jsonl store by path alone", async () => {
      const home = freshHome();
      const storePath = join(home, "hub-store.jsonl");
      writeAgentConfig(home, {
        ...identity("codex", fakeToken("a"), "enr_a"),
        localStore: { mode: "jsonl", path: storePath, workspaceId: "ws_local" }
      });

      const result = await purgeAgentIdentities({ home, cached: listAgentConfigs(home), ...store({ failing: { enr_a: "Enrollment not found." } }) });

      expect(result.problem?.hint).toContain(`SERAI_STORE_PATH=${storePath}`);
      expect(result.problem?.hint).not.toContain("SERAI_STORE_MODE=");
    });

    it("falls back to the generic store instruction when the kept identity has no recorded store", async () => {
      const home = freshHome();
      writeAgentConfig(home, identity("codex", fakeToken("a"), "enr_a"));

      const result = await purgeAgentIdentities({ home, cached: listAgentConfigs(home), ...store({ failing: { enr_a: "Enrollment not found." } }) });

      expect(result.problem?.hint).toMatch(/Point the CLI at the store that issued the token/);
    });

    it("spells out the manual step for an enrollment that no longer exists anywhere", async () => {
      const home = freshHome();
      writeAgentConfig(home, identity("codex", fakeToken("a"), "enr_a"));
      const kept = agentConfigPath(home, "codex");

      const result = await purgeAgentIdentities({ home, cached: listAgentConfigs(home), ...store({ failing: { enr_a: "Enrollment not found." } }) });

      expect(result.problem?.hint).toContain(`there is nothing left to revoke: delete ${kept} by hand`);
    });

    it("an env-only failure says nothing was kept on disk", async () => {
      const home = freshHome();
      const result = await purgeAgentIdentities({ home, cached: [], envToken: fakeToken("env"), ...store() });

      expect(result.problem?.message).toMatch(/The rest of the purge completed .*; no identity file was kept\./);
    });
  });

  describe("staging orphans", () => {
    function stage(home: string): string {
      mkdirSync(join(home, ".serai"), { recursive: true });
      const path = join(home, ".serai", "agent.json.00000000-0000-0000-0000-000000000001.tmp");
      writeFileSync(path, "FAKE_STAGING_CREDENTIAL");
      // The sweep skips a file whose mtime is ahead of its own clock read; a file written in the
      // same millisecond can be. Age it by a second so the case does not depend on that race.
      const aged = new Date(Date.now() - 1_000);
      utimesSync(path, aged, aged);
      return path;
    }

    it("are swept when nothing was kept, and count as a removed credential", async () => {
      const home = freshHome();
      const staging = stage(home);

      const result = await purgeAgentIdentities({ home, cached: [], ...store() });

      expect(existsSync(staging)).toBe(false);
      expect(result.agentConfigRemoved).toBe(true);
    });

    it("are left alone while an identity file is kept for a retry", async () => {
      const home = freshHome();
      writeAgentConfig(home, identity("codex", fakeToken("a"), "enr_a"));
      const staging = stage(home);

      const result = await purgeAgentIdentities({
        home,
        cached: listAgentConfigs(home),
        ...store({ failing: { enr_a: "store unreachable" } })
      });

      expect(existsSync(staging)).toBe(true);
      expect(result.agentConfigRemoved).toBe(false);
    });
  });
});
