import { Command, Parser } from "@oclif/core";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { serializeJsonPayload } from "../src/output-scrub.js";
import {
  FLEET_REMOTE_TIMEOUT_BUDGETS,
  type RemoteTransport,
  type RemoteTransportResult
} from "../src/handlers/fleet-remote.js";
import { createFleetRemoteRegistryGuard } from "./helpers/fleet-remote-registry-guard.js";

let Hub: typeof import("../src/index.js").Hub;
let root: string;
let exitCode: typeof process.exitCode;
const registryGuard = createFleetRemoteRegistryGuard({ fixtureRoots: () => [root] });

beforeAll(async () => {
  // Import the actual flag catalog without running a hub session or touching a live store.
  const autoRun = vi.spyOn(Command, "run").mockResolvedValue(undefined);
  try { ({ Hub } = await import("../src/index.js")); }
  finally { autoRun.mockRestore(); }
});
beforeEach(() => {
  root = mkdtempSync(join(tmpdir(), "serai-fleet-json-"));
  mkdirSync(join(root, ".serai"));
  writeFileSync(join(root, ".serai", "hosts.json"), JSON.stringify({
    schemaVersion: 1,
    hosts: [{ name: "fixture", ssh: "fixture.example.test", repoPath: "/fixture/repo", envFile: "/fixture/environment", profile: "server" }]
  }));
  exitCode = process.exitCode;
  process.exitCode = undefined;
});
afterEach(() => {
  vi.restoreAllMocks();
  process.exitCode = exitCode;
  rmSync(root, { recursive: true, force: true });
  expect(registryGuard.takeTrips()).toEqual([]);
});

async function invoke(localJson: boolean, remoteJson: boolean, result: RemoteTransportResult) {
  const argv = ["fleet", "remote", "--host", "fixture", "--projectRoot", root,
    ...(localJson ? ["--json"] : []), "--", "status", "--manifest", "/fixture/manifest.json",
    ...(remoteJson ? ["--json"] : [])];
  const { flags } = await Parser.parse(argv, { flags: Hub.flags, args: Hub.args, strict: false });
  let stdout = "";
  let stderr = "";
  vi.spyOn(process.stdout, "write").mockImplementation((chunk) => { stdout += String(chunk); return true; });
  vi.spyOn(process.stderr, "write").mockImplementation((chunk) => { stderr += String(chunk); return true; });
  const run = vi.fn<RemoteTransport["run"]>(async (_target, _command, opts) => {
    // Model the SSH runner's existing streaming contract, with no process or network access.
    if (opts?.stream) {
      process.stdout.write(result.stdout);
      process.stderr.write(result.stderr);
    }
    return result;
  });
  const payload = await registryGuard.handleFleetRemoteCommand({
    command: "fleet:remote", flags, argv, workspaceId: "fixture-workspace",
    requireHostCommandGovernance: false, transport: { run }
  });
  // Same scrubbed JSON serializer used by index.ts after dispatch.
  if (flags.json) process.stdout.write(`${serializeJsonPayload(payload)}\n`);
  return { flags, payload, stdout, stderr, run };
}

describe("fleet remote local JSON output", () => {
  it.each([false, true])("emits one JSON envelope, preserving remote output (remote JSON=%s)", async (remoteJson) => {
    const result = { code: 0, stdout: '{"lanes":[]}\n', stderr: "fixture diagnostic\n" };
    const output = await invoke(true, remoteJson, result);
    expect(JSON.parse(output.stdout)).toMatchObject({ host: "fixture", verb: "status", ...result });
    expect(output.stderr).toBe("");
    expect(output.run).toHaveBeenCalledExactlyOnceWith("fixture.example.test", expect.any(String), expect.objectContaining({
      stream: false, timeoutMs: FLEET_REMOTE_TIMEOUT_BUDGETS.remoteVerb
    }));
    const command = output.run.mock.calls[0]![1];
    expect(command).toContain("'/fixture/manifest.json'");
    expect(command.includes("'--json'")).toBe(remoteJson);
  });

  it.each([false, true])("keeps human streaming and payload shape (remote JSON=%s)", async (remoteJson) => {
    const result = { code: 0, stdout: "remote output\n", stderr: "remote diagnostic\n" };
    const output = await invoke(false, remoteJson, result);
    expect(output.flags.json).not.toBe(true);
    expect(output.stdout).toBe(result.stdout);
    expect(output.stderr).toBe(result.stderr);
    expect(output.payload).not.toHaveProperty("stdout");
    expect(output.payload).not.toHaveProperty("stderr");
    expect(output.run.mock.calls[0]![2]?.stream).toBe(true);
    expect(output.run.mock.calls[0]![1].includes("'--json'")).toBe(remoteJson);
  });

  it.each([7, 124])("preserves failure %s, truncation, timeout and receipt metadata", async (code) => {
    const output = await invoke(true, true, {
      code, stdout: "bounded output", stderr: "bounded diagnostic", truncated: true,
      ...(code === 124 ? { timedOut: true } : {}),
      hostCommandResolverId: "ssh-script-v1", hostCommandDescriptorHash: "fixture-hash",
      hostCommandReceiptId: "fixture-receipt"
    });
    expect(process.exitCode).toBe(code);
    expect(JSON.parse(output.stdout)).toMatchObject({
      code, stdout: "bounded output", stderr: "bounded diagnostic", truncated: true,
      ...(code === 124 ? { timedOut: true } : {}),
      receiptMetadata: { hostCommandResolverId: "ssh-script-v1", hostCommandDescriptorHash: "fixture-hash", hostCommandReceiptId: "fixture-receipt" }
    });
  });

  it("scrubs captured output through the shared CLI serialization boundary", async () => {
    const fakeSecret = ["sk", "FAKE_TEST_TOKEN_123456789012345678901234567890"].join("-");
    const output = await invoke(true, true, { code: 0, stdout: `token=${fakeSecret}\n`, stderr: `token=${fakeSecret}\n` });
    const parsed = JSON.parse(output.stdout);
    expect(parsed.stdout).toContain("REDACTED");
    expect(parsed.stderr).toContain("REDACTED");
    expect(output.stdout).not.toContain(fakeSecret);
    expect(output.stderr).toBe("");
  });
});
