import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createEmptyDataset, hashSecret, SqliteHubStore } from "@serai/core";
import { afterEach, describe, expect, it } from "vitest";

import { MULTI_COMMAND_TEST_TIMEOUT_MS, parseJson, runHub } from "./cli-subprocess-helpers.js";
import { ENROLLMENT_CACHE_TTL_MS, enrollmentCacheDir, enrollmentCachePath } from "../src/enrollment-cache.js";

// Issue #330: a repository connected to a local SQLite store, then a plain verb run from a shell
// that does not export the store. The process opens an empty in-memory store, so the binding
// lookup fails for every binding. The CLI called that a stale binding and sent the user to
// `hub connect`, which cannot fix an unset store; the hook path already says what is missing
// (`hasNoConfiguredStore` in src/harness-hook-core.ts).

interface Problem {
  code?: string;
  message?: string;
  hint?: string;
  retryable?: boolean;
  mismatch?: Record<string, string>;
}

interface Fixture {
  home: string;
  repo: string;
  /** What a shell without the store exports. Not demo: there the in-memory store is the seeded backend. */
  bare: Record<string, string>;
  /** The shell `hub connect` ran in. */
  exported: Record<string, string>;
}

const roots: string[] = [];
afterEach(() => {
  for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true });
});

async function connectedRepo(repositoryAuthority = false): Promise<Fixture> {
  const root = mkdtempSync(join(tmpdir(), "serai-binding-store-"));
  roots.push(root);
  const home = join(root, "home");
  const repo = join(root, "repo");
  // Connect runs under another HOME so it wires only --homeDir, never a machine-wide hub shim.
  const installerHome = join(root, "installer-home");
  mkdirSync(home, { recursive: true });
  mkdirSync(installerHome, { recursive: true });
  mkdirSync(join(repo, ".git"), { recursive: true });
  const bare = { HOME: home, USERPROFILE: home, SERAI_RUNTIME_MODE: "", SERAI_STORE_MODE: "", SERAI_STORE_PATH: "" };
  const exported = { ...bare, SERAI_STORE_MODE: "sqlite", SERAI_STORE_PATH: join(home, "store.sqlite") };
  const connect = await runHub(
    ["connect", "--homeDir", home, "--projectRoot", repo, "--surfaces", "claude-code", "--no-skill-import", "--json"],
    { ...exported, HOME: installerHome, USERPROFILE: installerHome, SERAI_SQLITE_CREATE_IF_MISSING: "1" },
    "",
    repo
  );
  expect(connect.code, `${connect.stderr}${connect.stdout}`.slice(0, 600)).toBe(0);
  if (!repositoryAuthority) {
    // These #330 cases exercise legacy bindings with no declared store authority.
    // New connect declares SQLite; remove only that declaration to retain the original invariant.
    const bindingPath = join(repo, ".serai", "config.json");
    const binding = JSON.parse(readFileSync(bindingPath, "utf8")) as { localStore?: unknown };
    delete binding.localStore;
    writeFileSync(bindingPath, JSON.stringify(binding), "utf8");
  }
  return { home, repo, bare, exported };
}

// The bootstrap call the serai-agent-bootstrap skill prescribes for a bound repo.
async function sessionStart(fx: Fixture, env: Record<string, string>): Promise<{ code: number | null; error?: Problem }> {
  const run = await runHub(["session-start", "--surface", "claude-code", "--json"], env, "", fx.repo);
  return { code: run.code, error: (parseJson(run.stdout) as { error?: Problem }).error };
}

function agentTokenHash(fx: Fixture): string {
  const config = JSON.parse(readFileSync(join(fx.home, ".serai", "agent.claude-code.json"), "utf8")) as { token: string };
  return hashSecret(config.token);
}

/**
 * Leaves the cache entry an earlier run of a CLAIMED agent would have written. A locally connected
 * agent stays unclaimed, and an unclaimed enrollment is never cached (#695), so the cached-identity
 * path these cases exercise is only reachable for a claimed one. The identity is the one the
 * connected store resolves for this token; only its claim state is the claimed one.
 */
