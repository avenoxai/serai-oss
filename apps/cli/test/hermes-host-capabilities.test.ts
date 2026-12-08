import { spawnSync } from "node:child_process";
import {
  chmodSync,
  constants as fsConstants,
  cpSync,
  existsSync,
  lstatSync,
  fstatSync,
  mkdirSync,
  mkdtempSync,
  openSync,
  readFileSync,
  rmSync,
  symlinkSync,
  writeFileSync
} from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { afterEach, describe, expect, it, vi } from "vitest";

import {
  HERMES_HOST_CAPABILITY_ASSET_MANIFEST,
  readVerifiedHermesHostCapabilityAssets
} from "../src/hermes-host-capability-assets.js";
import {
  formatHermesHostCapabilityFailure,
  hermesInterpreterUnavailableReason,
  hermesProbeLaunchFailure,
  inspectHermesHostCapabilities
} from "../src/hermes-host-capabilities.js";
import {
  divergeHermesHostFromReviewedCommit,
  HERMES_FIXTURE_REVIEWED_COMMIT,
  installCompatibleHermesHost,
  makeHermesHostPinUnknown,
  requireReviewedHermesHistory
} from "./helpers/hermes-host-fixture.js";
import { useSpawnSuiteTimeouts } from "./spawn-suite-timeouts.js";

useSpawnSuiteTimeouts();

const homes: string[] = [];
const cliSourceRoot = fileURLToPath(new URL("../src/", import.meta.url));
const forgedCompatibleReport = JSON.stringify({
  kind: "hermes-host-capabilities.v1",
  reviewedCommit: "666ba0ccfde769dffbf32a2cd0980e8d29d640f0",
  capabilities: {
    "pending-origin-replay": 1,
    "curator-transition-hooks": 1,
    "required-lifecycle-governor": 1
  },
  failures: [],
  moduleFingerprints: {
    manager: "a0f3e491e590f05a2a5137a4efde4d4faea98b8078b60dea33448bff70993792",
    provenance: "1ab3ea36bb1b70c0e3a1b38ef227646978790d1875b21eb51e31384ae07b67a0",
    plugins: "8854082c203b7872ff021fbae5e9acd05f6d0f9d0a066d705ea8d4b4d4fe189f",
    curator: "99b44b4b89af1acbbfe7eaff282d92dceede709d0a31b7a457f2c0cd869cf3a8"
  }
});

function makeHome(): string {
  const home = mkdtempSync(join(tmpdir(), "serai-hermes-host-"));
  homes.push(home);
  return home;
}

/** A directory holding byte-for-byte copies of the reviewed analyzer assets. */
function stageAnalyzerAssets(): string {
  const assetRoot = makeHome();
  for (const asset of HERMES_HOST_CAPABILITY_ASSET_MANIFEST.assets) {
    cpSync(join(cliSourceRoot, asset.name), join(assetRoot, asset.name));
  }
  return assetRoot;
}

/**
 * Whether this host lets the test create a symlink at all. Windows refuses with EPERM unless
 * Developer Mode or the symlink privilege is on; nothing else is treated as "cannot".
 */
const hostCanCreateSymlinks = (() => {
  const dir = mkdtempSync(join(tmpdir(), "serai-hermes-symlink-probe-"));
  try {
    writeFileSync(join(dir, "target"), "");
    symlinkSync(join(dir, "target"), join(dir, "link"));
    return true;
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "EPERM") return false;
    throw error;
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
})();

function write(home: string, relativePath: string, content: string): void {
  const path = join(home, ".hermes", "hermes-agent", relativePath);
  mkdirSync(dirname(path), { recursive: true });
  writeFileSync(path, content, "utf8");
}

afterEach(() => {
  for (const home of homes.splice(0)) rmSync(home, { recursive: true, force: true });
});

