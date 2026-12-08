import { delimiter } from "node:path";
import { describe, expect, it } from "vitest";
import { pathContains } from "../src/hub-shim.js";

// The win32 rules run through the injected platform: this suite's host splits PATH on its own
// delimiter and treats a backslash as a file-name character, so the default platform cannot show
// them. On a POSIX host the default must stay an exact comparison.
describe("pathContains separator parity", () => {
  const rawPath = "C:\\tools;C:\\Users\\user\\.serai\\bin;C:\\Windows";

  it("matches Windows backslash paths against normalized targets", () => {
    const target = "C:/Users/user/.serai/bin";
    expect(pathContains(rawPath, target, "win32")).toBe(true);
  });

  it.each([
    ["the same spelling", "C:\\Users\\user\\.serai\\bin"],
    ["forward slashes", "C:/Users/user/.serai/bin"],
    ["mixed separators", "C:\\Users/user\\.serai/bin"],
    ["another letter case", "c:\\users\\USER\\.serai\\Bin"],
    ["a trailing separator", "C:\\Users\\user\\.serai\\bin\\"],
    ["a trailing forward slash", "C:/Users/user/.serai/bin/"],
    ["a redundant segment", "C:\\Users\\user\\.\\.serai\\bin"]
  ])("win32 finds the directory written with %s", (_label, target) => {
    expect(pathContains(rawPath, target, "win32")).toBe(true);
    expect(pathContains(`C:\\tools;${target};C:\\Windows`, "C:\\Users\\user\\.serai\\bin", "win32")).toBe(true);
  });

  it.each([
    ["a parent directory", "C:\\Users\\user\\.serai"],
    ["a child directory", "C:\\Users\\user\\.serai\\bin\\hub"],
    ["a sibling with the same prefix", "C:\\Users\\user\\.serai\\bin2"],
    ["the same path on another drive", "D:\\Users\\user\\.serai\\bin"],
    ["a drive's current directory", "C:"],
    ["an empty target", ""]
  ])("win32 does not match %s", (_label, target) => {
    expect(pathContains(rawPath, target, "win32")).toBe(false);
  });

  it("win32 keeps a drive root apart from that drive's current directory", () => {
    expect(pathContains("C:\\;D:\\tools", "C:/", "win32")).toBe(true);
    expect(pathContains("C:\\;D:\\tools", "C:", "win32")).toBe(false);
    expect(pathContains("C:;D:\\tools", "C:\\", "win32")).toBe(false);
  });

  it.each([undefined, "", ";;"])("win32 finds nothing in an empty PATH (%j)", (empty) => {
    expect(pathContains(empty, "C:\\Users\\user\\.serai\\bin", "win32")).toBe(false);
    expect(pathContains(empty, "", "win32")).toBe(false);
  });

  it("win32 never reads an empty target as the current directory", () => {
    // `win32.normalize("")` is ".", so an unguarded empty target would match a "." entry; the
    // exact comparison used elsewhere can never match one, because empty entries are dropped.
    expect(pathContains(".;C:\\tools", "", "win32")).toBe(false);
    expect(pathContains(".\\;C:\\tools", "", "win32")).toBe(false);
    expect(pathContains(".;C:\\tools", ".", "win32")).toBe(true);
    expect(pathContains([".", "/usr/bin"].join(":"), "", "linux")).toBe(false);
  });

  it.each(["linux", "darwin"] as const)("%s compares entries exactly", (platform) => {
    const posixPath = ["/usr/bin", "/home/user/.local/bin", "/opt/Tools"].join(":");
    expect(pathContains(posixPath, "/home/user/.local/bin", platform)).toBe(true);
    expect(pathContains(posixPath, "/home/user/.local/bin/", platform)).toBe(false);
    expect(pathContains(posixPath, "/home/user/.LOCAL/bin", platform)).toBe(false);
    expect(pathContains(posixPath, "/opt/tools", platform)).toBe(false);
    // A backslash is a file-name character here, never a separator.
    expect(pathContains("/home/user/dir\\name", "/home/user/dir/name", platform)).toBe(false);
    expect(pathContains("/home/user/dir\\name", "/home/user/dir\\name", platform)).toBe(true);
    expect(pathContains(rawPath, "C:/Users/user/.serai/bin", platform)).toBe(false);
    expect(pathContains(undefined, "/usr/bin", platform)).toBe(false);
    expect(pathContains("", "", platform)).toBe(false);
  });

  it.runIf(process.platform !== "win32")("defaults to the host platform", () => {
    const hostPath = ["/usr/bin", "/home/user/.local/bin"].join(delimiter);
    expect(pathContains(hostPath, "/home/user/.local/bin")).toBe(true);
    expect(pathContains(hostPath, "/home/user/.local/bin/")).toBe(false);
    expect(pathContains(rawPath, "C:/Users/user/.serai/bin")).toBe(false);
  });
});
