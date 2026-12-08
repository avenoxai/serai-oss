import { spawnSync } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";

import { parseJson, runHub } from "./cli-subprocess-helpers.js";

// Two defects of `hub disconnect` on a local store, driven through the spawned CLI:
//  1. disconnect then connect in a repository without an `origin` remote died on
//     "Cannot create project proj_<dir>: id already exists" (nothing named the old project).
//  2. `--purge` deleted the identity files even when the revoke had failed, leaving a live
//     enrollment that nothing on the machine could revoke any more.

const roots: string[] = [];
afterEach(() => {
  for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true });
});

type Backend = "jsonl" | "sqlite";

interface Fixture {
  root: string;
  home: string;
  repo: string;
  env: Record<string, string>;
}

function fixture(backend: Backend): Fixture {
  const root = mkdtempSync(join(tmpdir(), `serai-reconnect-${backend}-`));
  roots.push(root);
  const home = join(root, "home");
  const repo = join(root, "repo");
  mkdirSync(join(home, ".codex"), { recursive: true });
  // No `origin` remote on purpose: that is the repository the store cannot name.
  mkdirSync(join(repo, ".git"), { recursive: true });
  const env: Record<string, string> = backend === "sqlite"
    ? {
        SERAI_RUNTIME_MODE: "",
        SERAI_STORE_MODE: "sqlite",
        SERAI_STORE_PATH: join(home, "store.sqlite"),
        SERAI_SQLITE_CREATE_IF_MISSING: "1"
      }
    : { SERAI_RUNTIME_MODE: "", SERAI_STORE_MODE: "", SERAI_STORE_PATH: join(home, "hub-store.jsonl") };
  return { root, home, repo, env };
}

async function hub(fx: Fixture, args: string[], repo: string = fx.repo) {
  return runHub([...args, "--homeDir", fx.home, "--projectRoot", repo, "--json"], fx.env, "", repo);
}

/** Never echo raw CLI output in an assertion message: connect prints the one-time claim code. */
function errorSummary(stdout: string): string {
  let parsed: { error?: unknown; problem?: unknown } = {};
  try {
    parsed = JSON.parse(stdout || "{}") as typeof parsed;
  } catch {
    return "unparseable output";
  }
  return JSON.stringify(parsed.error ?? parsed.problem ?? null)
    .replace(/sat_[A-Za-z0-9_-]+/g, "<redacted-token>")
    .replace(/SERAI-[A-Za-z0-9-]+/g, "<redacted-code>")
    .slice(0, 500);
}

function errorMessage(stdout: string): string {
  const parsed = parseJson(stdout) as { error?: { message?: string } };
  return parsed.error?.message ?? "";
}

async function connect(fx: Fixture): Promise<{ projectId: string; agentConfigPath: string }> {
  const run = await hub(fx, ["connect", "--surfaces", "codex"]);
  expect(run.code, `connect exit: ${errorSummary(run.stdout)}`).toBe(0);
  const parsed = parseJson(run.stdout) as { projectId: string; enrollment: { agentConfigPath: string } };
  return { projectId: parsed.projectId, agentConfigPath: parsed.enrollment.agentConfigPath };
}

function readBinding(repo: string): { workspace?: string; project?: string } | undefined {
  const path = join(repo, ".serai", "config.json");
  return existsSync(path) ? (JSON.parse(readFileSync(path, "utf8")) as { workspace?: string; project?: string }) : undefined;
}

function recordPath(home: string): string {
  return join(home, ".serai", "disconnected.json");
}

function readRecord(home: string): Record<string, { workspace: string; project: string; disconnectedAt: string }> {
  return JSON.parse(readFileSync(recordPath(home), "utf8")) as Record<
    string,
    { workspace: string; project: string; disconnectedAt: string }
  >;
}

function tokenFiles(home: string): string[] {
  return existsSync(join(home, ".serai"))
    ? readdirSync(join(home, ".serai")).filter((name) => /^agent.*\.json$/.test(name)).sort()
    : [];
}

const TEST_TIMEOUT_MS = 120_000;
const ID_EXISTS = /Cannot create project proj_repo: id already exists\. Pass --project proj_repo to bind to it\./;

