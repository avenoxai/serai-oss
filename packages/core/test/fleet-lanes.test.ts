import { win32 } from "node:path";
import { describe, expect, it } from "vitest";

import {
  assertFleetBatchLaneClaims,
  checkFleetLaneClaimPath,
  CODEX_FLEET_REASONING_EFFORTS,
  DEFAULT_CODEX_FLEET_MODEL,
  DEFAULT_CODEX_FLEET_PROVIDER_ADAPTER,
  DEFAULT_CODEX_FLEET_REASONING_EFFORT,
  FLEET_LANE_ROLES,
  fleetLaneClaimsMayOverlap,
  fleetLaneRoleIsReadOnly,
  fleetLaneRoleReasoningEffort,
  laneDiagnosticsWorkspaces,
  normalizeFleetLaneRole,
  planLaneDiagnostics,
  renderLaneDiagnosticsEntries,
  resolveFleetLanePolicy,
  validateFleetCompletionResult
} from "../src/fleet-lanes.js";

// G167: the completion contract demands a diagnostics array whose passed entries carry a
// command, a path-covering scope, and an evidenceRef — assembling that was fully manual.
describe("planLaneDiagnostics (G167)", () => {
  it("groups touched files by their owning workspace with a path-covering scope", () => {
    const plan = planLaneDiagnostics({
      touchedFiles: [
        "packages/core/src/war-room.ts",
        "packages/core/test/war-room.test.ts",
        "apps/cli/src/handlers/delegation.ts"
      ]
    });

    expect(plan.groups).toEqual([
      {
        packageName: "@serai/cli",
        scope: "apps/cli",
        command: "pnpm --filter @serai/cli test",
        files: ["apps/cli/src/handlers/delegation.ts"]
      },
      {
        packageName: "@serai/core",
        scope: "packages/core",
        command: "pnpm --filter @serai/core test",
        files: ["packages/core/src/war-room.ts", "packages/core/test/war-room.test.ts"]
      }
    ]);
    expect(plan.unmapped).toEqual([]);
  });

  it("dedupes, normalizes, and sorts the touched files", () => {
    const plan = planLaneDiagnostics({
      touchedFiles: ["packages/core/src/b.ts", "./packages/core/src/a.ts", "packages/core/src/b.ts"]
    });
    expect(plan.touchedFiles).toEqual(["packages/core/src/a.ts", "packages/core/src/b.ts"]);
    expect(plan.groups[0]!.files).toEqual(["packages/core/src/a.ts", "packages/core/src/b.ts"]);
  });

  it("reports files under no known workspace as unmapped instead of misattributing them", () => {
    const plan = planLaneDiagnostics({
      touchedFiles: ["docs/DB_PLAN.md", "supabase/migrations/0001.sql", "packages/core/src/a.ts"]
    });
    expect(plan.unmapped).toEqual(["docs/DB_PLAN.md", "supabase/migrations/0001.sql"]);
    expect(plan.groups.map((group) => group.packageName)).toEqual(["@serai/core"]);
  });

  it("returns an empty plan for no touched files", () => {
    expect(planLaneDiagnostics({ touchedFiles: [] })).toEqual({ touchedFiles: [], groups: [], unmapped: [] });
  });

  it("orders candidate workspaces deepest-path first so a nested workspace wins", () => {
    const paths = laneDiagnosticsWorkspaces().map((workspace) => workspace.path);
    expect(paths.length).toBeGreaterThan(1);
    for (let index = 1; index < paths.length; index += 1) {
      expect(paths[index - 1]!.length).toBeGreaterThanOrEqual(paths[index]!.length);
    }
  });
});

describe("renderLaneDiagnosticsEntries (G167)", () => {
  const plan = planLaneDiagnostics({ touchedFiles: ["packages/core/src/a.ts", "apps/cli/src/b.ts"] });

  it("emits entries validateFleetCompletionResult accepts once outcomes are supplied", () => {
    const entries = renderLaneDiagnosticsEntries(plan, {
      "@serai/core": { status: "passed", evidenceRef: ".serai/cache/lane-diagnostics/serai-core.log" },
      "@serai/cli": { status: "passed", evidenceRef: ".serai/cache/lane-diagnostics/serai-cli.log" }
    });

    const task = {
      id: "task_1",
      metadata: {
        fleet: {
          laneRole: "executor",
          completionContract: { requiredResultFields: ["summary", "touchedFiles", "diagnostics"] }
        }
      }
    } as unknown as Parameters<typeof validateFleetCompletionResult>[0]["task"];

    expect(() => validateFleetCompletionResult({
      task,
      status: "succeeded",
      safeResult: { summary: "done", touchedFiles: plan.touchedFiles, diagnostics: entries }
    })).not.toThrow();
  });

  it("marks unrun groups pending with an empty evidenceRef so the contract still rejects them", () => {
    const entries = renderLaneDiagnosticsEntries(plan, {});
    expect(entries.every((entry) => entry.status === "pending" && entry.evidenceRef === "")).toBe(true);
  });
});