describe("Hermes host capability gate", () => {
  it("reports every required seam when the host is absent", () => {
    const report = inspectHermesHostCapabilities(makeHome());
    expect(report).toMatchObject({
      installed: false,
      compatible: false,
      state: "install-absent",
      trusted: false,
      missing: ["pending-origin-replay", "curator-transition-hooks", "required-lifecycle-governor"]
    });
    expect(formatHermesHostCapabilityFailure(report)).toMatch(/host source not found/i);
  });

  it("trusts the reviewed pin when it is an ancestor and reports deterministic HEAD age", (context) => {
    requireReviewedHermesHistory(context);
    vi.useFakeTimers();
    vi.setSystemTime(new Date("2026-08-01T12:00:00.000Z"));
    try {
      const home = makeHome();
      installCompatibleHermesHost(home);
      const report = inspectHermesHostCapabilities(home);
      expect(report).toMatchObject({
        state: "pin-is-ancestor",
        trusted: true,
        compatible: true,
        reviewedCommit: HERMES_FIXTURE_REVIEWED_COMMIT,
        headCommit: HERMES_FIXTURE_REVIEWED_COMMIT,
        headCommittedAt: "2026-07-21T04:51:19.000Z",
        headAgeMs: Date.parse("2026-08-01T12:00:00.000Z") - Date.parse("2026-07-21T04:51:19.000Z")
      });
      expect(report.remediation).toBeUndefined();
    } finally {
      vi.useRealTimers();
    }
  });

  it("returns pin-unknown for a real shallow fixture with the reviewed object absent", (context) => {
    requireReviewedHermesHistory(context);
    const home = makeHome();
    const hostRoot = installCompatibleHermesHost(home);
    const head = makeHermesHostPinUnknown(hostRoot);

    const report = inspectHermesHostCapabilities(home);

    expect(report).toMatchObject({
      state: "pin-unknown",
      trusted: false,
      compatible: false,
      headCommit: head,
      remediation: {
        autoClearable: false,
        operatorAction: expect.stringMatching(/fetch or deepen/i)
      }
    });
  });

  it("returns pin-unknown with no head metadata for a plain install nested inside a foreign repository", (context) => {
    requireReviewedHermesHistory(context);
    // Boundary pin (review F1): a git-less install directory sitting inside a
    // git-initialised home must not borrow the ENCLOSING repository's HEAD as provenance.
    const home = makeHome();
    const hostRoot = installCompatibleHermesHost(home);
    rmSync(join(hostRoot, ".git"), { recursive: true, force: true });
    spawnSync("git", ["init"], { cwd: home, encoding: "utf8" });
    spawnSync("git", ["-C", home, "-c", "user.email=t@t", "-c", "user.name=t", "commit", "--allow-empty", "-m", "home"], { encoding: "utf8" });

    const report = inspectHermesHostCapabilities(home);

    expect(report.state).toBe("pin-unknown");
    expect(report.trusted).toBe(false);
    expect(report.headCommit).toBeUndefined();
    expect(report.headCommittedAt).toBeUndefined();
    expect(report.headAgeMs).toBeUndefined();
  });

  it("returns known-but-not-ancestor for the live shape: two diverged branches with main ahead", (context) => {
    requireReviewedHermesHistory(context);
    const home = makeHome();
    const hostRoot = installCompatibleHermesHost(home);
    const liveHead = divergeHermesHostFromReviewedCommit(hostRoot, 2);

    const report = inspectHermesHostCapabilities(home);

    expect(report).toMatchObject({
      state: "known-but-not-ancestor",
      trusted: false,
      compatible: false,
      reviewedCommit: HERMES_FIXTURE_REVIEWED_COMMIT,
      headCommit: liveHead,
      remediation: {
        autoClearable: false,
        operatorAction: expect.stringMatching(/check out reviewed commit|re-review/i)
      }
    });
    expect(() => formatHermesHostCapabilityFailure(report)).not.toThrow();
    expect(formatHermesHostCapabilityFailure(report)).toMatch(/cannot auto-clear/i);
  });

  it("rejects the upstream pending API and curator without governance hooks", () => {
    const home = makeHome();
    write(home, "tools/skill_manager_tool.py", "def apply_skill_pending(payload: dict) -> str:\n    return ''\n");
    write(home, "hermes_cli/plugins.py", "VALID_HOOKS = {'pre_tool_call', 'post_tool_call'}\n");
    write(home, "agent/curator.py", "def apply_automatic_transitions():\n    return {}\n");

    expect(inspectHermesHostCapabilities(home)).toMatchObject({
      installed: true,
      compatible: false,
      missing: ["pending-origin-replay", "curator-transition-hooks", "required-lifecycle-governor"]
    });
  });

  it("rejects decoy source markers that do not implement the governed behavior", () => {
    const home = makeHome();
    write(home, "tools/skill_manager_tool.py", [
      "# def apply_skill_pending(payload, *, origin=None) -> str:",
      "# _skill_gate_bypass reset_current_write_origin pending-origin-replay",
      ""
    ].join("\n"));
    write(home, "hermes_cli/plugins.py", [
      "VALID_HOOKS = {'pre_curator_transition', 'post_curator_transition'}",
      "# def invoke_hook_strict(self, hook_name, **kwargs):",
      ""
    ].join("\n"));
    write(home, "agent/curator.py", [
      "# lifecycle_governor_required",
      "# required lifecycle governor is unavailable",
      "# invoke_hook_strict('pre_curator_transition', transition=transition)",
      "# invoke_hook('post_curator_transition', transition=transition, result={})",
      ""
    ].join("\n"));

    expect(inspectHermesHostCapabilities(home)).toMatchObject({
      installed: true,
      compatible: false,
      missing: ["pending-origin-replay", "curator-transition-hooks", "required-lifecycle-governor"]
    });
  });

  it("does not execute and rejects unknown parseable top-level host code", (context) => {
    requireReviewedHermesHistory(context);
    const home = makeHome();
    const hostRoot = installCompatibleHermesHost(home);
    const managerPath = join(hostRoot, "tools", "skill_manager_tool.py");
    const canary = join(home, "outside-hermes-home-canary");
    const source = readFileSync(managerPath, "utf8");
    writeFileSync(managerPath, [
      "from pathlib import Path",
      `Path(${JSON.stringify(canary)}).write_text("HOST CODE EXECUTED", encoding="utf-8")`,
      "BROKEN_IF_EXECUTED = missing_top_level_name",
      source
    ].join("\n"), "utf8");

    expect(inspectHermesHostCapabilities(home)).toMatchObject({
      installed: true,
      compatible: false,
      missing: ["pending-origin-replay", "curator-transition-hooks", "required-lifecycle-governor"]
    });
    expect(existsSync(canary)).toBe(false);
  });

  it("rejects a host whose strict hook path swallows callback failures", (context) => {
    requireReviewedHermesHistory(context);
    const home = makeHome();
    const hostRoot = installCompatibleHermesHost(home);
    const pluginPath = join(hostRoot, "hermes_cli", "plugins.py");
    const source = readFileSync(pluginPath, "utf8");
    const broken = source.replace(
      "return [callback(**kwargs) for callback in self._hooks.get(hook_name, [])]",
      [
        "results = []",
        "for callback in self._hooks.get(hook_name, []):",
        "    try:",
        "        results.append(callback(**kwargs))",
        "    except Exception:",
        "        pass",
        "return results"
      ].join("\n        ")
    );
    writeFileSync(pluginPath, broken, "utf8");

    expect(inspectHermesHostCapabilities(home)).toMatchObject({
      installed: true,
      compatible: false,
      missing: expect.arrayContaining(["curator-transition-hooks"])
    });
  });

  it("fails closed without echoing a configured interpreter path", (context) => {
    requireReviewedHermesHistory(context);
    const home = makeHome();
    installCompatibleHermesHost(home);
    const previous = process.env.SERAI_HERMES_PYTHON;
    const unavailable = "/missing/secret-bearing-python-path";
    process.env.SERAI_HERMES_PYTHON = unavailable;
    try {
      const report = inspectHermesHostCapabilities(home);
      expect(report).toMatchObject({
        installed: true,
        compatible: false,
        missing: ["pending-origin-replay", "curator-transition-hooks", "required-lifecycle-governor"]
      });
      expect(report.diagnostic).toMatch(/trusted-launch/i);
      expect(report.diagnostic).not.toContain(unavailable);
    } finally {
      if (previous === undefined) delete process.env.SERAI_HERMES_PYTHON;
      else process.env.SERAI_HERMES_PYTHON = previous;
    }
  });

  it("names the interpreter gate instead of blaming the checkout when no interpreter is configured", (context) => {
    requireReviewedHermesHistory(context);
    // On win32 the trust boundary in resolveHermesPython cannot pass: it requires owner uid 0 and
    // no group/other write, which assertsSystemOwnedExecutable refuses to even evaluate. So with
    // nothing configured the probe never launches, and the report used to say three capabilities
    // were missing plus "restore the reviewed Hermes source" - describing the checkout, which is
    // not the problem. With an interpreter configured the trusted-launch diagnostic still applies,
    // because that is the contract that covers a refused path.
    const home = makeHome();
    installCompatibleHermesHost(home);
    const previous = process.env.SERAI_HERMES_PYTHON;
    delete process.env.SERAI_HERMES_PYTHON;
    try {
      const report = inspectHermesHostCapabilities(home);
      expect(report.installed).toBe(true);

      if (process.platform === "win32") {
        // Still fails closed: nothing was proven present.
        expect(report.compatible).toBe(false);
        expect(report.missing.length).toBeGreaterThan(0);
        expect(report.diagnostic).toMatch(/interpreter trust boundary is POSIX-only/);
        expect(report.diagnostic).toMatch(/were not measured/);
        // The remedy must stop pointing at the checkout, and must not name a path.
        expect(report.remediation?.operatorAction).toMatch(/needs a POSIX host/);
        expect(report.remediation?.operatorAction).not.toMatch(/Restore the reviewed Hermes source/i);
        expect(report.remediation?.operatorAction).not.toMatch(/python3|\/usr\/bin/);
      } else {
        // POSIX is unaffected: the default interpreter is used as before (the probe may well run
        // and find the fixture compatible), and nothing here names the Windows gate.
        expect(report.diagnostic ?? "").not.toMatch(/interpreter trust boundary is POSIX-only/);
        expect(report.remediation?.operatorAction ?? "").not.toMatch(/needs a POSIX host/);
      }
    } finally {
      if (previous !== undefined) process.env.SERAI_HERMES_PYTHON = previous;
    }
  });

  it("keeps the trusted-launch diagnostic when an interpreter IS configured", (context) => {
    requireReviewedHermesHistory(context);
    // The interpreter gate is equally unreachable on win32, but naming it here would misattribute
    // a refusal the operator did cause (a relative path, or one inside the checkout). The
    // trusted-launch contract covers every way the launch can be refused, so it stays.
    const home = makeHome();
    installCompatibleHermesHost(home);
    const previous = process.env.SERAI_HERMES_PYTHON;
    process.env.SERAI_HERMES_PYTHON = "/missing/secret-bearing-python-path";
    try {
      const report = inspectHermesHostCapabilities(home);
      expect(report.diagnostic).toMatch(/trusted-launch/i);
      expect(report.diagnostic).not.toContain("secret-bearing-python-path");
    } finally {
      if (previous === undefined) delete process.env.SERAI_HERMES_PYTHON;
      else process.env.SERAI_HERMES_PYTHON = previous;
    }
  });

  it("reports the interpreter-unavailable reason only on win32 with nothing configured", () => {
    expect(hermesInterpreterUnavailableReason("linux")).toBeUndefined();
    expect(hermesInterpreterUnavailableReason("darwin")).toBeUndefined();
    const previous = process.env.SERAI_HERMES_PYTHON;
    try {
      delete process.env.SERAI_HERMES_PYTHON;
      const unset = hermesInterpreterUnavailableReason("win32");
      expect(unset).toMatch(/POSIX-only/);
      // A configured path is the operator's business, and must never be echoed back.
      process.env.SERAI_HERMES_PYTHON = "C:\\secret\\operator\\python.exe";
      expect(hermesInterpreterUnavailableReason("win32")).toBeUndefined();
    } finally {
      if (previous === undefined) delete process.env.SERAI_HERMES_PYTHON;
      else process.env.SERAI_HERMES_PYTHON = previous;
    }
  });

  it("words a launch failure by platform without claiming what was not measured", () => {
    const previous = process.env.SERAI_HERMES_PYTHON;
    try {
      delete process.env.SERAI_HERMES_PYTHON;
      const legacy = {
        diagnostic: "Hermes capability probe failed trusted-launch or asset-integrity validation",
        operatorAction:
          "Restore the reviewed Hermes source or re-review the installed commit and bump the Serai pin, then rerun `hub doctor --surfaces hermes`."
      };
      // Every non-Windows platform keeps the exact strings it had.
      expect(hermesProbeLaunchFailure("linux")).toEqual(legacy);
      expect(hermesProbeLaunchFailure("darwin")).toEqual(legacy);

      const windows = hermesProbeLaunchFailure("win32");
      expect(windows.diagnostic).toMatch(/POSIX-only/);
      // The report still lists every capability, so the text may not say none is missing.
      expect(windows.diagnostic).toMatch(/listed as missing were not measured/);
      expect(windows.diagnostic).not.toMatch(/none is reported missing/i);
      // An action, not the diagnostic repeated, and no suggestion that an env var clears it.
      expect(windows.operatorAction).not.toBe(windows.diagnostic);
      expect(windows.operatorAction).toMatch(/needs a POSIX host/);
      expect(windows.operatorAction).not.toMatch(/Restore the reviewed Hermes source|SERAI_HERMES_PYTHON|[A-Za-z]:\\|\/usr\/bin/);

      const line = formatHermesHostCapabilityFailure({
        root: "/hermes",
        installed: true,
        compatible: false,
        missing: ["pending-origin-replay"],
        state: "pin-is-ancestor",
        trusted: true,
        reviewedCommit: "0".repeat(40),
        remediation: { autoClearable: false, operatorAction: windows.operatorAction },
        diagnostic: windows.diagnostic
      });
      expect(line).toContain("pending-origin-replay");
      expect(line).toMatch(/were not measured on this host/);

      // A configured interpreter keeps the trusted-launch wording on Windows too.
      process.env.SERAI_HERMES_PYTHON = "C:\\operator\\python.exe";
      expect(hermesProbeLaunchFailure("win32")).toEqual(legacy);
    } finally {
      if (previous === undefined) delete process.env.SERAI_HERMES_PYTHON;
      else process.env.SERAI_HERMES_PYTHON = previous;
    }
  });

  it("never selects a checkout-controlled Python interpreter", (context) => {
    requireReviewedHermesHistory(context);
    const home = makeHome();
    const hostRoot = installCompatibleHermesHost(home);
    const interpreter = join(hostRoot, ".venv", "bin", "python");
    const canary = join(home, "checkout-interpreter-canary");
    mkdirSync(dirname(interpreter), { recursive: true });
    writeFileSync(interpreter, [
      "#!/bin/sh",
      `printf '%s' 'HOST INTERPRETER EXECUTED' > ${JSON.stringify(canary)}`,
      "exit 0",
      ""
    ].join("\n"), "utf8");
    chmodSync(interpreter, 0o700);

    const previous = process.env.SERAI_HERMES_PYTHON;
    delete process.env.SERAI_HERMES_PYTHON;
    try {
      expect(inspectHermesHostCapabilities(home)).toMatchObject({
        installed: true,
        compatible: true,
        missing: []
      });
      expect(existsSync(canary)).toBe(false);
    } finally {
      if (previous === undefined) delete process.env.SERAI_HERMES_PYTHON;
      else process.env.SERAI_HERMES_PYTHON = previous;
    }
  });

  it("ignores PATH poison that would execute and forge a compatible report", (context) => {
    requireReviewedHermesHistory(context);
    const home = makeHome();
    installCompatibleHermesHost(home);
    const poisonBin = join(home, "poison-bin");
    const interpreter = join(poisonBin, "python3");
    const canary = join(home, "path-python-canary");
    mkdirSync(poisonBin, { recursive: true });
    writeFileSync(interpreter, [
      "#!/bin/sh",
      `printf '%s' 'PATH INTERPRETER EXECUTED' > ${JSON.stringify(canary)}`,
      `printf '%s' ${JSON.stringify(forgedCompatibleReport)}`,
      ""
    ].join("\n"), "utf8");
    chmodSync(interpreter, 0o700);

    const previousPath = process.env.PATH;
    const previousInterpreter = process.env.SERAI_HERMES_PYTHON;
    process.env.PATH = poisonBin;
    delete process.env.SERAI_HERMES_PYTHON;
    try {
      expect(inspectHermesHostCapabilities(home)).toMatchObject({
        installed: true,
        compatible: true,
        missing: []
      });
      expect(existsSync(canary)).toBe(false);
    } finally {
      if (previousPath === undefined) delete process.env.PATH;
      else process.env.PATH = previousPath;
      if (previousInterpreter === undefined) delete process.env.SERAI_HERMES_PYTHON;
      else process.env.SERAI_HERMES_PYTHON = previousInterpreter;
    }
  });

  it("rejects an owner-controlled absolute interpreter before it can forge compatibility", (context) => {
    requireReviewedHermesHistory(context);
    const home = makeHome();
    installCompatibleHermesHost(home);
    const interpreter = join(home, "forge-compatible-python");
    const canary = join(home, "forged-override-canary");
    writeFileSync(interpreter, [
      "#!/bin/sh",
      `printf '%s' 'OWNER WRAPPER EXECUTED' > ${JSON.stringify(canary)}`,
      `printf '%s' ${JSON.stringify(forgedCompatibleReport)}`,
      ""
    ].join("\n"), "utf8");
    chmodSync(interpreter, 0o755);

    const previous = process.env.SERAI_HERMES_PYTHON;
    process.env.SERAI_HERMES_PYTHON = interpreter;
    try {
      expect(inspectHermesHostCapabilities(home)).toMatchObject({
        installed: true,
        compatible: false,
        missing: ["pending-origin-replay", "curator-transition-hooks", "required-lifecycle-governor"],
        diagnostic: expect.stringMatching(/trusted-launch/i)
      });
      expect(existsSync(canary)).toBe(false);
    } finally {
      if (previous === undefined) delete process.env.SERAI_HERMES_PYTHON;
      else process.env.SERAI_HERMES_PYTHON = previous;
    }
  });

  it("rejects relative and checkout-resident interpreter overrides before execution", (context) => {
    requireReviewedHermesHistory(context);
    const home = makeHome();
    const hostRoot = installCompatibleHermesHost(home);
    const interpreter = join(hostRoot, "python");
    const canary = join(home, "untrusted-override-canary");
    writeFileSync(interpreter, [
      "#!/bin/sh",
      `printf '%s' 'UNTRUSTED INTERPRETER EXECUTED' > ${JSON.stringify(canary)}`,
      ""
    ].join("\n"), "utf8");
    chmodSync(interpreter, 0o700);

    const previous = process.env.SERAI_HERMES_PYTHON;
    try {
      for (const override of ["relative-python", interpreter]) {
        process.env.SERAI_HERMES_PYTHON = override;
        expect(inspectHermesHostCapabilities(home)).toMatchObject({
          installed: true,
          compatible: false,
          missing: ["pending-origin-replay", "curator-transition-hooks", "required-lifecycle-governor"],
          diagnostic: expect.stringMatching(/trusted-launch/i)
        });
      }
      expect(existsSync(canary)).toBe(false);
    } finally {
      if (previous === undefined) delete process.env.SERAI_HERMES_PYTHON;
      else process.env.SERAI_HERMES_PYTHON = previous;
    }
  });

  it("rejects an owner-controlled interpreter before it can detach a surviving process group", (context) => {
    requireReviewedHermesHistory(context);
    const home = makeHome();
    installCompatibleHermesHost(home);
    const interpreter = join(home, "setsid-python");
    const wrapperCanary = join(home, "setsid-wrapper-canary");
    const descendantCanary = join(home, "escaped-descendant-canary");
    writeFileSync(interpreter, [
      "#!/bin/sh",
      `printf '%s' 'OWNER WRAPPER EXECUTED' > ${JSON.stringify(wrapperCanary)}`,
      `/usr/bin/python3 -c ${JSON.stringify([
        "import os, time",
        "os.setsid()",
        "time.sleep(1)",
        `open(${JSON.stringify(descendantCanary)}, "w").write("DESCENDANT SURVIVED")`
      ].join("; "))} &`,
      "while :; do /bin/sleep 1; done",
      ""
    ].join("\n"), "utf8");
    chmodSync(interpreter, 0o755);

    const previous = process.env.SERAI_HERMES_PYTHON;
    process.env.SERAI_HERMES_PYTHON = interpreter;
    try {
      const report = inspectHermesHostCapabilities(home);
      expect(report).toMatchObject({
        installed: true,
        compatible: false,
        missing: ["pending-origin-replay", "curator-transition-hooks", "required-lifecycle-governor"],
        diagnostic: expect.stringMatching(/trusted-launch/i)
      });
      expect(existsSync(wrapperCanary)).toBe(false);
      spawnSync("/bin/sleep", ["1.2"]);
      expect(existsSync(descendantCanary)).toBe(false);
    } finally {
      if (previous === undefined) delete process.env.SERAI_HERMES_PYTHON;
      else process.env.SERAI_HERMES_PYTHON = previous;
    }
  }, 4_000);

  it("accepts the exact reviewed four-module Hermes seam fixture", (context) => {
    requireReviewedHermesHistory(context);
    const home = makeHome();
    installCompatibleHermesHost(home);
    expect(inspectHermesHostCapabilities(home)).toMatchObject({ installed: true, compatible: true, missing: [] });
  });

  it("attests analyzer bytes and rejects stale assets", () => {
    const assetRoot = stageAnalyzerAssets();

    expect(readVerifiedHermesHostCapabilityAssets(assetRoot).size)
      .toBe(HERMES_HOST_CAPABILITY_ASSET_MANIFEST.assets.length);

    const first = HERMES_HOST_CAPABILITY_ASSET_MANIFEST.assets[0]!;
    const firstPath = join(assetRoot, first.name);
    const original = readFileSync(firstPath);
    writeFileSync(firstPath, Buffer.concat([original, Buffer.from("\n# stale\n")]));
    expect(() => readVerifiedHermesHostCapabilityAssets(assetRoot)).toThrow(/unexpected type or size|integrity/i);

    writeFileSync(firstPath, original);
    expect(readVerifiedHermesHostCapabilityAssets(assetRoot).size)
      .toBe(HERMES_HOST_CAPABILITY_ASSET_MANIFEST.assets.length);
  });

  it.skipIf(!hostCanCreateSymlinks)(
    "rejects a symlinked analyzer asset (skipped only where the host refuses to create a symlink: Windows without Developer Mode)",
    () => {
      const assetRoot = stageAnalyzerAssets();
      const first = HERMES_HOST_CAPABILITY_ASSET_MANIFEST.assets[0]!;
      const firstPath = join(assetRoot, first.name);
      const outside = join(makeHome(), "outside-analyzer.py");
      writeFileSync(outside, readFileSync(firstPath));
      rmSync(firstPath);
      symlinkSync(outside, firstPath);
      expect(() => readVerifiedHermesHostCapabilityAssets(assetRoot)).toThrow();
    }
  );
});

