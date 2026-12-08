import { createHash } from "node:crypto";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, utimesSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";

import {
  applyMcpLaunchBuildContract,
  buildMcpLaunchBuildContract,
  inspectMcpLaunchBundleInfo,
  mcpServerLaunchPlan,
  runMcpServe
} from "../src/mcp-serve.js";

describe("MCP launch build contract", () => {
  const roots: string[] = [];

  afterEach(() => {
    vi.useRealTimers();
    for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true });
  });

  function fixture(distFresh: boolean): { root: string; bundlePath: string; bundleSha256: string } {
    const root = mkdtempSync(join(tmpdir(), "serai-mcp-build-contract-"));
    roots.push(root);
    const srcDir = join(root, "apps", "mcp-server", "src");
    const distDir = join(root, "apps", "mcp-server", "dist");
    const cliDist = join(root, "apps", "cli", "dist");
    mkdirSync(srcDir, { recursive: true });
    mkdirSync(distDir, { recursive: true });
    mkdirSync(cliDist, { recursive: true });
    writeFileSync(join(root, "pnpm-workspace.yaml"), "packages: []\n", "utf8");
    const src = join(srcDir, "index.ts");
    const dist = join(distDir, "index.js");
    const bundlePath = join(cliDist, "hub-cli.bundle.mjs");
    writeFileSync(src, "// source\n", "utf8");
    writeFileSync(dist, "// dist\n", "utf8");
    writeFileSync(bundlePath, "// bundle\n", "utf8");
    const now = Date.parse("2026-08-27T12:00:00.000Z");
    utimesSync(src, now / 1000, now / 1000);
    utimesSync(dist, (now + (distFresh ? 1_000 : -1_000)) / 1000, (now + (distFresh ? 1_000 : -1_000)) / 1000);
    return {
      root,
      bundlePath,
      bundleSha256: createHash("sha256").update("// bundle\n").digest("hex")
    };
  }

  it.each([
    [true, "package", false],
    [false, "source-tsx", true]
  ])("maps a %s dist plan into runtime provenance", (distFresh, launchMode, distStale) => {
    vi.useFakeTimers();
    vi.setSystemTime(new Date("2026-08-27T13:00:00.000Z"));
    const { root, bundlePath, bundleSha256 } = fixture(distFresh);
    const contract = buildMcpLaunchBuildContract(mcpServerLaunchPlan(root), {
      path: bundlePath,
      embeddedCommit: "abc123",
      builtAt: "2026-08-27T11:00:00.000Z",
      attestationStatus: "ok"
    });

    expect(contract).toMatchObject({
      schemaVersion: 1,
      launchMode,
      commit: "abc123",
      builtAt: "2026-08-27T11:00:00.000Z",
      bundleSha256,
      distStale,
      launchedAt: "2026-08-27T13:00:00.000Z"
    });
    expect(contract.distNewestAt).toMatch(/^2026-08-27T/);
    expect(contract.srcNewestAt).toBe("2026-08-27T12:00:00.000Z");
  });

  it("uses null provenance when the bundle sidecar is absent", () => {
    const { root, bundlePath } = fixture(true);
    expect(buildMcpLaunchBuildContract(mcpServerLaunchPlan(root), {
      path: bundlePath,
      embeddedCommit: null,
      builtAt: null,
      attestationStatus: "missing"
    })).toMatchObject({ commit: null, builtAt: null, bundleSha256: null });
  });

  it("sets SERAI_MCP_BUILD_JSON on the environment consumed by the imported server", () => {
    vi.useFakeTimers();
    vi.setSystemTime(new Date("2026-08-27T13:00:00.000Z"));
    const { root, bundlePath } = fixture(false);
    const env: NodeJS.ProcessEnv = {};
    const contract = applyMcpLaunchBuildContract(mcpServerLaunchPlan(root), {
      path: bundlePath,
      embeddedCommit: "abc123",
      builtAt: "2026-08-27T11:00:00.000Z",
      attestationStatus: "ok"
    }, env);

    expect(JSON.parse(env.SERAI_MCP_BUILD_JSON!)).toEqual(contract);
  });

  it("stamps the environment before runMcpServe imports the server", async () => {
    const { root, bundlePath } = fixture(true);
    const env: NodeJS.ProcessEnv = { SERAI_MCP_NO_AUTOSTART: "1" };
    let observed: unknown;
    await runMcpServe(join(root, "apps", "cli", "dist", "index.js"), {
      env,
      inspectBundle: () => ({
        path: bundlePath,
        embeddedCommit: "abc123",
        builtAt: "2026-08-27T11:00:00.000Z",
        attestationStatus: "ok"
      }),
      importServer: async () => {
        observed = JSON.parse(env.SERAI_MCP_BUILD_JSON!);
      }
    });
    expect(env.SERAI_MCP_NO_AUTOSTART).toBeUndefined();
    expect(observed).toMatchObject({ schemaVersion: 1, launchMode: "package", commit: "abc123" });
  });

  it("reads the launch sidecar without git-derived checkout state", () => {
    const { root, bundlePath, bundleSha256 } = fixture(true);
    writeFileSync(join(root, "apps", "cli", "dist", "hub-cli.bundle.attestation.json"), JSON.stringify({
      kind: "serai-hub-cli-bundle-attestation.v1",
      commit: "abc123",
      builtAt: "2026-08-27T11:00:00.000Z",
      bundle: { name: "hub-cli.bundle.mjs", bytes: readFileSync(bundlePath).byteLength, sha256: bundleSha256 }
    }), "utf8");
    expect(inspectMcpLaunchBundleInfo(root)).toMatchObject({
      embeddedCommit: "abc123",
      builtAt: "2026-08-27T11:00:00.000Z",
      attestationStatus: "ok"
    });
  });
});
