import { mkdirSync, mkdtempSync, realpathSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, posix, win32 } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { assertSafeRepoUrl, isLocalVaultPath } from "../src/vault-git.js";
import { resolveInsideExportNamespace } from "../src/vault-export.js";
import { aliasFromRepo, detectVaultSyncMode } from "../src/vault-sync.js";

// Issue #330: `hub vault connect --repoUrl "C:\Users\me\Vault"` was refused on Windows because the
// local-path rule only knew POSIX shapes, and a Windows folder could never reach folder mode.
// The platform is injected so the win32 rule is exercised as data on any host. Nothing here
// touches the filesystem except the mode-detection block at the end.

const REFUSAL = /^Vault repo URL must be https, ssh, git@host:path, file:\/\/, or a local path\./;

describe("isLocalVaultPath", () => {
  describe("fully qualified drive-letter paths on win32", () => {
    it.each([
      ["backslashes", "C:\\Users\\me\\Vault"],
      ["forward slashes", "C:/Users/me/Vault"],
      ["mixed separators", "C:\\Users/me\\Vault"],
      ["lowercase drive", "d:\\vaults\\notes"],
      ["one trailing separator", "C:\\Users\\me\\Vault\\"],
      ["spaces and dots inside a segment", "C:\\Users\\Jane Doe\\My.Vault v2"],
      ["non-ASCII segment", "C:\\Users\\Zoë\\Kasa"],
      ["a drive root", "E:\\"],
      ["a name that only starts like a device", "C:\\vault\\console\\nulls\\com10\\lpt00"]
    ])("accepts %s", (_label, value) => {
      expect(isLocalVaultPath(value, "win32")).toBe(true);
      expect(assertSafeRepoUrl(value, "win32")).toBe(value);
    });
  });

  describe("the same strings stay refused off win32", () => {
    it.each(["linux", "darwin", "freebsd"] as const)("refuses a drive-letter path on %s", (platform) => {
      expect(isLocalVaultPath("C:\\Users\\me\\Vault", platform)).toBe(false);
      expect(isLocalVaultPath("C:/Users/me/Vault", platform)).toBe(false);
      expect(() => assertSafeRepoUrl("C:\\Users\\me\\Vault", platform)).toThrow(REFUSAL);
    });
  });

  // On win32 this pins only the plain spellings; what else a `/`-prefixed value may be there is
  // decided by the "forward-slash and file:// forms on win32" block below.
  describe("plain POSIX shapes and remote URLs are accepted on every platform", () => {
    it.each(["linux", "darwin", "win32"] as const)("accepts /, ./ and ../ on %s", (platform) => {
      for (const value of ["/srv/vault", "./vault", "../vault"]) {
        expect(isLocalVaultPath(value, platform)).toBe(true);
        expect(assertSafeRepoUrl(value, platform)).toBe(value);
      }
    });

    it.each(["linux", "darwin", "win32"] as const)("keeps remote URLs remote on %s", (platform) => {
      for (const value of ["https://example.com/v.git", "ssh://git@example.com/v.git", "git@example.com:me/v.git", "file:///C:/Users/me/Vault"]) {
        expect(isLocalVaultPath(value, platform)).toBe(false);
        expect(assertSafeRepoUrl(value, platform)).toBe(value);
      }
    });

    it.each(["linux", "darwin", "win32"] as const)("still refuses bare and option-shaped values on %s", (platform) => {
      for (const value of ["vault", "--upload-pack=x", "-C:\\x", "", "   "]) {
        expect(() => assertSafeRepoUrl(value, platform)).toThrow(/^Vault repo URL must be /);
      }
    });
  });

  describe("adversarial win32 shapes stay refused", () => {
    it.each([
      // Device and verbatim namespaces: they bypass normalization and reach raw devices.
      ["device namespace", "\\\\.\\C:\\Users\\me\\Vault"],
      ["device namespace to a physical drive", "\\\\.\\PhysicalDrive0"],
      ["device namespace to a pipe", "\\\\.\\pipe\\vault"],
      ["verbatim namespace", "\\\\?\\C:\\Users\\me\\Vault"],
      ["verbatim UNC", "\\\\?\\UNC\\server\\share\\vault"],
      ["NT object namespace", "\\??\\C:\\Users\\me\\Vault"],
      // UNC: naming a host makes Windows authenticate to it.
      ["UNC share", "\\\\server\\share\\vault"],
      ["UNC to an address", "\\\\203.0.113.7\\share"],
      ["UNC with a WebDAV port", "\\\\server@8080\\share\\vault"],
      ["UNC administrative share", "\\\\localhost\\C$\\Users\\me\\Vault"],
      // Not fully qualified.
      ["drive-relative", "C:vault"],
      ["drive-relative parent", "C:..\\vault"],
      ["a bare drive", "C:"],
      ["backslash-relative", ".\\vault"],
      ["backslash-parent", "..\\vault"],
      ["rooted backslash", "\\Users\\me\\Vault"],
      ["two-letter drive", "CD:\\vault"],
      ["digit drive", "1:\\vault"],
      // Traversal and non-canonical segments.
      ["parent segment", "C:\\Users\\me\\..\\other\\Vault"],
      ["parent segment with forward slashes", "C:/Users/me/../../Windows"],
      ["trailing parent segment", "C:\\Users\\me\\Vault\\.."],
      ["current-directory segment", "C:\\Users\\.\\me"],
      ["empty segment", "C:\\Users\\\\me"],
      ["two trailing separators", "C:\\Users\\me\\\\"],
      ["segment ending in a dot", "C:\\Users\\me\\Vault."],
      ["segment ending in a space", "C:\\Users\\me \\Vault"],
      ["dots-only segment", "C:\\Users\\...\\Vault"],
      // Reserved device names, in any segment, any case, with any extension.
      ["CON", "C:\\Users\\me\\CON"],
      ["NUL", "C:\\NUL"],
      ["lowercase nul", "C:\\vault\\nul"],
      ["NUL with an extension", "C:\\vault\\NUL.txt"],
      ["NUL with two extensions", "C:\\vault\\nul.tar.gz"],
      ["NUL padded before the extension", "C:\\vault\\NUL .md"],
      ["PRN in a middle segment", "C:\\vault\\PRN\\notes"],
      ["AUX", "C:\\vault\\aux"],
      ["COM1", "C:\\vault\\COM1"],
      ["COM9 with an extension", "C:\\vault\\com9.log"],
      ["LPT1", "C:\\vault\\LPT1"],
      ["COM0", "C:\\vault\\COM0"],
      ["LPT0 with an extension", "C:\\vault\\lpt0.txt"],
      ["superscript COM", "C:\\vault\\COM\u00b9"],
      ["superscript LPT", "C:\\vault\\LPT\u00b3.txt"],
      ["CONIN$", "C:\\vault\\CONIN$"],
      ["CONOUT$", "C:\\vault\\conout$"],
      // Alternate data streams and characters Windows forbids in names.
      ["alternate data stream", "C:\\vault\\notes.md:secret"],
      ["default stream suffix", "C:\\vault::$DATA"],
      ["second drive colon", "C:\\D:\\vault"],
      ["wildcard", "C:\\vault\\*"],
      ["question mark", "C:\\vault\\a?b"],
      ["pipe", "C:\\vault\\a|b"],
      ["angle bracket", "C:\\vault\\a<b"],
      ["double quote", "C:\\vault\\\"quoted\""],
      ["tab", "C:\\vault\\a\tb"],
      ["escape control character", "C:\\vault\\a\u001bb"]
    ])("refuses %s", (_label, value) => {
      expect(isLocalVaultPath(value, "win32")).toBe(false);
      expect(() => assertSafeRepoUrl(value, "win32")).toThrow(REFUSAL);
    });

    it.each([
      ["NUL byte", "C:\\vault\u0000\\x"],
      ["newline", "C:\\vault\nD:\\other"],
      ["carriage return", "C:\\vault\rD:\\other"]
    ])("refuses a %s before any path rule runs", (_label, value) => {
      expect(() => assertSafeRepoUrl(value, "win32")).toThrow("Vault repo URL must be a non-empty single-line value.");
    });
  });

  // Review finding B1: the `/`, `./`, `../` and file:// forms used to skip every win32 rule, so
  // UNC, device paths, reserved names and alternate data streams were reachable by spelling them
  // with forward slashes. This block replaces the earlier assumption that every `/`-prefixed
  // value is acceptable on win32.
  describe("forward-slash and file:// forms on win32", () => {
    it.each([
      ["UNC with forward slashes", "//server/share"],
      ["UNC with mixed separators", "/\\server\\share"],
      ["UNC to an address", "//203.0.113.7/share/vault"],
      ["device namespace", "//./pipe/x"],
      ["device namespace to a drive", "//./C:/Users/me/Vault"],
      ["verbatim namespace", "//?/C:/Users"],
      ["reserved name under ./", "./NUL"],
      ["reserved name under ../", "../vault/con.txt"],
      ["reserved name in a rooted path", "/vault/COM1"],
      ["reserved name behind a backslash", "./vault\\aux"],
      ["alternate data stream under ./", "./a:stream"],
      ["alternate data stream in a rooted path", "/vault/notes.md:secret"],
      ["drive spelled inside a rooted path", "/C:/Users/me/Vault"],
      ["trailing dot under ./", "./vault."],
      ["trailing space under ../", "../vault /notes"],
      ["wildcard under ./", "./vault/*"],
      ["control character in a rooted path", "/vault/a\u001bb"],
      ["file URL naming a host", "file://server/share"],
      ["file URL naming an address", "file://203.0.113.7/share"],
      ["file URL naming localhost", "file://localhost/C:/Users/me/Vault"],
      ["file URL in capitals naming a host", "FILE://server/share"],
      ["file URL with a UNC path", "file:////server/share"],
      ["file URL with a five-slash UNC path", "file://///server/share"],
      ["file URL with a backslash UNC path", "file:///\\server\\share"],
      ["file URL to a device", "file:///C:/vault/NUL"],
      ["file URL to a stream", "file:///C:/vault/notes.md:secret"],
      ["file URL with a parent segment", "file:///C:/Users/me/../other"],
      ["file URL with nothing after the scheme", "file://"]
    ])("refuses %s", (_label, value) => {
      expect(isLocalVaultPath(value, "win32")).toBe(false);
      expect(() => assertSafeRepoUrl(value, "win32")).toThrow(REFUSAL);
    });

    it.each([
      ["a rooted path", "/srv/vault"],
      ["an MSYS drive path as Git for Windows spells it", "/c/Users/me/Vault"],
      ["a relative path", "./vault"],
      ["a parent-relative path", "../../notes/vault"],
      ["a relative path with backslashes after the prefix", "./notes\\vault"],
      ["a dot directory", "./.obsidian-vault"],
      ["a trailing separator", "./vault/"]
    ])("still accepts %s", (_label, value) => {
      expect(isLocalVaultPath(value, "win32")).toBe(true);
      expect(assertSafeRepoUrl(value, "win32")).toBe(value);
    });

    it.each([
      ["a file URL to a drive path", "file:///C:/Users/me/Vault"],
      ["a file URL to a rooted path", "file:///srv/vault"]
    ])("still accepts %s as a remote", (_label, value) => {
      expect(isLocalVaultPath(value, "win32")).toBe(false);
      expect(assertSafeRepoUrl(value, "win32")).toBe(value);
    });

    // Byte-identical to base off win32: none of these was ever inspected there.
    it.each(["linux", "darwin"] as const)("leaves every one of those spellings accepted on %s", (platform) => {
      for (const value of ["//server/share", "//./pipe/x", "//?/C:/Users", "./NUL", "./a:stream", "/vault/COM1", "../vault /notes", "./vault."]) {
        expect(isLocalVaultPath(value, platform)).toBe(true);
        expect(assertSafeRepoUrl(value, platform)).toBe(value);
      }
      for (const value of ["file://server/share", "file:////server/share", "file://localhost/srv/vault", "file://"]) {
        expect(isLocalVaultPath(value, platform)).toBe(false);
        expect(assertSafeRepoUrl(value, platform)).toBe(value);
      }
    });
  });

  describe("refusal message", () => {
    it("is byte-identical to the POSIX message off win32", () => {
      expect(() => assertSafeRepoUrl("C:\\Users\\me\\Vault", "linux")).toThrow(
        new Error("Vault repo URL must be https, ssh, git@host:path, file://, or a local path.")
      );
    });

    it("tells a Windows caller which path shape is accepted", () => {
      expect(() => assertSafeRepoUrl("\\\\server\\share\\vault", "win32")).toThrow(
        /fully qualified drive path such as C:\\Users\\me\\Vault.*UNC, device and drive-relative paths are not accepted/
      );
    });
  });

  it("defaults to the host platform", () => {
    expect(isLocalVaultPath("C:\\Users\\me\\Vault")).toBe(process.platform === "win32");
    expect(isLocalVaultPath("/srv/vault")).toBe(true);
  });
});

