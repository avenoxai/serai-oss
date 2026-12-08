import { describe, expect, it } from "vitest";
import {
  NO_WIN32_BASH_MESSAGE,
  bashExecutable,
  resolveBashExecutable,
  win32BashCandidates
} from "./helpers/bash-executable";

// Issue #296: the deploy-lane suites source the real scripts/deploy.sh and need a working bash.
// The Windows branch cannot run here, so its pure logic is exercised with an injected platform,
// environment and file probe.

const WINDOWS_ENV = {
  ProgramFiles: "C:\\Program Files",
  "ProgramFiles(x86)": "C:\\Program Files (x86)",
  LOCALAPPDATA: "C:\\Users\\dev\\AppData\\Local",
  PATH: "C:\\Windows\\System32;C:\\attacker\\bin"
};

function neverProbed(candidate: string): boolean {
  throw new Error(`unexpected filesystem probe: ${candidate}`);
}

describe("resolveBashExecutable", () => {
  it.each(["darwin", "linux", "freebsd"] as const)(
    "keeps the bare PATH-resolved name on %s without probing the filesystem",
    (platform) => {
      expect(resolveBashExecutable({ platform, env: WINDOWS_ENV, isFile: neverProbed })).toBe("bash");
    }
  );

  it("picks the first fixed Git for Windows location that exists", () => {
    const probed: string[] = [];
    const resolved = resolveBashExecutable({
      platform: "win32",
      env: WINDOWS_ENV,
      isFile: (candidate) => {
        probed.push(candidate);
        return candidate === "C:\\Users\\dev\\AppData\\Local\\Programs\\Git\\bin\\bash.exe";
      }
    });

    expect(resolved).toBe("C:\\Users\\dev\\AppData\\Local\\Programs\\Git\\bin\\bash.exe");
    expect(probed).toEqual([
      "C:\\Program Files\\Git\\bin\\bash.exe",
      "C:\\Program Files\\Git\\usr\\bin\\bash.exe",
      "C:\\Program Files (x86)\\Git\\bin\\bash.exe",
      "C:\\Users\\dev\\AppData\\Local\\Programs\\Git\\bin\\bash.exe"
    ]);
  });

  it("prefers the machine-wide install over a per-user one when both exist", () => {
    expect(resolveBashExecutable({ platform: "win32", env: WINDOWS_ENV, isFile: () => true }))
      .toBe("C:\\Program Files\\Git\\bin\\bash.exe");
  });

  it("never consults PATH or returns the bare name on Windows", () => {
    const probed: string[] = [];
    expect(() =>
      resolveBashExecutable({
        platform: "win32",
        env: WINDOWS_ENV,
        isFile: (candidate) => {
          probed.push(candidate);
          return false;
        }
      })
    ).toThrow(NO_WIN32_BASH_MESSAGE);
    expect(probed).toHaveLength(5);
    for (const candidate of probed) {
      expect(candidate).toMatch(/\\Git\\(usr\\)?bin\\bash\.exe$/);
      expect(candidate).not.toContain("System32");
      expect(candidate).not.toContain("attacker");
    }
  });

  it("fails with the named message when no install root is set at all", () => {
    expect(win32BashCandidates({})).toEqual([]);
    expect(win32BashCandidates({ ProgramFiles: "" })).toEqual([]);
    expect(() => resolveBashExecutable({ platform: "win32", env: {}, isFile: () => true }))
      .toThrow(/^No Git for Windows bash\.exe was found in the fixed install locations/);
  });
});

describe("bashExecutable", () => {
  it.skipIf(process.platform === "win32")("is the bare name on this POSIX host, as before the change", () => {
    expect(bashExecutable()).toBe("bash");
  });
});