describe("checkFleetLaneClaimPath", () => {
  it("does not allow a claim to match an interior path suffix", () => {
    const result = checkFleetLaneClaimPath({
      filePath: "vendor/core/evil.ts",
      laneClaims: ["core"]
    });

    expect(result.allowed).toBe(false);
    expect(result.reason).toBe("path-outside-claims");
  });

  it("still allows leading claim prefixes and cwd-relative absolute paths", () => {
    expect(checkFleetLaneClaimPath({
      filePath: "core/x.ts",
      laneClaims: ["core"]
    }).allowed).toBe(true);

    expect(checkFleetLaneClaimPath({
      filePath: "/repo/packages/core/src/fleet-lanes.ts",
      cwd: "/repo",
      laneClaims: ["packages/core/src"]
    }).allowed).toBe(true);
  });

  it.each([
    ["** suffix", "packages/core/**", "packages/core/src/a.ts"],
    ["single star", "packages/core/*.ts", "packages/core/a.ts"],
    ["question mark", "packages/core/a?.ts", "packages/core/ab.ts"],
    ["traversal collapse", "packages/core/src", "packages/core/test/../src/a.ts"]
  ])("allows %s claims", (_label, claim, filePath) => {
    expect(checkFleetLaneClaimPath({ filePath, laneClaims: [claim] }).allowed).toBe(true);
  });

  it("lets a globstar directory segment match zero or more directories", () => {
    const allowedByTypeScriptClaim = ["src/a.ts", "src/nested/a.ts", "src/a.js"].map(
      (filePath) => checkFleetLaneClaimPath({ filePath, laneClaims: ["src/**/*.ts"] }).allowed
    );

    expect(allowedByTypeScriptClaim).toEqual([true, true, false]);
  });

  // A claim fences which files a lane may write, so the zero-depth globstar is pinned from both
  // sides: it adds exactly the zero-directory case and nothing next to, above or outside the root.
  it.each([
    ["zero directories", "a/**/b", "a/b"],
    ["one directory", "a/**/b", "a/x/b"],
    ["several directories", "a/**/b", "a/x/y/b"],
    ["a path that normalizes into the claim", "a/**/b", "./a//x/../b"],
    ["a leading globstar at zero depth", "**/b", "b"],
    ["a leading globstar at depth", "**/b", "x/y/b"],
    ["consecutive globstar segments at zero depth", "a/**/**/b", "a/b"],
    ["consecutive globstar segments at depth", "a/**/**/b", "a/x/y/b"],
    ["a file pattern after the globstar", "src/**/*.ts", "src/a.ts"]
  ])("globstar segment allows %s", (_label, claim, filePath) => {
    expect(checkFleetLaneClaimPath({ filePath, laneClaims: [claim] }).allowed).toBe(true);
  });

  it.each([
    ["a sibling name prefix of the last segment", "a/**/b", "a/bc"],
    ["a sibling name suffix of the last segment", "a/**/b", "a/xb"],
    ["a nested sibling name prefix", "a/**/b", "a/x/bc"],
    ["the root glued to the last segment", "a/**/b", "ab"],
    ["a sibling name prefix of the root", "a/**/b", "aa/b"],
    ["the bare root", "a/**/b", "a"],
    ["the last segment outside the root", "a/**/b", "b"],
    ["the claim under another directory", "a/**/b", "x/a/b"],
    ["a child of the matched file", "a/**/b", "a/b/c"],
    ["dot-dot leaving the root", "a/**/b", "a/../b"],
    ["dot-dot leaving the root from depth", "a/**/b", "a/x/../../b"],
    ["dot-dot swapping the last segment", "a/**/b", "a/x/b/../c"],
    ["a parent-relative path", "a/**/b", "../a/b"],
    ["a parent-relative path under a leading globstar", "**/b", "../b"],
    ["a deep parent-relative path under a leading globstar", "**/b", "../../x/b"],
    ["a name suffix under a leading globstar", "**/b", "xb"],
    ["a sibling name prefix of a file-pattern root", "src/**/*.ts", "srcx/a.ts"],
    ["the root name used as a file", "src/**/*.ts", "src.ts"],
    ["another extension", "src/**/*.ts", "src/nested/a.js"]
  ])("globstar segment rejects %s", (_label, claim, filePath) => {
    const result = checkFleetLaneClaimPath({ filePath, laneClaims: [claim] });
    expect(result.allowed).toBe(false);
    expect(result.reason).toBe("path-outside-claims");
  });

  it("keeps globstar claims inside cwd and re-checks the resolved path", () => {
    expect(checkFleetLaneClaimPath({ filePath: "/repo/a/b", cwd: "/repo", laneClaims: ["a/**/b"] }).allowed).toBe(true);
    for (const claim of ["a/**/b", "**/b"]) {
      for (const filePath of ["/repo2/a/b", "/a/b", "/repo/../a/b"]) {
        expect(checkFleetLaneClaimPath({ filePath, cwd: "/repo", laneClaims: [claim] }).reason).toBe("path-outside-claims");
      }
    }
    expect(checkFleetLaneClaimPath({
      filePath: "a/link/b",
      resolvedPath: "a/bc",
      laneClaims: ["a/**/b"]
    }).reason).toBe("resolved-path-outside-claims");
    expect(checkFleetLaneClaimPath({
      filePath: "a/link/b",
      resolvedPath: "../a/b",
      laneClaims: ["**/b"]
    }).reason).toBe("resolved-path-outside-claims");
  });

  it.each([
    ["a single star across a directory", "packages/core/*.ts", "packages/core/src/a.ts"],
    ["a question mark over two characters", "packages/core/a?.ts", "packages/core/abc.ts"],
    ["traversal out of the claim", "packages/core/src", "packages/core/src/../../web/a.ts"]
  ])("rejects %s", (_label, claim, filePath) => {
    const result = checkFleetLaneClaimPath({ filePath, laneClaims: [claim] });
    expect(result.allowed).toBe(false);
    expect(result.reason).toBe("path-outside-claims");
  });

  it("rejects absolute paths outside cwd and resolved paths escaping claims", () => {
    expect(checkFleetLaneClaimPath({
      filePath: "/outside/a.ts",
      cwd: "/repo",
      laneClaims: ["outside"]
    }).reason).toBe("path-outside-claims");

    expect(checkFleetLaneClaimPath({
      filePath: "packages/core/link.ts",
      resolvedPath: "packages/web/secret.ts",
      laneClaims: ["packages/core"]
    }).reason).toBe("resolved-path-outside-claims");
  });
});

