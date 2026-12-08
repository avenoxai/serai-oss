import { spawnSync } from "node:child_process";
import { chmodSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { delimiter, dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";

import { afterEach, describe, expect, it } from "vitest";

import {
  cliEntryForModuleDir,
  hookCommandNeedle,
  hubHookCommand,
  hubCommand,
  resolveHubDisplayInvocation,
  resolveHubHookInvocation,
  resolveHubInvocation,
  resolveHubInvocationParts,
  resolveHubSpawnParts,
  displayShellQuotable,
  displayShellQuote,
  shellQuote,
  whichHubFromPath,
  type ResolverEnv
} from "../src/hub-invocation.js";
import { seraiMcpServerEntry } from "../src/wire.js";

function envWith(overrides: Partial<ResolverEnv>): ResolverEnv {
  return {
    argv: ["/usr/bin/node", "/missing"],
    execPath: "/usr/bin/node",
    env: {},
    fileExists: () => false,
    whichHub: () => null,
    ...overrides
  };
}

describe("resolveHubInvocation", () => {
  it("honours SERAI_HUB_INVOCATION as the highest-priority override (test/dev escape hatch)", () => {
    expect(
      resolveHubInvocation(
        envWith({ env: { SERAI_HUB_INVOCATION: "hub" }, whichHub: () => "/usr/local/bin/hub" })
      )
    ).toBe("hub");
    expect(
      resolveHubInvocation(envWith({ env: { SERAI_HUB_INVOCATION: "  /opt/hub  " } }))
    ).toBe("/opt/hub");
  });

  it("falls through the override when it is blank or only whitespace", () => {
    expect(
      resolveHubInvocation(
        envWith({ env: { SERAI_HUB_INVOCATION: "   " }, whichHub: () => "/usr/bin/hub" })
      )
    ).toBe("hub");
  });

  it("uses the literal `hub` when the binary is on PATH (no absolute path baked in)", () => {
    // We deliberately do NOT shell-quote the PATH entry into settings.json — every developer's
    // path differs, hooks would become unportable. The fact that `hub` is resolvable at all is
    // the contract.
    expect(resolveHubInvocation(envWith({ whichHub: () => "/usr/local/bin/hub" }))).toBe("hub");
  });

  it("dev mode: argv[1] ends in .ts and a tsx binary is findable → absolute tsx + script", () => {
    const tsxPath = "/repo/node_modules/.bin/tsx";
    const entry = "/repo/apps/cli/src/index.ts";
    const result = resolveHubInvocation(
      envWith({
        argv: ["/usr/bin/node", entry],
        fileExists: (path) => path === tsxPath
      })
    );
    expect(result).toBe(`${tsxPath} ${entry}`);
  });

  it("dev mode prefers the freshness-checking launcher over baking tsx when bin/dev-hook.mjs exists", () => {
    // The launcher runs the built dist in-process when it is strictly newer than every src
    // file (~0.2s faster per governed tool call) and falls back to tsx otherwise, so hooks
    // never serve stale code under either shape.
    const devHook = "/repo/apps/cli/bin/dev-hook.mjs";
    const tsxPath = "/repo/node_modules/.bin/tsx";
    const entry = "/repo/apps/cli/src/index.ts";
    const result = resolveHubInvocation(
      envWith({
        argv: ["/usr/bin/node", entry],
        execPath: "/usr/bin/node",
        fileExists: (path) => path === devHook || path === tsxPath
      })
    );
    expect(result).toBe(`/usr/bin/node ${devHook}`);
  });

  it("PATH still beats the dev launcher (installed binaries win over repo wiring)", () => {
    const devHook = "/repo/apps/cli/bin/dev-hook.mjs";
    expect(
      resolveHubInvocation(
        envWith({
          argv: ["/usr/bin/node", "/repo/apps/cli/src/index.ts"],
          fileExists: (path) => path === devHook,
          whichHub: () => "/usr/local/bin/hub"
        })
      )
    ).toBe("hub");
  });

  it("dev mode walks up multiple node_modules layers to find tsx (workspace hoisting)", () => {
    const tsxPath = "/repo/node_modules/.bin/tsx";
    const entry = "/repo/apps/cli/src/nested/deeper/file.ts";
    expect(
      resolveHubInvocation(
        envWith({
          argv: ["/usr/bin/node", entry],
          fileExists: (path) => path === tsxPath
        })
      )
    ).toBe(`${tsxPath} ${entry}`);
  });

  it("built-but-not-installed: argv[1] is a .js entry → node + absolute script", () => {
    const entry = "/repo/apps/cli/dist/apps/cli/src/index.js";
    expect(
      resolveHubInvocation(
        envWith({
          argv: ["/usr/bin/node", entry],
          execPath: "/usr/bin/node",
          fileExists: (path) => path === entry
        })
      )
    ).toBe(`/usr/bin/node ${entry}`);
  });

  it("falls back to `hub` when nothing else resolves (user must install before hooks fire)", () => {
    expect(resolveHubInvocation(envWith({ argv: ["node"] }))).toBe("hub");
    expect(
      resolveHubInvocation(envWith({ argv: ["/usr/bin/node", "/missing/file.ts"] }))
    ).toBe("hub"); // no tsx findable, no hub on PATH
  });

  it("shell-quotes paths that contain spaces or quotes", () => {
    const tsxPath = "/Users/a/My Repo/node_modules/.bin/tsx";
    const entry = "/Users/a/My Repo/apps/cli/src/index.ts";
    const result = resolveHubInvocation(
      envWith({
        argv: ["/usr/bin/node", entry],
        fileExists: (path) => path === tsxPath
      })
    );
    // Both tokens are quoted; the consumer can safely interpolate the whole string into a
    // /bin/sh -c command.
    expect(result).toBe(`'${tsxPath}' '${entry}'`);
  });

  it("prefers PATH over the dev-mode fallback when both are available", () => {
    // If a user later installs `hub` globally we want hooks regenerated to use the literal,
    // not keep an absolute tsx path baked in.
    const tsxPath = "/repo/node_modules/.bin/tsx";
    expect(
      resolveHubInvocation(
        envWith({
          argv: ["/usr/bin/node", "/repo/apps/cli/src/index.ts"],
          fileExists: (path) => path === tsxPath,
          whichHub: () => "/usr/local/bin/hub"
        })
      )
    ).toBe("hub");
  });
});

describe("shellQuote", () => {
  it("leaves shell-safe tokens un-quoted", () => {
    expect(shellQuote("hub")).toBe("hub");
    expect(shellQuote("/usr/local/bin/tsx")).toBe("/usr/local/bin/tsx");
    expect(shellQuote("hook-stop")).toBe("hook-stop");
  });

  it("single-quotes tokens with spaces", () => {
    expect(shellQuote("a path with spaces")).toBe("'a path with spaces'");
  });

  it("escapes literal single quotes via the `'\\''` idiom", () => {
    expect(shellQuote("it's")).toBe("'it'\\''s'");
  });

  it("quotes the empty string explicitly so it survives word-splitting", () => {
    expect(shellQuote("")).toBe("''");
  });

  // PR #301 proposed treating `\` as a safe character on win32 so doctor's printed repair command
  // would paste into cmd.exe. shellQuote's output is not only printed: it is baked into hook
  // commands and into the vault post-commit hook, and on Windows those run under Git's `sh`, where
  // an unquoted backslash is an escape character. The quoted form is the one that survives.
  const BACKSLASH_TOKENS = [
    "C:\\Users\\dev\\serai\\apps\\cli\\bin\\dev-hook.mjs",
    "C:\\vault\\",
    "\\\\server\\share\\hub.exe",
    "a\\ b"
  ];

  it.each(BACKSLASH_TOKENS)("single-quotes a token containing a backslash on every platform: %s", (token) => {
    expect(shellQuote(token)).toBe(`'${token}'`);
  });

  it.skipIf(process.platform === "win32").each([
    ...BACKSLASH_TOKENS,
    "it's a 'path'",
    "$(touch pwned) `id` ; & | > x",
    "100%PATH% !x ^y"
  ])("round-trips through a real sh as exactly one argument: %s", (token) => {
    const run = spawnSync("sh", ["-c", `printf '%s\\n' ${shellQuote(token)} --next`], { encoding: "utf8" });
    expect(run.status).toBe(0);
    expect(run.stdout).toBe(`${token}\n--next\n`);
  });

  it.skipIf(process.platform === "win32")("an unquoted backslash path does not survive sh, which is why it stays quoted", () => {
    const token = "C:\\vault\\";
    const run = spawnSync("sh", ["-c", `printf '%s\\n' ${token} --next`], { encoding: "utf8" });
    // The backslashes are consumed and the trailing one swallows the separator before `--next`.
    expect(run.stdout).toBe("C:vault --next\n");
  });
});

describe("resolveHubDisplayInvocation", () => {
  // A built CLI whose entry is a POSIX-shaped fixture path, started by a Windows node binary.
  const builtCli = (execPath: string, platform: NodeJS.Platform): ResolverEnv => envWith({
    argv: [execPath, "/repo/apps/cli/dist/index.js"],
    execPath,
    platform,
    fileExists: (path) => path === "/repo/apps/cli/dist/index.js"
  });

  it("renders a native Windows node path bare instead of sh-quoting it", () => {
    const env = builtCli("C:\\nodejs\\node.exe", "win32");
    expect(resolveHubDisplayInvocation(env)).toBe("C:\\nodejs\\node.exe /repo/apps/cli/dist/index.js");
    // The form doctor used to print: cmd.exe takes the quotes as part of the file name.
    expect(resolveHubInvocation(env)).toBe("'C:\\nodejs\\node.exe' /repo/apps/cli/dist/index.js");
  });

  it("double-quotes a Windows token that needs quoting", () => {
    expect(resolveHubDisplayInvocation(builtCli("C:\\Program Files\\nodejs\\node.exe", "win32")))
      .toBe('"C:\\Program Files\\nodejs\\node.exe" /repo/apps/cli/dist/index.js');
  });

  it("renders the arguments with the same quoter as the command", () => {
    const entry = "/repo with space/apps/cli/dist/index.js";
    const env = envWith({
      argv: ["C:\\nodejs\\node.exe", entry],
      execPath: "C:\\nodejs\\node.exe",
      platform: "win32",
      fileExists: (path) => path === entry
    });
    expect(resolveHubDisplayInvocation(env)).toBe(`C:\\nodejs\\node.exe "${entry}"`);
  });

  it("never renders a token PowerShell would evaluate inside double quotes", () => {
    const execPath = "C:\\tools $(calc)\\node.exe";
    const rendered = resolveHubDisplayInvocation(builtCli(execPath, "win32"));
    expect(rendered).toBe(`${shellQuote(execPath)} /repo/apps/cli/dist/index.js`);
    expect(rendered).not.toContain('"');
  });

  it("keeps the bare name when hub resolves on PATH", () => {
    expect(resolveHubDisplayInvocation(envWith({ platform: "win32", whichHub: () => "C:\\bin\\hub.exe" }))).toBe("hub");
  });

  it("returns an explicit override as the operator wrote it", () => {
    const env = envWith({ platform: "win32", env: { SERAI_HUB_INVOCATION: "  node 'C:\\my hub\\cli.js'  " } });
    expect(resolveHubDisplayInvocation(env)).toBe("node 'C:\\my hub\\cli.js'");
  });

  it.each(["linux", "darwin"] as const)("is resolveHubInvocation byte for byte on %s", (platform) => {
    for (const env of [
      builtCli("/usr/bin/node", platform),
      builtCli("/opt/node dir/bin/node", platform),
      builtCli("C:\\nodejs\\node.exe", platform),
      envWith({ platform, whichHub: () => "/usr/local/bin/hub" }),
      envWith({ platform, env: { SERAI_HUB_INVOCATION: "node /x/cli.js" } }),
      envWith({ platform })
    ]) {
      expect(resolveHubDisplayInvocation(env)).toBe(resolveHubInvocation(env));
    }
  });
});

describe("displayShellQuote", () => {
  it("leaves plain POSIX paths unquoted on POSIX", () => {
    expect(displayShellQuote("/usr/bin/node", "linux")).toBe("/usr/bin/node");
    expect(displayShellQuote("hub", "darwin")).toBe("hub");
  });

  it("single-quotes tokens with spaces or backslashes on POSIX (sh syntax)", () => {
    expect(displayShellQuote("/path with spaces/node", "linux")).toBe("'/path with spaces/node'");
    expect(displayShellQuote("C:\\repo\\dev-hook.mjs", "linux")).toBe("'C:\\repo\\dev-hook.mjs'");
  });

  it("leaves plain native Windows paths unquoted on win32 (safe for cmd.exe and PowerShell)", () => {
    expect(displayShellQuote("C:\\Users\\dev\\serai\\apps\\cli\\bin\\dev-hook.mjs", "win32"))
      .toBe("C:\\Users\\dev\\serai\\apps\\cli\\bin\\dev-hook.mjs");
    expect(displayShellQuote("/usr/bin/node", "win32")).toBe("/usr/bin/node");
    expect(displayShellQuote("hub", "win32")).toBe("hub");
  });

  it("double-quotes Windows tokens with spaces so cmd.exe and PowerShell parse them", () => {
    expect(displayShellQuote("C:\\Program Files\\nodejs\\node.exe", "win32"))
      .toBe('"C:\\Program Files\\nodejs\\node.exe"');
    expect(displayShellQuote("a path with spaces", "win32")).toBe('"a path with spaces"');
  });

  it("quotes empty string appropriately per platform", () => {
    expect(displayShellQuote("", "win32")).toBe('""');
    expect(displayShellQuote("", "linux")).toBe("''");
  });
});

describe("displayShellQuote against adversarial tokens (data, never executed)", () => {
  const BACKTICK = "`";
  // Every row is a string handed to the quoter. Nothing here is run by any shell.
  const ADVERSARIAL: readonly string[] = [
    "",
    "hub",
    "/usr/bin/node",
    "C:\\repo\\apps\\cli\\bin\\dev-hook.mjs",
    "\\\\server\\share\\node.exe",
    "C:\\Program Files\\nodejs\\node.exe",
    "it's here",
    'say "hi"',
    "C:\\Users\\$env:USERNAME\\node.exe",
    "C:\\x\\$(calc)\\dev-hook.mjs",
    `C:\\x\\${BACKTICK}whoami${BACKTICK}\\dev-hook.mjs`,
    "C:\\%USERPROFILE%\\dev-hook.mjs",
    "C:\\a&calc\\dev-hook.mjs",
    "C:\\a|b<c>d\\dev-hook.mjs",
    "C:\\a(b);c\\dev-hook.mjs",
    "C:\\a,b\\node.exe",
    "C:\\a=b\\node.exe",
    "@splat",
    "C:\\a^b!c\\node.exe",
    "line one\nline two",
    "carriage\rreturn",
    "tab\there",
    "nul\u0000byte"
  ];

  it.each(ADVERSARIAL)("is byte-identical to shellQuote off win32: %j", (token) => {
    for (const platform of ["linux", "darwin", "freebsd"] as const) {
      expect(displayShellQuote(token, platform)).toBe(shellQuote(token));
      expect(displayShellQuotable(token, platform)).toBe(true);
    }
  });

  it.each([
    ["C:\\Program Files\\nodejs\\node.exe", '"C:\\Program Files\\nodejs\\node.exe"'],
    ["it's here", '"it\'s here"'],
    ["C:\\a&calc\\dev-hook.mjs", '"C:\\a&calc\\dev-hook.mjs"'],
    ["C:\\a|b<c>d\\dev-hook.mjs", '"C:\\a|b<c>d\\dev-hook.mjs"'],
    ["C:\\a(b);c\\dev-hook.mjs", '"C:\\a(b);c\\dev-hook.mjs"'],
    ["C:\\a^b!c\\node.exe", '"C:\\a^b!c\\node.exe"'],
    // cmd.exe splits a command name on `,` and `=`; PowerShell reads `,` as the array operator
    // and a leading `@` as splatting. Bare is wrong for all three.
    ["C:\\a,b\\node.exe", '"C:\\a,b\\node.exe"'],
    ["C:\\a=b\\node.exe", '"C:\\a=b\\node.exe"'],
    ["@splat", '"@splat"']
  ])("double-quotes %j on win32", (token, expected) => {
    expect(displayShellQuote(token, "win32")).toBe(expected);
    expect(displayShellQuotable(token, "win32")).toBe(true);
  });

  it.each([
    "C:\\Users\\$env:USERNAME\\node.exe",
    "C:\\x\\$(calc)\\dev-hook.mjs",
    `C:\\x\\${BACKTICK}whoami${BACKTICK}\\dev-hook.mjs`,
    'say "hi"',
    "line one\nline two",
    "carriage\rreturn",
    "tab\there",
    "nul\u0000byte"
  ])("never double-quotes %j on win32, where PowerShell would evaluate or a line would split", (token) => {
    expect(displayShellQuotable(token, "win32")).toBe(false);
    const rendered = displayShellQuote(token, "win32");
    // The single-quoted form is the one PowerShell keeps literal.
    expect(rendered).toBe(shellQuote(token));
    expect(rendered.startsWith("'")).toBe(true);
    expect(rendered.startsWith('"')).toBe(false);
  });

  it("leaves a %NAME% token bare on win32 (cmd.exe expands it quoted or not; a documented limit)", () => {
    expect(displayShellQuote("C:\\%USERPROFILE%\\dev-hook.mjs", "win32")).toBe("C:\\%USERPROFILE%\\dev-hook.mjs");
  });

  it("only ever leaves a win32 token bare when it is made of path characters", () => {
    for (const token of ADVERSARIAL) {
      const rendered = displayShellQuote(token, "win32");
      if (rendered === token) expect(token).toMatch(/^[A-Za-z0-9_%+:./\\-]+$/);
    }
  });
});

describe("hubCommand", () => {
  it("prepends the resolved prefix to the hook args", () => {
    expect(
      hubCommand("hook-stop --surface codex --harness", envWith({ env: { SERAI_HUB_INVOCATION: "hub" } }))
    ).toBe("hub hook-stop --surface codex --harness");
  });

  it("uses the env override even when other resolvers would also match", () => {
    expect(
      hubCommand(
        "hook-precompact --surface claude-code --harness",
        envWith({
          env: { SERAI_HUB_INVOCATION: "/custom/launcher" },
          whichHub: () => "/usr/bin/hub",
          fileExists: () => true
        })
      )
    ).toBe("/custom/launcher hook-precompact --surface claude-code --harness");
  });
});

describe("resolveHubHookInvocation", () => {
  it("honors SERAI_HUB_HOOK_INVOCATION before PATH or dev fallbacks", () => {
    expect(
      resolveHubHookInvocation(
        envWith({
          env: { SERAI_HUB_HOOK_INVOCATION: "  /custom/hub-hook  " },
          fileExists: () => true
        })
      )
    ).toBe("/custom/hub-hook");
  });

  it("uses the literal hub-hook when the slim binary is on PATH", () => {
    expect(
      resolveHubHookInvocation(
        envWith({ env: { PATH: "/usr/local/bin" }, fileExists: (path) => path === "/usr/local/bin/hub-hook" })
      )
    ).toBe("hub-hook");
  });

  it("dev mode prefers the freshness-checking launcher, then direct tsx hub-hook fallback", () => {
    const entry = "/repo/apps/cli/src/index.ts";
    const devHook = "/repo/apps/cli/bin/dev-hook.mjs";
    const tsxPath = "/repo/node_modules/.bin/tsx";

    expect(
      resolveHubHookInvocation(
        envWith({
          argv: ["/usr/bin/node", entry],
          execPath: "/usr/bin/node",
          fileExists: (path) => path === devHook || path === tsxPath
        })
      )
    ).toBe(`/usr/bin/node ${devHook}`);

    expect(
      resolveHubHookInvocation(
        envWith({
          argv: ["/usr/bin/node", entry],
          fileExists: (path) => path === tsxPath
        })
      )
    ).toBe(`${tsxPath} /repo/apps/cli/src/hub-hook.ts`);
  });

  it("built mode prefers the compile-cache bundle launcher before the multi-module hook", () => {
    const entry = "/repo/apps/cli/dist/index.js";
    const launcher = "/repo/apps/cli/dist/hub-hook-launcher.mjs";
    const distHook = "/repo/apps/cli/dist/hub-hook.js";

    expect(
      resolveHubHookInvocation(
        envWith({
          argv: ["/usr/bin/node", entry],
          execPath: "/usr/bin/node",
          fileExists: (path) => path === launcher || path === distHook
        })
      )
    ).toBe(`/usr/bin/node ${launcher}`);

    expect(
      resolveHubHookInvocation(
        envWith({
          argv: ["/usr/bin/node", entry],
          execPath: "/usr/bin/node",
          fileExists: (path) => path === distHook
        })
      )
    ).toBe(`/usr/bin/node ${distHook}`);
  });
});

describe("hubHookCommand", () => {
  it("prepends the resolved slim hook prefix to hook args", () => {
    expect(
      hubHookCommand("hook-pretool --surface codex --harness", envWith({ env: { SERAI_HUB_HOOK_INVOCATION: "hub-hook" } }))
    ).toBe("hub-hook hook-pretool --surface codex --harness");
  });
});

describe("hookCommandNeedle", () => {
  it("produces an invocation-shape-agnostic needle for doctor and idempotency checks", () => {
    // The needle must match both `hub hook-stop --surface codex --harness` (installed) AND
    // `/abs/tsx /abs/src/index.ts hook-stop --surface codex --harness` (dev) — i.e. it must NOT
    // pin the binary prefix.
    const needle = hookCommandNeedle("hook-stop", "--surface codex");
    expect("hub hook-stop --surface codex --harness".includes(needle)).toBe(true);
    expect(
      "/repo/node_modules/.bin/tsx /repo/apps/cli/src/index.ts hook-stop --surface codex --harness".includes(needle)
    ).toBe(true);
  });

  it("scopes by surface so a codex hook doesn't accidentally match the claude-code one", () => {
    const codexNeedle = hookCommandNeedle("hook-stop", "--surface codex");
    expect("hub hook-stop --surface claude-code --harness".includes(codexNeedle)).toBe(false);
  });
});

describe("resolveHubInvocationParts", () => {
  it("hub on PATH resolves to the bare binary with no args", () => {
    expect(resolveHubInvocationParts(envWith({ whichHub: () => "/usr/local/bin/hub" }))).toEqual({
      command: "hub",
      args: []
    });
  });

  it("dev mode resolves to structured tsx + script (no shell quoting)", () => {
    const tsxPath = "/repo/node_modules/.bin/tsx";
    const entry = "/repo/apps/cli/src/index.ts";
    expect(
      resolveHubInvocationParts(envWith({ argv: ["/usr/bin/node", entry], fileExists: (path) => path === tsxPath }))
    ).toEqual({ command: tsxPath, args: [entry] });
  });

  it("dev mode resolves to structured node + dev launcher when bin/dev-hook.mjs exists", () => {
    const devHook = "/repo/apps/cli/bin/dev-hook.mjs";
    const entry = "/repo/apps/cli/src/index.ts";
    expect(
      resolveHubInvocationParts(
        envWith({ argv: ["/usr/bin/node", entry], execPath: "/usr/bin/node", fileExists: (path) => path === devHook })
      )
    ).toEqual({ command: "/usr/bin/node", args: [devHook] });
  });

  it("built mode prefers the compile-cache hub launcher before the dist entry", () => {
    const entry = "/repo/apps/cli/dist/index.js";
    const launcher = "/repo/apps/cli/dist/hub-launcher.mjs";
    expect(
      resolveHubInvocationParts(
        envWith({
          argv: ["/usr/bin/node", entry],
          execPath: "/usr/bin/node",
          fileExists: (path) => path === entry || path === launcher
        })
      )
    ).toEqual({ command: "/usr/bin/node", args: [launcher] });
  });

  it("built mode falls back to execPath + dist entry when the launcher is absent", () => {
    const entry = "/repo/apps/cli/dist/index.js";
    expect(
      resolveHubInvocationParts(
        envWith({ argv: ["/usr/bin/node", entry], execPath: "/usr/bin/node", fileExists: (path) => path === entry })
      )
    ).toEqual({ command: "/usr/bin/node", args: [entry] });
  });

  it("falls back to bare hub when nothing resolves", () => {
    expect(resolveHubInvocationParts(envWith({}))).toEqual({ command: "hub", args: [] });
  });

  it("tokenizes a SERAI_HUB_INVOCATION override, including single-quoted paths with spaces", () => {
    expect(
      resolveHubInvocationParts(envWith({ env: { SERAI_HUB_INVOCATION: "hub" }, whichHub: () => "/usr/bin/hub" }))
    ).toEqual({ command: "hub", args: [] });
    expect(
      resolveHubInvocationParts(envWith({ env: { SERAI_HUB_INVOCATION: "'/My Tools/tsx' '/My Repo/src/index.ts'" } }))
    ).toEqual({ command: "/My Tools/tsx", args: ["/My Repo/src/index.ts"] });
  });

  it("agrees with the string form for every resolution shape (one resolver, two renderings)", () => {
    const shapes: ResolverEnv[] = [
      envWith({ whichHub: () => "/usr/local/bin/hub" }),
      envWith({ argv: ["/usr/bin/node", "/repo/apps/cli/src/index.ts"], fileExists: (p) => p === "/repo/node_modules/.bin/tsx" }),
      envWith({ argv: ["/usr/bin/node", "/repo/apps/cli/dist/index.js"], fileExists: (p) => p === "/repo/apps/cli/dist/index.js" }),
      envWith({})
    ];
    for (const shape of shapes) {
      const parts = resolveHubInvocationParts(shape);
      expect(resolveHubInvocation(shape)).toBe([parts.command, ...parts.args].map(shellQuote).join(" "));
    }
  });
});

// The default resolver env (no injected ResolverEnv) is what `hub connect`, `hub update`, the MCP
// registration and the detached spawns actually use. These cases drive it for real: process.argv,
// PATH and the override variables are set on the live process and restored afterwards.
describe("default resolver env is anchored to the CLI package, not to the hosting program", () => {
  const cliRoot = resolve(dirname(fileURLToPath(import.meta.url)), "..");
  const devHook = join(cliRoot, "bin", "dev-hook.mjs");
  const savedArgv = [...process.argv];
  const savedEnv = {
    PATH: process.env.PATH,
    SERAI_HUB_INVOCATION: process.env.SERAI_HUB_INVOCATION,
    SERAI_HUB_HOOK_INVOCATION: process.env.SERAI_HUB_HOOK_INVOCATION
  };
  const scratch: string[] = [];

  function scratchDir(): string {
    const dir = mkdtempSync(join(tmpdir(), "serai-hub-invocation-"));
    scratch.push(dir);
    return dir;
  }

  /** A real, existing `.js` file standing in for the embedding program's entry script. */
  function hostEntry(): string {
    const entry = join(scratchDir(), "embedding-host.js");
    writeFileSync(entry, "// not the Serai CLI\n");
    return entry;
  }

  function executable(dir: string, name: string): void {
    const file = join(dir, name);
    writeFileSync(file, "#!/bin/sh\nexit 0\n");
    chmodSync(file, 0o755);
  }

  function useProcess(input: { hostEntry: string; path: string; hub?: string; hubHook?: string }): void {
    process.argv = [savedArgv[0] ?? process.execPath, input.hostEntry];
    process.env.PATH = input.path;
    if (input.hub === undefined) delete process.env.SERAI_HUB_INVOCATION;
    else process.env.SERAI_HUB_INVOCATION = input.hub;
    if (input.hubHook === undefined) delete process.env.SERAI_HUB_HOOK_INVOCATION;
    else process.env.SERAI_HUB_HOOK_INVOCATION = input.hubHook;
  }

  afterEach(() => {
    process.argv = [...savedArgv];
    for (const [key, value] of Object.entries(savedEnv)) {
      if (value === undefined) delete process.env[key];
      else process.env[key] = value;
    }
    for (const dir of scratch.splice(0)) rmSync(dir, { recursive: true, force: true });
  });

  it("library host without hub on PATH: bakes this checkout's launcher, never the host's entry script", () => {
    const host = hostEntry();
    useProcess({ hostEntry: host, path: "" });

    const parts = resolveHubInvocationParts();
    expect(parts).toEqual({ command: process.execPath, args: [devHook] });
    expect(resolveHubInvocation()).toBe([process.execPath, devHook].map(shellQuote).join(" "));
    expect(resolveHubHookInvocation()).toBe([process.execPath, devHook].map(shellQuote).join(" "));
    for (const rendered of [parts.args.join(" "), resolveHubInvocation(), resolveHubHookInvocation(), hubCommand("x"), hubHookCommand("x")]) {
      expect(rendered).not.toContain(host);
    }
  });

  it("hub on PATH still wins over the package anchor (bare names, no absolute path baked)", () => {
    const bin = scratchDir();
    executable(bin, "hub");
    executable(bin, "hub-hook");
    useProcess({ hostEntry: hostEntry(), path: ["", bin].join(delimiter) });

    expect(resolveHubInvocationParts()).toEqual({ command: "hub", args: [] });
    expect(resolveHubInvocation()).toBe("hub");
    expect(resolveHubHookInvocation()).toBe("hub-hook");
  });

  it("only `hub` on PATH: the slim hook entry falls back to the package anchor on its own", () => {
    const bin = scratchDir();
    executable(bin, "hub");
    useProcess({ hostEntry: hostEntry(), path: bin });

    expect(resolveHubInvocation()).toBe("hub");
    expect(resolveHubHookInvocation()).toBe([process.execPath, devHook].map(shellQuote).join(" "));
  });

  it("SERAI_HUB_INVOCATION / SERAI_HUB_HOOK_INVOCATION outrank both PATH and the package anchor", () => {
    const bin = scratchDir();
    executable(bin, "hub");
    executable(bin, "hub-hook");
    useProcess({
      hostEntry: hostEntry(),
      path: bin,
      hub: "  '/opt/my hub/launch' --profile dev  ",
      hubHook: "  /opt/hub-hook-custom  "
    });

    expect(resolveHubInvocationParts()).toEqual({ command: "/opt/my hub/launch", args: ["--profile", "dev"] });
    expect(resolveHubInvocation()).toBe("'/opt/my hub/launch' --profile dev");
    expect(resolveHubHookInvocation()).toBe("/opt/hub-hook-custom");
  });

  it("a blank override is ignored and resolution continues with PATH", () => {
    const bin = scratchDir();
    executable(bin, "hub");
    executable(bin, "hub-hook");
    useProcess({ hostEntry: hostEntry(), path: bin, hub: "   ", hubHook: "" });

    expect(resolveHubInvocationParts()).toEqual({ command: "hub", args: [] });
    expect(resolveHubHookInvocation()).toBe("hub-hook");
  });
});

describe("cliEntryForModuleDir", () => {
  const cliRoot = resolve("/repo/apps/cli");
  const sourceEntry = join(cliRoot, "src", "index.ts");
  const devHook = join(cliRoot, "bin", "dev-hook.mjs");
  const node = "/usr/bin/node";

  it.each([
    ["source caller (tsx)", join(cliRoot, "src")],
    ["built caller inside a checkout", join(cliRoot, "dist")]
  ])("%s names the checkout's source entry, so both bake the same dev launcher", (_label, moduleDir) => {
    const entry = cliEntryForModuleDir(moduleDir, (path) => path === sourceEntry);
    expect(entry).toBe(sourceEntry);

    const env = envWith({ argv: [node, entry], execPath: node, fileExists: (path) => path === devHook });
    expect(resolveHubInvocationParts(env)).toEqual({ command: node, args: [devHook] });
    expect(resolveHubHookInvocation(env)).toBe([node, devHook].map(shellQuote).join(" "));
  });

  it("a package that ships only dist names its compiled entry and bakes the dist launchers", () => {
    const dist = resolve("/opt/serai/node_modules/@serai/cli/dist");
    const entry = cliEntryForModuleDir(dist, () => false);
    expect(entry).toBe(join(dist, "index.js"));

    const launcher = join(dist, "hub-launcher.mjs");
    const hookLauncher = join(dist, "hub-hook-launcher.mjs");
    const env = envWith({
      argv: [node, entry],
      execPath: node,
      fileExists: (path) => path === entry || path === launcher || path === hookLauncher
    });
    expect(resolveHubInvocationParts(env)).toEqual({ command: node, args: [launcher] });
    expect(resolveHubHookInvocation(env)).toBe([node, hookLauncher].map(shellQuote).join(" "));
  });

  it("a dist-only package without launchers still runs its own compiled entry through node", () => {
    const dist = resolve("/opt/serai/node_modules/@serai/cli/dist");
    const entry = cliEntryForModuleDir(dist, () => false);
    const env = envWith({ argv: [node, entry], execPath: node, fileExists: (path) => path === entry });
    expect(resolveHubInvocationParts(env)).toEqual({ command: node, args: [entry] });
  });

  it("probes the real filesystem by default: this checkout resolves to its own src/index.ts", () => {
    const realCliRoot = resolve(dirname(fileURLToPath(import.meta.url)), "..");
    expect(cliEntryForModuleDir(join(realCliRoot, "src"))).toBe(join(realCliRoot, "src", "index.ts"));
    expect(cliEntryForModuleDir(join(realCliRoot, "dist"))).toBe(join(realCliRoot, "src", "index.ts"));
  });
});

/** A fake filesystem: only the listed paths are regular files. Records every probe. */
function fakeFiles(files: readonly string[]): { isFile: (path: string) => boolean; probes: string[] } {
  const probes: string[] = [];
  return {
    probes,
    isFile: (path) => {
      probes.push(path);
      return files.includes(path);
    }
  };
}

const POSIX_HOST = process.platform !== "win32";

describe("whichHubFromPath", () => {
  const scratch: string[] = [];
  function scratchDir(name = "serai-which-hub-"): string {
    const dir = mkdtempSync(join(tmpdir(), name));
    scratch.push(dir);
    return dir;
  }
  afterEach(() => {
    for (const dir of scratch.splice(0)) rmSync(dir, { recursive: true, force: true });
  });

  it("returns null when PATH is undefined or empty", () => {
    expect(whichHubFromPath(undefined)).toBeNull();
    expect(whichHubFromPath("")).toBeNull();
    expect(whichHubFromPath(undefined, "hub", { platform: "win32" })).toBeNull();
    expect(whichHubFromPath("", "hub", { platform: "win32" })).toBeNull();
  });

  describe("POSIX (behaviour of main, unchanged)", () => {
    it.skipIf(!POSIX_HOST)("finds a real regular file through the default stat probe, first PATH entry first", () => {
      const first = scratchDir();
      const second = scratchDir();
      writeFileSync(join(second, "hub"), "#!/bin/sh\n");
      expect(whichHubFromPath([first, second].join(delimiter))).toBe(join(second, "hub"));
      writeFileSync(join(first, "hub"), "#!/bin/sh\n");
      expect(whichHubFromPath([first, second].join(delimiter))).toBe(join(first, "hub"));
      expect(whichHubFromPath([first, second].join(delimiter), "hub-hook")).toBeNull();
    });

    it.skipIf(!POSIX_HOST)("a directory named hub is not a match", () => {
      const dir = scratchDir();
      mkdirSync(join(dir, "hub"));
      expect(whichHubFromPath(dir)).toBeNull();
    });

    it.skipIf(!POSIX_HOST)("does not split a PATH entry on `;` — it is a legal character in a POSIX directory name", () => {
      const parent = scratchDir();
      const odd = join(parent, "tools;v2");
      mkdirSync(odd);
      writeFileSync(join(odd, "hub"), "#!/bin/sh\n");
      expect(whichHubFromPath(odd)).toBe(join(odd, "hub"));
      expect(whichHubFromPath(["/nonexistent-serai-dir", odd].join(":"))).toBe(join(odd, "hub"));
    });

    it.skipIf(!POSIX_HOST).each(["linux", "darwin"] as const)(
      "%s: splits on `:` only and probes exactly <entry>/hub — never a cwd-relative candidate",
      (platform) => {
        const fs = fakeFiles([]);
        expect(whichHubFromPath("/opt/a;b/bin::/usr/local/bin", "hub", { platform, isFile: fs.isFile })).toBeNull();
        expect(fs.probes).toEqual(["/opt/a;b/bin/hub", "/usr/local/bin/hub"]);
      }
    );

    it.skipIf(!POSIX_HOST).each(["linux", "darwin"] as const)(
      "%s: PATHEXT is ignored — hub.cmd / hub.exe in a PATH directory are never probed or matched",
      (platform) => {
        const fs = fakeFiles(["/usr/local/bin/hub.cmd", "/usr/local/bin/hub.exe", "/usr/local/bin/hub.CMD"]);
        expect(
          whichHubFromPath("/usr/local/bin", "hub", { platform, pathExt: ".EXE;.CMD", isFile: fs.isFile })
        ).toBeNull();
        expect(fs.probes).toEqual(["/usr/local/bin/hub"]);
      }
    );
  });

  describe("win32 (injected platform, fake PATH directories)", () => {
    const PATH = "C:\\Windows\\System32;C:\\Tools\\bin";
    const win = (files: readonly string[], pathExt?: string) => {
      const fs = fakeFiles(files);
      return { fs, options: { platform: "win32" as const, pathExt, isFile: fs.isFile } };
    };

    it.each([
      ["hub", "C:\\Tools\\bin\\hub.cmd"],
      ["hub", "C:\\Tools\\bin\\hub.exe"],
      ["hub", "C:\\Tools\\bin\\hub.bat"],
      ["hub", "C:\\Tools\\bin\\hub.com"],
      ["hub-hook", "C:\\Tools\\bin\\hub-hook.cmd"],
      ["hub-hook", "C:\\Tools\\bin\\hub-hook.exe"]
    ])("finds %s as %s through the default PATHEXT", (bin, file) => {
      const { options } = win([file]);
      expect(whichHubFromPath(PATH, bin, options)).toBe(file);
    });

    it("still finds an extension-less hub, and prefers it within one directory (as before)", () => {
      const { options } = win(["C:\\Tools\\bin\\hub", "C:\\Tools\\bin\\hub.cmd"]);
      expect(whichHubFromPath(PATH, "hub", options)).toBe("C:\\Tools\\bin\\hub");
    });

    it("PATH order outranks extension order: an earlier directory wins whatever its extension", () => {
      const { options } = win(["C:\\Windows\\System32\\hub.cmd", "C:\\Tools\\bin\\hub.exe", "C:\\Tools\\bin\\hub"]);
      expect(whichHubFromPath(PATH, "hub", options)).toBe("C:\\Windows\\System32\\hub.cmd");
    });

    it("within one directory PATHEXT order decides, from the injected value", () => {
      const files = ["C:\\Tools\\bin\\hub.cmd", "C:\\Tools\\bin\\hub.exe"];
      expect(whichHubFromPath(PATH, "hub", win(files).options)).toBe("C:\\Tools\\bin\\hub.exe");
      expect(whichHubFromPath(PATH, "hub", win(files, ".CMD;.EXE").options)).toBe("C:\\Tools\\bin\\hub.cmd");
      expect(whichHubFromPath(PATH, "hub", win(files, "  ").options)).toBe("C:\\Tools\\bin\\hub.exe");
    });

    it("an extension that PATHEXT does not list is not matched", () => {
      const { options } = win(["C:\\Tools\\bin\\hub.cmd", "C:\\Tools\\bin\\hub.ps1"], ".EXE;.COM");
      expect(whichHubFromPath(PATH, "hub", options)).toBeNull();
    });

    it("splits on `;` only: the drive colon is not a delimiter, and a UNC entry is searched", () => {
      const { fs, options } = win(["\\\\server\\share\\bin\\hub.exe"], ".EXE");
      expect(whichHubFromPath("C:\\a;\\\\server\\share\\bin", "hub", options)).toBe("\\\\server\\share\\bin\\hub.exe");
      expect(fs.probes).toEqual(["C:\\a\\hub", "C:\\a\\hub.exe", "\\\\server\\share\\bin\\hub", "\\\\server\\share\\bin\\hub.exe"]);
    });

    it("probes only inside the PATH directories — never the current directory, never a bare name", () => {
      const { fs, options } = win([]);
      expect(whichHubFromPath(PATH, "hub", options)).toBeNull();
      expect(fs.probes.length).toBe(10);
      for (const probe of fs.probes) {
        expect(probe.startsWith("C:\\Windows\\System32\\hub") || probe.startsWith("C:\\Tools\\bin\\hub")).toBe(true);
      }
    });

    it.each([
      ["an empty entry", ";;"],
      ["the current directory", "."],
      ["a relative directory", "bin"],
      ["a drive-relative directory", "C:bin"],
      ["a rooted directory without a drive", "\\Tools\\bin"]
    ])("PATHEXT is not applied to %s, so a hub.cmd there cannot win", (_label, entry) => {
      const shim = entry === ";;" ? "hub.cmd" : `${entry}\\hub.cmd`;
      const { fs, options } = win([shim, "hub.cmd", ".\\hub.cmd", "hub.exe"]);
      expect(whichHubFromPath(entry, "hub", options)).toBeNull();
      expect(fs.probes.every((probe) => !/\.(cmd|exe|bat|com)$/i.test(probe))).toBe(true);

      const withReal = win([shim, "hub.cmd", "C:\\Tools\\bin\\hub.cmd"]);
      expect(whichHubFromPath(`${entry};C:\\Tools\\bin`, "hub", withReal.options)).toBe("C:\\Tools\\bin\\hub.cmd");
    });

    it("drops PATHEXT values that are not plain extensions, so none can point outside the PATH directory", () => {
      const { fs, options } = win(
        ["C:\\evil\\hub.cmd", "C:\\Tools\\hub.exe"],
        ".\\..\\..\\evil\\hub.cmd;\\..\\hub.exe;/../hub.exe;..;.;cmd;.c md;.CMD"
      );
      expect(whichHubFromPath("C:\\Tools\\bin", "hub", options)).toBeNull();
      expect(fs.probes).toEqual(["C:\\Tools\\bin\\hub", "C:\\Tools\\bin\\hub.cmd"]);
    });
  });
});

describe("win32 PATH matches: what gets baked and what gets spawned", () => {
  const node = "C:\\Program Files\\nodejs\\node.exe";
  const entry = "/repo/apps/cli/dist/index.js";
  const launcher = "/repo/apps/cli/dist/hub-launcher.mjs";
  const hookLauncher = "/repo/apps/cli/dist/hub-hook-launcher.mjs";
  const win32Env = (match: string | null, overrides: Partial<ResolverEnv> = {}): ResolverEnv =>
    envWith({
      platform: "win32",
      argv: [node, entry],
      execPath: node,
      fileExists: (path) => path === launcher || path === hookLauncher,
      whichHub: () => match,
      ...overrides
    });
  const nodeLauncher = { command: node, args: [launcher] };

  it.each(["C:\\Tools\\bin\\hub.exe", "C:\\Tools\\bin\\hub.COM"])(
    "bakes the bare name for the directly runnable %s",
    (match) => {
      expect(resolveHubInvocationParts(win32Env(match))).toEqual({ command: "hub", args: [] });
      expect(resolveHubInvocation(win32Env(match))).toBe("hub");
    }
  );

  // The extension-less match is the `sh` shim `hub connect` installs on Windows: an MCP client
  // spawns argv without a shell and cannot start it, so baking bare `hub` for it was the #330 defect.
  it.each(["C:\\Tools\\bin\\hub.cmd", "C:\\Tools\\bin\\hub.CMD", "C:\\Tools\\bin\\hub.bat", "C:\\Tools\\bin\\hub.ps1", "C:\\Tools\\bin\\hub"])(
    "does not bake bare `hub` for the shim %s — keeps the absolute node launcher",
    (match) => {
      expect(resolveHubInvocationParts(win32Env(match))).toEqual(nodeLauncher);
    }
  );

  it("win32: the MCP entry for an extension-less hub on PATH is the absolute node form, never bare hub", () => {
    expect(seraiMcpServerEntry(win32Env("C:\\Tools\\bin\\hub"), "claude-code")).toEqual({
      command: node, args: [launcher, "mcp", "serve"], env: { SERAI_MCP_SURFACE: "claude-code" }
    });
    expect(seraiMcpServerEntry(win32Env("C:\\Tools\\bin\\hub.exe"), "claude-code")).toEqual({
      command: "hub", args: ["mcp", "serve"], env: { SERAI_MCP_SURFACE: "claude-code" }
    });
  });

  it.each(["C:\\Tools\\bin\\hub.exe", "\\\\server\\share\\hub.com"])(
    "spawn form returns the fully-qualified executable %s, never the bare name",
    (match) => {
      expect(resolveHubSpawnParts(win32Env(match))).toEqual({ command: match, args: [] });
    }
  );

  it.each([
    "C:\\Tools\\bin\\hub.cmd",
    "C:\\Tools\\bin\\hub.bat",
    "C:\\Tools\\bin\\hub",
    "bin\\hub.exe",
    "hub.exe",
    "C:hub.exe"
  ])("spawn form never hands a shell-less spawn %s — it keeps the node launcher", (match) => {
    const parts = resolveHubSpawnParts(win32Env(match));
    expect(parts).toEqual(nodeLauncher);
    expect(parts.command).not.toBe("hub");
  });

  it("spawn form: nothing on PATH resolves to the node launcher, and to bare hub only as the last resort", () => {
    expect(resolveHubSpawnParts(win32Env(null))).toEqual(nodeLauncher);
    expect(resolveHubSpawnParts(win32Env("C:\\Tools\\bin\\hub.cmd", { fileExists: () => false }))).toEqual({
      command: "hub",
      args: []
    });
  });

  it("spawn form still honours SERAI_HUB_INVOCATION first", () => {
    expect(
      resolveHubSpawnParts(win32Env("C:\\Tools\\bin\\hub.exe", { env: { SERAI_HUB_INVOCATION: "'C:\\My Tools\\hub.exe' --x" } }))
    ).toEqual({ command: "C:\\My Tools\\hub.exe", args: ["--x"] });
  });

  it.each(["linux", "darwin", "freebsd"] as const)(
    "%s: the spawn form is identical to the baked form for every resolution shape",
    (platform) => {
      const shapes: ResolverEnv[] = [
        envWith({ platform, whichHub: () => "/usr/local/bin/hub" }),
        envWith({ platform, whichHub: () => "/usr/local/bin/hub.cmd" }),
        envWith({ platform, env: { SERAI_HUB_INVOCATION: "/opt/hub --x" }, whichHub: () => "/usr/local/bin/hub" }),
        envWith({ platform, argv: ["/usr/bin/node", "/repo/apps/cli/src/index.ts"], fileExists: (p) => p === "/repo/apps/cli/bin/dev-hook.mjs" }),
        envWith({ platform, argv: ["/usr/bin/node", entry], fileExists: (p) => p === launcher }),
        envWith({ platform })
      ];
      for (const shape of shapes) expect(resolveHubSpawnParts(shape)).toEqual(resolveHubInvocationParts(shape));
      expect(resolveHubSpawnParts(shapes[0]!)).toEqual({ command: "hub", args: [] });
      expect(resolveHubSpawnParts(shapes[1]!)).toEqual({ command: "hub", args: [] });
    }
  );

  describe("hub-hook", () => {
    const hookEnv = (files: readonly string[], platform: NodeJS.Platform, path: string): ResolverEnv =>
      envWith({
        platform,
        argv: [node, entry],
        execPath: node,
        env: { PATH: path, PATHEXT: ".COM;.EXE;.BAT;.CMD" },
        fileExists: (candidate) => candidate === hookLauncher,
        pathIsFile: (candidate) => files.includes(candidate)
      });
    const launcherCommand = [node, hookLauncher].map(shellQuote).join(" ");

    it("win32: hub-hook.exe on PATH bakes the bare name", () => {
      expect(resolveHubHookInvocation(hookEnv(["C:\\Tools\\bin\\hub-hook.exe"], "win32", "C:\\Tools\\bin"))).toBe("hub-hook");
    });

    it("win32: an extension-less hub-hook keeps the absolute node launcher", () => {
      expect(resolveHubHookInvocation(hookEnv(["C:\\Tools\\bin\\hub-hook"], "win32", "C:\\Tools\\bin"))).toBe(launcherCommand);
    });

    it("win32: a hub-hook.cmd shim keeps the absolute node launcher", () => {
      expect(resolveHubHookInvocation(hookEnv(["C:\\Tools\\bin\\hub-hook.cmd"], "win32", "C:\\Tools\\bin"))).toBe(launcherCommand);
    });

    it("win32: a hub-hook.cmd in the current directory is not a PATH match", () => {
      expect(resolveHubHookInvocation(hookEnv([".\\hub-hook.cmd", "hub-hook.cmd"], "win32", ".;"))).toBe(launcherCommand);
    });

    it.skipIf(!POSIX_HOST)("POSIX: hub-hook on PATH bakes the bare name even though the launcher would resolve", () => {
      expect(resolveHubHookInvocation(hookEnv(["/usr/local/bin/hub-hook"], "linux", "/opt/x:/usr/local/bin"))).toBe("hub-hook");
      expect(resolveHubHookInvocation(hookEnv([], "linux", "/opt/x:/usr/local/bin"))).toBe(launcherCommand);
      expect(resolveHubHookInvocation(hookEnv(["/usr/local/bin/hub-hook.cmd"], "linux", "/usr/local/bin"))).toBe(launcherCommand);
    });
  });
});

describe("shell-less spawn sites use the spawn-safe resolver", () => {
  const src = resolve(dirname(fileURLToPath(import.meta.url)), "..", "src");
  it.each(["sync-daemon-ensure.ts", join("handlers", "fleet-conductor.ts")])("%s", (file) => {
    const source = readFileSync(join(src, file), "utf8");
    expect(source).toMatch(/\bresolveHubSpawnParts\(\)/);
    expect(source).not.toMatch(/\bresolveHubInvocationParts\b/);
    // The resolved command is passed to spawn as argv; a shell would re-open command-line parsing.
    expect(source).not.toMatch(/shell:\s*true/);
  });
});