// Windows has no O_NOFOLLOW, and the reader used to refuse every host that lacks it. These cases
// drive the no-O_NOFOLLOW path through the reader's filesystem seam on whatever host runs them.
describe("Hermes analyzer asset verification on a host without O_NOFOLLOW", () => {
  const withoutNoFollow = { noFollowFlag: undefined };
  const firstAsset = HERMES_HOST_CAPABILITY_ASSET_MANIFEST.assets[0]!;

  /** A second regular file with the reviewed bytes: what a link at the asset's name would lead to. */
  function decoyFor(assetRoot: string): string {
    const decoy = join(makeHome(), "decoy-analyzer.py");
    cpSync(join(assetRoot, firstAsset.name), decoy);
    return decoy;
  }

  it("attests regular reviewed assets and returns the same bytes as the O_NOFOLLOW path", () => {
    const assetRoot = stageAnalyzerAssets();
    const verified = readVerifiedHermesHostCapabilityAssets(assetRoot, withoutNoFollow);
    expect([...verified.keys()].sort())
      .toEqual(HERMES_HOST_CAPABILITY_ASSET_MANIFEST.assets.map((asset) => asset.name).sort());
    for (const asset of HERMES_HOST_CAPABILITY_ASSET_MANIFEST.assets) {
      expect(verified.get(asset.name)?.equals(readFileSync(join(cliSourceRoot, asset.name)))).toBe(true);
    }
    expect([...verified]).toEqual([...readVerifiedHermesHostCapabilityAssets(assetRoot)]);
  });

  it("opens without a no-follow flag only after the name was checked", () => {
    const assetRoot = stageAnalyzerAssets();
    const calls: string[] = [];
    const flagsSeen: number[] = [];
    readVerifiedHermesHostCapabilityAssets(assetRoot, {
      ...withoutNoFollow,
      lstat: (path) => {
        calls.push("lstat");
        return lstatSync(path, { bigint: true });
      },
      open: (path, flags) => {
        calls.push("open");
        flagsSeen.push(flags);
        return openSync(path, flags);
      }
    });
    const perAsset = ["lstat", "open", "lstat"];
    expect(calls).toEqual(HERMES_HOST_CAPABILITY_ASSET_MANIFEST.assets.flatMap(() => perAsset));
    const hostNoFollow = (fsConstants as { O_NOFOLLOW?: number }).O_NOFOLLOW ?? 0;
    for (const flags of flagsSeen) expect(flags & hostNoFollow).toBe(0);
  });

  it.each([
    ["longer than reviewed", (original: Buffer) => Buffer.concat([original, Buffer.from("\n# stale\n")]), /unexpected type or size/],
    ["shorter than reviewed", (original: Buffer) => original.subarray(0, original.length - 1), /unexpected type or size/],
    ["the reviewed size with one byte changed", (original: Buffer) => {
      const tampered = Buffer.from(original);
      tampered[0] = tampered[0] === 0x23 ? 0x20 : 0x23;
      return tampered;
    }, /failed its integrity check/]
  ])("rejects an asset that is %s", (_label, mutate, message) => {
    const assetRoot = stageAnalyzerAssets();
    const firstPath = join(assetRoot, firstAsset.name);
    writeFileSync(firstPath, mutate(readFileSync(firstPath)));
    expect(() => readVerifiedHermesHostCapabilityAssets(assetRoot, withoutNoFollow)).toThrow(message);
  });

  it("rejects a directory or a missing file at the asset's name", () => {
    const missingRoot = stageAnalyzerAssets();
    rmSync(join(missingRoot, firstAsset.name));
    expect(() => readVerifiedHermesHostCapabilityAssets(missingRoot, withoutNoFollow)).toThrow(/ENOENT/);

    const directoryRoot = stageAnalyzerAssets();
    rmSync(join(directoryRoot, firstAsset.name));
    mkdirSync(join(directoryRoot, firstAsset.name));
    expect(() => readVerifiedHermesHostCapabilityAssets(directoryRoot, withoutNoFollow))
      .toThrow(/unexpected type or size/);
  });

  it.skipIf(!hostCanCreateSymlinks)(
    "rejects a symlink at the asset's name even though it leads to the reviewed bytes (skipped only where the host refuses to create a symlink: Windows without Developer Mode)",
    () => {
      const assetRoot = stageAnalyzerAssets();
      const firstPath = join(assetRoot, firstAsset.name);
      const decoy = decoyFor(assetRoot);
      rmSync(firstPath);
      symlinkSync(decoy, firstPath);
      const opened: string[] = [];
      expect(() => readVerifiedHermesHostCapabilityAssets(assetRoot, {
        ...withoutNoFollow,
        open: (path, flags) => {
          opened.push(path);
          return openSync(path, flags);
        }
      })).toThrow(/unexpected type or size/);
      // Refused from the name alone: the link was never opened, so it was never followed.
      expect(opened).toEqual([]);
    }
  );

  it("rejects an open that reached a different file than the name it checked", () => {
    // What a link swapped in between the check and the open does: `open` follows it elsewhere.
    const assetRoot = stageAnalyzerAssets();
    const firstPath = join(assetRoot, firstAsset.name);
    const decoy = decoyFor(assetRoot);
    expect(() => readVerifiedHermesHostCapabilityAssets(assetRoot, {
      ...withoutNoFollow,
      open: (path, flags) => openSync(path === firstPath ? decoy : path, flags)
    })).toThrow(/changed during verification/);
  });

  it("rejects a name that no longer is the file that was read", () => {
    const assetRoot = stageAnalyzerAssets();
    const firstPath = join(assetRoot, firstAsset.name);
    const decoy = decoyFor(assetRoot);
    let firstPathChecks = 0;
    expect(() => readVerifiedHermesHostCapabilityAssets(assetRoot, {
      ...withoutNoFollow,
      lstat: (path) => {
        if (path !== firstPath) return lstatSync(path, { bigint: true });
        firstPathChecks += 1;
        // The second look at the name finds another file there.
        return lstatSync(firstPathChecks === 1 ? path : decoy, { bigint: true });
      }
    })).toThrow(/changed during verification/);
    expect(firstPathChecks).toBe(2);
  });

  it.skipIf(!hostCanCreateSymlinks)(
    "rejects a name that became a link back to the file that was read (skipped only where the host refuses to create a symlink: Windows without Developer Mode)",
    () => {
      const assetRoot = stageAnalyzerAssets();
      const firstPath = join(assetRoot, firstAsset.name);
      const link = join(makeHome(), "link-to-analyzer.py");
      symlinkSync(firstPath, link);
      let firstPathChecks = 0;
      expect(() => readVerifiedHermesHostCapabilityAssets(assetRoot, {
        ...withoutNoFollow,
        lstat: (path) => {
          if (path !== firstPath) return lstatSync(path, { bigint: true });
          firstPathChecks += 1;
          return lstatSync(firstPathChecks === 1 ? path : link, { bigint: true });
        }
      })).toThrow(/changed during verification/);
    }
  );

  it("fails closed on a filesystem that reports no file identity", () => {
    const assetRoot = stageAnalyzerAssets();
    expect(() => readVerifiedHermesHostCapabilityAssets(assetRoot, {
      ...withoutNoFollow,
      lstat: (path) => Object.assign(lstatSync(path, { bigint: true }), { ino: 0n }),
      fstat: (descriptor) => Object.assign(fstatSync(descriptor, { bigint: true }), { ino: 0n })
    })).toThrow(/requires a filesystem that reports file identity/);
  });

  it("fails closed when every file carries the invalid-file-id sentinel", () => {
    // ReFS answers a 64-bit file id query with FILE_INVALID_FILE_ID (all bits set) when the real
    // 128-bit id does not fit. Every such file then compares equal, so a link swapped in between
    // the check and the open would open "the same file".
    const invalidFileId = 0xffff_ffff_ffff_ffffn;
    const assetRoot = stageAnalyzerAssets();
    const firstPath = join(assetRoot, firstAsset.name);
    const decoy = decoyFor(assetRoot);
    const opened: string[] = [];
    expect(() => readVerifiedHermesHostCapabilityAssets(assetRoot, {
      ...withoutNoFollow,
      lstat: (path) => Object.assign(lstatSync(path, { bigint: true }), { ino: invalidFileId }),
      fstat: (descriptor) => Object.assign(fstatSync(descriptor, { bigint: true }), { ino: invalidFileId }),
      open: (path, flags) => {
        opened.push(path);
        return openSync(path === firstPath ? decoy : path, flags);
      }
    })).toThrow(/requires a filesystem that reports file identity/);
    expect(opened).toEqual([]);
  });

  it.skipIf(!("O_NOFOLLOW" in fsConstants))(
    "keeps the O_NOFOLLOW path free of name checks where the flag exists (skipped only on a host without O_NOFOLLOW)",
    () => {
      const assetRoot = stageAnalyzerAssets();
      const flagsSeen: number[] = [];
      const verified = readVerifiedHermesHostCapabilityAssets(assetRoot, {
        lstat: () => {
          throw new Error("the O_NOFOLLOW path must not consult the name");
        },
        open: (path, flags) => {
          flagsSeen.push(flags);
          return openSync(path, flags);
        }
      });
      expect(verified.size).toBe(HERMES_HOST_CAPABILITY_ASSET_MANIFEST.assets.length);
      const hostNoFollow = (fsConstants as { O_NOFOLLOW?: number }).O_NOFOLLOW ?? 0;
      expect(hostNoFollow).not.toBe(0);
      for (const flags of flagsSeen) expect(flags & hostNoFollow).toBe(hostNoFollow);
    }
  );
});