describe.each<Backend>(["jsonl", "sqlite"])("hub disconnect then hub connect on a local %s store", (backend) => {
  it("reconnects the same repository to the project it was disconnected from, without --project", async () => {
    const fx = fixture(backend);
    const first = await connect(fx);
    const bound = readBinding(fx.repo);
    expect(bound?.project).toBe(first.projectId);
    expect(bound?.workspace).toBeTruthy();

    const disconnect = await hub(fx, ["disconnect", "--surfaces", "codex"]);
    expect(disconnect.code, errorSummary(disconnect.stdout)).toBe(0);
    expect(parseJson(disconnect.stdout)).toMatchObject({ purge: false, repoBindingRemoved: true });
    expect(readBinding(fx.repo)).toBeUndefined();

    const again = await hub(fx, ["connect", "--surfaces", "codex"]);

    expect(again.code, `reconnect exit: ${errorSummary(again.stdout)}`).toBe(0);
    expect((parseJson(again.stdout) as { projectId: string }).projectId).toBe(first.projectId);
    expect(readBinding(fx.repo)).toEqual(bound);
    // The record is spent once the binding file is the authority again.
    expect(existsSync(recordPath(fx.home))).toBe(false);

    // And the rebound repository is usable: a governed command resolves the same project.
    const session = await runHub(
      ["session-start", "--surface", "codex", "--task", "after reconnect", "--homeDir", fx.home, "--projectRoot", fx.repo, "--json"],
      { ...fx.env, HOME: fx.home },
      "",
      fx.repo
    );
    expect(session.code, `session-start exit: ${errorSummary(session.stdout)}`).toBe(0);
  }, TEST_TIMEOUT_MS);

  it("does not adopt a project the record does not prove: other workspace, missing project, other repository", async () => {
    const fx = fixture(backend);
    const first = await connect(fx);
    const bound = readBinding(fx.repo);
    const disconnect = await hub(fx, ["disconnect", "--surfaces", "codex"]);
    expect(disconnect.code, errorSummary(disconnect.stdout)).toBe(0);

    const record = readRecord(fx.home);
    const keys = Object.keys(record);
    expect(keys).toHaveLength(1);
    const key = keys[0]!;
    expect(record[key]).toMatchObject({ workspace: bound?.workspace, project: first.projectId });

    // A record that names another workspace is not this caller's project to take.
    writeFileSync(recordPath(fx.home), JSON.stringify({ [key]: { ...record[key], workspace: "ws_someone_else" } }));
    const otherWorkspace = await hub(fx, ["connect", "--surfaces", "codex"]);
    expect(otherWorkspace.code).not.toBe(0);
    expect(errorMessage(otherWorkspace.stdout)).toMatch(ID_EXISTS);
    expect(readBinding(fx.repo)).toBeUndefined();

    // A record that names a project this workspace does not hold selects nothing.
    writeFileSync(recordPath(fx.home), JSON.stringify({ [key]: { ...record[key], project: "proj_not_in_this_workspace" } }));
    const missingProject = await hub(fx, ["connect", "--surfaces", "codex"]);
    expect(missingProject.code).not.toBe(0);
    expect(errorMessage(missingProject.stdout)).toMatch(ID_EXISTS);
    expect(readBinding(fx.repo)).toBeUndefined();

    // Another repository with the same directory name has no record of its own: the directory
    // name alone never hands it the first repository's project.
    writeFileSync(recordPath(fx.home), JSON.stringify(record));
    const twin = join(fx.root, "elsewhere", "repo");
    mkdirSync(join(twin, ".git"), { recursive: true });
    const sameName = await hub(fx, ["connect", "--surfaces", "codex"], twin);
    expect(sameName.code).not.toBe(0);
    expect(errorMessage(sameName.stdout)).toMatch(ID_EXISTS);
    expect(readBinding(twin)).toBeUndefined();
    expect(readRecord(fx.home)).toEqual(record);
  }, TEST_TIMEOUT_MS);

  it("does not hand the project to a different repository that later appears at the same path", async () => {
    const fx = fixture(backend);
    const first = await connect(fx);
    const disconnect = await hub(fx, ["disconnect", "--surfaces", "codex"]);
    expect(disconnect.code, errorSummary(disconnect.stdout)).toBe(0);
    const recorded = Object.values(readRecord(fx.home))[0] as unknown as { origin?: string; git?: Record<string, string> };
    expect(recorded.origin).toBe("none");
    expect(Object.keys(recorded.git ?? {}).sort()).toEqual(["birthtimeNs", "dev", "ino"]);

    // The repository is deleted and another one is created at the same path, still without an
    // origin: it is refused exactly as before the record existed, never bound to the old project.
    rmSync(fx.repo, { recursive: true, force: true });
    mkdirSync(join(fx.repo, ".git"), { recursive: true });
    const recreated = await hub(fx, ["connect", "--surfaces", "codex"]);
    expect(recreated.code).not.toBe(0);
    expect(errorMessage(recreated.stdout)).toMatch(ID_EXISTS);
    expect(readBinding(fx.repo)).toBeUndefined();

    // A clone with an origin at that path keeps the base behaviour: a project of its own.
    rmSync(fx.repo, { recursive: true, force: true });
    mkdirSync(fx.repo, { recursive: true });
    expect(spawnSync("git", ["init", "-q"], { cwd: fx.repo }).status).toBe(0);
    expect(spawnSync("git", ["remote", "add", "origin", "git@example.invalid:someone/another-repo.git"], { cwd: fx.repo }).status).toBe(0);
    const cloned = await hub(fx, ["connect", "--surfaces", "codex"]);
    expect(cloned.code, `clone connect exit: ${errorSummary(cloned.stdout)}`).toBe(0);
    const clonedProject = (parseJson(cloned.stdout) as { projectId: string }).projectId;
    expect(clonedProject).not.toBe(first.projectId);
    expect(readBinding(fx.repo)?.project).toBe(clonedProject);
  }, TEST_TIMEOUT_MS);

  it("--purge keeps the identity files and exits non-zero when the revoke fails, then finishes on a retry", async () => {
    const fx = fixture(backend);
    const first = await connect(fx);
    const identityFiles = tokenFiles(fx.home);
    expect(identityFiles.length).toBeGreaterThan(0);
    const original = readFileSync(first.agentConfigPath, "utf8");
    const identity = JSON.parse(original) as { enrollmentId: string };

    // The cached identity names an enrollment this store does not hold, so the revoke is refused.
    writeFileSync(first.agentConfigPath, JSON.stringify({ ...identity, enrollmentId: "enr_not_in_this_store" }), { mode: 0o600 });

    const failed = await hub(fx, ["disconnect", "--purge", "--surfaces", "codex"]);

    expect(failed.code).toBe(1);
    expect(tokenFiles(fx.home)).toEqual(identityFiles);
    expect(existsSync(first.agentConfigPath)).toBe(true);
    const failedPayload = parseJson(failed.stdout) as {
      agentConfigRemoved: boolean;
      keptIdentityFiles: string[];
      revokedEnrollments: { status?: string; error?: string }[];
      problem: { code: string; message: string; hint: string };
    };
    expect(failedPayload.agentConfigRemoved).toBe(false);
    expect(failedPayload.keptIdentityFiles).toEqual([first.agentConfigPath]);
    expect(failedPayload.revokedEnrollments.some((item) => item.status === "revoked")).toBe(false);
    expect(failedPayload.revokedEnrollments[0]?.error).toMatch(/not found/i);
    expect(failedPayload.problem.code).toBe("enrollment_revoke_failed");
    expect(failedPayload.problem.message).toContain(first.agentConfigPath);
    expect(failedPayload.problem.hint).toMatch(/re-run `hub disconnect --purge`/);
    // What completed, what was kept, which store to point at, and the manual way out.
    expect(failedPayload.problem.message).toMatch(/The rest of the purge completed .*only the identity was kept\./);
    expect(failedPayload.problem.hint).toContain(`SERAI_STORE_PATH=${fx.env.SERAI_STORE_PATH}`);
    expect(failedPayload.problem.hint).toContain(`delete ${first.agentConfigPath} by hand`);
    // The token itself never appears in the failure output.
    const token = (JSON.parse(original) as { token: string }).token;
    expect(failed.stdout + failed.stderr).not.toContain(token);

    // The kept file is what makes the retry possible.
    writeFileSync(first.agentConfigPath, original, { mode: 0o600 });
    const retry = await hub(fx, ["disconnect", "--purge", "--surfaces", "codex"]);

    expect(retry.code, errorSummary(retry.stdout)).toBe(0);
    const retryPayload = parseJson(retry.stdout) as Record<string, unknown>;
    expect(retryPayload).toMatchObject({
      purge: true,
      agentConfigRemoved: true,
      keptIdentityFiles: [],
      revokedEnrollment: { enrollmentId: identity.enrollmentId, status: "revoked" }
    });
    expect(retryPayload.problem).toBeUndefined();
    expect(tokenFiles(fx.home)).toEqual([]);
  }, TEST_TIMEOUT_MS);
});