// The lane-claim guard fences which files a delegated lane may write. These rows read Windows
// paths through the `platform: "win32"` seam (this suite cannot run on a Windows host) and use
// `path.win32` as the independent oracle for where a spelling really lands.
describe("checkFleetLaneClaimPath with Windows paths", () => {
  const CWD = "C:\\repo";
  const CLAIM = "packages/core/src/**";
  const WILDCARD_LEADING_CLAIMS = [[CLAIM], ["**/src/**"], ["**/*.ts"], ["*/core/**"], ["packages/core/src"]];
  const check = (filePath: string, laneClaims: string[] = [CLAIM], cwd: string = CWD) =>
    checkFleetLaneClaimPath({ filePath, cwd, laneClaims, platform: "win32" });

  it.each([
    ["relative, backslashes", "packages\\core\\src\\a.ts"],
    ["relative, forward slashes", "packages/core/src/a.ts"],
    ["drive-absolute under cwd", "C:\\repo\\packages\\core\\src\\a.ts"],
    ["drive-absolute, lower-case drive letter", "c:\\repo\\packages\\core\\src\\a.ts"],
    ["drive-absolute, forward slashes", "C:/repo/packages/core/src/a.ts"],
    ["mixed separators", "C:\\repo/packages\\core/src\\a.ts"],
    ["dot and parent steps that stay inside the claim", "C:\\repo\\.\\packages\\core\\src\\sub\\..\\a.ts"],
    ["repeated separators", "packages\\\\core\\\\src\\\\a.ts"]
  ])("classifies an in-claim spelling as inside: %s", (_label, filePath) => {
    const result = check(filePath);
    expect(result).toMatchObject({ allowed: true, matchedClaim: CLAIM, matchedCandidate: "packages/core/src/a.ts" });
    expect(win32.relative(CWD, win32.resolve(CWD, filePath))).toBe("packages\\core\\src\\a.ts");
  });

  it("folds the drive letter on the working directory too", () => {
    expect(check("C:\\repo\\packages\\core\\src\\a.ts", [CLAIM], "c:/repo/").allowed).toBe(true);
    expect(check("c:\\repo\\packages\\core\\src\\a.ts", [CLAIM], "C:\\repo\\.").allowed).toBe(true);
  });

  // Every row is a spelling that is NOT under C:\repo (or cannot be proven to be). No relative
  // claim may cover it, however the claim is written.
  it.each([
    ["another drive", "D:\\repo\\packages\\core\\src\\a.ts"],
    ["another drive, forward slashes", "d:/repo/packages/core/src/a.ts"],
    ["a sibling directory sharing the cwd prefix", "C:\\repo-evil\\packages\\core\\src\\a.ts"],
    ["the cwd spelled with different letter case", "C:\\Repo\\packages\\core\\src\\a.ts"],
    ["parent steps past the cwd", "C:\\repo\\packages\\core\\src\\..\\..\\..\\..\\other\\packages\\core\\src\\a.ts"],
    ["parent steps clamped at the drive root", "C:\\..\\..\\packages\\core\\src\\a.ts"],
    ["relative parent steps out of the cwd", "..\\other\\packages\\core\\src\\a.ts"],
    ["relative parent steps after a descent", "packages\\..\\..\\other\\packages\\core\\src\\a.ts"],
    ["drive-relative on the cwd drive", "C:packages\\core\\src\\a.ts"],
    ["drive-relative on another drive", "D:packages\\core\\src\\a.ts"],
    ["a bare drive", "D:"],
    ["rooted without a drive", "\\repo\\packages\\core\\src\\a.ts"],
    ["rooted without a drive, forward slashes", "/repo/packages/core/src/a.ts"],
    ["UNC share", "\\\\server\\share\\packages\\core\\src\\a.ts"],
    ["UNC share, forward slashes", "//server/share/packages/core/src/a.ts"],
    ["UNC administrative share of the cwd drive", "\\\\localhost\\C$\\repo\\packages\\core\\src\\a.ts"],
    ["UNC root without a share", "\\\\server"],
    ["three leading separators", "\\\\\\server\\share\\packages\\core\\src\\a.ts"],
    ["extended-length device path", "\\\\?\\C:\\repo\\packages\\core\\src\\a.ts"],
    ["extended-length UNC path", "\\\\?\\UNC\\server\\share\\packages\\core\\src\\a.ts"],
    ["DOS device path", "\\\\.\\C:\\repo\\packages\\core\\src\\a.ts"],
    ["NT object path", "\\??\\C:\\repo\\packages\\core\\src\\a.ts"],
    ["parent step hidden behind a trailing space", "packages\\core\\src\\.. \\..\\..\\..\\other\\src\\a.ts"],
    ["parent step hidden behind trailing dots", "packages\\core\\src\\...\\..\\..\\..\\other\\src\\a.ts"],
    ["current-directory step hidden behind a trailing space", "packages\\core\\src\\. \\..\\..\\..\\..\\other\\src\\a.ts"],
    ["directory with a trailing space", "packages\\core\\src \\a.ts"],
    ["directory with a trailing dot", "packages\\core\\src.\\a.ts"],
    ["file with a trailing dot", "packages\\core\\src\\a.ts."],
    ["file with a trailing space and dot", "packages\\core\\src\\a.ts .\\"],
    ["alternate data stream", "packages\\core\\src\\a.ts::$DATA"],
    ["directory stream", "packages\\core\\src:$I30:$INDEX_ALLOCATION\\a.ts"],
    ["second drive inside the path", "packages\\core\\src\\D:\\a.ts"],
    ["embedded NUL", "packages\\core\\src\\a.ts\0.png"]
  ])("never lets a path escape its claim: %s", (_label, filePath) => {
    for (const laneClaims of WILDCARD_LEADING_CLAIMS) {
      const direct = check(filePath, laneClaims);
      expect(direct.allowed, `direct ${JSON.stringify(laneClaims)}`).toBe(false);
      expect(direct.reason).toBe("path-outside-claims");
      // The same spelling arriving as the filesystem-resolved target of an innocent-looking path.
      const resolved = checkFleetLaneClaimPath({
        filePath: "packages/core/src/a.ts",
        resolvedPath: filePath,
        cwd: CWD,
        laneClaims,
        platform: "win32"
      });
      expect(resolved.allowed, `resolved ${JSON.stringify(laneClaims)}`).toBe(false);
      expect(resolved.reason).toBe("resolved-path-outside-claims");
    }
  });

  it.each([
    ["parent steps into a sibling package", "packages\\core\\src\\..\\..\\web\\secret.ts", "packages/web/secret.ts"],
    ["parent steps to the repo root", "C:\\repo\\packages\\core\\src\\..\\..\\..\\secrets.txt", "secrets.txt"],
    ["a sibling directory sharing the claim prefix", "packages\\core\\src-evil\\a.ts", "packages/core/src-evil/a.ts"],
    ["the claim directory spelled with different letter case", "Packages\\Core\\SRC\\a.ts", "Packages/Core/SRC/a.ts"]
  ])("keeps an in-repo path outside the claim outside: %s", (_label, filePath, candidate) => {
    const result = check(filePath);
    expect(result).toMatchObject({ allowed: false, reason: "path-outside-claims", checkedPaths: [candidate] });
  });

  it("agrees with path.win32 wherever it admits a path", () => {
    const prefixes = ["", "C:\\repo\\", "c:\\repo\\", "C:\\", "C:\\repo\\..\\", "D:\\repo\\", "\\\\srv\\share\\", "..\\", "..\\..\\", "\\", "\\repo\\", "C:", "D:"];
    const tails = [
      "packages\\core\\src\\a.ts",
      "packages/core/src/sub/../a.ts",
      "packages\\core\\src\\..\\..\\..\\a.ts",
      "packages\\core\\src\\..\\..\\..\\..\\a.ts",
      "x\\..\\..\\repo\\packages\\core\\src\\a.ts",
      "repo\\packages\\core\\src\\a.ts"
    ];
    let admitted = 0;
    for (const prefix of prefixes) {
      for (const tail of tails) {
        for (const laneClaims of WILDCARD_LEADING_CLAIMS) {
          const filePath = `${prefix}${tail}`;
          const result = check(filePath, laneClaims);
          if (!result.allowed) continue;
          admitted += 1;
          const oracle = win32.relative(CWD, win32.resolve(CWD, filePath));
          const label = `${filePath} under ${JSON.stringify(laneClaims)}`;
          expect(oracle === "" || oracle.startsWith("..") || win32.isAbsolute(oracle), label).toBe(false);
          expect(result.matchedCandidate, label).toBe(oracle.split("\\").join("/"));
        }
      }
    }
    // Guards the loop against passing vacuously.
    expect(admitted).toBeGreaterThanOrEqual(20);
  });

  it("checks the filesystem-resolved target with the same rules", () => {
    const viaLink = (resolvedPath: string, laneClaims: string[] = ["**/src/**"], cwd = CWD) =>
      checkFleetLaneClaimPath({ filePath: "packages/core/src/link.ts", resolvedPath, cwd, laneClaims, platform: "win32" });

    expect(viaLink("C:\\repo\\packages\\core\\src\\real.ts")).toMatchObject({ allowed: true });
    expect(viaLink("c:\\repo\\packages\\core\\src\\real.ts")).toMatchObject({ allowed: true });
    expect(viaLink("D:\\elsewhere\\packages\\core\\src\\real.ts")).toMatchObject({
      allowed: false,
      reason: "resolved-path-outside-claims",
      matchedCandidate: "packages/core/src/link.ts"
    });
    expect(viaLink("C:\\elsewhere\\src\\real.ts").reason).toBe("resolved-path-outside-claims");
    expect(viaLink("\\\\server\\share\\src\\real.ts").reason).toBe("resolved-path-outside-claims");
  });

  it("does not equate a drive-less working directory with any drive", () => {
    // `/repo` on Windows means `\repo` on whichever drive is current. Stripping the drive from a
    // resolved target to make it match would admit D:\repo as readily as C:\repo.
    for (const resolvedPath of ["C:\\repo\\packages\\core\\src\\a.ts", "D:\\repo\\packages\\core\\src\\a.ts"]) {
      expect(checkFleetLaneClaimPath({
        filePath: "packages/core/src/a.ts",
        resolvedPath,
        cwd: "/repo",
        laneClaims: [CLAIM],
        platform: "win32"
      }).reason).toBe("resolved-path-outside-claims");
    }
    // Two drive-less spellings share the current drive, so they still compare.
    expect(check("/repo/packages/core/src/a.ts", [CLAIM], "/repo").allowed).toBe(true);
    expect(check("\\repo\\packages\\core\\src\\a.ts", [CLAIM], "\\repo").allowed).toBe(true);
    expect(check("/repo-evil/packages/core/src/a.ts", [CLAIM], "/repo").allowed).toBe(false);
  });

  it("lets a drive-absolute claim cover only its own drive", () => {
    const laneClaims = ["c:/shared/out/**"];
    expect(check("C:\\shared\\out\\report.md", laneClaims).allowed).toBe(true);
    expect(check("D:\\shared\\out\\report.md", laneClaims).allowed).toBe(false);
    expect(check("C:\\shared\\outside\\report.md", laneClaims).allowed).toBe(false);
    expect(check("\\\\server\\shared\\out\\report.md", laneClaims).allowed).toBe(false);
    expect(check("\\shared\\out\\report.md", laneClaims).allowed).toBe(false);
  });

  it("keeps the unrestricted claims unrestricted, except for a spelling it cannot classify", () => {
    for (const claim of ["*", "**"]) {
      expect(check("D:\\anywhere\\a.ts", [claim]).allowed).toBe(true);
      expect(check("packages\\web\\a.ts", [claim]).allowed).toBe(true);
      expect(check("packages\\core\\src\\.. \\a.ts", [claim]).allowed).toBe(false);
      expect(check("C:a.ts", [claim]).allowed).toBe(false);
    }
  });

  it("treats a missing or unusable working directory as proving nothing", () => {
    const withoutCwd = (filePath: string, laneClaims: string[]) =>
      checkFleetLaneClaimPath({ filePath, laneClaims, platform: "win32" });
    expect(withoutCwd("C:\\repo\\packages\\core\\src\\a.ts", [CLAIM]).allowed).toBe(false);
    expect(withoutCwd("C:\\repo\\packages\\core\\src\\a.ts", ["**/src/**"]).allowed).toBe(false);
    expect(withoutCwd("C:\\repo\\packages\\core\\src\\a.ts", ["repo/packages/core/src/**"]).allowed).toBe(false);
    expect(check("C:\\repo\\packages\\core\\src\\a.ts", [CLAIM], "repo").allowed).toBe(false);
    expect(check("C:\\repo\\packages\\core\\src\\a.ts", [CLAIM], "C:repo").allowed).toBe(false);
    expect(check("C:\\repo\\packages\\core\\src\\a.ts", [CLAIM], "C:\\repo.").allowed).toBe(false);
    expect(withoutCwd("packages\\core\\src\\a.ts", [CLAIM]).allowed).toBe(true);
  });

  // Win32 opens a legacy DOS device for these names wherever they sit in a path, with or without
  // an extension, so the lexical form inside the claim is not the thing that gets written.
  it.each([
    ["NUL", "packages\\core\\src\\nul"],
    ["NUL, upper case", "packages\\core\\src\\NUL"],
    ["CON with an extension", "packages\\core\\src\\con.ts"],
    ["AUX with two extensions", "packages\\core\\src\\aux.test.ts"],
    ["PRN", "C:\\repo\\packages\\core\\src\\prn.ts"],
    ["a serial port", "packages\\core\\src\\COM1.ts"],
    ["a serial port with a superscript digit", "packages\\core\\src\\COM\u00b9.ts"],
    ["a parallel port", "packages\\core\\src\\lpt9.ts"],
    ["the console input buffer", "packages\\core\\src\\CONIN$"],
    ["the console output buffer", "packages\\core\\src\\conout$.ts"],
    ["a device name as a directory", "packages\\core\\src\\nul\\a.ts"],
    ["a device name with spaces before its extension", "packages\\core\\src\\nul  .ts"]
  ])("refuses a reserved device name: %s", (_label, filePath) => {
    for (const laneClaims of [...WILDCARD_LEADING_CLAIMS, ["*"], ["**"]]) {
      expect(check(filePath, laneClaims), JSON.stringify(laneClaims)).toMatchObject({
        allowed: false,
        reason: "path-outside-claims",
        checkedPaths: []
      });
      expect(checkFleetLaneClaimPath({
        filePath: "packages/core/src/a.ts",
        resolvedPath: filePath,
        cwd: CWD,
        laneClaims,
        platform: "win32"
      }).reason).toBe("resolved-path-outside-claims");
    }
  });

  it.each([
    ["a name that only starts like a device", "packages\\core\\src\\console.ts"],
    ["a device name inside a longer name", "packages\\core\\src\\a.nul.ts"],
    ["a port name without its digit", "packages\\core\\src\\com.ts"],
    ["a port name with two digits", "packages\\core\\src\\com10.ts"],
    ["a device name with a suffix", "packages\\core\\src\\nul-device.ts"]
  ])("still admits an ordinary name: %s", (_label, filePath) => {
    expect(check(filePath).allowed).toBe(true);
  });

  // Win32 keeps leading whitespace, and every trailing whitespace character but U+0020, as part
  // of the name: ` packages` is a sibling of `packages`. Trimming first would classify the
  // sibling as the claimed directory.
  it.each([
    ["a leading space", " packages\\core\\src\\a.ts", [CLAIM]],
    ["a leading space on a drive-absolute path", " C:\\repo\\packages\\core\\src\\a.ts", [CLAIM]],
    ["a leading tab", "\tpackages\\core\\src\\a.ts", [CLAIM]],
    ["a trailing no-break space", "packages\\core\\src\\a.ts\u00a0", ["packages/core/src/a.ts"]],
    ["a trailing ideographic space", "packages\\core\\src\\a.ts\u3000", ["packages/core/src/a.ts"]],
    ["a trailing newline", "packages\\core\\src\\a.ts\n", ["packages/core/src/a.ts"]],
    ["a trailing space", "packages\\core\\src\\a.ts ", ["packages/core/src/a.ts"]]
  ])("refuses a path with surrounding whitespace: %s", (_label, filePath, laneClaims) => {
    expect(check(filePath, laneClaims)).toMatchObject({ allowed: false, reason: "path-outside-claims", checkedPaths: [] });
    expect(check(filePath, ["**"]).allowed).toBe(false);
    expect(checkFleetLaneClaimPath({
      filePath: "packages/core/src/a.ts",
      resolvedPath: filePath,
      cwd: CWD,
      laneClaims,
      platform: "win32"
    }).reason).toBe("resolved-path-outside-claims");
  });

  it("does not match a working directory spelled with surrounding whitespace", () => {
    expect(check("C:\\repo\\packages\\core\\src\\a.ts", [CLAIM], " C:\\repo").allowed).toBe(false);
    expect(check("C:\\repo\\packages\\core\\src\\a.ts", [CLAIM], "C:\\repo\u00a0").allowed).toBe(false);
  });
});

