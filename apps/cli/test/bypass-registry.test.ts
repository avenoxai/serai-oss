import * as childProcess from "node:child_process";
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, statSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { pathToFileURL } from "node:url";
import { resolve } from "node:path";
import { handleBypassCommand } from "../src/handlers/bypass.js";
import { applyConnectNever, repoBypassMarkerPath } from "../src/offered-repos.js";
import { trustedGitCandidates } from "../src/bypass-marker.js";
import * as bypass from "../src/bypass-marker.js";
vi.mock("node:child_process", async (importOriginal) => ({
  ...await importOriginal<typeof import("node:child_process")>()
}));

/**
 * These rows stage an owner grant, or read consent, with the host's own platform. A grant is
 * refused on win32 because the consent registry cannot be permission-verified there (issue #259),
 * so they are skipped there, and only there, with that reason in the title. The injected-win32
 * rows below keep running on every host and are the Windows contract.
 */
const GRANT_SKIP_REASON = "bypass grants are refused on Windows until issue #259";
const GRANT_UNAVAILABLE = process.platform === "win32";
function grantTitle(title: string): string {
  return GRANT_UNAVAILABLE ? `${title} [skipped: ${GRANT_SKIP_REASON}]` : title;
}

let home: string;
let repo: string;
beforeEach(() => {
  home = realpathSync(mkdtempSync(join(tmpdir(), "bypass-registry-")));
  repo = join(home, "repo"); mkdirSync(join(repo, ".git"), { recursive: true });
  writeFileSync(join(repo, ".git", "config"), '[remote "origin"]\n\turl = https://example.invalid/owner/repo.git\n');
  writeFileSync(join(repo, ".serai-bypass"), "requested by repository\n");
});
afterEach(() => { vi.restoreAllMocks(); rmSync(home, { recursive: true, force: true }); });
describe("owner-authorized bypass", () => {
  it.skipIf(GRANT_UNAVAILABLE)(grantTitle("ignores a repository-supplied marker and emits exactly one stderr diagnostic"), () => {
    const stderr = vi.spyOn(process.stderr, "write").mockReturnValue(true);
    const env = {};
    expect(bypass.findBypassMarker(repo, env, home)).toBeUndefined();
    expect(bypass.findBypassMarker(repo, env, home)).toBeUndefined();
    expect(stderr).toHaveBeenCalledTimes(1);
    expect(String(stderr.mock.calls[0]?.[0])).toMatch(/ignored.*owner.*grant/i);
  });
  it("honors the explicit operator environment override without a grant", () => {
    expect(bypass.findBypassMarker(repo, { SERAI_BYPASS: "1" }, home)).toBe("env:SERAI_BYPASS");
  });
});

