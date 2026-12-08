import { existsSync, mkdirSync, mkdtempSync, readdirSync, rmSync } from "node:fs";
import { createRequire } from "node:module";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";

import { parseJson, runHub } from "./cli-subprocess-helpers.js";

// Issue #307: on a local SQLite store `hub disconnect --purge` failed as soon as the enrollment
// had written one receipt. The revoke retires the provisional workspace; the SQLite receipt table
// is WORM and kept its rows; the two then disagreed and the closing `hub_disconnect` receipt (and
// every later open of the file) was refused.

// The CLI ships better-sqlite3 as a runtime dependency without its types; this is the slice used.
interface RawDatabase {
  prepare(sql: string): { all(): unknown[] };
  exec(sql: string): void;
  close(): void;
}
const openRaw = createRequire(import.meta.url)("better-sqlite3") as (
  path: string,
  options?: { readonly?: boolean }
) => RawDatabase;

const roots: string[] = [];
afterEach(() => {
  for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true });
});

interface Fixture {
  home: string;
  repo: string;
  storePath: string;
  env: Record<string, string>;
}

function fixture(): Fixture {
  const root = mkdtempSync(join(tmpdir(), "serai-purge-sqlite-"));
  roots.push(root);
  const home = join(root, "home");
  const repo = join(root, "repo");
  mkdirSync(join(home, ".codex"), { recursive: true });
  mkdirSync(join(repo, ".git"), { recursive: true });
  const storePath = join(home, "store.sqlite");
  return {
    home,
    repo,
    storePath,
    env: { SERAI_RUNTIME_MODE: "", SERAI_STORE_MODE: "sqlite", SERAI_STORE_PATH: storePath }
  };
}

async function hub(fx: Fixture, args: string[], extraEnv: Record<string, string> = {}) {
  return runHub([...args, "--homeDir", fx.home, "--projectRoot", fx.repo, "--json"], { ...fx.env, ...extraEnv }, "", fx.repo);
}

function errorSummary(stdout: string): string {
  let error: unknown;
  try {
    error = (JSON.parse(stdout || "{}") as { error?: unknown }).error;
  } catch {
    error = "unparseable output";
  }
  return JSON.stringify(error ?? null)
    .replace(/sat_[A-Za-z0-9_-]+/g, "<redacted-token>")
    .replace(/SERAI-[A-Za-z0-9-]+/g, "<redacted-code>")
    .slice(0, 400);
}

async function connect(
  fx: Fixture,
  options: { createStore?: boolean; project?: string } = {}
): Promise<{ agentId: string; status: string; projectId: string }> {
  const run = await hub(
    fx,
    ["connect", "--surfaces", "codex", ...(options.project ? ["--project", options.project] : [])],
    options.createStore ? { SERAI_SQLITE_CREATE_IF_MISSING: "1" } : {}
  );
  // Never echo connect output: it carries the one-time claim code. On failure show the error only.
  expect(run.code, `connect exit: ${errorSummary(run.stdout)}`).toBe(0);
  const parsed = parseJson(run.stdout) as { projectId: string; enrollment: { agentId: string; status: string } };
  return { agentId: parsed.enrollment.agentId, status: parsed.enrollment.status, projectId: parsed.projectId };
}

async function sessionStart(fx: Fixture): Promise<void> {
  const run = await hub(fx, ["session-start", "--surface", "codex", "--task", "write one receipt"], { HOME: fx.home });
  expect(run.code, `session-start exit: ${errorSummary(run.stdout)}`).toBe(0);
}

function receiptRows(storePath: string): Array<{ tool_name: string; risk: string; status: string }> {
  const database = openRaw(storePath, { readonly: true });
  try {
    return database.prepare("SELECT tool_name, risk, status FROM tool_call_receipts ORDER BY rowid").all() as Array<{
      tool_name: string;
      risk: string;
      status: string;
    }>;
  } finally {
    database.close();
  }
}

function tokenFiles(home: string): string[] {
  return existsSync(join(home, ".serai"))
    ? readdirSync(join(home, ".serai")).filter((name) => /^agent.*\.json$/.test(name))
    : [];
}

const TEST_TIMEOUT_MS = 120_000;