describe("checkFleetLaneClaimPath keeps the POSIX reading", () => {
  // On POSIX a backslash-free `C:` is an ordinary directory name and a trailing dot or space is
  // part of the name, so none of the Windows rules may leak into this reading.
  it.each([
    ["a directory named like a drive", { filePath: "C:/repo/src/a.ts", cwd: "/repo", laneClaims: ["**/src/**"] }, true, "C:/repo/src/a.ts"],
    ["a segment with a trailing space", { filePath: "src/.. /a.ts", cwd: "/repo", laneClaims: ["src/**"] }, true, "src/.. /a.ts"],
    ["a file with a trailing dot", { filePath: "/repo/src/a.ts.", cwd: "/repo", laneClaims: ["src/**"] }, true, "src/a.ts."],
    ["a colon in a file name", { filePath: "src/a:b.ts", cwd: "/repo", laneClaims: ["src/**"] }, true, "src/a:b.ts"],
    ["a file named like a DOS device", { filePath: "src/nul.ts", cwd: "/repo", laneClaims: ["src/**"] }, true, "src/nul.ts"],
    ["surrounding whitespace, trimmed as before", { filePath: " /repo/src/a.ts\n", cwd: "/repo", laneClaims: ["src/**"] }, true, "src/a.ts"],
    ["an absolute path under cwd", { filePath: "/repo/src/a.ts", cwd: "/repo", laneClaims: ["src/**"] }, true, "src/a.ts"],
    ["an absolute path outside cwd", { filePath: "/other/src/a.ts", cwd: "/repo", laneClaims: ["**/src/**"] }, false, undefined],
    ["an absolute path with no cwd", { filePath: "/repo/src/a.ts", laneClaims: ["repo/src/**"] }, true, "repo/src/a.ts"]
  ])("%s", (_label, input, allowed, matchedCandidate) => {
    const explicit = checkFleetLaneClaimPath({ ...input, platform: "posix" });
    expect(explicit.allowed).toBe(allowed);
    expect(explicit.matchedCandidate).toBe(matchedCandidate);
    // With no platform given the host decides; a POSIX host must give the POSIX reading unchanged.
    const hostDefault = checkFleetLaneClaimPath(input);
    expect(hostDefault).toEqual(checkFleetLaneClaimPath({ ...input, platform: process.platform === "win32" ? "win32" : "posix" }));
  });
});