describe("registry identity and custody", () => {
  it.skipIf(GRANT_UNAVAILABLE).each(["remote fingerprint", "registry version"] as const)(grantTitle("writes the version-1 fingerprint contract and rejects a tampered %s"), (field) => {
    const result = bypass.grantCodebaseBypass(repo, home);
    const registry = JSON.parse(readFileSync(result.registryPath, "utf8")) as {
      version: number;
      grants: Record<string, { root: string; remoteFingerprint: string }>;
    };
    const [key, grant] = Object.entries(registry.grants)[0]!;
    expect(registry.version).toBe(1);
    expect(key).toMatch(/^[a-f0-9]{64}$/);
    expect(grant).toEqual({ root: repo, remoteFingerprint: expect.stringMatching(/^[a-f0-9]{64}$/) });
    expect(bypass.findBypassMarker(repo, {}, home)).toBe(join(repo, ".serai-bypass"));

    // Each rejection starts from valid consent, so one bad field cannot mask the other.
    if (field === "remote fingerprint") grant.remoteFingerprint = "0".repeat(64);
    else registry.version = 2;
    writeFileSync(result.registryPath, JSON.stringify(registry) + "\n", { mode: 0o600 });
    expect(bypass.findBypassMarker(repo, {}, home)).toBeUndefined();
  });
  it.skipIf(GRANT_UNAVAILABLE)(grantTitle("grants only the canonical repo, never its sibling, and never writes a raw remote URL"), () => {
    const result = bypass.grantCodebaseBypass(repo, home);
    expect(statSync(result.registryPath).mode & 0o777).toBe(0o600);
    expect(readFileSync(result.registryPath, "utf8")).not.toContain("https://");
    const nested = join(repo, "nested"); mkdirSync(nested);
    expect(bypass.findBypassMarker(nested, {}, home)).toBe(join(repo, ".serai-bypass"));
    const sibling = join(home, "sibling"); mkdirSync(sibling);
    writeFileSync(join(sibling, ".serai-bypass"), "");
    expect(bypass.findBypassMarker(sibling, {}, home)).toBeUndefined();
  });
  it.skipIf(GRANT_UNAVAILABLE)(grantTitle("invalidates consent when the first remote changes"), () => {
    bypass.grantCodebaseBypass(repo, home);
    writeFileSync(join(repo, ".git", "config"), '[remote "origin"]\nurl = https://example.invalid/attacker/repo.git\n');
    expect(bypass.findBypassMarker(repo, {}, home)).toBeUndefined();
  });
  it.skipIf(GRANT_UNAVAILABLE)(grantTitle("fingerprints the first remote supplied through a Git include"), () => {
    const included = join(repo, ".git", "remotes");
    writeFileSync(join(repo, ".git", "config"), '[include]\npath = remotes\n');
    writeFileSync(included, '[remote "origin"]\nurl = https://example.invalid/owner/one.git\n');
    bypass.grantCodebaseBypass(repo, home);
    expect(bypass.findBypassMarker(repo, {}, home)).toBe(join(repo, ".serai-bypass"));
    writeFileSync(included, '[remote "origin"]\nurl = https://example.invalid/attacker/two.git\n');
    expect(bypass.findBypassMarker(repo, {}, home)).toBeUndefined();
  });
  it.skipIf(GRANT_UNAVAILABLE)(grantTitle("fingerprints the entire first remote value, including escaped newlines"), () => {
    writeFileSync(join(repo, ".git", "config"), '[remote "origin"]\nurl = "https://example.invalid/repo\\nfirst"\n');
    bypass.grantCodebaseBypass(repo, home);
    writeFileSync(join(repo, ".git", "config"), '[remote "origin"]\nurl = "https://example.invalid/repo\\nsecond"\n');
    expect(bypass.findBypassMarker(repo, {}, home)).toBeUndefined();
  });
  it.skipIf(GRANT_UNAVAILABLE)(grantTitle("invalidates a linked worktree grant when its worktree-specific first remote changes"), () => {
    writeFileSync(join(repo, ".git", "config"), "[extensions]\nworktreeConfig = true\n");
    const linked = join(home, "linked");
    const admin = join(repo, ".git", "worktrees", "linked");
    mkdirSync(linked); mkdirSync(admin, { recursive: true });
    writeFileSync(join(linked, ".git"), "gitdir: " + admin + "\n");
    writeFileSync(join(admin, "commondir"), "../..\n");
    writeFileSync(join(linked, ".serai-bypass"), "");
    const config = join(admin, "config.worktree");
    writeFileSync(config, '[remote "origin"]\nurl = https://example.invalid/first.git\n');
    bypass.grantCodebaseBypass(linked, home);
    writeFileSync(config, '[remote "origin"]\nurl = https://example.invalid/second.git\n');
    expect(bypass.findBypassMarker(linked, {}, home)).toBeUndefined();
  });
  it.skipIf(GRANT_UNAVAILABLE).each([0o644, 0o660, 0o400])(grantTitle("refuses registry permissions %s"), (mode) => {
    const result = bypass.grantCodebaseBypass(repo, home);
    chmodSync(result.registryPath, mode);
    expect(bypass.findBypassMarker(repo, {}, home)).toBeUndefined();
    expect(() => bypass.grantCodebaseBypass(repo, home)).toThrow(/owner-only/);
  });
  it.skipIf(GRANT_UNAVAILABLE)(grantTitle("rejects a symlinked registry even when its target is 0600"), () => {
    const result = bypass.grantCodebaseBypass(repo, home);
    const contents = readFileSync(result.registryPath);
    rmSync(result.registryPath);
    const target = join(repo, "attacker-registry"); writeFileSync(target, contents, { mode: 0o600 });
    symlinkSync(target, result.registryPath);
    expect(bypass.findBypassMarker(repo, {}, home)).toBeUndefined();
    expect(() => bypass.grantCodebaseBypass(repo, home)).toThrow();
  });
  it.skipIf(GRANT_UNAVAILABLE)(grantTitle("canonicalizes aliases but cannot walk a symlink outside HOME"), () => {
    bypass.grantCodebaseBypass(repo, home);
    const alias = join(home, "alias"); symlinkSync(repo, alias);
    expect(bypass.findBypassMarker(alias, {}, home)).toBe(join(repo, ".serai-bypass"));
    const outside = realpathSync(mkdtempSync(join(tmpdir(), "outside-bypass-")));
    try {
      writeFileSync(join(outside, ".serai-bypass"), "");
      const escape = join(home, "escape"); symlinkSync(outside, escape);
      expect(bypass.findBypassMarker(escape, {}, home)).toBeUndefined();
      expect(() => bypass.grantCodebaseBypass(escape, home)).toThrow(/outside HOME/);
    } finally { rmSync(outside, { recursive: true, force: true }); }
  });
  it.skipIf(GRANT_UNAVAILABLE)(grantTitle("refuses malformed registries and unsafe parent directories"), () => {
    const result = bypass.grantCodebaseBypass(repo, home);
    writeFileSync(result.registryPath, "{");
    expect(bypass.findBypassMarker(repo, {}, home)).toBeUndefined();
    expect(() => bypass.grantCodebaseBypass(repo, home)).toThrow();
    chmodSync(join(home, ".serai"), 0o777);
    expect(bypass.findBypassMarker(repo, {}, home)).toBeUndefined();
  });
});


