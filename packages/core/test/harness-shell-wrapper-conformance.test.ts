import { execFileSync } from "node:child_process";
import { mkdtempSync, realpathSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterAll, describe, expect, it } from "vitest";

import { consumeShellWrapper } from "../src/harness-enforcement.js";

const suite = process.platform === "win32" ? describe.skip : describe;
const cwd = realpathSync(mkdtempSync(join(tmpdir(), "serai-wrapper-conformance-")));
afterAll(() => rmSync(cwd, { recursive: true, force: true }));

const probe = "process.stdout.write(JSON.stringify({ executable: process.argv[0], cwd: process.cwd() }))";

suite("consumeShellWrapper POSIX conformance", () => {
  it.each([
    ["bare env", ["env", process.execPath, "-e", probe]],
    ["env assignment", ["env", "SERAI_WRAPPER_PROBE=1", process.execPath, "-e", probe]],
    ["empty env", ["env", "-i", process.execPath, "-e", probe]],
    ["env option terminator", ["env", "--", process.execPath, "-e", probe]],
    ["command builtin", ["command", process.execPath, "-e", probe]],
    ["command default path", ["command", "-p", process.execPath, "-e", probe]],
    ["command option terminator", ["command", "--", process.execPath, "-e", probe]]
  ] as const)("matches the real shell for %s", (_label, words) => {
    const parsed = consumeShellWrapper([...words], 0);
    expect(parsed.untrustedWrapper).toBeUndefined();
    expect(parsed.wrapperChangesDirectory).toBeUndefined();
    expect(parsed.executableIndex).toBeDefined();

    const command = words[0] === "command"
      ? execFileSync("sh", ["-c", 'command "$@"', "sh", ...words.slice(1)], { cwd, encoding: "utf8" })
      : execFileSync(words[0], words.slice(1), { cwd, encoding: "utf8" });
    const observed = JSON.parse(command) as { executable: string; cwd: string };

    expect(words[parsed.executableIndex!]).toBe(process.execPath);
    expect(observed.executable).toBe(process.execPath);
    expect(observed.cwd).toBe(cwd);
  });
});