describe("fleetLaneClaimsMayOverlap", () => {
  it.each([
    ["equal claims", "packages/core", "packages/core", true],
    ["parent and child", "packages/core", "packages/core/src", true],
    ["a trailing slash", "packages/core/", "packages/core", true],
    ["sibling directories", "packages/core", "packages/web", false],
    ["name-prefix siblings", "packages/core", "packages/core-utils", false],
    ["double-star glob", "packages/core/**", "packages/core/src/a.ts", true],
    ["double-star glob against a name-prefix sibling", "packages/core/**", "packages/core-utils", false],
    ["single-star glob", "packages/core/*.ts", "packages/core/a.ts", true],
    ["single-star glob in a sibling directory", "packages/core/*.ts", "packages/web/a.ts", false],
    ["brace glob", "packages/{core,web}", "packages/core", true],
    ["bracket glob", "packages/[cw]ore", "packages/core", true],
    ["leading wildcard", "**/fleet-lanes.ts", "packages/core/src/fleet-lanes.ts", true]
  ])("handles %s", (_label, left, right, expected) => {
    expect(fleetLaneClaimsMayOverlap(left, right)).toBe(expected);
    expect(fleetLaneClaimsMayOverlap(right, left)).toBe(expected);
  });

  // A-FLEET-CLAIM-FIX: the overlap prefix stopped only at "*", "[" and "{", so a "?" claim kept its
  // whole literal as the prefix and never matched the sibling file it covers.
  it.each([
    ["src/a?.ts", "src/ab.ts"],
    ["packages/core/src/fleet-lane?.ts", "packages/core/src/fleet-lanes.ts"],
    ["packages/core/src/?", "packages/core/src/x"]
  ])("treats the question-mark glob %s as overlapping %s", (left, right) => {
    expect(fleetLaneClaimsMayOverlap(left, right)).toBe(true);
    expect(fleetLaneClaimsMayOverlap(right, left)).toBe(true);
  });

  // Two wildcards inside one segment leave partial names as prefixes; the claims collide when one
  // partial name extends the other, and stay apart when the names or segments diverge.
  it.each([
    ["src/a?c.ts", "src/ab?.ts", true],
    ["src/a*.ts", "src/ab*", true],
    ["src/a*/x.ts", "src/abc", true],
    ["src/a?.ts", "src/b?.ts", false],
    ["src/a*.ts", "lib/a*.ts", false],
    ["packages/core/**", "packages/core-utils/**", false]
  ])("compares the mid-segment glob %s with %s", (left, right, expected) => {
    expect(fleetLaneClaimsMayOverlap(left, right)).toBe(expected);
    expect(fleetLaneClaimsMayOverlap(right, left)).toBe(expected);
  });
});