// Mode detection stats the path, so a real `C:\\...` cannot exist on a POSIX host. On POSIX
// `C:/vault` is an ordinary relative path, which lets the same string exist on disk and proves
// that detection is decided by the injected platform rule rather than by a second POSIX-only copy.
describe.skipIf(process.platform === "win32")("detectVaultSyncMode with a drive-letter path", () => {
  let root: string;
  let previousCwd: string;

  beforeEach(() => {
    previousCwd = process.cwd();
    root = realpathSync(mkdtempSync(join(tmpdir(), "serai-vault-winpath-")));
    mkdirSync(join(root, "C:", "vault"), { recursive: true });
    mkdirSync(join(root, "C:", "repo", ".git"), { recursive: true });
    process.chdir(root);
  });

  afterEach(() => {
    process.chdir(previousCwd);
    rmSync(root, { recursive: true, force: true });
  });

  it("reaches folder mode for a plain folder when the platform is win32", () => {
    expect(detectVaultSyncMode("C:/vault", "win32")).toBe("folder");
  });

  it("keeps a checkout with its own .git entry in git mode on win32", () => {
    expect(detectVaultSyncMode("C:/repo", "win32")).toBe("git");
  });

  it.each(["linux", "darwin"] as const)("never treats the drive-letter string as local on %s", (platform) => {
    expect(detectVaultSyncMode("C:/vault", platform)).toBe("git");
  });

  it("does not stat a refused win32 shape into folder mode", () => {
    mkdirSync(join(root, "C:", "vault", "NUL"), { recursive: true });
    expect(detectVaultSyncMode("C:/vault/NUL", "win32")).toBe("git");
    expect(detectVaultSyncMode("C:/vault/../vault", "win32")).toBe("git");
  });
});