describe("hub disconnect on a local SQLite store", () => {
  it("--purge succeeds right after connect, before any session wrote a receipt", async () => {
    const fx = fixture();
    await connect(fx, { createStore: true });
    const before = receiptRows(fx.storePath).length;

    const purge = await hub(fx, ["disconnect", "--purge", "--surfaces", "codex"]);

    expect(purge.code, errorSummary(purge.stdout)).toBe(0);
    expect(parseJson(purge.stdout)).toMatchObject({
      purge: true,
      agentConfigRemoved: true,
      repoBindingRemoved: true,
      revokedEnrollment: { status: "revoked" },
      receipt: { toolName: "hub_disconnect", riskLevel: "destructive", status: "executed" }
    });
    expect(tokenFiles(fx.home)).toEqual([]);
    expect(receiptRows(fx.storePath)).toHaveLength(before + 1);
  }, TEST_TIMEOUT_MS);

  it("--purge succeeds once a receipt exists, keeps every receipt, and leaves the store usable", async () => {
    const fx = fixture();
    const first = await connect(fx, { createStore: true });
    await sessionStart(fx);
    const before = receiptRows(fx.storePath);
    expect(before.length, "session-start must have written a receipt for this to be the #307 case").toBeGreaterThan(0);

    const purge = await hub(fx, ["disconnect", "--purge", "--surfaces", "codex"]);

    expect(purge.stdout).not.toContain("does not match canonical count");
    expect(purge.code, errorSummary(purge.stdout)).toBe(0);
    const parsed = parseJson(purge.stdout) as { revokedEnrollments: Array<{ status?: string; error?: string }> };
    expect(parsed).toMatchObject({
      purge: true,
      agentConfigRemoved: true,
      repoBindingRemoved: true,
      revokedEnrollment: { status: "revoked" },
      receipt: { toolName: "hub_disconnect", riskLevel: "destructive", status: "executed" }
    });
    expect(parsed.revokedEnrollments.map((item) => item.error)).toEqual([undefined]);
    expect(tokenFiles(fx.home)).toEqual([]);
    expect(existsSync(join(fx.repo, ".serai", "config.json"))).toBe(false);

    // Nothing was deleted to make this work: the earlier receipts are all still there, in order,
    // followed by the purge's own audit receipt.
    const after = receiptRows(fx.storePath);
    expect(after.slice(0, before.length)).toEqual(before);
    expect(after.slice(before.length)).toEqual([{ tool_name: "hub_disconnect", risk: "destructive", status: "executed" }]);

    // And they still cannot be deleted or rewritten by hand.
    const database = openRaw(fx.storePath);
    try {
      expect(() => database.exec("DELETE FROM tool_call_receipts")).toThrow(/tool_call_receipts are WORM and cannot be deleted/);
      expect(() => database.exec("UPDATE tool_call_receipts SET status = 'failed'")).toThrow(/tool_call_receipts are WORM and cannot be updated/);
    } finally {
      database.close();
    }
    expect(receiptRows(fx.storePath)).toEqual(after);

    // The same store file opens again: a fresh connect enrolls a new identity and can work.
    const second = await connect(fx);
    expect(second.status).toBe("enrolled");
    expect(second.agentId).not.toBe(first.agentId);
    await sessionStart(fx);
    expect(receiptRows(fx.storePath).length).toBeGreaterThan(after.length);
  }, TEST_TIMEOUT_MS);

  it("plain disconnect keeps the identity and the enrollment, with or without receipts", async () => {
    const fx = fixture();
    const first = await connect(fx, { createStore: true });
    await sessionStart(fx);
    const before = receiptRows(fx.storePath);
    const tokensBefore = tokenFiles(fx.home);
    expect(tokensBefore.length).toBeGreaterThan(0);

    const soft = await hub(fx, ["disconnect", "--surfaces", "codex"]);

    expect(soft.code, errorSummary(soft.stdout)).toBe(0);
    const parsed = parseJson(soft.stdout) as Record<string, unknown>;
    expect(parsed).toMatchObject({
      purge: false,
      agentConfigRemoved: false,
      repoBindingRemoved: true,
      revokedEnrollments: [],
      purgedFiles: [],
      receipt: { toolName: "hub_disconnect", riskLevel: "write", status: "executed" }
    });
    expect(parsed.revokedEnrollment).toBeUndefined();
    expect(parsed).not.toHaveProperty("harnessRecordRemoved");
    expect(tokenFiles(fx.home)).toEqual(tokensBefore);
    expect(receiptRows(fx.storePath)).toEqual([...before, { tool_name: "hub_disconnect", risk: "write", status: "executed" }]);

    // The enrollment was not revoked: reconnecting reuses the same agent identity. The project
    // is named because the unbound repo's project still exists in the store.
    const again = await connect(fx, { project: first.projectId });
    expect(again.status).toBe("reissued");
    expect(again.agentId).toBe(first.agentId);
  }, TEST_TIMEOUT_MS);
});
