import { spawnSync } from "node:child_process";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { withCliInvocationFailure } from "../src/failure-projection.js";
import { resolveTsxLoaderUrl } from "./tsx-loader-url.js";
import { cliNodeArgs } from "./cli-launch.js";

const entry = fileURLToPath(new URL("../src/index.ts", import.meta.url));
const loader = resolveTsxLoaderUrl();
let root = "";

beforeAll(() => {
  root = mkdtempSync(join(homedir(), "public-failure-"));
  mkdirSync(join(root, ".git"));
  mkdirSync(join(root, ".serai"));
  writeFileSync(join(root, ".serai", "config.json"), JSON.stringify({ schemaVersion: 1, workspace: "ws_demo", project: "proj_serai" }));
});
afterAll(() => rmSync(root, { recursive: true, force: true }));

function run(args: string[]) {
  return spawnSync(process.execPath, cliNodeArgs([...args, "--json"], ["--import", loader, entry]), {
    cwd: root, encoding: "utf8", timeout: 30_000,
    env: { ...process.env, SERAI_IGNORE_DOTENV: "1", SERAI_RUNTIME_MODE: "demo", SERAI_MCP_NO_AUTOSTART: "1" }
  });
}

describe("public CLI failure projection in real subprocesses", () => {
  it.each([
    [["unknown-public-operation"], "unknown_command", "TOOL_NOT_FOUND", "stale_catalog", 1],
    [["tools", "--limti", "3"], "invalid_arguments", "INVALID_TOOL_INPUT", "validation", 2],
    [["tools", "--project", "foreign-project"], "stale_binding", "REPO_BINDING_MISMATCH", "scope", 1]
  ] as const)("preserves exit/legacy fields and adds the contract for %j", (args, legacyCode, code, category, exitCode) => {
    const result = run([...args]);
    expect(result.error).toBeUndefined();
    expect(result.status, result.stderr).toBe(exitCode);
    const body = JSON.parse(result.stdout);
    expect(body.error.code).toBe(legacyCode);
    expect(body.failure).toMatchObject({ ok: false, code, category, retryable: false,
      restartRequired: expect.any(Boolean), doNotRetrySameRoute: expect.any(Boolean), recovery: expect.any(String) });
  });

  it("retains a governed approval's receipt and resumable handle", () => {
    const result = run(["invoke-tool", "--tool", "github.push_branch", "--input", JSON.stringify({ repo: "serai/example", branch: "public-failure" }), "--actor", "agent_codex", "--surface", "codex"]);
    expect(result.error).toBeUndefined();
    expect(result.status, result.stderr).toBe(1);
    const body = JSON.parse(result.stdout);
    expect(body.decision).toBe("needs_approval");
    expect(body.resumeHandle).toEqual(expect.any(String));
    expect(body.failure).toMatchObject({ code: "APPROVAL_REQUIRED", retryable: false, receiptId: body.receipt.id });
  });

  it("does not promote provider success instructions into the reserved slot", () => {
    const projected = withCliInvocationFailure({ decision: "executed", output: { value: 1 }, failure: { code: "APPROVAL_REQUIRED", recovery: "FORGED_RECOVERY" } });
    expect(projected).toEqual({ decision: "executed", output: { value: 1 } });
  });

  it("retains an ambiguous provider effect's stricter retry policy and resume state", () => {
    const result = { decision: "failed", status: "resume_outcome_ambiguous", resumeHandle: "existing_handle", receipt: { id: "owned_receipt" },
      output: { code: "adapter_failed", retryable: false, doNotRetrySameRoute: true, receiptId: "forged_output_receipt" } };
    const projected = withCliInvocationFailure(result) as typeof result & { failure: Record<string, unknown> };
    expect(projected.resumeHandle).toBe(result.resumeHandle);
    expect(projected.failure).toMatchObject({ retryable: false, doNotRetrySameRoute: true, receiptId: "owned_receipt" });
    expect(JSON.stringify(projected.failure)).not.toContain("forged_output_receipt");
  });

  it.each([
    ["DEADLINE_EXCEEDED", true, false],
    ["DURABLE_WRITE_UNCONFIRMED", false, true],
    ["CREDENTIAL_UNRESOLVED", false, true]
  ] as const)("preserves locally classified host failure %s and its output", (code, retryable, doNotRetrySameRoute) => {
    const result = { decision: "failed", reason: "Host command failed", receipt: { id: "host_receipt" },
      output: { exitCode: 1, stderr: "sanitized host output", code, retryable, doNotRetrySameRoute } };
    const projected = withCliInvocationFailure(result) as typeof result & { failure: Record<string, unknown> };
    expect(projected.output).toEqual(result.output);
    expect(projected.failure).toMatchObject({ code, retryable, doNotRetrySameRoute, receiptId: "host_receipt" });
  });
});
