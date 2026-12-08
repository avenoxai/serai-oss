import { describe, expect, it } from "vitest";

import {
  commandHasHookPrefix,
  isNodeLikeRuntime,
  isSeraiHookLauncher,
  isSeraiHookScript,
  splitShellWords
} from "../src/hook-command-grammar.js";

describe("splitShellWords", () => {
  it.each([
    ["", []],
    [" \t\n ", []],
    ["hub   hook\tpre-tool", ["hub", "hook", "pre-tool"]],
    ["hub 'hook pre-tool'", ["hub", "hook pre-tool"]],
    ['hub "hook pre-tool"', ["hub", "hook pre-tool"]],
    ["hub 'unterminated hook", ["hub", "unterminated hook"]],
    ['one" two "three', ["one two three"]],
    ['"" hub', ["hub"]],
    [String.raw`node '/repo'\''s checkout/hub-launcher.mjs' hook-stop`, ["node", "/repo's checkout/hub-launcher.mjs", "hook-stop"]],
    [String.raw`node C:\repo\hub-hook-launcher.mjs hook-stop`, ["node", String.raw`C:\repo\hub-hook-launcher.mjs`, "hook-stop"]],
    [String.raw`hub "literal\'quote" hook-stop`, ["hub", String.raw`literal\'quote`, "hook-stop"]]
  ])("tokenizes %j", (command, expected) => {
    expect(splitShellWords(command)).toEqual(expected);
  });
});

describe("hook command token recognizers", () => {
  it.each(["node", "node.exe", "tsx", "bun", "/usr/bin/node", String.raw`C:\tools\node.exe`, String.raw`C:\tools\tsx`])(
    "recognizes the node-like runtime %s",
    (token) => expect(isNodeLikeRuntime(token)).toBe(true)
  );

  it.each(["deno", "not-node.exe", undefined])("rejects the runtime %s", (token) => {
    expect(isNodeLikeRuntime(token)).toBe(false);
  });

  it.each(["hub", "hub-hook", "/opt/serai/hub", String.raw`C:\Serai\hub-hook`])(
    "recognizes the Serai launcher %s",
    (token) => expect(isSeraiHookLauncher(token)).toBe(true)
  );

  it.each(["other-hub", "hub.exe", undefined])("rejects the launcher %s", (token) => {
    expect(isSeraiHookLauncher(token)).toBe(false);
  });

  it.each([
    "dev-hook.mjs",
    "hub-launcher.mjs",
    "hub-hook-launcher.mjs",
    "hub-hook.js",
    "hub-hook.ts",
    "/checkout/apps/cli/src/index.ts",
    "/checkout/apps/cli/dist/index.js",
    String.raw`C:\checkout\apps\cli\src\index.ts`,
    String.raw`C:\checkout\apps\cli\dist\index.js`
  ])("recognizes the Serai hook script %s", (token) => {
    expect(isSeraiHookScript(token)).toBe(true);
  });

  it.each(["unknown.js", "/checkout/src/other.ts", undefined])("rejects the hook script %s", (token) => {
    expect(isSeraiHookScript(token)).toBe(false);
  });
});

describe("commandHasHookPrefix", () => {
  const expected = ["hook", "pre-tool"] as const;

  it.each([
    ["hook pre-tool", expected, true],
    ["hook pre-tool --json", expected, true],
    ["hub hook pre-tool", expected, true],
    ["hub-hook hook pre-tool", expected, true],
    ["/usr/local/bin/hub hook pre-tool", expected, true],
    [String.raw`C:\Serai\hub-hook hook pre-tool`, expected, true],
    ["not-hub hook pre-tool", expected, false],
    ["node dev-hook.mjs hook pre-tool", expected, true],
    ["tsx hub-hook.js hook pre-tool", expected, true],
    ["bun /checkout/apps/cli/src/index.ts hook pre-tool", expected, true],
    ["node /checkout/apps/cli/dist/index.js hook pre-tool", expected, true],
    [String.raw`C:\node\node C:\checkout\apps\cli\src\index.ts hook pre-tool`, expected, true],
    ["node unknown.js hook pre-tool", expected, false],
    ["env node dev-hook.mjs hook pre-tool", expected, false],
    ["", expected, false],
    ["hub hook pre-tool", [], false],
    ["hub hook", expected, false],
    ["echo hub hook pre-tool", expected, false],
    ["'/opt/Serai Hub/bin/hub' hook pre-tool", expected, true],
    ["/usr/local/bin/node '/opt/Serai Hub/apps/cli/bin/dev-hook.mjs' hook pre-tool", expected, true],
    ['/usr/local/bin/node "/opt/Serai Hub/apps/cli/bin/dev-hook.mjs" hook pre-tool', expected, true]
  ])("matches the current ownership grammar for %j", (command, needle, matches) => {
    expect(commandHasHookPrefix(command, needle)).toBe(matches);
  });

  // Round trip with the installer: every command shape connect-config writes (see
  // installed-hook-commands.test.ts) must read back as Serai-owned under the
  // `<subcommand> --surface <surface>` prefix the drift manifest and doctor search for.
  it.each([
    ["hub session-start --surface codex --harness", ["session-start", "--surface", "codex"]],
    ["hub-hook hook-pretool --surface claude-code --harness", ["hook-pretool", "--surface", "claude-code"]],
    ["hub agent-heartbeat --surface hermes --presence online --json", ["agent-heartbeat", "--surface", "hermes"]],
    [
      "/usr/local/bin/node '/opt/Serai Hub/apps/cli/bin/dev-hook.mjs' hook-stop --surface claude-code --harness",
      ["hook-stop", "--surface", "claude-code"]
    ],
    ["/usr/local/bin/node /opt/serai/apps/cli/dist/hub-hook.js hook-prompt --surface codex --harness", ["hook-prompt", "--surface", "codex"]],
    ["/opt/serai/node_modules/.bin/tsx /opt/serai/apps/cli/src/hub-hook.ts hook-stop --surface codex --harness", ["hook-stop", "--surface", "codex"]]
  ] as const)("recognizes the installer-written command %j", (command, prefix) => {
    expect(commandHasHookPrefix(command, prefix)).toBe(true);
  });

  // FU-HOOK-GRAMMAR-LAUNCHERS: built installs must round-trip through the shared
  // grammar used by doctor and the drift manifest, including Windows node.exe.
  it.each([
    "/usr/local/bin/node /opt/serai/apps/cli/dist/hub-hook-launcher.mjs hook-stop --surface claude-code --harness",
    "/usr/local/bin/node /opt/serai/apps/cli/dist/hub-launcher.mjs hook-stop --surface claude-code --harness",
    String.raw`node '/repo'\''s checkout/apps/cli/dist/hub-launcher.mjs' hook-stop --surface claude-code --harness`,
    String.raw`node '/repo'\''s checkout/apps/cli/dist/hub-hook-launcher.mjs' hook-stop --surface claude-code --harness`,
    String.raw`"C:\Program Files\nodejs\node.exe" "C:\Serai Hub\apps\cli\dist\hub-launcher.mjs" hook-stop --surface claude-code --harness`,
    String.raw`"C:\Program Files\nodejs\node.exe" "C:\Serai Hub\apps\cli\dist\hub-hook-launcher.mjs" hook-stop --surface claude-code --harness`
  ])("recognizes the built package launcher shape %j", (command) => {
    expect(commandHasHookPrefix(command, ["hook-stop", "--surface", "claude-code"])).toBe(true);
  });
});