describe("fleetLaneClaimsMayOverlap case folding", () => {
  // On a case-insensitive volume these pairs name one tree. Overlap is only ever a reason to refuse,
  // so the claims are compared with ASCII case folded on every platform.
  it.each([
    ["a directory glob", "Src/**", "src/**"],
    ["equal literals", "packages/Core", "packages/core"],
    ["a parent and its child", "Packages/Core", "packages/core/src/a.ts"],
    ["a file under a glob", "packages/core/**", "PACKAGES/CORE/SRC/A.TS"],
    ["a single-star glob", "packages/core/*.TS", "packages/core/a.ts"],
    ["a question-mark glob", "src/A?.ts", "src/ab.ts"],
    ["mid-segment globs", "src/A?c.ts", "src/ab?.ts"],
    ["a leading wildcard", "**/Fleet-Lanes.ts", "packages/core/src/fleet-lanes.ts"],
    ["a mixed-case extension", "README.MD", "readme.md"]
  ])("reports %s differing only in case as overlapping", (_label, left, right) => {
    expect(fleetLaneClaimsMayOverlap(left, right)).toBe(true);
    expect(fleetLaneClaimsMayOverlap(right, left)).toBe(true);
  });

  it.each([
    ["sibling directories", "Packages/Core", "packages/web"],
    ["name-prefix siblings", "Packages/Core", "packages/core-utils"],
    ["a glob against a name-prefix sibling", "Packages/Core/**", "packages/core-utils/**"],
    ["mid-segment globs on different names", "src/A?.ts", "src/b?.ts"],
    ["the same name in different directories", "SRC/a*.ts", "lib/a*.ts"]
  ])("keeps %s apart whatever their case", (_label, left, right) => {
    expect(fleetLaneClaimsMayOverlap(left, right)).toBe(false);
    expect(fleetLaneClaimsMayOverlap(right, left)).toBe(false);
  });

  it("folds ASCII letters only, so claims differing in a non-ASCII letter's case stay apart", () => {
    expect(fleetLaneClaimsMayOverlap("docs/\u00c9t\u00e9", "docs/\u00e9t\u00e9")).toBe(false);
    expect(fleetLaneClaimsMayOverlap("docs/\u00e9t\u00e9/A", "docs/\u00e9t\u00e9/a")).toBe(true);
  });

  it("leaves path admission case-sensitive: a claim does not cover a differently-cased path", () => {
    for (const platform of ["posix", "win32"] as const) {
      expect(checkFleetLaneClaimPath({ filePath: "Src/a.ts", laneClaims: ["src/**"], platform }).allowed).toBe(false);
      expect(checkFleetLaneClaimPath({ filePath: "src/a.ts", laneClaims: ["src/**"], platform }).allowed).toBe(true);
    }
  });
});