// Issue #330, export half (reported in pull request #347): the containment check compared against
// the namespace root plus a hard-coded "/". `resolve()` answers with backslashes on Windows, so
// every nested export path was refused as an escape. The path module is injected, so both
// separator rules run as data on any host.
describe("resolveInsideExportNamespace", () => {
  const ESCAPE = /^Vault export path escapes the serai\/ namespace: /;

  describe("with Windows path rules", () => {
    const root = "C:\\Users\\me\\Vault";

    it.each([
      ["a nested note in plan (forward-slash) form", "serai/playbooks/a.md", "C:\\Users\\me\\Vault\\serai\\playbooks\\a.md"],
      ["a nested note in backslash form", "serai\\playbooks\\a.md", "C:\\Users\\me\\Vault\\serai\\playbooks\\a.md"],
      ["a note directly in the namespace", "serai/index.md", "C:\\Users\\me\\Vault\\serai\\index.md"],
      ["the namespace root itself", "serai", "C:\\Users\\me\\Vault\\serai"],
      ["a path that leaves and re-enters the namespace", "serai/../serai/a.md", "C:\\Users\\me\\Vault\\serai\\a.md"]
    ])("resolves %s", (_label, rel, expected) => {
      expect(resolveInsideExportNamespace(root, "serai", rel, win32)).toBe(expected);
    });

    it("resolves under a checkout root written with forward slashes", () => {
      expect(resolveInsideExportNamespace("C:/Users/me/Vault", "serai", "serai/a.md", win32)).toBe("C:\\Users\\me\\Vault\\serai\\a.md");
    });

    it.each([
      ["a parent walk in forward-slash form", "serai/../notes/a.md"],
      ["a parent walk in backslash form", "serai\\..\\notes\\a.md"],
      ["a walk out of the vault", "serai/../../../Windows/a.md"],
      ["a sibling that only shares the prefix", "serai-old/a.md"],
      ["a sibling that only shares the prefix, backslash form", "serai-old\\a.md"],
      ["a path outside the namespace", "notes/a.md"],
      ["the vault root", "."],
      ["an empty path", ""],
      ["another drive", "D:\\serai\\a.md"]
    ])("refuses %s", (_label, rel) => {
      expect(() => resolveInsideExportNamespace(root, "serai", rel, win32)).toThrow(ESCAPE);
    });
  });

  describe("with POSIX path rules", () => {
    const root = "/home/me/vault";

    it.each([
      ["a nested note", "serai/playbooks/a.md", "/home/me/vault/serai/playbooks/a.md"],
      ["the namespace root itself", "serai", "/home/me/vault/serai"],
      ["a path that leaves and re-enters the namespace", "serai/../serai/a.md", "/home/me/vault/serai/a.md"]
    ])("resolves %s", (_label, rel, expected) => {
      expect(resolveInsideExportNamespace(root, "serai", rel, posix)).toBe(expected);
    });

    it.each([
      ["a parent walk", "serai/../notes/a.md"],
      ["a walk out of the vault", "serai/../../../etc/a.md"],
      ["a sibling that only shares the prefix", "serai-old/a.md"],
      ["a path outside the namespace", "notes/a.md"],
      ["the vault root", "."],
      ["an empty path", ""],
      // A backslash is an ordinary filename character off Windows: this is one odd name at the
      // vault root, not a path into the namespace, and it must not start counting as inside.
      ["a name that only looks nested through a backslash", "serai\\a.md"]
    ])("refuses %s", (_label, rel) => {
      expect(() => resolveInsideExportNamespace(root, "serai", rel, posix)).toThrow(ESCAPE);
    });
  });

  it("defaults to the host path rules", () => {
    const hostRoot = join(tmpdir(), "serai-vault-export-default");
    expect(resolveInsideExportNamespace(hostRoot, "serai", join("serai", "a.md"))).toBe(join(hostRoot, "serai", "a.md"));
    expect(() => resolveInsideExportNamespace(hostRoot, "serai", join("serai-old", "a.md"))).toThrow(ESCAPE);
  });
});

