import { execFile, spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import {
  chmodSync,
  cpSync,
  existsSync,
  lstatSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  renameSync,
  symlinkSync,
  writeFileSync
} from "node:fs";
import { rm } from "node:fs/promises";
import { homedir, tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { promisify } from "node:util";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import {
  HUB_CLI_DYNAMIC_IMPORT_DISPOSITIONS,
  hubCliBundleExternalRuntimeError,
  inspectHubCliBundle
} from "../src/bundle-info.js";
import { HERMES_HOST_CAPABILITY_ASSET_MANIFEST } from "../src/hermes-host-capability-assets.js";
import { doctorRestartReasonsHint, HERMETIC_DOCTOR_SPAWN_ENV } from "./helpers/doctor-hermetic-env.js";
import { installCompatibleHermesHost, requireReviewedHermesHistory } from "./helpers/hermes-host-fixture.js";
import { canCreateFileSymlink } from "./helpers/fixture-links.js";
import { workspaceBuildCommand } from "./helpers/workspace-build-command.js";
import { copyBuildWorkspace } from "./helpers/build-workspace-fixture.js";
import { expectEventLoopTurnsThrough } from "./helpers/event-loop-turns.js";

const sourceWorkspaceRoot = resolve(dirname(fileURLToPath(import.meta.url)), "../../..");
let workspaceRoot = "";
let cliRoot = "";
let buildScript = "";
let bundlePath = "";
let bundleLauncher = "";
const bundleAttestationFile = "hub-cli.bundle.attestation.json";
const requiredBundleAttestationInputs = [
  "apps/cli/scripts/build-hub-cli-bundle.mjs",
  "apps/cli/src/hermes-host-capability-assets.ts",
  "apps/cli/src/hermes-host-capability-probe.py",
  "apps/cli/src/hermes_host_capability_attestation.py"
] as const;
const hermesProbeAssets = () => HERMES_HOST_CAPABILITY_ASSET_MANIFEST.assets.map(({ name, sha256, bytes }) => ({
  name,
  sha256,
  bytes,
  source: join(cliRoot, "src", name),
  bundled: join(cliRoot, "dist", name)
}));
const fileSymlinkSkip = canCreateFileSymlink() ? "" : " (skipped: this host cannot create a file symlink)";
const tempDirs: string[] = [];
// The bundle spawns run with a throwaway HOME so a divergent legacy `~/.serai/agent.json`
// on the host cannot print an enrollment warning into the empty-stderr assertions.
let fixtureHome = "";

function makeTempDir(prefix: string, base = tmpdir()): string {
  const dir = mkdtempSync(join(base, prefix));
  tempDirs.push(dir);
  return dir;
}

function baseEnv(extra: Record<string, string> = {}): NodeJS.ProcessEnv {
  const { FORCE_COLOR: _forceColor, ...parentEnv } = process.env;
  return {
    ...parentEnv,
    NO_COLOR: "1",
    SERAI_RUNTIME_MODE: "demo",
    SUPABASE_URL: "",
    NEXT_PUBLIC_SUPABASE_URL: "",
    SUPABASE_SERVICE_ROLE_KEY: "",
    SERAI_CONTEXT_CACHE_PATH: "off",
    SERAI_ENFORCEMENT: "",
    CLAUDECODE: "",
    CLAUDE_CODE_ENTRYPOINT: "",
    ...extra
  };
}

const execFileAsync = promisify(execFile);

async function runNode(args: string[], env: Record<string, string> = {}, cwd = workspaceRoot, timeoutMs = 30_000) {
  return await execFileAsync(process.execPath, args, {
    cwd,
    encoding: "utf8",
    env: baseEnv({ HOME: fixtureHome, USERPROFILE: fixtureHome, ...env }),
    timeout: timeoutMs
  });
}

/**
 * `doctor` is the one bundle spawn that reads the host besides its fixture: without the census
 * hook it runs `ps`, and the session markers move its default surface. These cases assert on the
 * bundle's own freshness report, so the process table and the markers are held still; the other
 * spawns of `runNode` (build script, help, status, bundleInfo) keep the environment they had.
 */
async function runBundleDoctor(args: string[], env: Record<string, string>) {
  return runNode([bundlePath, "doctor", ...args], { ...HERMETIC_DOCTOR_SPAWN_ENV, ...env });
}

/** The pinned (empty) process table reached the child: no host process is a restart reason. */
function expectNoHostProcessRestartReason(stdout: string): void {
  const payload = JSON.parse(stdout) as Parameters<typeof doctorRestartReasonsHint>[0] & { restartReasons?: string[] };
  expect(payload.restartReasons, doctorRestartReasonsHint(payload)).not.toContain("mcp-process-predates-source");
  expect(payload.runtime?.mcp?.processes).toEqual([]);
}

/** {@link runGit} for the setup hook: awaited, so the worker keeps reading Vitest's RPC replies. */
async function runGitAwaited(args: string[], cwd: string, timeoutMs: number): Promise<void> {
  await execFileAsync("git", args, { cwd, encoding: "utf8", timeout: timeoutMs });
}

function runGit(args: string[], cwd: string): string {
  const result = spawnSync("git", args, {
    cwd,
    encoding: "utf8"
  });
  expect(result.status, result.stderr || result.stdout).toBe(0);
  return result.stdout.trim();
}

type BundleAttestationInput = {
  path: string;
  bytes: number;
  sha256: string;
};

type BundleAttestation = {
  kind: "serai-hub-cli-bundle-attestation.v1";
  commit: string;
  builtAt: string;
  bundle: {
    name: "hub-cli.bundle.mjs";
    bytes: number;
    sha256: string;
  };
  inputs: BundleAttestationInput[];
  inputSetSha256: string;
};

type BundleFreshnessRepo = {
  root: string;
  cliRoot: string;
  sourcePath: string;
  bundlePath: string;
  attestationPath: string;
  head: string;
};

function sha256(data: string | Buffer): string {
  return createHash("sha256").update(data).digest("hex");
}

function attestationInput(root: string, path: string): BundleAttestationInput {
  const data = readFileSync(join(root, ...path.split("/")));
  return { path, bytes: data.length, sha256: sha256(data) };
}

function writeFixtureAttestation(
  repo: BundleFreshnessRepo,
  inputPaths = ["apps/cli/src/index.ts", ...requiredBundleAttestationInputs]
): BundleAttestation {
  const inputs = [...new Set(inputPaths)]
    .sort()
    .map((path) => attestationInput(repo.root, path));
  const inputSetSha256 = sha256(JSON.stringify(inputs));
  const originalBundleText = readFileSync(repo.bundlePath, "utf8");
  const bundleText = originalBundleText.replace(
    /SERAI_HUB_CLI_INPUT_SET_SHA256:[0-9a-f]{64}/g,
    `SERAI_HUB_CLI_INPUT_SET_SHA256:${inputSetSha256}`
  );
  expect(bundleText).not.toBe(originalBundleText);
  writeFileSync(repo.bundlePath, bundleText, "utf8");
  const bundle = readFileSync(repo.bundlePath);
  const commit = bundleText.match(/SERAI_HUB_CLI_BUNDLE_COMMIT:([0-9a-f]{40})/)?.[1];
  const builtAt = bundleText.match(/SERAI_HUB_CLI_BUNDLE_BUILT_AT:([0-9T:.+-]+Z)/)?.[1];
  expect(commit).toBe(repo.head);
  expect(builtAt).toBeTruthy();
  const attestation: BundleAttestation = {
    kind: "serai-hub-cli-bundle-attestation.v1",
    commit: commit!,
    builtAt: builtAt!,
    bundle: {
      name: "hub-cli.bundle.mjs",
      bytes: bundle.length,
      sha256: sha256(bundle)
    },
    inputs,
    inputSetSha256
  };
  writeFileSync(repo.attestationPath, `${JSON.stringify(attestation)}\n`, "utf8");
  return attestation;
}

function readFixtureAttestation(repo: BundleFreshnessRepo): BundleAttestation {
  return JSON.parse(readFileSync(repo.attestationPath, "utf8")) as BundleAttestation;
}

function overwriteFixtureAttestation(repo: BundleFreshnessRepo, attestation: BundleAttestation): void {
  writeFileSync(repo.attestationPath, `${JSON.stringify(attestation)}\n`, "utf8");
}

function inspectFixture(repo: BundleFreshnessRepo): ReturnType<typeof inspectHubCliBundle> {
  const inspectWithArtifactRoot = inspectHubCliBundle as unknown as (
    repoRoot: string,
    artifactCliRoot: string
  ) => ReturnType<typeof inspectHubCliBundle>;
  return inspectWithArtifactRoot(repo.root, repo.cliRoot);
}

function makeBundleFreshnessRepo(): BundleFreshnessRepo {
  const root = makeTempDir("serai-cli-bundle-freshness-repo-");
  const fixtureCliRoot = join(root, "apps", "cli");
  const sourceDir = join(root, "apps", "cli", "src");
  mkdirSync(sourceDir, { recursive: true });
  const sourcePath = join(sourceDir, "index.ts");
  writeFileSync(sourcePath, "export const bundled = true;\n");
  writeFileSync(join(sourceDir, "hermes-host-capability-assets.ts"), "export const manifest = true;\n");
  writeFileSync(join(sourceDir, "hermes-host-capability-probe.py"), "# analyzer probe\n");
  writeFileSync(join(sourceDir, "hermes_host_capability_attestation.py"), "# analyzer attestation\n");
  const scriptsDir = join(fixtureCliRoot, "scripts");
  mkdirSync(scriptsDir, { recursive: true });
  writeFileSync(join(scriptsDir, "build-hub-cli-bundle.mjs"), "// bundle builder\n");
  runGit(["init"], root);
  runGit(["config", "user.email", "serai-test@example.invalid"], root);
  runGit(["config", "user.name", "Serai Test"], root);
  runGit(["add", "apps/cli"], root);
  runGit(["-c", "commit.gpgsign=false", "commit", "-m", "initial bundle source"], root);
  const head = runGit(["rev-parse", "HEAD"], root);
  const fixtureDist = join(fixtureCliRoot, "dist");
  mkdirSync(fixtureDist, { recursive: true });
  const fixtureBundlePath = join(fixtureDist, "hub-cli.bundle.mjs");
  const fixtureBundle = readFileSync(bundlePath, "utf8").replace(
    /SERAI_HUB_CLI_BUNDLE_COMMIT:[0-9a-f]{40}/g,
    `SERAI_HUB_CLI_BUNDLE_COMMIT:${head}`
  );
  writeFileSync(fixtureBundlePath, fixtureBundle, "utf8");
  for (const asset of hermesProbeAssets()) {
    cpSync(asset.bundled, join(fixtureDist, asset.name));
  }
  const repo = {
    root,
    cliRoot: fixtureCliRoot,
    sourcePath,
    bundlePath: fixtureBundlePath,
    attestationPath: join(fixtureDist, bundleAttestationFile),
    head
  };
  writeFixtureAttestation(repo);
  return repo;
}

function withBundleCommitMarker<T>(commit: string, callback: () => T): T {
  const original = readFileSync(bundlePath, "utf8");
  const rewritten = original.replace(
    /SERAI_HUB_CLI_BUNDLE_COMMIT:[0-9a-f]{40}/,
    `SERAI_HUB_CLI_BUNDLE_COMMIT:${commit}`
  );
  expect(rewritten).not.toBe(original);
  writeFileSync(bundlePath, rewritten);
  try {
    return callback();
  } finally {
    writeFileSync(bundlePath, original);
  }
}

// This hook compiles core + bench and runs esbuild; it is not a unit-test budget.
// 2026-10-10 measurements: 3.32 s warm / 8.82 s cold locally. The serai-ci log
// measured cold core 40.35 s + bench 11.78 s + CLI esbuild 8.99 s = 61.12 s,
// and this hook exceeded 30 s. Allow 120 s for setup (~2x that cold CI cost),
// with each child bounded by the remaining setup budget so a timeout kills it.
// Ordinary test bodies and the package default retain their 30 s ceilings.
const BUNDLE_SETUP_TIMEOUT_MS = 120_000;

beforeAll(async () => {
  const setupStarted = performance.now();
  // Leave one second for child timeout errors to reach Vitest before its hook watchdog.
  const remainingSetupMs = () => Math.max(1, Math.floor(BUNDLE_SETUP_TIMEOUT_MS - 1_000 - (performance.now() - setupStarted)));
  // Keep checkout classification representative: HOME is the setup file's owned cache path,
  // whereas a workspace below tmpdir() is deliberately treated as transient by the CLI.
  workspaceRoot = makeTempDir("serai-cli-bundle-workspace-", homedir());
  // The copy and commit were synchronous and held this worker for 69 s on FULL 10000000087 (setup
  // 101.9 s, awaited builds 33 s), past the 60 s onTaskUpdate reply deadline: CLI 1/4 failed with
  // every test green. Both are awaited now, and the setup fails if they hold the loop again.
  const copyStarted = performance.now();
  await expectEventLoopTurnsThrough("cli-bundle setup: workspace copy and commit", async () => {
    await copyBuildWorkspace(sourceWorkspaceRoot, workspaceRoot, { timeoutMs: remainingSetupMs() });
    await runGitAwaited(["init"], workspaceRoot, remainingSetupMs());
    await runGitAwaited(["config", "user.email", "serai-test@example.invalid"], workspaceRoot, remainingSetupMs());
    await runGitAwaited(["config", "user.name", "Serai Test"], workspaceRoot, remainingSetupMs());
    await runGitAwaited(["add", "."], workspaceRoot, remainingSetupMs());
    await runGitAwaited(["-c", "commit.gpgsign=false", "commit", "-m", "copied bundle build inputs"], workspaceRoot, remainingSetupMs());
  });
  console.info(`[cli-bundle setup] workspace copy and commit: ${performance.now() - copyStarted} ms`);
  cliRoot = join(workspaceRoot, "apps", "cli");
  buildScript = join(cliRoot, "scripts", "build-hub-cli-bundle.mjs");
  bundlePath = join(cliRoot, "dist", "hub-cli.bundle.mjs");
  bundleLauncher = join(cliRoot, "dist", "hub.mjs");
  fixtureHome = makeTempDir("serai-cli-bundle-home-");
  for (const workspace of ["@serai/core", "@serai/bench"] as const) {
    const stageStarted = performance.now();
    const build = await workspaceBuildCommand(workspace, { env: baseEnv() });
    await execFileAsync(build.command, build.args, {
      cwd: workspaceRoot,
      encoding: "utf8",
      env: baseEnv(),
      timeout: remainingSetupMs()
    });
    console.info(`[cli-bundle setup] ${workspace}: ${performance.now() - stageStarted} ms`);
  }
  const bundleStarted = performance.now();
  await runNode([buildScript], {}, workspaceRoot, remainingSetupMs());
  console.info(`[cli-bundle setup] bundle: ${performance.now() - bundleStarted} ms; setup total: ${performance.now() - setupStarted} ms`);
}, BUNDLE_SETUP_TIMEOUT_MS);

// Removing the copied workspace is as large a walk as copying it: rmSync held the loop for 19.5 s
// here with 80 extra busy processes. The hook awaits the removal under the setup's ceiling instead.
afterAll(async () => {
  await expectEventLoopTurnsThrough("cli-bundle teardown: temp directory removal", async () => {
    for (const dir of tempDirs.splice(0)) await rm(dir, { recursive: true, force: true });
  });
}, BUNDLE_SETUP_TIMEOUT_MS);

describe("hub CLI bundle artifact", () => {
  it("runs top-level help directly from the bundle", async () => {
    const result = await runNode([bundlePath, "--help"]);
    expect(result.stderr).toBe("");
    expect(result.stdout).toContain("Usage: hub <command> [flags]");
    expect(result.stdout).toContain("Commands:");
  });

  it("preserves required side-effect inputs when built from the package cwd", async () => {
    await runNode([buildScript], {}, cliRoot);
    expect(readFileSync(bundlePath, "utf8")).toContain("serai-cli-mcp-bridge");
    for (const asset of hermesProbeAssets()) {
      expect(readFileSync(asset.bundled, "utf8")).toBe(readFileSync(asset.source, "utf8"));
    }
  });

  it("runs a credential-free JSON status verb from the bundle", async () => {
    const storeDir = makeTempDir("serai-cli-bundle-status-");
    const result = await runNode([bundlePath, "status", "--json"], {
      SERAI_STORE_PATH: join(storeDir, "store.jsonl")
    });
    expect(result.stderr).toBe("");
    const parsed = JSON.parse(result.stdout) as { workspace?: { id?: string }; agents?: unknown[]; tools?: number };
    expect(parsed.workspace?.id).toBe("ws_demo");
    expect(Array.isArray(parsed.agents)).toBe(true);
    expect(parsed.tools).toBeGreaterThan(0);
  });

  it("emits bundleInfo through the generated launcher path", async () => {
    const result = await runNode([bundleLauncher, "--bundleInfo", "--json"]);
    expect(result.stderr).toBe("");
    const parsed = JSON.parse(result.stdout) as ReturnType<typeof inspectHubCliBundle>;
    expect(parsed.present).toBe(true);
    expect(parsed.runningBundle).toBe(true);
    expect(parsed.embeddedCommit).toMatch(/^[0-9a-f]{40}$/);
    expect(parsed.sourceInputsCurrent).toBe(true);
    expect(parsed.attestationStatus).toBe("ok");
    expect(parsed.current).toBe(true);
    expect(parsed.stale).toBe(false);
    expect(parsed.dynamicImports.some((item) => item.source.includes("loadBenchModule") && item.disposition === "bundled")).toBe(true);
    expect(parsed.hermesProbeAssetsCurrent).toBe(true);
    expect(parsed.hermesProbeAssets.every((asset) => asset.status === "ok")).toBe(true);
  });

  it("adds bundle freshness to doctor JSON", async () => {
    const home = makeTempDir("serai-cli-bundle-doctor-home-");
    const storeDir = makeTempDir("serai-cli-bundle-doctor-store-");
    const result = await runBundleDoctor([
      "--homeDir",
      home,
      "--projectRoot",
      workspaceRoot,
      "--surfaces",
      "codex",
      "--json"
    ], {
      SERAI_STORE_PATH: join(storeDir, "store.jsonl")
    });
    expect(result.stderr).toBe("");
    expectNoHostProcessRestartReason(result.stdout);
    const parsed = JSON.parse(result.stdout) as { cliBundle?: ReturnType<typeof inspectHubCliBundle> };
    expect(parsed.cliBundle?.present).toBe(true);
    expect(parsed.cliBundle?.embeddedCommit).toMatch(/^[0-9a-f]{40}$/);
    expect(parsed.cliBundle?.sourceInputsCurrent).toBe(true);
    expect(parsed.cliBundle?.attestationStatus).toBe("ok");
    expect(parsed.cliBundle?.current).toBe(true);
    expect(parsed.cliBundle?.stale).toBe(false);
    expect(parsed.cliBundle?.hermesProbeAssetsCurrent).toBe(true);
  });

  it("runs the copied reviewed Hermes seam attestation from the bundle", async (context) => {
    requireReviewedHermesHistory(context);
    const home = makeTempDir("serai-cli-bundle-hermes-home-");
    const storeDir = makeTempDir("serai-cli-bundle-hermes-store-");
    installCompatibleHermesHost(home);

    const result = await runBundleDoctor([
      "--homeDir",
      home,
      "--projectRoot",
      workspaceRoot,
      "--surfaces",
      "hermes",
      "--json"
    ], {
      SERAI_STORE_PATH: join(storeDir, "store.jsonl")
    });

    expectNoHostProcessRestartReason(result.stdout);
    const parsed = JSON.parse(result.stdout) as {
      surfaces?: { surface?: string; checks?: { name?: string; ok?: boolean }[] }[];
    };
    const hermes = parsed.surfaces?.find((surface) => surface.surface === "hermes");
    expect(hermes?.checks?.find((check) => check.name === "hermes-host-capabilities")?.ok).toBe(true);
  });

  it("marks the bundle stale when an attested analyzer asset is missing or changed", () => {
    const asset = hermesProbeAssets()[0]!;
    const backup = `${asset.bundled}.bundle-test-backup`;
    renameSync(asset.bundled, backup);
    try {
      const missing = inspectHubCliBundle(workspaceRoot, cliRoot);
      expect(missing.hermesProbeAssetsCurrent).toBe(false);
      expect(missing.current).toBe(false);
      expect(missing.stale).toBe(true);
      expect(missing.warning).toMatch(/missing or stale/i);
      expect(missing.hermesProbeAssets.find((item) => item.name === asset.name)?.status).toBe("missing");
    } finally {
      renameSync(backup, asset.bundled);
    }

    const original = readFileSync(asset.bundled);
    writeFileSync(asset.bundled, Buffer.concat([original, Buffer.from("\n# stale\n")]));
    try {
      const changed = inspectHubCliBundle(workspaceRoot, cliRoot);
      expect(changed.hermesProbeAssetsCurrent).toBe(false);
      expect(changed.current).toBe(false);
      expect(changed.stale).toBe(true);
      expect(changed.hermesProbeAssets.find((item) => item.name === asset.name)?.status).toBe("mismatch");
    } finally {
      writeFileSync(asset.bundled, original);
    }
  });

  it("binds current to exact attested source bytes even after dirty build inputs are cleaned", () => {
    const repo = makeBundleFreshnessRepo();
    const originalSource = readFileSync(repo.sourcePath, "utf8");
    const clean = inspectFixture(repo);
    expect(clean.embeddedCommit).toBe(repo.head);
    expect(clean.currentHead).toBe(repo.head);
    expect(clean.sourceDirty).toBe(false);
    expect(clean.sourceDirtyPaths).toEqual([]);
    expect(clean.current, JSON.stringify(clean)).toBe(true);
    expect(clean.stale).toBe(false);

    writeFileSync(repo.sourcePath, `${originalSource}\nexport const dirty = true;\n`);
    writeFixtureAttestation(repo);
    writeFileSync(repo.sourcePath, originalSource);

    const cleanedAfterDirtyBuild = inspectFixture(repo);
    expect(cleanedAfterDirtyBuild.sourceDirty).toBe(false);
    expect(cleanedAfterDirtyBuild.sourceDirtyPaths).toEqual([]);
    expect(cleanedAfterDirtyBuild.sourceInputsCurrent).toBe(false);
    expect(cleanedAfterDirtyBuild.attestationStatus).toBe("input-mismatch");
    expect(cleanedAfterDirtyBuild.current).toBe(false);
    expect(cleanedAfterDirtyBuild.stale).toBe(true);
    expect(cleanedAfterDirtyBuild.warning).toMatch(/attested inputs/i);
  });

  it("rejects arbitrary marker bytes and ignores a PATH-forged git verdict", () => {
    const repo = makeBundleFreshnessRepo();
    const originalPath = process.env.PATH;
    const forgedBin = join(repo.root, "forged-bin");
    mkdirSync(forgedBin);
    const forgedGit = join(forgedBin, "git");
    writeFileSync(forgedGit, "#!/bin/sh\nprintf '%s\\n' 0000000000000000000000000000000000000000\n", "utf8");
    chmodSync(forgedGit, 0o755);
    process.env.PATH = `${forgedBin}:${originalPath ?? ""}`;
    try {
      expect(inspectFixture(repo).current).toBe(true);
      writeFileSync(
        repo.bundlePath,
        readFileSync(repo.bundlePath, "utf8").replace(
          /SERAI_HUB_CLI_BUNDLE_COMMIT:[0-9a-f]{40}/,
          `SERAI_HUB_CLI_BUNDLE_COMMIT:${"f".repeat(40)}`
        )
      );
      const tampered = inspectFixture(repo);
      expect(tampered.current).toBe(false);
      expect(tampered.stale).toBe(true);
      expect(tampered.warning).toMatch(/bundle.*digest/i);
    } finally {
      process.env.PATH = originalPath;
    }
  });

  it("fails closed for missing, malformed, or tampered attestations", () => {
    const cases = [
      {
        name: "missing",
        mutate(repo: BundleFreshnessRepo) {
          renameSync(repo.attestationPath, `${repo.attestationPath}.missing`);
        }
      },
      {
        name: "malformed",
        mutate(repo: BundleFreshnessRepo) {
          writeFileSync(repo.attestationPath, "{\"kind\":", "utf8");
        }
      },
      {
        name: "tampered",
        mutate(repo: BundleFreshnessRepo) {
          const attestation = readFixtureAttestation(repo);
          attestation.bundle.sha256 = "0".repeat(64);
          overwriteFixtureAttestation(repo, attestation);
        }
      }
    ] as const;
    for (const testCase of cases) {
      const repo = makeBundleFreshnessRepo();
      testCase.mutate(repo);
      const info = inspectFixture(repo);
      expect(info.current, testCase.name).toBe(false);
      expect(info.stale, testCase.name).toBe(true);
      expect(info.warning, testCase.name).toMatch(/attestation/i);
    }
  });

  // A symlinked FILE has no unprivileged Windows form (a junction only aliases a directory), so
  // the two symlink cases stand alone: they run wherever the link can be made and never take
  // the missing/malformed/tampered/partial cases down with them.
  it.skipIf(!canCreateFileSymlink())(`fails closed for a symlinked attestation${fileSymlinkSkip}`, () => {
    const repo = makeBundleFreshnessRepo();
    const target = `${repo.attestationPath}.target`;
    renameSync(repo.attestationPath, target);
    symlinkSync(target, repo.attestationPath);
    expect(lstatSync(repo.attestationPath).isSymbolicLink()).toBe(true);
    const info = inspectFixture(repo);
    expect(info.current).toBe(false);
    expect(info.stale).toBe(true);
    // "attestation" alone also matches the missing-attestation message, which a refusal that
    // degraded to "not found" would produce. The link must be refused as unsafe, by name.
    expect(info.attestationStatus).toBe("unsafe");
    expect(info.warning).toMatch(/bundle or attestation is unsafe/i);
    expect(info.warning).not.toMatch(/attestation is missing/i);
  });

  it("rejects missing, duplicate-extra, and changed attested inputs", () => {
    const missing = makeBundleFreshnessRepo();
    const missingAttestation = readFixtureAttestation(missing);
    missingAttestation.inputs = missingAttestation.inputs.filter(
      (input) => input.path !== "apps/cli/src/index.ts"
    );
    missingAttestation.inputSetSha256 = sha256(JSON.stringify(missingAttestation.inputs));
    overwriteFixtureAttestation(missing, missingAttestation);
    expect(inspectFixture(missing)).toMatchObject({ current: false, stale: true });

    const extra = makeBundleFreshnessRepo();
    const extraAttestation = readFixtureAttestation(extra);
    const extraPath = "apps/cli/src/unused.ts";
    writeFileSync(join(extra.root, ...extraPath.split("/")), "export const unused = true;\n", "utf8");
    extraAttestation.inputs.push(attestationInput(extra.root, extraPath));
    extraAttestation.inputs.sort((left, right) => left.path < right.path ? -1 : left.path > right.path ? 1 : 0);
    extraAttestation.inputSetSha256 = sha256(JSON.stringify(extraAttestation.inputs));
    overwriteFixtureAttestation(extra, extraAttestation);
    expect(inspectFixture(extra)).toMatchObject({ current: false, stale: true });

    const changed = makeBundleFreshnessRepo();
    writeFileSync(changed.sourcePath, "export const bundled = false;\n");
    const changedInfo = inspectFixture(changed);
    expect(changedInfo).toMatchObject({ current: false, stale: true, sourceDirty: true });
    expect(changedInfo.sourceInputsCurrent).toBe(false);
    expect(changedInfo.sourceDirtyPaths).toContain("apps/cli/src/index.ts");
  });

  it("fails closed for partial publication", () => {
    const partial = makeBundleFreshnessRepo();
    writeFileSync(partial.bundlePath, `${readFileSync(partial.bundlePath, "utf8")}\n// partial replacement\n`);
    const partialInfo = inspectFixture(partial);
    expect(partialInfo.current).toBe(false);
    expect(partialInfo.stale).toBe(true);
    expect(partialInfo.warning).toMatch(/bundle.*digest/i);
  });

  it.skipIf(!canCreateFileSymlink())(`fails closed for a symlinked bundle artifact${fileSymlinkSkip}`, () => {
    const symlinked = makeBundleFreshnessRepo();
    const target = `${symlinked.bundlePath}.target`;
    renameSync(symlinked.bundlePath, target);
    symlinkSync(target, symlinked.bundlePath);
    expect(lstatSync(symlinked.bundlePath).isSymbolicLink()).toBe(true);
    const symlinkInfo = inspectFixture(symlinked);
    expect(symlinkInfo.current).toBe(false);
    expect(symlinkInfo.stale).toBe(true);
    expect(symlinkInfo.attestationStatus).toBe("unsafe");
    expect(symlinkInfo.warning).toMatch(/bundle or attestation is unsafe/i);
  });

  it("surfaces a tampered bundle warning in doctor JSON", async () => {
    const original = readFileSync(bundlePath, "utf8");
    const staleCommit = "0".repeat(40);
    const staleBundle = original.replace(
      /SERAI_HUB_CLI_BUNDLE_COMMIT:[0-9a-f]{40}/,
      `SERAI_HUB_CLI_BUNDLE_COMMIT:${staleCommit}`
    );
    expect(staleBundle).not.toBe(original);
    writeFileSync(bundlePath, staleBundle);
    try {
      const home = makeTempDir("serai-cli-bundle-stale-doctor-home-");
      const storeDir = makeTempDir("serai-cli-bundle-stale-doctor-store-");
      const result = await runBundleDoctor([
        "--homeDir",
        home,
        "--projectRoot",
        workspaceRoot,
        "--surfaces",
        "codex",
        "--json"
      ], {
        SERAI_STORE_PATH: join(storeDir, "store.jsonl")
      });
      expect(result.stderr).toBe("");
      expectNoHostProcessRestartReason(result.stdout);
      expect(result.stdout).toContain("hub CLI bundle digest does not match its attestation");
      const parsed = JSON.parse(result.stdout) as { cliBundle?: ReturnType<typeof inspectHubCliBundle> };
      expect(parsed.cliBundle?.stale).toBe(true);
      expect(parsed.cliBundle?.current).toBe(false);
      expect(parsed.cliBundle?.attestationStatus).toBe("bundle-mismatch");
    } finally {
      writeFileSync(bundlePath, original);
    }
  });

  it("pins provenance markers and dynamic-import dispositions in the built file", () => {
    const source = readFileSync(bundlePath, "utf8");
    expect(source).toMatch(/SERAI_HUB_CLI_BUNDLE_COMMIT:[0-9a-f]{40}/);
    expect(source).toMatch(/SERAI_HUB_CLI_BUNDLE_BUILT_AT:\d{4}-\d{2}-\d{2}T/);
    expect(source).toContain("SERAI_HUB_CLI_DYNAMIC_IMPORT_DISPOSITIONS_B64:");
    expect(source).toContain("SERAI_HERMES_PROBE_ASSET_MANIFEST_B64:");
    expect(source).toContain("serai-cli-mcp-bridge");
    expect(HUB_CLI_DYNAMIC_IMPORT_DISPOSITIONS.map((item) => item.source)).toEqual(expect.arrayContaining([
      "apps/cli/src/bench/run.ts loadBenchModule()",
      "apps/cli/src/mcp-serve.ts importMcpServer()",
      "apps/cli/src/hub-hook.ts runtimeStoreForCommand()"
    ]));
  });

  it("fails closed when the attested source root cannot be read", () => {
    const emptyDir = makeTempDir("serai-cli-bundle-no-git-");
    const info = inspectHubCliBundle(emptyDir, cliRoot);
    expect(info.present).toBe(true);
    expect(info.currentHead).toBeNull();
    expect(info.current).toBe(false);
    expect(info.stale).toBe(true);
  });

  it("throws an explicit workspace-runtime message for external dynamic imports", () => {
    expect(() => {
      throw hubCliBundleExternalRuntimeError("skill reflection", "packages/core/dist/skill-reflection.js", new Error("missing export"));
    }).toThrow(/skill reflection requires the workspace runtime .*packages\/core\/dist\/skill-reflection\.js.*missing export/);
  });
});