describe("lexical repository binding", () => {
  it.skipIf(GRANT_UNAVAILABLE)(grantTitle("never lends a granted repository's consent to another repository's symlink, in TS and the launcher"), async () => {
    const dev = await import(pathToFileURL(resolve("bin/dev-hook.mjs")).href);
    vi.spyOn(process.stderr, "write").mockReturnValue(true);
    bypass.grantCodebaseBypass(repo, home);
    const sub = join(repo, "sub"); mkdirSync(sub);
    const other = join(home, "other"); mkdirSync(join(other, ".git"), { recursive: true });
    const intoSub = join(other, "link"); symlinkSync(join("..", "repo", "sub"), intoSub);
    const ontoRoot = join(other, "root-link"); symlinkSync(join("..", "repo"), ontoRoot);
    const marker = join(repo, ".serai-bypass");
    expect(bypass.findBypassMarker(sub, {}, home)).toBe(marker);
    // Lexically inside `other`, physically inside the granted repository: refused.
    expect(bypass.findBypassMarker(intoSub, {}, home)).toBeUndefined();
    expect(dev.findBypassMarker(intoSub, {}, home)).toBeUndefined();
    // The link onto the root is itself a lexical git root resolving to the grant.
    expect(bypass.findBypassMarker(ontoRoot, {}, home)).toBe(marker);
    expect(dev.findBypassMarker(ontoRoot, {}, home)).toBe(marker);
    expect(bypass.findBypassMarker(other, {}, home)).toBeUndefined();
  });
});

