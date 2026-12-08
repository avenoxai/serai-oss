import { mkdirSync, mkdtempSync, readFileSync, rmSync, statSync, writeFileSync, existsSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import {
  agentConfigPath,
  applyScopedLocalStore,
  recordScopedLocalStore,
  SCOPED_STORE_WORKSPACE_ENV,
  scopedLocalStoreEnv,
  writeAgentConfig,
  type AgentConfig
} from "../src/agent-config.js";

// Issue #235: a harness launched from the Dock inherits no SERAI_STORE_* env. The local store
// location is recorded on the surface's own identity file and read back only when the process has
// no backend and the repo binding's workspace matches, so a hosted repo is never redirected.

const STORE = "/tmp/serai-store.sqlite";

function identity(surface: string): AgentConfig {
  return {
    token: ["sat", "FAKE_TEST_TOKEN_xxxxxxxxxxxxxxxxxxxxx"].join("_"),
    agentId: "agent_TESTX",
    enrollmentId: "enroll_TESTX",
    surface,
    hubUrl: "https://app.serai.run",
    createdAt: "2026-10-04T00:00:00.000Z"
  };
}

describe("scoped local store record", () => {
  let home: string;

  beforeEach(() => {
    home = mkdtempSync(join(tmpdir(), "serai-scoped-store-"));
    mkdirSync(join(home, ".serai"), { recursive: true });
  });

  afterEach(() => {
    rmSync(home, { recursive: true, force: true });
  });

  function writeIdentity(surface: string, extra: Record<string, unknown> = {}): void {
    writeFileSync(agentConfigPath(home, surface), `${JSON.stringify({ ...identity(surface), ...extra })}\n`);
  }

  function readIdentity(surface: string): Record<string, unknown> {
    return JSON.parse(readFileSync(agentConfigPath(home, surface), "utf8")) as Record<string, unknown>;
  }

  describe("scopedLocalStoreEnv", () => {
    it("selects the sqlite file when the binding workspace matches", () => {
      expect(scopedLocalStoreEnv({ mode: "sqlite", path: STORE, workspaceId: "ws_A" }, "ws_A"))
        .toEqual({ SERAI_STORE_MODE: "sqlite", SERAI_STORE_PATH: STORE });
    });

    it("selects a jsonl journal by path alone, since jsonl is not an explicit store mode", () => {
      expect(scopedLocalStoreEnv({ mode: "jsonl", path: "/tmp/store.jsonl", workspaceId: "ws_A" }, "ws_A"))
        .toEqual({ SERAI_STORE_PATH: "/tmp/store.jsonl" });
    });

    it.each([
      ["another workspace", { mode: "sqlite", path: STORE, workspaceId: "ws_A" }, "ws_B"],
      ["a binding without a workspace", { mode: "sqlite", path: STORE, workspaceId: "ws_A" }, undefined],
      ["a relative path", { mode: "sqlite", path: "store.sqlite", workspaceId: "ws_A" }, "ws_A"],
      ["a hosted mode", { mode: "supabase", path: STORE, workspaceId: "ws_A" }, "ws_A"],
      ["a missing workspace on the record", { mode: "sqlite", path: STORE }, "ws_A"],
      ["no record", undefined, "ws_A"]
    ])("selects nothing for %s", (_label, record, bindingWorkspace) => {
      expect(scopedLocalStoreEnv(record, bindingWorkspace)).toBeUndefined();
    });

    // The recorded path becomes SERAI_STORE_PATH verbatim. Nothing expands it, so anything other
    // than the absolute, normalized string connect writes is treated as no record at all.
    it.each([
      ["a home-relative path", "~/store.sqlite"],
      ["an unexpanded variable", "$HOME/store.sqlite"],
      ["a braced unexpanded variable", "${HOME}/store.sqlite"],
      ["a parent traversal", "/tmp/serai/../../etc/store.sqlite"],
      ["a dot segment", "/tmp/./store.sqlite"],
      ["a doubled separator", "/tmp//store.sqlite"],
      ["a trailing separator", "/tmp/store.sqlite/"],
      ["a NUL byte", "/tmp/store.sqlite\0.jsonl"],
      ["an empty path", ""],
      ["a non-string path", ["/tmp/store.sqlite"]]
    ])("selects nothing for %s", (_label, path) => {
      expect(scopedLocalStoreEnv({ mode: "sqlite", path, workspaceId: "ws_A" }, "ws_A")).toBeUndefined();
      expect(scopedLocalStoreEnv({ mode: "jsonl", path, workspaceId: "ws_A" }, "ws_A")).toBeUndefined();
    });

    it.each([
      ["an array", [{ mode: "sqlite", path: STORE, workspaceId: "ws_A" }]],
      ["a string", STORE],
      ["a non-string workspace", { mode: "sqlite", path: STORE, workspaceId: ["ws_A"] }],
      ["a blank workspace", { mode: "sqlite", path: STORE, workspaceId: "  " }]
    ])("selects nothing for a malformed record: %s", (_label, record) => {
      expect(scopedLocalStoreEnv(record, "ws_A")).toBeUndefined();
    });

    it("carries only the store keys, never a scope or identity field from the record", () => {
      const selected = scopedLocalStoreEnv(
        { mode: "sqlite", path: STORE, workspaceId: "ws_A", projectId: "project_X", SERAI_HUB_TOKEN: "x", NODE_OPTIONS: "--inspect" },
        "ws_A"
      );
      expect(Object.keys(selected ?? {}).sort()).toEqual(["SERAI_STORE_MODE", "SERAI_STORE_PATH"]);
    });
  });

  describe("applyScopedLocalStore", () => {
    it("fills the store env for a matching binding when the process has no backend", () => {
      writeIdentity("claude-code", { localStore: { mode: "sqlite", path: STORE, workspaceId: "ws_A" } });
      const env: NodeJS.ProcessEnv = {};
      expect(applyScopedLocalStore(env, home, "claude-code", "ws_A")).toBe(true);
      expect(env).toMatchObject({ SERAI_STORE_MODE: "sqlite", SERAI_STORE_PATH: STORE });
    });

    it.each([
      ["a Supabase backend", { SUPABASE_URL: "https://x.supabase.co", SUPABASE_SERVICE_ROLE_KEY: "k" }],
      ["a mirror backend", { SERAI_STORE_MODE: "mirror" }],
      ["an exported store path", { SERAI_STORE_PATH: "/tmp/other.jsonl" }],
      ["demo mode", { SERAI_RUNTIME_MODE: "demo" }]
    ])("never overrides %s configured in the process", (_label, configured) => {
      writeIdentity("claude-code", { localStore: { mode: "sqlite", path: STORE, workspaceId: "ws_A" } });
      const env: NodeJS.ProcessEnv = { ...configured };
      expect(applyScopedLocalStore(env, home, "claude-code", "ws_A")).toBe(false);
      expect(env).toEqual(configured);
    });

    // An explicit mode is the process's own choice: a jsonl record must never be opened under an
    // inherited sqlite mode, and the runtime's own "sqlite requires SERAI_STORE_PATH" refusal stays.
    it.each([
      ["jsonl", "sqlite"],
      ["sqlite", "sqlite"],
      ["jsonl", "jsonl"],
      ["sqlite", "anything-else"]
    ] as const)("never pairs a %s record with an inherited SERAI_STORE_MODE=%s", (mode, inherited) => {
      writeIdentity("claude-code", { localStore: { mode, path: STORE, workspaceId: "ws_A" } });
      const env: NodeJS.ProcessEnv = { SERAI_STORE_MODE: inherited };
      expect(applyScopedLocalStore(env, home, "claude-code", "ws_A")).toBe(false);
      expect(env).toEqual({ SERAI_STORE_MODE: inherited });
    });

    it.each([
      ["no surface", undefined],
      ["a blank surface", "  "]
    ])("selects nothing with %s, and never falls back to the legacy agent.json", (_label, surface) => {
      writeFileSync(
        agentConfigPath(home),
        `${JSON.stringify({ ...identity("claude-code"), localStore: { mode: "sqlite", path: STORE, workspaceId: "ws_A" } })}\n`
      );
      const env: NodeJS.ProcessEnv = {};
      expect(applyScopedLocalStore(env, home, surface, "ws_A")).toBe(false);
      expect(env).toEqual({});
    });

    it("does not read the legacy agent.json for a named surface either", () => {
      writeFileSync(
        agentConfigPath(home),
        `${JSON.stringify({ ...identity("claude-code"), localStore: { mode: "sqlite", path: STORE, workspaceId: "ws_A" } })}\n`
      );
      const env: NodeJS.ProcessEnv = {};
      expect(applyScopedLocalStore(env, home, "claude-code", "ws_A")).toBe(false);
      expect(env).toEqual({});
    });

    it("cannot be pointed outside ~/.serai by a path-shaped surface", () => {
      // A record planted where an unslugged surface would resolve must stay unread.
      mkdirSync(join(home, "elsewhere"), { recursive: true });
      writeFileSync(
        join(home, "elsewhere", "agent.json"),
        `${JSON.stringify({ ...identity("x"), localStore: { mode: "sqlite", path: STORE, workspaceId: "ws_A" } })}\n`
      );
      const env: NodeJS.ProcessEnv = {};
      expect(applyScopedLocalStore(env, home, "../elsewhere/agent", "ws_A")).toBe(false);
      expect(agentConfigPath(home, "../elsewhere/agent")).toBe(join(home, ".serai", "agent.elsewhere-agent.json"));
      expect(env).toEqual({});
    });

    it("selects nothing when the identity file is not a valid identity", () => {
      writeFileSync(agentConfigPath(home, "claude-code"), `${JSON.stringify({ localStore: { mode: "sqlite", path: STORE, workspaceId: "ws_A" } })}\n`);
      const env: NodeJS.ProcessEnv = {};
      expect(applyScopedLocalStore(env, home, "claude-code", "ws_A")).toBe(false);
      expect(env).toEqual({});
    });

    it("selects nothing for a binding without a workspace, even with a record present", () => {
      writeIdentity("claude-code", { localStore: { mode: "sqlite", path: STORE, workspaceId: "ws_A" } });
      for (const bindingWorkspace of [undefined, "", "  "]) {
        const env: NodeJS.ProcessEnv = {};
        expect(applyScopedLocalStore(env, home, "claude-code", bindingWorkspace)).toBe(false);
        expect(env).toEqual({});
      }
    });

    it("leaves an exported store alone when the launcher marker is present but empty", () => {
      writeIdentity("claude-code", { localStore: { mode: "sqlite", path: STORE, workspaceId: "ws_A" } });
      const env: NodeJS.ProcessEnv = { SERAI_STORE_PATH: "/tmp/exported.jsonl", [SCOPED_STORE_WORKSPACE_ENV]: "" };
      expect(applyScopedLocalStore(env, home, "claude-code", "ws_A")).toBe(false);
      expect(env).toEqual({ SERAI_STORE_PATH: "/tmp/exported.jsonl" });
    });

    it("withdraws a launcher-filled store when the payload repo has no workspace", () => {
      writeIdentity("claude-code", { localStore: { mode: "sqlite", path: STORE, workspaceId: "ws_A" } });
      const env: NodeJS.ProcessEnv = { SERAI_STORE_MODE: "sqlite", SERAI_STORE_PATH: STORE, [SCOPED_STORE_WORKSPACE_ENV]: "ws_A" };
      expect(applyScopedLocalStore(env, home, "claude-code", undefined)).toBe(false);
      expect(env).toEqual({});
    });

    it("keeps a store the launcher filled for the same workspace", () => {
      writeIdentity("claude-code", { localStore: { mode: "sqlite", path: STORE, workspaceId: "ws_A" } });
      const env: NodeJS.ProcessEnv = { SERAI_STORE_MODE: "sqlite", SERAI_STORE_PATH: STORE, [SCOPED_STORE_WORKSPACE_ENV]: "ws_A" };
      expect(applyScopedLocalStore(env, home, "claude-code", "ws_A")).toBe(true);
      expect(env).toEqual({ SERAI_STORE_MODE: "sqlite", SERAI_STORE_PATH: STORE });
    });

    it("withdraws a store the launcher filled for another repo's workspace", () => {
      // Launcher cwd was a repo bound to ws_A; the payload repo is bound to ws_B with no record.
      writeIdentity("claude-code", { localStore: { mode: "sqlite", path: STORE, workspaceId: "ws_A" } });
      const env: NodeJS.ProcessEnv = { SERAI_STORE_MODE: "sqlite", SERAI_STORE_PATH: STORE, [SCOPED_STORE_WORKSPACE_ENV]: "ws_A" };
      expect(applyScopedLocalStore(env, home, "claude-code", "ws_B")).toBe(false);
      expect(env).toEqual({});
    });

    // A surface holds one record, and a launcher fill is recognised by that record. A store env
    // whose marker names a workspace the record no longer holds cannot be told from the caller's
    // own export, so it is kept and nothing is re-resolved: see "keeps the env and applies nothing
    // when the record was rewritten after the launcher ran" below, which replaced the earlier
    // "re-resolves from the payload repo's own record after withdrawing" case (rev-identity C-1).

    it("reads only the hook's own surface", () => {
      writeIdentity("codex", { localStore: { mode: "sqlite", path: STORE, workspaceId: "ws_A" } });
      const env: NodeJS.ProcessEnv = {};
      expect(applyScopedLocalStore(env, home, "claude-code", "ws_A")).toBe(false);
      expect(env).toEqual({});
    });
  });

  // rev-identity C-1: the marker is only the launcher's signature when the store env next to it
  // is what the launcher would have filled, i.e. what this surface's valid record yields for the
  // marker's workspace. Anything else in the env is the caller's export and is never withdrawn.
  describe("applyScopedLocalStore launcher marker", () => {
    const RECORD = { mode: "sqlite", path: STORE, workspaceId: "ws_A" } as const;

    it("keeps an exported jsonl path next to a foreign marker and does not apply the record", () => {
      writeIdentity("claude-code", { localStore: RECORD });
      const env: NodeJS.ProcessEnv = { SERAI_STORE_PATH: "/exported", [SCOPED_STORE_WORKSPACE_ENV]: "x" };
      expect(applyScopedLocalStore(env, home, "claude-code", "ws_A")).toBe(false);
      expect(env).toEqual({ SERAI_STORE_PATH: "/exported" });
    });

    it("keeps an exported sqlite mode and path next to a foreign marker", () => {
      writeIdentity("claude-code", { localStore: RECORD });
      const env: NodeJS.ProcessEnv = { SERAI_STORE_MODE: "sqlite", SERAI_STORE_PATH: "/exported.db", [SCOPED_STORE_WORKSPACE_ENV]: "other" };
      expect(applyScopedLocalStore(env, home, "claude-code", "ws_A")).toBe(false);
      expect(env).toEqual({ SERAI_STORE_MODE: "sqlite", SERAI_STORE_PATH: "/exported.db" });
    });

    it.each([
      ["another path under the recorded workspace's marker", RECORD, { SERAI_STORE_MODE: "sqlite", SERAI_STORE_PATH: "/exported.db" }],
      ["the recorded sqlite path without the mode the launcher sets", RECORD, { SERAI_STORE_PATH: STORE }],
      ["the recorded sqlite path under another mode", RECORD, { SERAI_STORE_MODE: "mirror", SERAI_STORE_PATH: STORE }],
      ["a recorded jsonl path under an explicit mode", { mode: "jsonl", path: "/tmp/a.jsonl", workspaceId: "ws_A" }, { SERAI_STORE_MODE: "sqlite", SERAI_STORE_PATH: "/tmp/a.jsonl" }],
      ["a mode with no path", RECORD, { SERAI_STORE_MODE: "sqlite" }]
    ])("keeps %s when the marker names a workspace the payload repo does not", (_label, record, exported) => {
      writeIdentity("claude-code", { localStore: record });
      const env: NodeJS.ProcessEnv = { ...exported, [SCOPED_STORE_WORKSPACE_ENV]: "ws_A" };
      expect(applyScopedLocalStore(env, home, "claude-code", "ws_B")).toBe(false);
      expect(env).toEqual(exported);
    });

    it.each([
      ["a Supabase backend", { SUPABASE_URL: "https://x.supabase.co", SUPABASE_SERVICE_ROLE_KEY: "k" }],
      ["demo mode", { SERAI_RUNTIME_MODE: "demo" }]
    ])("never touches %s, whatever the marker says", (_label, configured) => {
      writeIdentity("claude-code", { localStore: RECORD });
      for (const marker of ["ws_A", "ws_B", "x"]) {
        const env: NodeJS.ProcessEnv = { ...configured, [SCOPED_STORE_WORKSPACE_ENV]: marker };
        expect(applyScopedLocalStore(env, home, "claude-code", "ws_A")).toBe(false);
        expect(env).toEqual(configured);
      }
    });

    it.each([
      ["sqlite", RECORD, { SERAI_STORE_MODE: "sqlite", SERAI_STORE_PATH: STORE }, {}],
      ["jsonl", { mode: "jsonl", path: "/tmp/a.jsonl", workspaceId: "ws_A" }, { SERAI_STORE_PATH: "/tmp/a.jsonl" }, {}],
      // The launcher fills a jsonl path next to a blank mode; the blank mode is the caller's.
      ["jsonl next to a blank mode", { mode: "jsonl", path: "/tmp/a.jsonl", workspaceId: "ws_A" }, { SERAI_STORE_MODE: "", SERAI_STORE_PATH: "/tmp/a.jsonl" }, { SERAI_STORE_MODE: "" }]
    ])("still withdraws a %s store the launcher filled for another repo's workspace", (_label, record, filled, left) => {
      writeIdentity("claude-code", { localStore: record });
      for (const bindingWorkspace of ["ws_B", undefined]) {
        const env: NodeJS.ProcessEnv = { ...filled, [SCOPED_STORE_WORKSPACE_ENV]: "ws_A" };
        expect(applyScopedLocalStore(env, home, "claude-code", bindingWorkspace)).toBe(false);
        expect(env).toEqual(left);
      }
    });

    it("accepts a padded marker as the launcher's when the env is the record's", () => {
      writeIdentity("claude-code", { localStore: RECORD });
      const env: NodeJS.ProcessEnv = { SERAI_STORE_MODE: "sqlite", SERAI_STORE_PATH: STORE, [SCOPED_STORE_WORKSPACE_ENV]: " ws_A " };
      expect(applyScopedLocalStore(env, home, "claude-code", "ws_B")).toBe(false);
      expect(env).toEqual({});
    });

    // The return value means "the store env is this surface's recorded store for the binding's
    // workspace", whether the launcher or this call put it there. A matching marker alone is not
    // that: the env next to it has to be the record's.
    it("reports true for a matching marker only when the env is the record's", () => {
      writeIdentity("claude-code", { localStore: RECORD });
      const filled: NodeJS.ProcessEnv = { SERAI_STORE_MODE: "sqlite", SERAI_STORE_PATH: STORE, [SCOPED_STORE_WORKSPACE_ENV]: "ws_A" };
      expect(applyScopedLocalStore(filled, home, "claude-code", "ws_A")).toBe(true);
      expect(filled).toEqual({ SERAI_STORE_MODE: "sqlite", SERAI_STORE_PATH: STORE });

      const exported: NodeJS.ProcessEnv = { SERAI_STORE_MODE: "sqlite", SERAI_STORE_PATH: "/exported.db", [SCOPED_STORE_WORKSPACE_ENV]: "ws_A" };
      expect(applyScopedLocalStore(exported, home, "claude-code", "ws_A")).toBe(false);
      expect(exported).toEqual({ SERAI_STORE_MODE: "sqlite", SERAI_STORE_PATH: "/exported.db" });
    });

    it("does not report a store for a matching marker with no store env; it applies the record", () => {
      writeIdentity("claude-code", { localStore: RECORD });
      const env: NodeJS.ProcessEnv = { [SCOPED_STORE_WORKSPACE_ENV]: "ws_A" };
      expect(applyScopedLocalStore(env, home, "claude-code", "ws_A")).toBe(true);
      expect(env).toEqual({ SERAI_STORE_MODE: "sqlite", SERAI_STORE_PATH: STORE });

      rmSync(agentConfigPath(home, "claude-code"));
      const bare: NodeJS.ProcessEnv = { [SCOPED_STORE_WORKSPACE_ENV]: "ws_A" };
      expect(applyScopedLocalStore(bare, home, "claude-code", "ws_A")).toBe(false);
      expect(bare).toEqual({});
    });

    it.each([
      ["no identity file", undefined],
      ["an identity file without a token", { agentId: "agent_TESTX", enrollmentId: "enroll_TESTX", localStore: RECORD }],
      ["a record for another workspace", { ...identity("claude-code"), localStore: { ...RECORD, workspaceId: "ws_C" } }],
      ["a non-canonical recorded path", { ...identity("claude-code"), localStore: { ...RECORD, path: "/tmp/../tmp/serai-store.sqlite" } }]
    ])("does not trust a marker backed by %s, matching or not", (_label, file) => {
      if (file) writeFileSync(agentConfigPath(home, "claude-code"), `${JSON.stringify(file)}\n`);
      for (const bindingWorkspace of ["ws_A", "ws_B"]) {
        const env: NodeJS.ProcessEnv = { SERAI_STORE_MODE: "sqlite", SERAI_STORE_PATH: STORE, [SCOPED_STORE_WORKSPACE_ENV]: "ws_A" };
        expect(applyScopedLocalStore(env, home, "claude-code", bindingWorkspace)).toBe(false);
        expect(env).toEqual({ SERAI_STORE_MODE: "sqlite", SERAI_STORE_PATH: STORE });
      }
    });

    it("keeps the env when no surface says whose record the marker would belong to", () => {
      writeIdentity("claude-code", { localStore: RECORD });
      for (const surface of [undefined, "  ", "codex"]) {
        const env: NodeJS.ProcessEnv = { SERAI_STORE_MODE: "sqlite", SERAI_STORE_PATH: STORE, [SCOPED_STORE_WORKSPACE_ENV]: "ws_A" };
        expect(applyScopedLocalStore(env, home, surface, "ws_B")).toBe(false);
        expect(env).toEqual({ SERAI_STORE_MODE: "sqlite", SERAI_STORE_PATH: STORE });
      }
    });

    // Fail-safe reading when the record changed between the launcher and the hook: the env can no
    // longer be told from a caller's export, so it is kept and the new record is not applied.
    it("keeps the env and applies nothing when the record was rewritten after the launcher ran", () => {
      writeIdentity("claude-code", { localStore: { mode: "jsonl", path: "/tmp/b.jsonl", workspaceId: "ws_B" } });
      const env: NodeJS.ProcessEnv = { SERAI_STORE_MODE: "sqlite", SERAI_STORE_PATH: STORE, [SCOPED_STORE_WORKSPACE_ENV]: "ws_A" };
      expect(applyScopedLocalStore(env, home, "claude-code", "ws_B")).toBe(false);
      expect(env).toEqual({ SERAI_STORE_MODE: "sqlite", SERAI_STORE_PATH: STORE });
    });
  });

  describe("recordScopedLocalStore", () => {
    it("adds the record to each existing surface identity and keeps the identity intact", () => {
      writeIdentity("claude-code");
      writeIdentity("codex");
      recordScopedLocalStore(home, ["claude-code", "codex"], { mode: "sqlite", path: STORE, workspaceId: "ws_A" });
      for (const surface of ["claude-code", "codex"]) {
        expect(readIdentity(surface)).toEqual({
          ...identity(surface),
          localStore: { mode: "sqlite", path: STORE, workspaceId: "ws_A" }
        });
        expect(statSync(agentConfigPath(home, surface)).mode & 0o777).toBe(0o600);
      }
    });

    it("removes a stale record when the store is no longer local", () => {
      writeIdentity("claude-code", { localStore: { mode: "sqlite", path: STORE, workspaceId: "ws_A" } });
      recordScopedLocalStore(home, ["claude-code"], undefined);
      expect(readIdentity("claude-code")).toEqual(identity("claude-code"));
    });

    it.each([
      ["a relative path", "store.sqlite"],
      ["a traversal", "/tmp/a/../store.sqlite"],
      ["an unexpanded variable", "$HOME/store.sqlite"]
    ])("refuses to record %s and drops any earlier record instead", (_label, path) => {
      writeIdentity("claude-code", { localStore: { mode: "sqlite", path: STORE, workspaceId: "ws_A" } });
      recordScopedLocalStore(home, ["claude-code"], { mode: "sqlite", path, workspaceId: "ws_A" });
      expect(readIdentity("claude-code")).toEqual(identity("claude-code"));
    });

    it("replaces a record for another workspace instead of keeping both", () => {
      writeIdentity("claude-code", { localStore: { mode: "sqlite", path: STORE, workspaceId: "ws_A" } });
      recordScopedLocalStore(home, ["claude-code"], { mode: "jsonl", path: "/tmp/b.jsonl", workspaceId: "ws_B" });
      expect(readIdentity("claude-code").localStore).toEqual({ mode: "jsonl", path: "/tmp/b.jsonl", workspaceId: "ws_B" });
      const env: NodeJS.ProcessEnv = {};
      expect(applyScopedLocalStore(env, home, "claude-code", "ws_A")).toBe(false);
    });

    it("never creates an identity file that does not exist", () => {
      recordScopedLocalStore(home, ["hermes"], { mode: "jsonl", path: "/tmp/store.jsonl", workspaceId: "ws_A" });
      expect(existsSync(agentConfigPath(home, "hermes"))).toBe(false);
    });
  });

  // T30-P1: enrollment and join rewrite the identity file with a fresh object. The record has to
  // survive that rewrite without loosening any of the read rules above.
  describe("record lifecycle across identity rewrites", () => {
    const RECORD = { mode: "sqlite", path: STORE, workspaceId: "ws_A" } as const;

    it("a hook with a bare env still finds the store after the token file was rewritten", () => {
      writeIdentity("claude-code");
      recordScopedLocalStore(home, ["claude-code"], RECORD);
      writeAgentConfig(home, { ...identity("claude-code"), agentId: "agent_REWRITTEN" });
      const env: NodeJS.ProcessEnv = {};
      expect(applyScopedLocalStore(env, home, "claude-code", "ws_A")).toBe(true);
      expect(env).toEqual({ SERAI_STORE_MODE: "sqlite", SERAI_STORE_PATH: STORE });
    });

    it("the surviving record is still only a match key: another workspace or no workspace selects nothing", () => {
      writeIdentity("claude-code", { localStore: RECORD });
      writeAgentConfig(home, { ...identity("claude-code"), agentId: "agent_REWRITTEN" });
      for (const bindingWorkspace of ["ws_B", "ws_A/../ws_A", " ", undefined]) {
        const env: NodeJS.ProcessEnv = {};
        expect(applyScopedLocalStore(env, home, "claude-code", bindingWorkspace)).toBe(false);
        expect(env).toEqual({});
      }
    });

    it.each([
      ["a Supabase backend", { SUPABASE_URL: "https://x.supabase.co", SUPABASE_SERVICE_ROLE_KEY: "k" }],
      ["an exported store path", { SERAI_STORE_PATH: "/tmp/other.jsonl" }],
      ["an exported store mode", { SERAI_STORE_MODE: "sqlite" }],
      ["demo mode", { SERAI_RUNTIME_MODE: "demo" }]
    ])("the surviving record never overrides %s", (_label, configured) => {
      writeIdentity("claude-code", { localStore: RECORD });
      writeAgentConfig(home, { ...identity("claude-code"), agentId: "agent_REWRITTEN" });
      const env: NodeJS.ProcessEnv = { ...configured };
      expect(applyScopedLocalStore(env, home, "claude-code", "ws_A")).toBe(false);
      expect(env).toEqual(configured);
    });

    it("a hosted connect after a local one leaves no record, whatever order the identity is rewritten in", () => {
      writeIdentity("claude-code");
      recordScopedLocalStore(home, ["claude-code"], RECORD);
      // Hosted connect: enrollment persists a new identity first, then connect drops the record.
      writeAgentConfig(home, { ...identity("claude-code"), agentId: "agent_HOSTED" });
      recordScopedLocalStore(home, ["claude-code"], undefined);
      writeAgentConfig(home, { ...identity("claude-code"), agentId: "agent_HOSTED_2" });
      expect(readIdentity("claude-code")).toEqual({ ...identity("claude-code"), agentId: "agent_HOSTED_2" });
      const env: NodeJS.ProcessEnv = {};
      expect(applyScopedLocalStore(env, home, "claude-code", "ws_A")).toBe(false);
      expect(env).toEqual({});
    });

    it("a tampered record does not survive a rewrite and is not read before it either", () => {
      writeIdentity("claude-code", { localStore: { mode: "sqlite", path: "/tmp/serai/../../etc/store.sqlite", workspaceId: "ws_A" } });
      const before: NodeJS.ProcessEnv = {};
      expect(applyScopedLocalStore(before, home, "claude-code", "ws_A")).toBe(false);
      writeAgentConfig(home, { ...identity("claude-code"), agentId: "agent_REWRITTEN" });
      expect(readIdentity("claude-code")).toEqual({ ...identity("claude-code"), agentId: "agent_REWRITTEN" });
      const after: NodeJS.ProcessEnv = {};
      expect(applyScopedLocalStore(after, home, "claude-code", "ws_A")).toBe(false);
      expect(after).toEqual({});
    });
  });

});
