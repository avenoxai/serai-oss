import { spawnSync } from "node:child_process";
import { fileURLToPath } from "node:url";
import assert from "node:assert/strict";
import { mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, it } from "vitest";
import { readCandidateQueue } from "../src/candidates/manifest.js";
import { writeOfflineProposal } from "../src/candidates/propose-cli.js";

const fixtureRoots: string[] = [];
afterEach(() => { for (const root of fixtureRoots.splice(0)) rmSync(root, { recursive: true, force: true }); });

function withFixture(run: (root: string, request: string) => void) {
  const root = mkdtempSync(join(tmpdir(), "serai-offline-proposal-"));
  fixtureRoots.push(root);
  const request = join(root, "request.json");
  writeFileSync(request, JSON.stringify({ workspaceId: "ws_test", projectId: null, codeVersion: "fixture-code",
    corpusSha256: "a".repeat(64), incumbentRevision: 0, incumbentOverrides: {}, seed: "test", searchCounter: 0, maxCandidates: 4 }));
  run(root, request);
}

describe("offline proposal evidence writer", () => {
  it("runs the local proposal entry offline with the documented argument separator", () => withFixture((root, request) => {
    const manifest = JSON.parse(readFileSync(new URL("../package.json", import.meta.url), "utf8"));
    assert.equal(manifest.scripts["propose:candidates"], "tsx src/candidates/propose-cli.ts");
    // Bypass Corepack and preserve the host caches; output stays in the fixture directory.
    const child = spawnSync(process.execPath, ["--import", "tsx", "src/candidates/propose-cli.ts", "--", "--request", request, "--out", join(root, "script-run")],
      { cwd: fileURLToPath(new URL("..", import.meta.url)), env: { ...process.env, npm_config_offline: "true", npm_config_registry: "http://127.0.0.1:9", COREPACK_ENABLE_NETWORK: "0" }, encoding: "utf8", timeout: 60_000 });
    assert.equal(child.error, undefined);
    assert.equal(child.status, 0, child.stderr || child.stdout);
    assert.equal(JSON.parse(child.stdout).candidates, 4);
    assert.equal(readCandidateQueue(join(root, "script-run", "candidates")).length, 4);
  }), 90_000);
  it("writes scoped evidence and a queue consumable by the existing manifest reader", () => withFixture((root, request) => {
    const out = join(root, "run");
    const result = writeOfflineProposal(request, out);
    const stored = JSON.parse(readFileSync(join(out, "proposal.json"), "utf8"));
    assert.deepEqual(stored, result);
    assert.equal(readdirSync(out).includes("INCOMPLETE"), false);
    assert.equal(stored.workspaceId, "ws_test");
    assert.equal(stored.projectId, null);
    assert.equal(stored.promotionEligible, false);
    const queue = readCandidateQueue(join(out, "candidates"));
    assert.equal(queue.length, 4);
    assert.deepEqual(queue.map(item => item.id), result.candidates.map(item => item.manifest.id));
    assert.deepEqual(JSON.parse(readFileSync(join(out, "incumbent-overrides.json"), "utf8")), {});
  }));
  it("refuses to overwrite a prior run and leaves its bytes unchanged", () => withFixture((root, request) => {
    const out = join(root, "run");
    writeOfflineProposal(request, out);
    const before = readFileSync(join(out, "proposal.json"), "utf8");
    assert.throws(() => writeOfflineProposal(request, out), /EEXIST/);
    assert.equal(readFileSync(join(out, "proposal.json"), "utf8"), before);
  }));
  it("validates before creating output", () => withFixture((root, request) => {
    writeFileSync(request, '{"activate":true}');
    assert.throws(() => writeOfflineProposal(request, join(root, "run")), /unknown field/);
    assert.deepEqual(readdirSync(root), ["request.json"]);
  }));
  it("rejects malformed and unbounded input instead of truncating it", () => withFixture((root, request) => {
    writeFileSync(request, '{');
    assert.throws(() => writeOfflineProposal(request, join(root, "malformed")), SyntaxError);
    writeFileSync(request, " ".repeat(64 * 1024 + 1));
    assert.throws(() => writeOfflineProposal(request, join(root, "oversized")), /64 KiB/);
    assert.deepEqual(readdirSync(root), ["request.json"]);
  }));
});