describe("launcher parity and explicit grant verb", () => {
  it.skipIf(GRANT_UNAVAILABLE)(grantTitle("the grant handler refuses implicit consent and grants only its explicit path"), () => {
    expect(() => handleBypassCommand({}, home)).toThrow(/Usage: hub bypass --grant/);
    expect(() => handleBypassCommand({ grant: " " }, home)).toThrow(/Usage/);
    expect(handleBypassCommand({ grant: repo }, home)).toMatchObject({ granted: true, root: repo });
    expect(bypass.findBypassMarker(repo, {}, home)).toBe(join(repo, ".serai-bypass"));
  });
  it.skipIf(GRANT_UNAVAILABLE)(grantTitle("uses --homeDir for the owner grant registry"), () => {
    const processHome = realpathSync(mkdtempSync(join(tmpdir(), "bypass-process-home-")));
    try {
      const result = handleBypassCommand({ grant: repo, homeDir: home }, processHome);

      expect(result.registryPath).toBe(join(home, ".serai", "bypass.json"));
      expect(existsSync(join(processHome, ".serai", "bypass.json"))).toBe(false);
      expect(bypass.findBypassMarker(repo, {}, home)).toBe(join(repo, ".serai-bypass"));
    } finally {
      rmSync(processHome, { recursive: true, force: true });
    }
  });
  it.skipIf(GRANT_UNAVAILABLE)(grantTitle("the --homeDir home is also the grant boundary, and nothing is written when it refuses"), () => {
    const otherHome = realpathSync(mkdtempSync(join(tmpdir(), "bypass-other-home-")));
    try {
      // `repo` sits inside the fallback home, but the flag names a home that does not contain it.
      expect(() => handleBypassCommand({ grant: repo, homeDir: otherHome }, home)).toThrow(/^Bypass path is outside HOME\.$/);
      expect(existsSync(join(otherHome, ".serai", "bypass.json"))).toBe(false);
      expect(existsSync(join(home, ".serai", "bypass.json"))).toBe(false);
    } finally {
      rmSync(otherHome, { recursive: true, force: true });
    }
  });
  it.skipIf(GRANT_UNAVAILABLE).each([[""], [true], [7], [undefined]])(grantTitle("keeps the fallback home for an empty or non-string --homeDir (%j)"), (homeDir) => {
    expect(handleBypassCommand({ grant: repo, homeDir }, home).registryPath).toBe(join(home, ".serai", "bypass.json"));
  });
  it.skipIf(GRANT_UNAVAILABLE)(grantTitle("dev launcher refuses ungranted markers and matches registry revocation"), async () => {
    const dev = await import(pathToFileURL(resolve("bin/dev-hook.mjs")).href);
    expect(dev.findBypassMarker(repo, {}, home)).toBeUndefined();
    const grant = bypass.grantCodebaseBypass(repo, home);
    expect(dev.findBypassMarker(repo, {}, home)).toBe(bypass.findBypassMarker(repo, {}, home));
    chmodSync(grant.registryPath, 0o644);
    expect(dev.findBypassMarker(repo, {}, home)).toBeUndefined();
  });
});


describe("Git config timeout", () => {
  afterEach(() => { bypass.setBypassGitConfigTimeoutForTests(); });

  it.skipIf(GRANT_UNAVAILABLE)(grantTitle("keeps the production timeout at 2000ms"), () => {
    const runner = vi.spyOn(childProcess, "execFileSync").mockReturnValue("remote.origin.url\nhttps://example.invalid/repo.git\0");
    bypass.grantCodebaseBypass(repo, home);
    expect(runner).toHaveBeenCalledWith("/usr/bin/git", expect.any(Array), expect.objectContaining({ timeout: 2000 }));
  });

  it.skipIf(GRANT_UNAVAILABLE)(grantTitle("lets fixture setup use a longer timeout and restores the production default"), () => {
    const runner = vi.spyOn(childProcess, "execFileSync").mockReturnValue("remote.origin.url\nhttps://example.invalid/repo.git\0");
    bypass.setBypassGitConfigTimeoutForTests(30_000);
    bypass.grantCodebaseBypass(repo, home);
    expect(runner.mock.calls.at(-1)?.[2]).toMatchObject({ timeout: 30_000 });
    bypass.setBypassGitConfigTimeoutForTests();
    bypass.grantCodebaseBypass(repo, home);
    expect(runner.mock.calls.at(-1)?.[2]).toMatchObject({ timeout: 2000 });
  });

  it.each([0, -1, NaN, Infinity, 0.5])("refuses an unbounded or invalid timeout %s", (timeout) => {
    expect(() => bypass.setBypassGitConfigTimeoutForTests(timeout)).toThrowError(new Error("Bypass Git config timeout must be a positive integer."));
  });

  it.skipIf(GRANT_UNAVAILABLE)(grantTitle("fails closed on timeout with the exact diagnostic and preserves existing consent"), () => {
    const grant = bypass.grantCodebaseBypass(repo, home);
    const before = readFileSync(grant.registryPath, "utf8");
    vi.spyOn(childProcess, "execFileSync").mockImplementation(() => {
      throw Object.assign(new Error("fixture Git timeout"), { code: "ETIMEDOUT", status: null });
    });
    expect(() => bypass.grantCodebaseBypass(repo, home)).toThrowError(new Error("Cannot resolve repository remote identity."));
    expect(bypass.resolveCodebaseBypass(repo, {}, home)).toEqual({ active: false });
    expect(readFileSync(grant.registryPath, "utf8")).toBe(before);
  });
});