async function seedClaimedEnrollmentCache(fx: Fixture): Promise<void> {
  const tokenHash = agentTokenHash(fx);
  const store = new SqliteHubStore(createEmptyDataset(), fx.exported.SERAI_STORE_PATH!);
  let resolved: Awaited<ReturnType<SqliteHubStore["resolveAgentEnrollment"]>>;
  try {
    resolved = await store.resolveAgentEnrollment(tokenHash);
  } finally {
    store.close();
  }
  expect(resolved).not.toBeNull();
  const cachedAt = new Date();
  mkdirSync(enrollmentCacheDir(fx.home), { recursive: true });
  writeFileSync(enrollmentCachePath(fx.home, tokenHash), JSON.stringify({
    schemaVersion: 1,
    cachedAt: cachedAt.toISOString(),
    expiresAt: new Date(cachedAt.getTime() + ENROLLMENT_CACHE_TTL_MS).toISOString(),
    enrollment: { ...resolved, status: "claimed", claimed: true }
  }), "utf8");
}

function bindingProject(fx: Fixture): string {
  return (JSON.parse(readFileSync(join(fx.repo, ".serai", "config.json"), "utf8")) as { project: string }).project;
}

describe("binding scope lookup on a plain CLI verb", () => {
  it("keeps fleet doctor local during an identity outage while fleet mutations fail closed", async () => {
    const fx = await connectedRepo();
    await seedClaimedEnrollmentCache(fx);
    for (const suffix of ["", "-wal", "-shm"]) rmSync(`${fx.exported.SERAI_STORE_PATH}${suffix}`, { force: true });

    const doctor = await runHub(["fleet", "doctor", "--json"], fx.bare, "", fx.repo);
    expect(doctor.code, `${doctor.stderr}${doctor.stdout}`.slice(0, 600)).toBe(0);
    // The verdict follows this host's live load; what the outage must not change is that the local
    // capacity answer arrives at all, consistent with its own budget.
    const answered = parseJson(doctor.stdout) as { ok: boolean; resourceBudget: { blocked: boolean } };
    expect(answered.resourceBudget).toEqual(expect.objectContaining({ blocked: expect.any(Boolean) }));
    expect(answered.ok).toBe(!answered.resourceBudget.blocked);

    const mutation = await runHub([
      "fleet", "launch", "--json", "--input", JSON.stringify([{ instructions: "must not launch offline" }])
    ], fx.bare, "", fx.repo);
    expect(mutation.code).toBe(1);
    expect(parseJson(mutation.stdout)).toMatchObject({
      error: { code: "no_durable_backend", retryable: false }
    });
  }, MULTI_COMMAND_TEST_TIMEOUT_MS);

  it("keeps local capacity inspection available when declared SQLite authority is missing", async () => {
    const fx = await connectedRepo(true);
    for (const suffix of ["", "-wal", "-shm"]) rmSync(`${fx.exported.SERAI_STORE_PATH}${suffix}`, { force: true });
    const doctor = await runHub(["fleet", "doctor", "--json"], fx.bare, "", fx.repo);
    expect(doctor.code, doctor.stderr || doctor.stdout).toBe(0);
    expect(parseJson(doctor.stdout)).toMatchObject({ resourceBudget: { blocked: expect.any(Boolean) } });
    const mutation = await runHub(["fleet", "launch", "--json", "--input", JSON.stringify([{ instructions: "must not launch offline" }])], fx.bare, "", fx.repo);
    expect(mutation.code).toBe(1);
    expect(parseJson(mutation.stdout)).toMatchObject({ error: { code: "store_authority_failed", retryable: false } });
    expect(existsSync(fx.exported.SERAI_STORE_PATH!)).toBe(false);
    expect(existsSync(join(fx.home, ".serai", "hub.sqlite"))).toBe(false);
  }, MULTI_COMMAND_TEST_TIMEOUT_MS);

  it("finds the connected store from a bare shell, so the binding verifies", async () => {
    const fx = await connectedRepo();
    expect((await sessionStart(fx, fx.exported)).code).toBe(0);

    const bare = await sessionStart(fx, fx.bare);

    expect(bare.code).toBe(0);
    expect(bare.error).toBeUndefined();
  }, MULTI_COMMAND_TEST_TIMEOUT_MS);

  it("names the unset store instead of a stale binding when the shell exports no store", async () => {
    const fx = await connectedRepo();
    const project = bindingProject(fx);
    // A hook or terminal command that had the store resolved a claimed agent's token first and
    // cached the enrollment (enrollment-cache.ts), so the bare run authenticates and reaches the
    // binding lookup. With a cold cache the same run stops earlier, at the workspace check.
    expect((await sessionStart(fx, fx.exported)).code).toBe(0);
    await seedClaimedEnrollmentCache(fx);
    // Since the plain-verb store fill, a bare shell finds the store `hub connect` recorded, so the
    // bare run only stays storeless when that record selects nothing — here its file is gone.
    for (const suffix of ["", "-wal", "-shm"]) rmSync(`${fx.exported.SERAI_STORE_PATH}${suffix}`, { force: true });

    const { code, error } = await sessionStart(fx, fx.bare);

    expect(code).toBe(1);
    // Same code and mismatch as before: callers that branch on them keep working.
    expect(error).toMatchObject({
      code: "stale_binding",
      retryable: false,
      mismatch: { source: "scope-lookup", field: "project", observed: project }
    });
    expect(error?.message).toBe(
      `The repository binding project ${project} cannot be verified: no durable store is configured in this process ` +
      "(runtime backend: in-memory; SERAI_STORE_PATH, SERAI_STORE_MODE and SUPABASE_* are unset here), so the binding is not known to be stale."
    );
    expect(error?.hint).toMatch(/SERAI_STORE_MODE and SERAI_STORE_PATH for a local store/);
    expect(error?.hint).toMatch(/Re-running 'hub connect' does not fix an unset store\.$/);
    expect(`${error?.message} ${error?.hint}`).not.toMatch(/does not resolve to an available hub scope|deleted, renamed|Run 'hub connect'/);
  }, MULTI_COMMAND_TEST_TIMEOUT_MS);

  it("does not carry an unclaimed agent's identity into a storeless run through the enrollment cache", async () => {
    const fx = await connectedRepo();
    const workspace = (JSON.parse(readFileSync(join(fx.repo, ".serai", "config.json"), "utf8")) as { workspace: string }).workspace;
    // The run with the store resolves the locally connected agent, which nobody has claimed. That
    // provisional identity is not persisted, so there is nothing for a later process to ride.
    expect((await sessionStart(fx, fx.exported)).code).toBe(0);
    expect(existsSync(enrollmentCachePath(fx.home, agentTokenHash(fx)))).toBe(false);
    for (const suffix of ["", "-wal", "-shm"]) rmSync(`${fx.exported.SERAI_STORE_PATH}${suffix}`, { force: true });

    const { code, error } = await sessionStart(fx, fx.bare);

    // The storeless process cannot resolve the token, so it stops at the workspace check exactly
    // like a cold-cache run, with the unset-store remedy rather than an authenticated lookup.
    expect(code).toBe(1);
    expect(error).toMatchObject({ code: "unknown_workspace", retryable: false });
    expect(error?.message).toContain(`The repository binding workspace ${workspace} cannot be verified: no durable store is configured in this process`);
    expect(error?.hint).toMatch(/Re-running 'hub connect' does not fix an unset store\.$/);
  }, MULTI_COMMAND_TEST_TIMEOUT_MS);

  it("still calls a binding stale, with the hub connect remedy, when the store is configured", async () => {
    const fx = await connectedRepo();
    // The exported store is the one connect used, so the bootstrap works there.
    expect((await sessionStart(fx, fx.exported)).code).toBe(0);

    const config = JSON.parse(readFileSync(join(fx.repo, ".serai", "config.json"), "utf8")) as Record<string, unknown>;
    writeFileSync(join(fx.repo, ".serai", "config.json"), `${JSON.stringify({ ...config, project: "proj_gone" })}\n`);

    const { code, error } = await sessionStart(fx, fx.exported);

    expect(code).toBe(1);
    expect(error).toEqual({
      code: "stale_binding",
      message: "The repository binding project proj_gone does not resolve to an available hub scope.",
      hint: "The project was deleted, renamed, or lives in another workspace. Run 'hub connect' to refresh the repository binding.",
      retryable: false,
      mismatch: { source: "scope-lookup", field: "project", observed: "proj_gone" }
    });
  }, MULTI_COMMAND_TEST_TIMEOUT_MS);

  // Issue #423, the leg before the binding lookup: with a cold enrollment cache the bare run
  // stops at the workspace check. It said only "Unknown workspace: <id>", with no hint.
  it("says no store is configured when the workspace check fails in a storeless process", async () => {
    const fx = await connectedRepo();
    const workspace = (JSON.parse(readFileSync(join(fx.repo, ".serai", "config.json"), "utf8")) as { workspace: string }).workspace;
    // No run with the store exported first: the enrollment cache stays cold. The recorded store
    // file is gone, so the plain-verb fill selects nothing and the process is storeless.
    for (const suffix of ["", "-wal", "-shm"]) rmSync(`${fx.exported.SERAI_STORE_PATH}${suffix}`, { force: true });

    const run = await runHub(["session-start", "--surface", "claude-code", "--json"], fx.bare, "", fx.repo);
    const error = (parseJson(run.stdout) as { error?: Problem & { workspaceId?: string; availableWorkspaces?: string[] } }).error;

    // Still a refusal, with the code and fields callers already branch on. The workspace here is
    // the repository's own binding, so the message is the unset-store binding narrative (#330);
    // UNSET_STORE_UNKNOWN_WORKSPACE_HINT covers a workspace that is not the bound one.
    expect(run.code).toBe(1);
    expect(error).toMatchObject({
      code: "unknown_workspace",
      retryable: false,
      workspaceId: workspace,
      availableWorkspaces: []
    });
    expect(error?.message).toContain(`The repository binding workspace ${workspace} cannot be verified: no durable store is configured in this process`);
    expect(error?.hint).toMatch(/SERAI_STORE_MODE and SERAI_STORE_PATH for a local store/);
    expect(error?.hint).toMatch(/Re-running 'hub connect' does not fix an unset store\.$/);
    expect(error?.hint).not.toMatch(/Run 'hub connect'|deleted|renamed/);

    // The human rendering carries the same hint, and the same exit code.
    const human = await runHub(["session-start", "--surface", "claude-code"], fx.bare, "", fx.repo);
    expect(human.code).toBe(1);
    expect(`${human.stdout}${human.stderr}`).toContain("no durable store is configured in this process");
    expect(`${human.stdout}${human.stderr}`).toContain("Re-running 'hub connect' does not fix an unset store.");
  }, MULTI_COMMAND_TEST_TIMEOUT_MS);

  // I330-2: a surface-less command (no --surface, no harness marker) borrows no surface's record,
  // so it runs storeless even though `hub connect` recorded a store. The refusal says that no
  // store was selected and names --surface; the same command with --surface succeeds.
  it("names --surface when a surface-less command selected no recorded store", async () => {
    const fx = await connectedRepo();
    const workspace = (JSON.parse(readFileSync(join(fx.repo, ".serai", "config.json"), "utf8")) as { workspace: string }).workspace;

    const run = await runHub(["session-start", "--json"], fx.bare, "", fx.repo);
    const error = (parseJson(run.stdout) as { error?: Problem & { workspaceId?: string } }).error;

    expect(run.code).toBe(1);
    expect(error).toMatchObject({ code: "unknown_workspace", retryable: false, workspaceId: workspace });
    expect(error?.message).toBe("The repository binding cannot be verified because no durable store was selected for this surface-less command.");
    expect(error?.hint).toMatch(/^Pass --surface <surface> to select that surface's recorded local store/);
    expect(`${error?.message} ${error?.hint}`).not.toMatch(/claude-code|Run 'hub connect'/);

    expect((await sessionStart(fx, fx.bare)).code).toBe(0);
  }, MULTI_COMMAND_TEST_TIMEOUT_MS);

  it("does not claim an unset store when a configured store simply holds no such workspace", async () => {
    const fx = await connectedRepo();
    // A store IS configured here: an exported path to a new, empty SQLite store. It also holds no
    // workspaces, so an empty workspace list alone must not be read as "no store was selected".
    const emptyStore = { ...fx.bare, SERAI_STORE_MODE: "sqlite", SERAI_STORE_PATH: join(fx.home, "other-empty.sqlite"), SERAI_SQLITE_CREATE_IF_MISSING: "1" };

    const run = await runHub(["session-start", "--surface", "claude-code", "--json"], emptyStore, "", fx.repo);
    const error = (parseJson(run.stdout) as { error?: Problem & { availableWorkspaces?: string[] } }).error;

    expect(run.code).toBe(1);
    expect(error?.code).toBe("unknown_workspace");
    expect(error?.availableWorkspaces).toEqual([]);
    expect(`${error?.message} ${error?.hint ?? ""}`).not.toMatch(/No durable store is configured|no durable backend was selected|unset store/);
  }, MULTI_COMMAND_TEST_TIMEOUT_MS);
});

// The same #330 setup with a cold enrollment cache: no hook or exported command has resolved the
// token yet, so against the empty in-memory store it resolves to nothing, the run is not
// authenticated, and it stops at the workspace check before the binding lookup above.
describe("workspace check on a plain CLI verb with a cold enrollment cache", () => {
  function bindingWorkspace(fx: Fixture): string {
    return (JSON.parse(readFileSync(join(fx.repo, ".serai", "config.json"), "utf8")) as { workspace: string }).workspace;
  }

  it("names the unset store instead of an unknown workspace when the shell exports no store", async () => {
    const fx = await connectedRepo();
    const workspace = bindingWorkspace(fx);
    // Since the plain-verb store fill, a bare shell finds the store `hub connect` recorded, so the
    // bare run only stays storeless when that record selects nothing — here its file is gone.
    for (const suffix of ["", "-wal", "-shm"]) rmSync(`${fx.exported.SERAI_STORE_PATH}${suffix}`, { force: true });

    const { code, error } = await sessionStart(fx, fx.bare);

    expect(code).toBe(1);
    // Same code and fields as before: callers that branch on them keep working.
    expect(error).toMatchObject({ code: "unknown_workspace", retryable: false, workspaceId: workspace, availableWorkspaces: [] });
    expect(error?.message).toBe(
      `The repository binding workspace ${workspace} cannot be verified: no durable store is configured in this process ` +
      "(runtime backend: in-memory; SERAI_STORE_PATH, SERAI_STORE_MODE and SUPABASE_* are unset here), so the binding is not known to be stale."
    );
    expect(error?.hint).toMatch(/SERAI_STORE_MODE and SERAI_STORE_PATH for a local store/);
    expect(error?.hint).toMatch(/Re-running 'hub connect' does not fix an unset store\.$/);
    expect(`${error?.message} ${error?.hint}`).not.toMatch(/Unknown workspace|Run 'hub connect'/);
  }, MULTI_COMMAND_TEST_TIMEOUT_MS);

  // With the recorded store present, the same cold-cache bare run is not refused at all: the unset
  // store diagnosis must not replace a bootstrap that works.
  it("does not refuse a cold-cache bare run that finds the recorded store", async () => {
    const fx = await connectedRepo();

    const { code, error } = await sessionStart(fx, fx.bare);

    expect(code).toBe(0);
    expect(error).toBeUndefined();
  }, MULTI_COMMAND_TEST_TIMEOUT_MS);

  it("still reports an unknown workspace when a store is configured but does not hold it", async () => {
    const fx = await connectedRepo();
    const workspace = bindingWorkspace(fx);
    // A configured store that is not the one connect used: the workspace really is unknown there.
    const other = { ...fx.exported, SERAI_STORE_PATH: join(fx.home, "other.sqlite"), SERAI_SQLITE_CREATE_IF_MISSING: "1" };

    const { code, error } = await sessionStart(fx, other);

    expect(code).toBe(1);
    expect(error).toEqual({
      code: "unknown_workspace",
      message: `Unknown workspace: ${workspace}`,
      retryable: false,
      workspaceId: workspace,
      availableWorkspaces: []
    });
  }, MULTI_COMMAND_TEST_TIMEOUT_MS);
});
