import { readFileSync } from "node:fs";
import { createRequire } from "node:module";
import { resolve } from "node:path";
import { pathToFileURL } from "node:url";
import { afterEach, describe, expect, it } from "vitest";
import {
  POSIX_TRUSTED_GIT_CANDIDATES,
  WIN32_TRUSTED_GIT_CANDIDATES,
  trustedGitCandidates
} from "../src/bypass-marker.js";

const FIXED_WIN32 = [
  "C:\\Program Files\\Git\\cmd\\git.exe",
  "C:\\Program Files\\Git\\bin\\git.exe",
  "C:\\Program Files (x86)\\Git\\cmd\\git.exe",
  "C:\\Program Files (x86)\\Git\\bin\\git.exe"
];
const FIXED_POSIX = ["/usr/bin/git", "/bin/git"];
const STEERING_ENV = ["ProgramFiles", "ProgramFiles(x86)", "LOCALAPPDATA", "PATH"] as const;

describe("trustedGitCandidates", () => {
  const saved = new Map<string, string | undefined>();
  afterEach(() => {
    for (const [key, value] of saved) {
      if (value === undefined) delete process.env[key];
      else process.env[key] = value;
    }
    saved.clear();
  });

  it.each(["linux", "darwin", "freebsd", "aix"] as const)("keeps the POSIX list untouched on %s", (platform) => {
    expect([...trustedGitCandidates(platform)]).toEqual(FIXED_POSIX);
  });

  it("trusts only the fixed administrator-owned install paths on win32, in order", () => {
    expect([...trustedGitCandidates("win32")]).toEqual(FIXED_WIN32);
  });

  it("defaults to the running platform", () => {
    expect(trustedGitCandidates()).toBe(trustedGitCandidates(process.platform));
  });

  it.each(["win32", "linux"] as const)("ignores every environment variable that could steer the lookup on %s", (platform) => {
    const before = [...trustedGitCandidates(platform)];
    for (const key of STEERING_ENV) {
      saved.set(key, process.env[key]);
      process.env[key] = "D:\\attacker-controlled";
    }
    expect([...trustedGitCandidates(platform)]).toEqual(before);
    expect(trustedGitCandidates(platform).some((candidate) => candidate.includes("attacker"))).toBe(false);
  });

  it("never lists a per-user or relative location", () => {
    for (const candidate of WIN32_TRUSTED_GIT_CANDIDATES) {
      expect(candidate).toMatch(/^C:\\Program Files(?: \(x86\))?\\Git\\(?:cmd|bin)\\git\.exe$/);
      expect(candidate).not.toMatch(/Users|AppData|Programs\\Git/i);
    }
    for (const candidate of POSIX_TRUSTED_GIT_CANDIDATES) expect(candidate).toMatch(/^\/(?:usr\/)?bin\/git$/);
  });

  it("returns frozen lists a caller cannot extend", () => {
    expect(Object.isFrozen(trustedGitCandidates("win32"))).toBe(true);
    expect(Object.isFrozen(trustedGitCandidates("linux"))).toBe(true);
    expect(() => (trustedGitCandidates("win32") as string[]).push("C:\\Users\\x\\git.exe")).toThrow(TypeError);
  });
});

describe("trusted Git lookups never read the environment", () => {
  // The copies that cannot import the shared helper (a self-contained dev launcher, the MCP
  // server, and the sealed web observation module) must not regrow an env-derived candidate.
  it.each([
    "src/bundle-info.ts",
    "src/bypass-marker.ts",
    "bin/dev-hook.mjs",
    "../mcp-server/src/bypass-grant.ts",
    "../web/scripts/build-observation.cjs"
  ])("%s derives no Git candidate from ProgramFiles or LOCALAPPDATA", (file) => {
    const source = readFileSync(resolve(file), "utf8");
    expect(source).not.toMatch(/process\.env(?:\.|\[\s*["'])(?:ProgramFiles|LOCALAPPDATA)/);
    expect(source).not.toMatch(/Programs["',\s\\]+Git/);
  });

  it("keeps the sealed web observation module on the identical lists", () => {
    const observation = createRequire(import.meta.url)(resolve("../web/scripts/build-observation.cjs")) as {
      trustedGitCandidates: (platform?: NodeJS.Platform) => readonly string[];
    };
    expect([...observation.trustedGitCandidates("win32")]).toEqual(FIXED_WIN32);
    for (const platform of ["linux", "darwin"] as const) {
      expect([...observation.trustedGitCandidates(platform)]).toEqual(FIXED_POSIX);
    }
  });

  it("keeps the dev launcher mirror on the identical win32 list", async () => {
    const dev = await import(pathToFileURL(resolve("bin/dev-hook.mjs")).href) as { WIN32_TRUSTED_GIT_CANDIDATES: readonly string[] };
    expect([...dev.WIN32_TRUSTED_GIT_CANDIDATES]).toEqual(FIXED_WIN32);
  });
});