describe("Windows: consent stays fail-closed (#259)", () => {
  const UNSUPPORTED = new Error(
    "Bypass grants are not supported on Windows yet: the consent registry cannot be permission-verified; tracking issue #259."
  );

  it("names the real reason instead of a Git identity failure", () => {
    expect(bypass.BYPASS_GRANT_UNSUPPORTED_ON_WINDOWS).toBe(UNSUPPORTED.message);
    expect(() => bypass.assertBypassGrantSupported("win32")).toThrowError(UNSUPPORTED);
    expect(UNSUPPORTED.message).not.toMatch(/remote identity/);
  });

  it.each(["linux", "darwin", "freebsd"] as const)("leaves grants available on %s", (platform) => {
    expect(() => bypass.assertBypassGrantSupported(platform)).not.toThrow();
  });

  it("hub bypass --grant refuses before running Git or writing a registry", () => {
    const runner = vi.spyOn(childProcess, "execFileSync");
    expect(() => handleBypassCommand({ grant: repo }, home, "win32")).toThrowError(UNSUPPORTED);
    expect(() => bypass.grantCodebaseBypass(repo, home, "win32")).toThrowError(UNSUPPORTED);
    expect(runner).not.toHaveBeenCalled();
    expect(existsSync(join(home, ".serai"))).toBe(false);
    expect(bypass.findBypassMarker(repo, {}, home)).toBeUndefined();
  });

  it("hub connect --never refuses before writing a marker it could never authorize", () => {
    const fresh = join(home, "fresh"); mkdirSync(join(fresh, ".git"), { recursive: true });
    expect(() => applyConnectNever(fresh, home, "win32")).toThrowError(UNSUPPORTED);
    expect(existsSync(repoBypassMarkerPath(fresh))).toBe(false);
    expect(existsSync(join(home, ".serai"))).toBe(false);
  });

  it("the dev launcher mirror refuses with the same message", async () => {
    const dev = await import(pathToFileURL(resolve("bin/dev-hook.mjs")).href);
    expect(() => dev.grantCodebaseBypass(repo, home, "win32")).toThrowError(UNSUPPORTED);
    expect(existsSync(join(home, ".serai"))).toBe(false);
  });

  it.skipIf(GRANT_UNAVAILABLE)(grantTitle("an existing owner grant is still honored on POSIX after the Windows refusal"), () => {
    expect(() => bypass.grantCodebaseBypass(repo, home, "win32")).toThrowError(UNSUPPORTED);
    bypass.grantCodebaseBypass(repo, home);
    expect(bypass.findBypassMarker(repo, {}, home)).toBe(join(repo, ".serai-bypass"));
  });
});