describe("assertFleetBatchLaneClaims", () => {
  const writable = (laneClaims?: string[], metadata?: Record<string, unknown>) => ({
    laneRole: "executor",
    laneClaims,
    metadata
  });

  it("rejects overlapping writable claims", () => {
    expect(() => assertFleetBatchLaneClaims({
      items: [writable(["packages/core"]), writable(["packages/core/src"])]
    })).toThrow(/Writable fleet lane claims overlap between/);
  });

  it("rejects writable lanes whose question-mark glob covers a sibling lane's file", () => {
    expect(() => assertFleetBatchLaneClaims({
      items: [writable(["src/a?.ts"]), writable(["src/ab.ts"])]
    })).toThrow(/Writable fleet lane claims overlap between .*\(src\/a\?\.ts\) and .*\(src\/ab\.ts\)/);
  });

  it("rejects writable lanes whose mid-segment globs cover a common file", () => {
    expect(() => assertFleetBatchLaneClaims({
      items: [writable(["src/a?c.ts"]), writable(["src/ab?.ts"])]
    })).toThrow(/Writable fleet lane claims overlap between .*\(src\/a\?c\.ts\) and .*\(src\/ab\?\.ts\)/);
  });

  it("rejects writable lanes whose claims differ only in letter case, naming both spellings", () => {
    expect(() => assertFleetBatchLaneClaims({
      items: [writable(["Src/**"]), writable(["src/**"])]
    })).toThrow(/Writable fleet lane claims overlap between .*\(Src\/\*\*\) and .*\(src\/\*\*\)/);
  });

  it("still lets a lane opt into a case-only overlap", () => {
    expect(() => assertFleetBatchLaneClaims({
      items: [writable(["Src/**"], { fleetClaimPolicy: { allowOverlap: true } }), writable(["src/**"])]
    })).not.toThrow();
  });

  it.each([0, 1])("allows overlap when lane %i opts in", (index) => {
    const items = [writable(["packages/core"]), writable(["packages/core/src"])];
    items[index]!.metadata = { fleetClaimPolicy: { allowOverlap: true } };
    expect(() => assertFleetBatchLaneClaims({ items })).not.toThrow();
  });

  it("ignores read-only lane claims", () => {
    expect(() => assertFleetBatchLaneClaims({ items: [
      writable(["packages/core"]),
      { laneRole: "reviewer", laneClaims: ["packages/core"] }
    ] })).not.toThrow();
  });

  it("requires writable claims unless explicitly allowed", () => {
    expect(() => assertFleetBatchLaneClaims({ items: [writable()] })).toThrow(/requires laneClaims/);
    expect(() => assertFleetBatchLaneClaims({ items: [
      writable(undefined, { fleetClaimPolicy: { allowMissingClaims: true } })
    ] })).not.toThrow();
  });
});

describe("normalizeFleetLaneRole", () => {
  it.each([
    ["reviewer", "code-reviewer"],
    ["Code Reviewer", "code-reviewer"],
    ["gate-review", "gate-reviewer"],
    ["implementer", "executor"],
    ["EXECUTOR", "executor"],
    ["quality", "qa"],
    ["planning", "planner"]
  ])("resolves %s to %s", (value, expected) => {
    expect(normalizeFleetLaneRole(value)).toBe(expected);
  });

  it.each(["", "wizard", undefined])("returns undefined for %j", (value) => {
    expect(normalizeFleetLaneRole(value)).toBeUndefined();
  });

  it("never resolves a role through Object.prototype", () => {
    expect(normalizeFleetLaneRole("constructor")).toBeUndefined();
    expect(() => resolveFleetLanePolicy({ laneRole: "constructor" })).toThrow(/Unknown fleet lane role "constructor"/);
  });
});

describe("fleetLaneRoleIsReadOnly", () => {
  const ROLE_ALIASES = [
    "plan", "planning", "review", "reviewer", "code-review", "gate", "gate-review", "implementation", "implementer", "quality"
  ];

  it.each([...FLEET_LANE_ROLES, ...ROLE_ALIASES])("agrees with the policy delegate-batch resolves for %s", (role) => {
    const readOnly = fleetLaneRoleIsReadOnly(role);
    expect(typeof readOnly).toBe("boolean");
    expect(readOnly).toBe(resolveFleetLanePolicy({ laneRole: role }).fleet?.readOnly);
  });

  it("splits the canonical roles exactly like the hand-copied supervisor sets it replaces", () => {
    expect(FLEET_LANE_ROLES.filter((role) => fleetLaneRoleIsReadOnly(role) === true).sort()).toEqual(
      ["code-reviewer", "explorer", "gate-reviewer", "librarian", "metis", "momus", "planner", "qa"]
    );
    expect(FLEET_LANE_ROLES.filter((role) => fleetLaneRoleIsReadOnly(role) === false)).toEqual(["executor"]);
  });

  it.each(["", "wizard", "constructor"])("returns undefined for the unknown role %j", (role) => {
    expect(fleetLaneRoleIsReadOnly(role)).toBeUndefined();
  });
});