// The default alias is the last folder of the location. On Windows `\` ends a path as `/` does, so
// a trailing one must not survive into the alias or hide a `.git` suffix (PR #373).
describe("aliasFromRepo", () => {
  it.each([
    ["C:\\Users\\me\\Vault", "Vault"],
    ["C:\\Users\\me\\Vault\\", "Vault"],
    ["c:/Users/me/Vault/", "Vault"],
    ["C:/Users\\me/Vault", "Vault"],
    ["C:\\repos\\vault.git", "vault"],
    ["C:\\repos\\vault.git\\", "vault"],
    ["C:/repos/Vault.GIT/", "Vault"],
    ["/c/Users/me/Vault/", "Vault"],
    ["https://example.test/me/vault.git", "vault"],
    ["git@example.test:me/vault.git", "vault"]
  ])("names %s after its last folder on win32: %s", (location, alias) => {
    expect(aliasFromRepo(location, "win32")).toBe(alias);
  });

  it.each(["C:\\", "C:/", "/"])("falls back to the generic alias for the root %s on win32", (location) => {
    expect(aliasFromRepo(location, "win32")).toBe("obsidian-vault");
  });

  // Off Windows a backslash is an ordinary file-name character: nothing about these changed.
  describe.skipIf(process.platform === "win32")("off win32", () => {
    it.each(["linux", "darwin"] as const)("keeps the POSIX derivation byte-identical on %s", (platform) => {
      expect(aliasFromRepo("/srv/vaults/notes/", platform)).toBe("notes");
      expect(aliasFromRepo("/srv/vaults/notes.git", platform)).toBe("notes");
      expect(aliasFromRepo("https://example.test/me/vault.git", platform)).toBe("vault");
      expect(aliasFromRepo("/srv/vaults/odd\\", platform)).toBe("odd\\");
      expect(aliasFromRepo("/srv/vaults/odd.git\\", platform)).toBe("odd.git\\");
      expect(aliasFromRepo("/", platform)).toBe("obsidian-vault");
    });

    it("uses the host derivation when no platform is given", () => {
      expect(aliasFromRepo("/srv/vaults/notes.git")).toBe("notes");
    });
  });
});