describe("findBypassMarker on win32 (no grant can exist until #259)", () => {
  const POSIX_HINT = "Serai ignored .serai-bypass: no matching owner-only grant; use hub bypass --grant <path>.\n";
  const WINDOWS_HINT = "Serai ignored .serai-bypass: bypass grants are not supported on Windows yet (tracking issue #259). The operator override is SERAI_BYPASS=1.\n";

  it("fails closed without spawning Git and names the real situation instead of the grant command", () => {
    const runner = vi.spyOn(childProcess, "execFileSync");
    const stderr = vi.spyOn(process.stderr, "write").mockReturnValue(true);
    const env: NodeJS.ProcessEnv = {};

    expect(bypass.findBypassMarker(repo, env, home, "win32")).toBeUndefined();
    expect(bypass.findBypassMarker(repo, env, home, "win32")).toBeUndefined();

    expect(runner).not.toHaveBeenCalled();
    expect(stderr.mock.calls.map((call) => String(call[0]))).toEqual([WINDOWS_HINT]);
    expect(bypass.BYPASS_MARKER_IGNORED_ON_WINDOWS).toBe(WINDOWS_HINT);
    expect(WINDOWS_HINT).not.toContain("--grant");
  });

  it.skipIf(GRANT_UNAVAILABLE)(grantTitle("stays closed even when a valid owner grant is on disk, still without Git"), () => {
    bypass.grantCodebaseBypass(repo, home);
    expect(bypass.findBypassMarker(repo, {}, home)).toBe(join(repo, ".serai-bypass"));
    const runner = vi.spyOn(childProcess, "execFileSync");
    vi.spyOn(process.stderr, "write").mockReturnValue(true);

    expect(bypass.findBypassMarker(repo, {}, home, "win32")).toBeUndefined();
    expect(runner).not.toHaveBeenCalled();
  });

  it("still honors the operator environment override and stays silent without a marker", () => {
    const runner = vi.spyOn(childProcess, "execFileSync");
    const stderr = vi.spyOn(process.stderr, "write").mockReturnValue(true);
    expect(bypass.findBypassMarker(repo, { SERAI_BYPASS: "1" }, home, "win32")).toBe("env:SERAI_BYPASS");
    rmSync(join(repo, ".serai-bypass"));
    expect(bypass.findBypassMarker(repo, {}, home, "win32")).toBeUndefined();
    expect(runner).not.toHaveBeenCalled();
    expect(stderr).not.toHaveBeenCalled();
  });

  it.each(["linux", "darwin", "freebsd"] as const)("keeps the identity read and the grant hint byte for byte on %s", (platform) => {
    const runner = vi.spyOn(childProcess, "execFileSync");
    const stderr = vi.spyOn(process.stderr, "write").mockReturnValue(true);
    expect(bypass.findBypassMarker(repo, {}, home, platform)).toBeUndefined();
    expect(runner).toHaveBeenCalled();
    expect(runner.mock.calls[0]![0]).toBe("/usr/bin/git");
    expect(stderr.mock.calls.map((call) => String(call[0]))).toEqual([POSIX_HINT]);
  });

  it.skipIf(GRANT_UNAVAILABLE)(grantTitle("the dev launcher mirror behaves identically on both platforms"), async () => {
    const dev = await import(pathToFileURL(resolve("bin/dev-hook.mjs")).href);
    const stderr = vi.spyOn(process.stderr, "write").mockReturnValue(true);
    expect(dev.findBypassMarker(repo, {}, home, "win32")).toBeUndefined();
    expect(dev.findBypassMarker(repo, {}, home, "linux")).toBeUndefined();
    expect(stderr.mock.calls.map((call) => String(call[0]))).toEqual([WINDOWS_HINT, POSIX_HINT]);
    bypass.grantCodebaseBypass(repo, home);
    expect(dev.findBypassMarker(repo, {}, home, "linux")).toBe(join(repo, ".serai-bypass"));
    expect(dev.findBypassMarker(repo, {}, home, "win32")).toBeUndefined();
    expect(dev.findBypassMarker(repo, { SERAI_BYPASS: "1" }, home, "win32")).toBe("env:SERAI_BYPASS");
  });
});

