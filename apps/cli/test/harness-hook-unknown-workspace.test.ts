import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { createDemoDataset, InMemoryHubStore } from "@serai/core";
import { resolveAuthenticatedScope, resolveHarnessHook, type HookStore } from "../src/harness-hook-core.js";

// A hosted store resolves a workspace reference that is not an id by slug, and slugs are unique
// only per owner. A repo bound by slug can therefore hydrate a workspace that is not the caller's.
// The main dispatch refuses a workspace missing from the hydrated snapshot; the slim hook path did
// not, and went on to classify and record against whatever the store had resolved.

const FOREIGN_WORKSPACE = "aaaaaaaa-0000-4000-8000-000000000001";
const FOREIGN_PROJECT = "aaaaaaaa-0000-4000-8000-0000000000c1";
const REFUSAL = /^Scoped hook hook-pretool cannot run: workspace workspace is not the workspace the store resolved for it\. Bind this repo by workspace id: re-run `hub connect`\.$/;

describe("hook scope for a workspace the store did not hydrate", () => {
  let root: string;
  let homeDir: string;
  let projectRoot: string;
  let savedArgv: string[];
  let savedEnv: NodeJS.ProcessEnv;

  beforeEach(() => {
    root = mkdtempSync(join(tmpdir(), "serai-hook-unknown-workspace-"));
    homeDir = join(root, "home");
    projectRoot = join(root, "repo");
    mkdirSync(homeDir, { recursive: true });
    mkdirSync(join(projectRoot, ".git"), { recursive: true });
    mkdirSync(join(projectRoot, ".serai"), { recursive: true });
    savedArgv = process.argv;
    savedEnv = { ...process.env };
    process.argv = ["node", "hub", "hook-pretool", "--surface", "codex"];
    for (const name of ["SERAI_HUB_TOKEN", "SERAI_HUB_TOKEN_SECRET", "SUPABASE_JWT_SECRET", "NEXT_PUBLIC_SUPABASE_URL", "SERAI_REQUIRE_HUB_TOKEN", "SERAI_AGENT_TOKEN"]) {
      delete process.env[name];
    }
    process.env.SERAI_AUTH_MODE = "local";
  });

  afterEach(() => {
    process.argv = savedArgv;
    process.env = savedEnv;
    rmSync(root, { recursive: true, force: true });
  });

  function bind(workspace: string, project: string): void {
    writeFileSync(join(projectRoot, ".serai", "config.json"), `${JSON.stringify({ workspace, project, schemaVersion: 1 })}\n`, "utf8");
  }

  /** What a hosted store holds after resolving the slug `workspace` to another owner's row. */
  function storeHoldingForeignWorkspace(): HookStore {
    const dataset = createDemoDataset();
    const workspace = { ...dataset.workspaces[0]!, id: FOREIGN_WORKSPACE, slug: "workspace" };
    const project = { ...dataset.projects[0]!, id: FOREIGN_PROJECT, workspaceId: FOREIGN_WORKSPACE };
    const store = new InMemoryHubStore({
      ...dataset,
      workspaces: [workspace],
      projects: [project],
      actors: dataset.actors.map((actor) => ({ ...actor, workspaceId: FOREIGN_WORKSPACE, projectId: actor.projectId ? FOREIGN_PROJECT : undefined }))
    }) as HookStore;
    store.scopeExists = async () => true;
    return store;
  }

  function flags(workspace: string, project: string): Record<string, unknown> {
    return { surface: "codex", workspace, project, projectRoot, homeDir };
  }

  it("refuses the scope instead of returning an unbound one the handlers would run under", async () => {
    bind("workspace", FOREIGN_PROJECT);
    const store = storeHoldingForeignWorkspace();

    await expect(resolveAuthenticatedScope(store, "hook-pretool", flags("workspace", FOREIGN_PROJECT))).rejects.toThrow(REFUSAL);
  });

  it("names only the caller's own reference", async () => {
    bind("workspace", FOREIGN_PROJECT);
    const failure = await resolveAuthenticatedScope(storeHoldingForeignWorkspace(), "hook-pretool", flags("workspace", FOREIGN_PROJECT))
      .then(() => undefined, (error: unknown) => error);

    expect(failure).toBeInstanceOf(Error);
    expect((failure as Error).message).not.toContain(FOREIGN_WORKSPACE);
  });

  it("renders the fail-closed PreToolUse decision and records nothing in the resolved workspace", async () => {
    bind("workspace", FOREIGN_PROJECT);
    const store = storeHoldingForeignWorkspace();
    const before = store.snapshot();
    const counts = { receipts: before.receipts.length, hookEvents: before.hookEvents.length, sessions: before.sessions.length };

    const result = await resolveHarnessHook(store, {
      command: "hook-pretool",
      flags: flags("workspace", FOREIGN_PROJECT),
      readStdin: async () => JSON.stringify({
        session_id: "session_unknown_workspace_probe",
        hook_event_name: "PreToolUse",
        cwd: projectRoot,
        tool_name: "Bash",
        tool_input: { command: "ls" }
      })
    });

    const rendered = `${result.out.stdout}\n${result.out.stderr ?? ""}`;
    expect(rendered).toContain("Serai harness internal error");
    expect(rendered).toContain("workspace workspace is not the workspace the store resolved for it");
    expect(rendered).not.toContain(FOREIGN_WORKSPACE);
    expect(rendered).not.toMatch(/"permissionDecision"\s*:\s*"allow"/);
    // No mirror scope: the caller must not persist the hydrated snapshot under this binding.
    expect(result.mirrorScope).toBeUndefined();
    const after = store.snapshot();
    expect({ receipts: after.receipts.length, hookEvents: after.hookEvents.length, sessions: after.sessions.length }).toEqual(counts);
  });

  it("still resolves a hook whose workspace is in the hydrated snapshot", async () => {
    bind(FOREIGN_WORKSPACE, FOREIGN_PROJECT);
    const scope = await resolveAuthenticatedScope(storeHoldingForeignWorkspace(), "hook-pretool", flags(FOREIGN_WORKSPACE, FOREIGN_PROJECT));

    expect(scope.workspaceId).toBe(FOREIGN_WORKSPACE);
    expect(scope.projectId).toBe(FOREIGN_PROJECT);
  });

  it("keeps the degraded path for a store with no workspaces at all", async () => {
    bind("workspace", FOREIGN_PROJECT);
    const empty = createDemoDataset();
    const store = new InMemoryHubStore({ ...empty, workspaces: [], projects: [], actors: [] }) as HookStore;
    store.scopeExists = async () => true;

    const scope = await resolveAuthenticatedScope(store, "hook-pretool", flags("workspace", FOREIGN_PROJECT));

    expect(scope.identityUnbound?.code).toBe("identity_unbound");
  });
});
