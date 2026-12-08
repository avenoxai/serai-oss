import { existsSync, lstatSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, statSync, utimesSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { canCreateFileSymlink, canLinkDirectory, linkDirectory, probeFixtureLink } from "./helpers/fixture-links.js";
import { copyBuildWorkspace, copyBuildWorkspaceSync } from "./helpers/build-workspace-fixture.js";

let root: string;

beforeEach(() => { root = mkdtempSync(join(tmpdir(), "serai-fixture-links-")); });
afterEach(() => { rmSync(root, { recursive: true, force: true }); });

describe("linkDirectory", () => {
  it("creates an alias that lstat reports as a link and realpath resolves to the target", () => {
    const target = join(root, "target");
    const link = join(root, "alias");
    mkdirSync(target);
    writeFileSync(join(target, "inside.txt"), "through the alias");

    linkDirectory(target, link);

    expect(lstatSync(link).isSymbolicLink()).toBe(true);
    expect(realpathSync(link)).toBe(realpathSync(target));
    expect(readFileSync(join(link, "inside.txt"), "utf8")).toBe("through the alias");
  });

  it("resolves a relative target against the working directory rather than the link's parent", () => {
    const link = join(root, "alias");

    linkDirectory(".", link);

    expect(realpathSync(link)).toBe(realpathSync(process.cwd()));
  });

  it("refuses to replace an existing path", () => {
    const target = join(root, "target");
    const link = join(root, "alias");
    mkdirSync(target);
    mkdirSync(link);

    expect(() => linkDirectory(target, link)).toThrow(/EEXIST/);
    expect(lstatSync(link).isSymbolicLink()).toBe(false);
  });
});

function errno(code: string): NodeJS.ErrnoException {
  return Object.assign(new Error(`${code}: fixture failure`), { code });
}

describe("probeFixtureLink", () => {
  it("reports the capability when the link is created, and removes its scratch directory", () => {
    let scratch = "";
    expect(probeFixtureLink((directory) => { scratch = directory; mkdirSync(join(directory, "made")); })).toBe(true);
    expect(scratch).not.toBe("");
    expect(existsSync(scratch)).toBe(false);
  });

  it("reports no capability only for EPERM, and still removes its scratch directory", () => {
    let scratch = "";
    expect(probeFixtureLink((directory) => { scratch = directory; throw errno("EPERM"); })).toBe(false);
    expect(existsSync(scratch)).toBe(false);
  });

  it.each(["EEXIST", "ENOENT", "EACCES", "EINVAL"])("rethrows %s instead of turning a broken fixture into a skip", (code) => {
    let scratch = "";
    expect(() => probeFixtureLink((directory) => { scratch = directory; throw errno(code); })).toThrow(new RegExp(`^${code}: fixture failure$`));
    expect(existsSync(scratch)).toBe(false);
  });

  it("rethrows a failure that carries no errno code", () => {
    expect(() => probeFixtureLink(() => { throw new Error("not an errno"); })).toThrow(/^not an errno$/);
  });
});

describe("canLinkDirectory", () => {
  // POSIX always has directory symlinks: the probe may only ever answer "no" on Windows, so a
  // link-boundary suite can never be silently skipped on the platforms that ran it before.
  it.skipIf(process.platform === "win32")("is true on POSIX, so no link-boundary case is skipped there (not applicable on Windows: the capability is host-dependent)", () => {
    expect(canLinkDirectory()).toBe(true);
  });

  it("answers the same on every call", () => {
    expect(canLinkDirectory()).toBe(canLinkDirectory());
  });
});

describe("canCreateFileSymlink", () => {
  it.skipIf(process.platform === "win32")("is true on POSIX, so no symlinked-file case is skipped there (not applicable on Windows: the capability is host-dependent)", () => {
    expect(canCreateFileSymlink()).toBe(true);
  });

  it("answers the same on every call", () => {
    expect(canCreateFileSymlink()).toBe(canCreateFileSymlink());
  });
});

describe("copyBuildWorkspace", () => {
  it.each(["local", "shared-store", "shared-install"] as const)("owns source, outputs and dependency realpaths with a %s installation", (layout) => {
    const source = join(root, "source");
    const fixture = join(root, "build-fixture");
    const put = (path: string, text = "build input\n") => {
      mkdirSync(dirname(path), { recursive: true });
      writeFileSync(path, text);
    };
    mkdirSync(fixture);
    for (const path of [
      "package.json", "pnpm-workspace.yaml", "tsconfig.base.json", "scripts/finalize-package-dist.mjs", "scripts/bench-host-command.mjs",
      "apps/cli/scripts/build-hub-cli-bundle.mjs", "apps/cli/bin/dev.mjs", "apps/cli/startup-color-env.mjs", "apps/cli/tsconfig.source.json"
    ]) put(join(source, path));
    for (const path of ["packages/core", "packages/bench", "apps/mcp-server", "apps/cli"]) {
      for (const file of ["package.json", "tsconfig.json", "src/index.ts", "dist/index.js"]) put(join(source, path, file));
      mkdirSync(join(source, path, "node_modules"));
    }
    const modules = layout === "shared-install" ? join(root, "installation", "node_modules") : join(source, "node_modules");
    const store = layout === "shared-store" ? join(root, "shared-store") : join(modules, ".pnpm");
    put(join(store, "example@1", "node_modules", "example", "index.js"), "dependency input\n");
    mkdirSync(modules, { recursive: true });
    if (layout === "shared-store") linkDirectory(store, join(modules, ".pnpm"));
    if (layout === "shared-install") linkDirectory(modules, join(source, "node_modules"));
    linkDirectory(join(store, "example@1", "node_modules", "example"), join(modules, "example"));
    // A shared installation's hoisted workspace link names its original checkout. The copied
    // link must instead reach this fixture's source, even when those checkouts have diverged.
    const installedCore = layout === "shared-install" ? join(dirname(modules), "packages/core") : join(source, "packages/core");
    if (layout === "shared-install") put(join(installedCore, "src/index.ts"), "other checkout\n");
    mkdirSync(join(modules, "@serai"));
    linkDirectory(installedCore, join(modules, "@serai/core"));
    mkdirSync(join(source, "apps/cli/node_modules/@serai"));
    linkDirectory(join(source, "packages/core"), join(source, "apps/cli/node_modules/@serai/core"));
    const originalDist = join(source, "packages/core/dist/index.js");
    // Use a fixed whole-second timestamp so every supported filesystem has the same precision.
    utimesSync(originalDist, 1_700_000_000, 1_700_000_000);

    copyBuildWorkspaceSync(source, fixture);

    expect(lstatSync(join(fixture, "node_modules/.pnpm")).isSymbolicLink()).toBe(false);
    expect(realpathSync(join(fixture, "node_modules/example"))).toBe(realpathSync(join(fixture, "node_modules/.pnpm/example@1/node_modules/example")));
    expect(realpathSync(join(fixture, "node_modules/@serai/core"))).toBe(realpathSync(join(fixture, "packages/core")));
    expect(readFileSync(join(fixture, "node_modules/@serai/core/src/index.ts"), "utf8")).toBe("build input\n");
    expect(realpathSync(join(fixture, "apps/cli/node_modules/@serai/core"))).toBe(realpathSync(join(fixture, "packages/core")));
    expect(statSync(join(fixture, "packages/core/dist/index.js")).mtimeMs).toBe(statSync(originalDist).mtimeMs);
    for (const path of ["packages/core/src/index.ts", "packages/core/dist/index.js", "node_modules/example/index.js"]) {
      const original = readFileSync(join(source, path), "utf8");
      writeFileSync(join(fixture, path), "tampered in owned fixture\n");
      expect(readFileSync(join(source, path), "utf8"), path).toBe(original);
    }
  });

  it("refuses a destination inside the source checkout", () => {
    const fixture = join(root, "nested");
    mkdirSync(fixture);
    expect(() => copyBuildWorkspaceSync(root, fixture)).toThrow("separate from the source checkout");
  });

  const put = (path: string) => {
    mkdirSync(dirname(path), { recursive: true });
    writeFileSync(path, "fixture input\n");
  };
  const putMinimalBuildSource = (source: string) => {
    for (const path of ["package.json", "pnpm-workspace.yaml", "tsconfig.base.json", "scripts/finalize-package-dist.mjs",
      "scripts/bench-host-command.mjs", "apps/cli/scripts/build-hub-cli-bundle.mjs", "apps/cli/bin/dev.mjs",
      "apps/cli/startup-color-env.mjs", "apps/cli/tsconfig.source.json"]) put(join(source, path));
    for (const path of ["packages/core", "packages/bench", "apps/mcp-server", "apps/cli"]) {
      for (const file of ["package.json", "tsconfig.json", "src/index.ts"]) put(join(source, path, file));
      mkdirSync(join(source, path, "node_modules"));
    }
    mkdirSync(join(source, "node_modules/.pnpm"), { recursive: true });
  };

  it("still refuses a canonical dependency target outside the source and virtual store", () => {
    const source = join(root, "source");
    const fixture = join(root, "build-fixture");
    const external = join(root, "external-dependency");
    mkdirSync(fixture);
    putMinimalBuildSource(source);
    put(join(external, "index.js"));
    linkDirectory(external, join(source, "node_modules/escaped"));
    expect(() => copyBuildWorkspaceSync(source, fixture)).toThrow("Dependency link escapes the copied workspace and pnpm store");
  });

  it("copies in a child process, so the worker's loop turns meanwhile, and keeps a refusal's message", async () => {
    const source = join(root, "source");
    const fixture = join(root, "build-fixture");
    mkdirSync(fixture);
    putMinimalBuildSource(source);
    // Run in the Vitest worker, the synchronous walk of the real workspace held its event loop past
    // the 60 s onTaskUpdate reply deadline (FULL 10000000087). A copy in this thread settles before
    // this immediate can run.
    let loopTurned = false;
    const turn = setImmediate(() => { loopTurned = true; });
    try {
      await copyBuildWorkspace(source, fixture);
    } finally {
      clearImmediate(turn);
    }
    expect(loopTurned, "the worker's event loop turned while the workspace was copied").toBe(true);
    expect(readFileSync(join(fixture, "packages/core/src/index.ts"), "utf8")).toBe("fixture input\n");
    expect(lstatSync(join(fixture, "node_modules/.pnpm")).isDirectory()).toBe(true);
    expect(readFileSync(join(fixture, ".gitignore"), "utf8")).toBe("node_modules/\ndist/\n");

    const nested = join(source, "nested");
    mkdirSync(nested);
    await expect(copyBuildWorkspace(source, nested)).rejects.toThrow(/^A build fixture must be separate from the source checkout$/);
  });
});