describe("bypassGitInvocation", () => {
  const POSIX_ENV = (bound: string) => ({ PATH: "/usr/bin:/bin", HOME: bound, GIT_CONFIG_NOSYSTEM: "1", GIT_CONFIG_GLOBAL: "/dev/null" });

  it.each(["linux", "darwin", "freebsd"] as const)("keeps the literal executable and environment on %s", (platform) => {
    const refuse = vi.fn(() => false);
    expect(bypass.bypassGitInvocation("/home/owner", platform, refuse)).toEqual({ executable: "/usr/bin/git", env: POSIX_ENV("/home/owner") });
    // No /bin/git fallback and no probing on POSIX: the executable is a constant.
    expect(refuse).not.toHaveBeenCalled();
  });

  it.skipIf(GRANT_UNAVAILABLE)(grantTitle("runs the consent identity read on POSIX with exactly that executable and environment"), () => {
    const runner = vi.spyOn(childProcess, "execFileSync").mockReturnValue("remote.origin.url\nhttps://example.invalid/repo.git\0");
    bypass.grantCodebaseBypass(repo, home);
    expect(runner).toHaveBeenCalled();
    for (const call of runner.mock.calls) {
      expect(call[0]).toBe("/usr/bin/git");
      expect((call[2] as { env: unknown }).env).toEqual(POSIX_ENV(home));
    }
  });

  // #259: the platform a caller injects governs the Git lookup of the identity read too, not only
  // the grant gate; otherwise a win32 host probes the Windows candidates for a POSIX-injected call.
  it("an injected POSIX platform governs the identity read even when the host reports win32", async () => {
    const dev = await import(pathToFileURL(resolve("bin/dev-hook.mjs")).href);
    const hostPlatform = Object.getOwnPropertyDescriptor(process, "platform")!;
    const runner = vi.spyOn(childProcess, "execFileSync").mockReturnValue("remote.origin.url\nhttps://example.invalid/repo.git\0");
    vi.spyOn(process.stderr, "write").mockReturnValue(true);
    Object.defineProperty(process, "platform", { ...hostPlatform, value: "win32" });
    try {
      for (const findBypassMarker of [bypass.findBypassMarker, dev.findBypassMarker as typeof bypass.findBypassMarker]) {
        runner.mockClear();
        expect(findBypassMarker(repo, {}, home, "linux")).toBeUndefined();
        expect(runner).toHaveBeenCalled();
        for (const call of runner.mock.calls) {
          expect(call[0]).toBe("/usr/bin/git");
          expect((call[2] as { env: unknown }).env).toEqual(POSIX_ENV(home));
        }
      }
    } finally {
      Object.defineProperty(process, "platform", hostPlatform);
    }
  });

  it("on win32 takes the first fixed install location that exists, in trust order", () => {
    const [cmd, bin, cmd86] = trustedGitCandidates("win32");
    expect(bypass.bypassGitInvocation("C:\\Users\\owner", "win32", () => true)).toEqual({
      executable: cmd,
      env: { PATH: "C:\\Program Files\\Git\\cmd", HOME: "C:\\Users\\owner", GIT_CONFIG_NOSYSTEM: "1", GIT_CONFIG_GLOBAL: "NUL" }
    });
    expect(bypass.bypassGitInvocation("C:\\Users\\owner", "win32", (candidate) => candidate === cmd86).executable).toBe(cmd86);
    expect(bypass.bypassGitInvocation("C:\\Users\\owner", "win32", (candidate) => candidate !== cmd).executable).toBe(bin);
  });

  it("on win32 only ever offers the fixed candidates to the existence check", () => {
    const seen: string[] = [];
    expect(() => bypass.bypassGitInvocation("C:\\Users\\owner", "win32", (candidate) => { seen.push(candidate); return false; }))
      .toThrowError(new Error("Cannot resolve repository remote identity."));
    expect(seen).toEqual([...trustedGitCandidates("win32")]);
  });

  it("the dev launcher mirror resolves identically on both platforms", async () => {
    const dev = await import(pathToFileURL(resolve("bin/dev-hook.mjs")).href);
    for (const platform of ["linux", "darwin", "win32"] as const) {
      expect(dev.bypassGitInvocation("/h", platform, () => true)).toEqual(bypass.bypassGitInvocation("/h", platform, () => true));
    }
    expect(() => dev.bypassGitInvocation("/h", "win32", () => false)).toThrowError(new Error("Cannot resolve repository remote identity."));
  });
});
