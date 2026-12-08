import { createHash } from "node:crypto";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";

import { afterEach, describe, expect, it, vi } from "vitest";

const io = vi.hoisted(() => ({
  filePaths: [] as string[],
  spawnSync: vi.fn(() => {
    throw new Error("version provenance must not spawn git");
  })
}));

vi.mock("node:child_process", async (importOriginal) => ({
  ...(await importOriginal<typeof import("node:child_process")>()),
  spawnSync: io.spawnSync
}));

vi.mock("node:fs", async (importOriginal) => {
  const actual = await importOriginal<typeof import("node:fs")>();
  const record = <Args extends unknown[], Result>(fn: (...args: Args) => Result) =>
    (...args: Args): Result => {
      if (typeof args[0] === "string") io.filePaths.push(args[0]);
      return fn(...args);
    };
  return {
    ...actual,
    lstatSync: record(actual.lstatSync),
    openSync: record(actual.openSync)
  };
});

import { hubCliPackageVersion } from "../src/bundle-info.js";
import { buildCliVersionInfo, renderCliVersionInfo } from "../src/handlers/admin.js";
import { fileURLToPath } from "node:url";

const packageRoot = resolve(import.meta.dirname, "..");
const cliEntry = resolve(packageRoot, "src/index.ts");
const tsxCli = fileURLToPath(new URL("../node_modules/tsx/dist/cli.mjs", import.meta.url));
const tempRoots: string[] = [];

function makeArtifactRoot(bundle: string): string {
  const root = mkdtempSync(join(tmpdir(), "serai-cli-version-provenance-"));
  tempRoots.push(root);
  mkdirSync(join(root, "dist"), { recursive: true });
  writeFileSync(join(root, "dist", "hub-cli.bundle.mjs"), bundle, "utf8");
  const requiredInputs = [
    "apps/cli/scripts/build-hub-cli-bundle.mjs",
    "apps/cli/src/hermes-host-capability-assets.ts",
    "apps/cli/src/hermes-host-capability-probe.py",
    "apps/cli/src/hermes_host_capability_attestation.py"
  ].map((path) => ({ path, bytes: 1, sha256: "a".repeat(64) }));
  const inputSetSha256 = createHash("sha256").update(JSON.stringify(requiredInputs)).digest("hex");
  const commit = bundle.match(/SERAI_HUB_CLI_BUNDLE_COMMIT:([0-9a-f]{40}|unknown)/)?.[1] ?? "unknown";
  const builtAt = bundle.match(/SERAI_HUB_CLI_BUNDLE_BUILT_AT:([^\s]+)/)?.[1] ?? "2026-08-28T00:00:00.000Z";
  const bundleSha256 = createHash("sha256").update(bundle).digest("hex");
  writeFileSync(
    join(root, "dist", "hub-cli.bundle.attestation.json"),
    `${JSON.stringify({
      kind: "serai-hub-cli-bundle-attestation.v1",
      commit,
      builtAt,
      bundle: { name: "hub-cli.bundle.mjs", bytes: Buffer.byteLength(bundle), sha256: bundleSha256 },
      inputs: requiredInputs,
      inputSetSha256
    })}\n`,
    "utf8"
  );
  return root;
}

async function runHub(args: string[]) {
  const { spawnSync } = await vi.importActual<typeof import("node:child_process")>("node:child_process");
  // Always the TypeScript source, never cliNodeArgs: the JSON case pins `launch: "source"`, which
  // only a source launch reports (the built entry reports "dist").
  return spawnSync(process.execPath, [tsxCli, cliEntry, ...args], {
    cwd: resolve(packageRoot, "../.."),
    encoding: "utf8",
    env: {
      ...process.env,
      NO_COLOR: "1",
      SERAI_AGENT_TOKEN: "",
      SERAI_HUB_TOKEN: "",
      SERAI_HUB_TOKEN_SECRET: "",
      SUPABASE_URL: "",
      NEXT_PUBLIC_SUPABASE_URL: "",
      SUPABASE_SERVICE_ROLE_KEY: ""
    }
  });
}

afterEach(() => {
  io.filePaths.length = 0;
  io.spawnSync.mockClear();
  while (tempRoots.length > 0) rmSync(tempRoots.pop()!, { recursive: true, force: true });
});