describe("resolveFleetLanePolicy", () => {
  // The 2026-09-05 project default moved the codex fleet workhorse to gpt-6-astra; the effort
  // ladder (executor high since the 2026-09-07 medium/high default, deep/gate max) reads
  // the model from the exported constant and only the constant itself pins the literal.
  it("defaults codex lanes to the gpt-6-astra workhorse and reserves max for deep and gate roles", () => {
    expect(DEFAULT_CODEX_FLEET_MODEL).toBe("gpt-6-astra");
    expect(CODEX_FLEET_REASONING_EFFORTS).toEqual(["low", "medium", "high", "xhigh", "max", "ultra"]);
    expect(resolveFleetLanePolicy({ laneRole: "executor" }).providerAdapter)
      .toBe(`codex/${DEFAULT_CODEX_FLEET_MODEL}/high`);
    expect(resolveFleetLanePolicy({ laneRole: "planner" }).providerAdapter)
      .toBe(`codex/${DEFAULT_CODEX_FLEET_MODEL}/max`);
    expect(resolveFleetLanePolicy({ laneRole: "gate-reviewer" }).providerAdapter)
      .toBe(`codex/${DEFAULT_CODEX_FLEET_MODEL}/max`);
  });

  // FW-L8-a/b. Two ladder defects shipped together: the quick tier still named the retired
  // gpt-5.4-mini (so an unqualified "use astra" directive left two model ids in one fleet), and
  // `metis` — a deep role — took the bare default adapter (standard-tier effort) while every
  // other deep/gate role resolved at max. The whole ladder is pinned here, role by role, so
  // neither can regress silently and a newly added role cannot land unpinned.
  it("resolves every role on the one fleet model, at its ladder effort", () => {
    const ladder = Object.fromEntries(
      FLEET_LANE_ROLES.map((role) => [role, resolveFleetLanePolicy({ laneRole: role }).providerAdapter])
    );

    expect(ladder).toEqual({
      explorer: `codex/${DEFAULT_CODEX_FLEET_MODEL}/low`,
      librarian: `codex/${DEFAULT_CODEX_FLEET_MODEL}/low`,
      qa: `codex/${DEFAULT_CODEX_FLEET_MODEL}/medium`,
      executor: `codex/${DEFAULT_CODEX_FLEET_MODEL}/high`,
      planner: `codex/${DEFAULT_CODEX_FLEET_MODEL}/max`,
      metis: `codex/${DEFAULT_CODEX_FLEET_MODEL}/max`,
      momus: `codex/${DEFAULT_CODEX_FLEET_MODEL}/max`,
      "code-reviewer": `codex/${DEFAULT_CODEX_FLEET_MODEL}/max`,
      "gate-reviewer": `codex/${DEFAULT_CODEX_FLEET_MODEL}/max`
    });
    // Every role, not just the nine named above: a role added later must still be enumerated.
    expect(Object.keys(ladder).sort()).toEqual([...FLEET_LANE_ROLES].sort());
  });

  // Category-derived rather than role-listed, so a NEW deep/gate role cannot be introduced at a
  // lower effort without this failing. This is the exact shape metis violated.
  it("puts every deep and gate role on max, and every executor-class role on high", () => {
    const byCategory = FLEET_LANE_ROLES.map((role) => ({
      role,
      ...resolveFleetLanePolicy({ laneRole: role })
    }));
    const deepOrGate = byCategory.filter((lane) => lane.fleetCategory === "deep" || lane.fleetCategory === "gate");
    const writable = byCategory.filter((lane) => lane.fleet?.readOnly === false);

    expect(deepOrGate.map((lane) => lane.role)).toEqual(["planner", "metis", "momus", "code-reviewer", "gate-reviewer"]);
    for (const lane of deepOrGate) {
      expect(lane.providerAdapter, `${lane.role} is a ${lane.fleetCategory} lane`)
        .toBe(`codex/${DEFAULT_CODEX_FLEET_MODEL}/max`);
    }

    expect(writable.map((lane) => lane.role)).toEqual(["executor"]);
    for (const lane of writable) {
      expect(lane.providerAdapter, `${lane.role} is a writable lane`)
        .toBe(`codex/${DEFAULT_CODEX_FLEET_MODEL}/high`);
    }
  });

  it("keeps the quick tier on the fleet model, only cheaper by effort", () => {
    expect(resolveFleetLanePolicy({ fleetCategory: "quick" }).providerAdapter)
      .toBe(`codex/${DEFAULT_CODEX_FLEET_MODEL}/low`);
    for (const category of ["quick", "standard", "deep", "gate"] as const) {
      const adapter = resolveFleetLanePolicy({ fleetCategory: category }).providerAdapter!;
      expect(adapter.startsWith(`codex/${DEFAULT_CODEX_FLEET_MODEL}/`), `${category} names a second model: ${adapter}`)
        .toBe(true);
    }
  });

  it("keeps the retired quick-tier model out of every resolved adapter", () => {
    const adapters = [
      ...FLEET_LANE_ROLES.map((role) => resolveFleetLanePolicy({ laneRole: role }).providerAdapter!),
      ...(["quick", "standard", "deep", "gate"] as const).map(
        (category) => resolveFleetLanePolicy({ fleetCategory: category }).providerAdapter!
      )
    ];
    for (const adapter of adapters) {
      expect(adapter).not.toContain("gpt-5.4-mini");
      expect(adapter).not.toContain("gpt-5.6-sol");
    }
  });

  it("keeps the default adapter constant consistent with the model and effort defaults", () => {
    expect(DEFAULT_CODEX_FLEET_PROVIDER_ADAPTER)
      .toBe(`codex/${DEFAULT_CODEX_FLEET_MODEL}/${DEFAULT_CODEX_FLEET_REASONING_EFFORT}`);
    expect(CODEX_FLEET_REASONING_EFFORTS).toContain(DEFAULT_CODEX_FLEET_REASONING_EFFORT);
  });

  it("preserves an explicit ultra adapter for deliberate nested delegation", () => {
    expect(resolveFleetLanePolicy({
      laneRole: "executor",
      providerAdapter: `codex/${DEFAULT_CODEX_FLEET_MODEL}/ultra`
    }).providerAdapter).toBe(`codex/${DEFAULT_CODEX_FLEET_MODEL}/ultra`);
  });

  it("threads the explicit surface guarantee into executor lane brief metadata", () => {
    const policy = resolveFleetLanePolicy({ laneRole: "executor" });

    expect(policy.fleet?.operatingRules.join("\n")).toContain(
      "explicit --surface value; that explicit surface is authoritative over inherited shell env markers"
    );
  });
});

describe("fleetLaneRoleReasoningEffort", () => {
  // The ladder is exported so the supervisor's over-spend warning judges an override against the
  // effort the preset ACTUALLY resolves. Before this it kept a second hand-written copy that had
  // already drifted (it still said metis: "high").
  it.each([...FLEET_LANE_ROLES])("%s reports the effort its preset adapter resolves to", (role) => {
    const effort = fleetLaneRoleReasoningEffort(role);

    expect(effort, `${role} has no ladder entry`).toBeDefined();
    expect(CODEX_FLEET_REASONING_EFFORTS as readonly string[]).toContain(effort!);
    expect(resolveFleetLanePolicy({ laneRole: role }).providerAdapter)
      .toBe(`codex/${DEFAULT_CODEX_FLEET_MODEL}/${effort}`);
  });

  it.each([
    ["an unknown role", "not-a-lane-role"],
    ["the empty string", ""],
    // A bare object index would answer these from Object.prototype and rank a lane against a function.
    ["an inherited object key", "constructor"],
    ["a prototype key", "__proto__"],
    ["a role alias the presets do not name", "reviewer"]
  ])("returns undefined for %s", (_label, role) => {
    expect(fleetLaneRoleReasoningEffort(role)).toBeUndefined();
  });
});

describe("fleet-lanes claims and contract input guards", () => {
  it("normalizePathSegments handles falsy or non-string inputs safely", async () => {
    const { normalizePathSegments } = await import("../src/fleet-lanes/claims.js");
    expect(normalizePathSegments(undefined as any)).toBe("");
    expect(normalizePathSegments(null as any)).toBe("");
  });

  it("normalizedToken handles falsy or non-string values safely", async () => {
    const { normalizedToken } = await import("../src/fleet-lanes/completion-contract.js");
    expect(normalizedToken(null as any)).toBe("");
    expect(normalizedToken(undefined as any)).toBe("");
  });
});

