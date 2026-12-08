import { existsSync } from "node:fs";
import { resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";
import {
  BUILT_CLI_ENV,
  builtCliRequested,
  cliBuiltEntry,
  cliNodeArgs,
  cliSourceEntry,
  hubHookBuiltEntry,
  hubHookNodeArgs,
  hubHookSourceEntry
} from "./cli-launch.js";
import { loaderPathToFileUrl, resolveTsxLoaderUrl } from "./tsx-loader-url.js";

describe("resolveTsxLoaderUrl", () => {
  it("returns the file URL of the tsx loader this package resolves", () => {
    const url = resolveTsxLoaderUrl();
    // `node --import` takes a URL or a bare specifier; a raw absolute path only works on POSIX.
    expect(url).toMatch(/^file:\/\/\//);
    expect(url).not.toMatch(/[\s\\]/);
    const path = fileURLToPath(url);
    expect(path).toMatch(/tsx[/\\]dist[/\\]loader\.mjs$/);
    expect(existsSync(path)).toBe(true);
  });

  it.runIf(process.platform === "win32")("preserves the Windows drive letter", () => {
    expect(fileURLToPath(resolveTsxLoaderUrl())).toMatch(/^[A-Za-z]:\\/);
  });
});

describe("loaderPathToFileUrl", () => {
  it.runIf(process.platform !== "win32").each([
    ["/opt/tsx/dist/loader.mjs", "file:///opt/tsx/dist/loader.mjs"],
    ["/opt/Program Files/tsx/loader.mjs", "file:///opt/Program%20Files/tsx/loader.mjs"],
    ["/opt/100%/a#b?c/loader.mjs", "file:///opt/100%25/a%23b%3Fc/loader.mjs"]
  ])("encodes the POSIX path %s", (path, url) => {
    expect(loaderPathToFileUrl(path)).toBe(url);
    expect(fileURLToPath(loaderPathToFileUrl(path))).toBe(path);
  });

  it.runIf(process.platform === "win32").each([
    ["C:\\tsx\\dist\\loader.mjs", "file:///C:/tsx/dist/loader.mjs"],
    ["C:\\Program Files\\tsx\\loader.mjs", "file:///C:/Program%20Files/tsx/loader.mjs"]
  ])("encodes the Windows path %s", (path, url) => {
    expect(loaderPathToFileUrl(path)).toBe(url);
    expect(fileURLToPath(loaderPathToFileUrl(path))).toBe(path);
  });
});

// The CLI subprocess suites launch `hub` through cliNodeArgs (test/cli-launch.ts): TypeScript
// source by default, the built entry when FULL sets SERAI_TEST_BUILT_CLI=1.
describe("cliNodeArgs", () => {
  const args = ["status", "--json", "--note", "a b"];
  const sourceLaunch = ["--import", "file:///opt/tsx/dist/loader.mjs", cliSourceEntry];
  const present = () => true;
  const missing = () => false;

  it("names the package's own source and built entries", () => {
    const packageRoot = resolve(fileURLToPath(new URL("..", import.meta.url)));
    expect(cliSourceEntry).toBe(resolve(packageRoot, "src", "index.ts"));
    expect(cliBuiltEntry).toBe(resolve(packageRoot, "dist", "index.js"));
    expect(existsSync(cliSourceEntry)).toBe(true);
  });

  it.each([[{}], [{ [BUILT_CLI_ENV]: "" }], [{ [BUILT_CLI_ENV]: "0" }]])(
    "keeps the call site's source launch unchanged when the switch is off (%j)",
    (env) => {
      expect(builtCliRequested(env)).toBe(false);
      expect(cliNodeArgs(args, sourceLaunch, { env, fileExists: missing })).toEqual([...sourceLaunch, ...args]);
    }
  );

  it("defaults the source launch to the tsx loader import of src/index.ts", () => {
    expect(cliNodeArgs(args, undefined, { env: {} })).toEqual(["--import", resolveTsxLoaderUrl(), cliSourceEntry, ...args]);
  });

  it("replaces the whole source launch with the built entry and passes argv through untouched", () => {
    const env = { [BUILT_CLI_ENV]: "1" };
    expect(builtCliRequested(env)).toBe(true);
    expect(cliNodeArgs(args, sourceLaunch, { env, fileExists: present })).toEqual([cliBuiltEntry, ...args]);
    expect(cliNodeArgs(args, ["/opt/tsx/dist/cli.mjs", cliSourceEntry], { env, fileExists: present })).toEqual([cliBuiltEntry, ...args]);
    expect(cliNodeArgs([], sourceLaunch, { env, fileExists: present })).toEqual([cliBuiltEntry]);
  });

  it("throws instead of falling back to source when the switch is on and the build is missing", () => {
    const probed: string[] = [];
    expect(() => cliNodeArgs(args, sourceLaunch, {
      env: { [BUILT_CLI_ENV]: "1" },
      fileExists: (path) => { probed.push(path); return false; }
    })).toThrow(`${BUILT_CLI_ENV}=1 but ${cliBuiltEntry} does not exist`);
    expect(probed).toEqual([cliBuiltEntry]);
  });

  it.each(["true", "yes", "2", " 1"])("rejects the switch value %j rather than guessing", (value) => {
    expect(() => builtCliRequested({ [BUILT_CLI_ENV]: value })).toThrow(`${BUILT_CLI_ENV} must be "1"`);
    expect(() => cliNodeArgs(args, sourceLaunch, { env: { [BUILT_CLI_ENV]: value }, fileExists: present })).toThrow(BUILT_CLI_ENV);
  });

  it("refuses a source launch that does not end with the CLI's src/index.ts", () => {
    const hookEntry = resolve(cliSourceEntry, "..", "hub-hook.ts");
    for (const env of [{}, { [BUILT_CLI_ENV]: "1" }]) {
      expect(() => cliNodeArgs(args, ["--import", "tsx", hookEntry], { env, fileExists: present })).toThrow("must end with");
      expect(() => cliNodeArgs(args, [], { env, fileExists: present })).toThrow("must end with");
    }
  });
});

// The hook suites that time a hub-hook launch against its own budget use the same switch.
describe("hubHookNodeArgs", () => {
  const args = ["hook-pretool", "--surface", "codex", "--harness"];
  const sourceLaunch = ["/opt/tsx/dist/cli.mjs", hubHookSourceEntry];
  const present = () => true;

  it("names the package's own hub-hook source and built entries", () => {
    const packageRoot = resolve(fileURLToPath(new URL("..", import.meta.url)));
    expect(hubHookSourceEntry).toBe(resolve(packageRoot, "src", "hub-hook.ts"));
    expect(hubHookBuiltEntry).toBe(resolve(packageRoot, "dist", "hub-hook.js"));
    expect(existsSync(hubHookSourceEntry)).toBe(true);
  });

  it("keeps the source launch when the switch is off and swaps in dist/hub-hook.js when it is on", () => {
    expect(hubHookNodeArgs(args, sourceLaunch, { env: {}, fileExists: () => false })).toEqual([...sourceLaunch, ...args]);
    expect(hubHookNodeArgs(args, undefined, { env: {} })).toEqual(["--import", resolveTsxLoaderUrl(), hubHookSourceEntry, ...args]);
    expect(hubHookNodeArgs(args, sourceLaunch, { env: { [BUILT_CLI_ENV]: "1" }, fileExists: present })).toEqual([hubHookBuiltEntry, ...args]);
  });

  it("throws instead of falling back to source when the switch is on and the build is missing", () => {
    expect(() => hubHookNodeArgs(args, sourceLaunch, { env: { [BUILT_CLI_ENV]: "1" }, fileExists: () => false }))
      .toThrow(`${BUILT_CLI_ENV}=1 but ${hubHookBuiltEntry} does not exist`);
  });

  it("refuses a source launch that does not end with the CLI's src/hub-hook.ts", () => {
    for (const env of [{}, { [BUILT_CLI_ENV]: "1" }]) {
      expect(() => hubHookNodeArgs(args, ["--import", "tsx", cliSourceEntry], { env, fileExists: present })).toThrow("must end with");
      expect(() => hubHookNodeArgs(args, [], { env, fileExists: present })).toThrow("must end with");
    }
  });
});