describe("CLI version provenance", () => {
  it("uses the build-time version marker when present", () => {
    expect(hubCliPackageVersion("SERAI_HUB_CLI_VERSION:9.8.7", "0.1.0")).toBe("9.8.7");
  });

  it("falls back to the statically imported package version when the marker is absent", () => {
    expect(hubCliPackageVersion(undefined)).toBe("0.1.0");
  });

  it("reads only package-local bundle provenance and never spawns git", () => {
    const bundle = [
      "SERAI_HUB_CLI_BUNDLE_COMMIT:0123456789abcdef0123456789abcdef01234567",
      "SERAI_HUB_CLI_BUNDLE_BUILT_AT:2026-08-28T00:00:00.000Z",
      `SERAI_HUB_CLI_INPUT_SET_SHA256:${createHash("sha256").update(JSON.stringify([
        "apps/cli/scripts/build-hub-cli-bundle.mjs",
        "apps/cli/src/hermes-host-capability-assets.ts",
        "apps/cli/src/hermes-host-capability-probe.py",
        "apps/cli/src/hermes_host_capability_attestation.py"
      ].map((path) => ({ path, bytes: 1, sha256: "a".repeat(64) })))).digest("hex")}`
    ].join("\n");
    const artifactRoot = makeArtifactRoot(bundle);
    io.filePaths.length = 0;

    const info = buildCliVersionInfo("/outside-the-cli-package", artifactRoot);

    expect(info).toEqual({
      cli: "0.1.0",
      commit: "0123456789abcdef0123456789abcdef01234567",
      builtAt: "2026-08-28T00:00:00.000Z",
      bundleSha256: createHash("sha256").update(bundle).digest("hex"),
      launch: "source",
      node: process.version
    });
    expect(io.spawnSync).not.toHaveBeenCalled();
    expect(io.filePaths.every((path) => path.startsWith(artifactRoot))).toBe(true);
  });

  describe("commit provenance precedence", () => {
    it("prefers the embedded marker over a conflicting 40-hex SERAI_COMMIT", () => {
      const markerCommit = "0123456789abcdef0123456789abcdef01234567";
      const envCommit = "fedcba9876543210fedcba9876543210fedcba98";
      const artifactRoot = makeArtifactRoot(`SERAI_HUB_CLI_BUNDLE_COMMIT:${markerCommit}`);

      expect(buildCliVersionInfo(
        "/outside-the-cli-package",
        artifactRoot,
        { SERAI_COMMIT: envCommit }
      ).commit).toBe(markerCommit);
    });

    it.each([
      [
        "uses a 40-hex SERAI_COMMIT when the marker is absent",
        { SERAI_COMMIT: "fedcba9876543210fedcba9876543210fedcba98" },
        "fedcba9876543210fedcba9876543210fedcba98"
      ],
      ["returns null when neither source is present", {}, null],
      [
        "preserves today's unvalidated malformed SERAI_COMMIT fallback",
        { SERAI_COMMIT: "runtime-deploy-sha" },
        "runtime-deploy-sha"
      ]
    ] as const)("%s", (_label, env, expected) => {
      const missingArtifactRoot = makeArtifactRoot("no provenance markers here");

      expect(buildCliVersionInfo(
        "/outside-the-cli-package",
        missingArtifactRoot,
        env
      ).commit).toBe(expected);
    });
  });

  it("renders the exact human shape without a runtime surface", () => {
    expect(renderCliVersionInfo({
      cli: "0.1.0",
      commit: null,
      builtAt: null,
      bundleSha256: null,
      launch: "source",
      node: "v25.0.0"
    })).toBe(
      "cli=0.1.0 commit=unknown builtAt=unknown bundleSha256=unknown launch=source node=v25.0.0"
    );
  });

  it("prints the exact JSON shape for the auth-free global flag", async () => {
    const result = await runHub(["--version", "--json"]);
    expect(result.status, result.stderr).toBe(0);
    const parsed = JSON.parse(result.stdout) as Record<string, unknown>;
    expect(Object.keys(parsed).sort()).toEqual([
      "builtAt",
      "bundleSha256",
      "cli",
      "commit",
      "launch",
      "node"
    ]);
    expect(parsed).toMatchObject({ cli: "0.1.0", launch: "source", node: process.version });
  });
});
