import { existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, relative, resolve, sep } from "node:path";
import { fileURLToPath } from "node:url";
import { afterEach, beforeEach, describe, expect, it } from "vitest";

import { ensureHermesConfig, readHermesRuntimeAttestationKey } from "../src/connect-config.js";
import { hermesSkillDiscoveryRoots, inspectHermesHostCapabilities } from "../src/hermes-host-capabilities.js";
import { hermesSkillPendingRoot } from "../src/hermes-skill-loop.js";
import {
  applyConnectMemoryBlocks,
  removeConnectMemoryBlocks,
  SERAI_BLOCK_START,
  surfaceMemoryFiles
} from "../src/memory-blocks.js";
import { purgeSeraiGlobalHookRegistrations } from "../src/offered-repos.js";
import { detectOnboardSurfaces } from "../src/onboard.js";
import {
  hermesHomeDir,
  hostFlowlyPathOptions,
  resolveHermesHome,
  skillInstallDir,
  validateHermesHomeSelection
} from "../src/skill-roots.js";
import { inspectWiring } from "../src/wire.js";

const here = dirname(fileURLToPath(import.meta.url));
const repoRoot = resolve(here, "..", "..", "..");
const srcRoot = resolve(here, "..", "src");

/** Every file under `dir`, recursively — the tree is small enough to list eagerly. */
function listFiles(dir: string): string[] {
  return readdirSync(dir, { withFileTypes: true }).flatMap((entry) => {
    const path = join(dir, entry.name);
    return entry.isDirectory() ? listFiles(path) : [path];
  });
}

describe("resolveHermesHome", () => {
  // D56: explicit --homeDir > HERMES_HOME > <os home>/.hermes.
  it.each([
    { name: "default: no flag, no env", explicitHomeDir: undefined, env: {}, expected: "/os/home/.hermes" },
    { name: "env wins over the default", explicitHomeDir: undefined, env: { HERMES_HOME: "/opt/data" }, expected: "/opt/data" },
    { name: "explicit --homeDir wins over env", explicitHomeDir: "/fixture/home", env: { HERMES_HOME: "/opt/data" }, expected: "/fixture/home/.hermes" },
    { name: "explicit --homeDir without env", explicitHomeDir: "/fixture/home", env: {}, expected: "/fixture/home/.hermes" },
    { name: "empty env counts as unset", explicitHomeDir: undefined, env: { HERMES_HOME: "" }, expected: "/os/home/.hermes" },
    { name: "whitespace-only env counts as unset", explicitHomeDir: undefined, env: { HERMES_HOME: "   " }, expected: "/os/home/.hermes" },
    { name: "env is trimmed and normalized", explicitHomeDir: undefined, env: { HERMES_HOME: " /opt/data/ " }, expected: "/opt/data" },
    { name: "an empty explicit home is not a boundary", explicitHomeDir: "", env: { HERMES_HOME: "/opt/data" }, expected: "/opt/data" }
  ])("$name", ({ explicitHomeDir, env, expected }) => {
    expect(resolveHermesHome({ explicitHomeDir, env, osHomeDir: "/os/home" })).toBe(expected);
  });

  it("does not read the ambient process environment unless it is passed in", () => {
    const previous = process.env.HERMES_HOME;
    process.env.HERMES_HOME = "/ambient/hermes";
    try {
      expect(resolveHermesHome({ osHomeDir: "/os/home" })).toBe("/os/home/.hermes");
      // Parameterized APIs take a caller-supplied boundary and must stay inside it.
      expect(hermesHomeDir("/fixture/home")).toBe("/fixture/home/.hermes");
      expect(skillInstallDir("/fixture/home", "hermes")).toBe("/fixture/home/.hermes/skills/serai-agent-bootstrap");
    } finally {
      if (previous === undefined) delete process.env.HERMES_HOME;
      else process.env.HERMES_HOME = previous;
    }
  });

  it("an invalid HERMES_HOME is ignored only when an explicit home outranks it", () => {
    expect(resolveHermesHome({ explicitHomeDir: "/fixture/home", env: { HERMES_HOME: "relative" }, osHomeDir: "/os/home" }))
      .toBe("/fixture/home/.hermes");
  });
});

describe("hostFlowlyPathOptions (Hermes selection capture)", () => {
  it("captures the trimmed host selection without an explicit home", () => {
    expect(hostFlowlyPathOptions(undefined, { HERMES_HOME: " /opt/data " })).toEqual({ hermesHome: "/opt/data" });
  });

  it("captures nothing when the caller supplied a home boundary", () => {
    expect(hostFlowlyPathOptions("/fixture/home", { HERMES_HOME: "/opt/data", FLOWLY_HOME: "/opt/flowly" })).toEqual({});
  });

  it("captures nothing for an unset or blank variable", () => {
    expect(hostFlowlyPathOptions(undefined, {})).toEqual({});
    expect(hostFlowlyPathOptions(undefined, { HERMES_HOME: "  " })).toEqual({});
  });
});

describe("validateHermesHomeSelection", () => {
  it.each([
    { name: "relative path", value: "hermes-data", message: /^Invalid HERMES_HOME "hermes-data": it must be an absolute path/ },
    { name: "dot-relative path", value: "./hermes-data", message: /^Invalid HERMES_HOME "\.\/hermes-data": it must be an absolute path/ },
    { name: "unexpanded tilde", value: "~/hermes", message: /^Invalid HERMES_HOME "~\/hermes": it must be an absolute path \(relative paths and "~" are not expanded\)/ },
    { name: "parent traversal", value: "/opt/data/../../etc", message: /^Invalid HERMES_HOME "\/opt\/data\/\.\.\/\.\.\/etc": it must not contain "\.\." path traversal/ },
    { name: "trailing parent traversal", value: "/opt/data/..", message: /it must not contain "\.\." path traversal/ },
    { name: "relative traversal", value: "../outside", message: /it must be an absolute path/ },
    { name: "NUL byte", value: "/opt/da\0ta", message: /^Invalid HERMES_HOME: the value contains a NUL byte\./ }
  ])("rejects a $name", ({ value, message }) => {
    expect(() => validateHermesHomeSelection(value)).toThrowError(message);
    // Fail closed everywhere the home is resolved — never a fallback to <home>/.hermes.
    expect(() => hermesHomeDir("/os/home", { hermesHome: value })).toThrowError(message);
    expect(() => resolveHermesHome({ env: { HERMES_HOME: value }, osHomeDir: "/os/home" })).toThrowError(message);
  });

  it("never echoes a NUL byte back into the error text", () => {
    try {
      validateHermesHomeSelection("/opt/da\0ta");
      throw new Error("expected a rejection");
    } catch (error) {
      expect((error as Error).message).not.toContain("\0");
    }
  });

  it.each([
    { value: "/opt/data", expected: "/opt/data" },
    { value: "/opt/data/", expected: "/opt/data" },
    { value: "/opt//data/./hermes", expected: "/opt/data/hermes" },
    { value: "/opt/data..v2/hermes", expected: "/opt/data..v2/hermes" }
  ])("accepts and normalizes $value", ({ value, expected }) => {
    expect(validateHermesHomeSelection(value)).toBe(expected);
  });
});

describe("single authority for the Hermes home (source scan)", () => {
  // A quoted `.hermes` path segment is how every pre-#249 site was written:
  // join(homeDir, ".hermes", ...). Prose such as `~/.hermes/skills` in comments, help text and
  // error messages is not a path join and does not match.
  // The second alternative is the template-literal spelling, `${homeDir}/.hermes/...`.
  const HARDCODED_HERMES_SEGMENT = /["']\.hermes["'/\\]|\}[\\/]\.hermes\b/;
  const sources = listFiles(srcRoot).filter((path) => path.endsWith(".ts"));

  it("scans a real source tree", () => {
    expect(sources.length).toBeGreaterThan(50);
    expect(sources).toContain(join(srcRoot, "skill-roots.ts"));
  });

  it("no module but skill-roots.ts joins the default Hermes directory name", () => {
    const offenders = sources
      .filter((path) => path !== join(srcRoot, "skill-roots.ts"))
      .flatMap((path) => readFileSync(path, "utf8").split("\n")
        .map((line, index) => ({ line, at: `${relative(srcRoot, path).split(sep).join("/")}:${index + 1}` }))
        .filter(({ line }) => HARDCODED_HERMES_SEGMENT.test(line))
        .map(({ at }) => at));
    expect(offenders, "build Hermes paths with hermesHomeDir(homeDir, options) from skill-roots.ts").toEqual([]);
  });

  it("the resolver module holds the directory name exactly once", () => {
    const resolver = readFileSync(join(srcRoot, "skill-roots.ts"), "utf8");
    expect(resolver.split("\n").filter((line) => HARDCODED_HERMES_SEGMENT.test(line))).toHaveLength(1);
  });

  it("no module reads HERMES_HOME from the environment except the capture point", () => {
    const readers = sources
      .filter((path) => /\benv\w*\??\.HERMES_HOME\b/.test(readFileSync(path, "utf8")))
      .map((path) => relative(srcRoot, path).split(sep).join("/"));
    expect(readers).toEqual(["skill-roots.ts"]);
  });

  it("the pattern itself catches the shapes it exists to forbid", () => {
    expect(HARDCODED_HERMES_SEGMENT.test('join(homeDir, ".hermes", "serai.json")')).toBe(true);
    expect(HARDCODED_HERMES_SEGMENT.test("join(homeDir, '.hermes')")).toBe(true);
    expect(HARDCODED_HERMES_SEGMENT.test('resolve(home, ".hermes/config.yaml")')).toBe(true);
    expect(HARDCODED_HERMES_SEGMENT.test("const path = `${homeDir}/.hermes/serai.json`;")).toBe(true);
    expect(HARDCODED_HERMES_SEGMENT.test("// writes ~/.hermes/skills/<slug>")).toBe(false);
    expect(HARDCODED_HERMES_SEGMENT.test(" * (`.claude/skills` | `.hermes/skills`)")).toBe(false);
  });
});

describe("a custom Hermes home end to end (in-process)", () => {
  let fixture: string;
  let homeDir: string;
  let hermesHome: string;
  let projectRoot: string;

  beforeEach(() => {
    fixture = mkdtempSync(join(tmpdir(), "serai-hermes-home-"));
    homeDir = join(fixture, "home");
    hermesHome = join(fixture, "opt-data");
    projectRoot = join(fixture, "project");
    mkdirSync(homeDir, { recursive: true });
    mkdirSync(hermesHome, { recursive: true });
    mkdirSync(projectRoot, { recursive: true });
  });

  afterEach(() => {
    rmSync(fixture, { recursive: true, force: true });
  });

  it("every Hermes path helper resolves under the selected home", () => {
    const options = { hermesHome };
    expect(skillInstallDir(homeDir, "hermes", options)).toBe(join(hermesHome, "skills", "serai-agent-bootstrap"));
    expect(hermesSkillPendingRoot(homeDir, options)).toBe(join(hermesHome, "pending", "skills"));
    expect(hermesSkillDiscoveryRoots(homeDir, options)).toEqual([join(hermesHome, "skills")]);
    expect(inspectHermesHostCapabilities(homeDir, undefined, options).root).toBe(join(hermesHome, "hermes-agent"));
    expect(surfaceMemoryFiles(homeDir, projectRoot, "hermes", options).map((target) => target.path))
      .toEqual([join(projectRoot, "agent.md"), join(hermesHome, "SOUL.md")]);
  });

  it("detects Hermes from the selected home and stays quiet on an invalid selection", () => {
    expect(detectOnboardSurfaces(homeDir)).not.toContain("hermes");
    expect(detectOnboardSurfaces(homeDir, { hermesHome })).toContain("hermes");
    // Detection runs on every surface's SessionStart: it must not throw. Paths still refuse.
    expect(detectOnboardSurfaces(homeDir, { hermesHome: "relative/home" })).not.toContain("hermes");
    expect(() => skillInstallDir(homeDir, "hermes", { hermesHome: "relative/home" })).toThrowError(/must be an absolute path/);
  });

  it("connect writes the plugin, contract, config and soul note under the selected home only", () => {
    const results = ensureHermesConfig(homeDir, { actorId: "agent_hermes_test" }, { repoRoot, hermesHome });
    const blocks = applyConnectMemoryBlocks(homeDir, projectRoot, ["hermes"], repoRoot, { hermesHome });

    expect(results.map((result) => result.path)).toEqual([
      join(hermesHome, "plugins", "serai-hermes"),
      join(hermesHome, "config.yaml"),
      join(hermesHome, "serai.json")
    ]);
    expect(existsSync(join(hermesHome, "plugins", "serai-hermes", "plugin.yaml"))).toBe(true);
    expect(statSync(join(hermesHome, "serai.json")).mode & 0o777).toBe(0o600);
    const contract = JSON.parse(readFileSync(join(hermesHome, "serai.json"), "utf8")) as { skillPath?: string };
    expect(contract.skillPath).toBe(join(hermesHome, "skills", "serai-agent-bootstrap"));
    expect(readHermesRuntimeAttestationKey(homeDir, { hermesHome })).toMatch(/^[0-9a-f]{64}$/);
    expect(readHermesRuntimeAttestationKey(homeDir)).toBeUndefined();

    expect(blocks.find((block) => block.label === "hermes:soul")?.path).toBe(join(hermesHome, "SOUL.md"));
    expect(readFileSync(join(hermesHome, "SOUL.md"), "utf8")).toContain(SERAI_BLOCK_START);

    // The whole point of #249: nothing may land in the default directory beside it.
    expect(existsSync(join(homeDir, ".hermes"))).toBe(false);
  });

  it("refuses an invalid selection before writing anything", () => {
    expect(() => ensureHermesConfig(homeDir, { actorId: "agent_hermes_test" }, { repoRoot, hermesHome: "opt-data" }))
      .toThrowError(/^Invalid HERMES_HOME "opt-data": it must be an absolute path/);
    expect(() => applyConnectMemoryBlocks(homeDir, projectRoot, ["hermes"], repoRoot, { hermesHome: `${hermesHome}/../elsewhere` }))
      .toThrowError(/must not contain "\.\." path traversal/);
    expect(readdirSync(hermesHome)).toEqual([]);
    expect(existsSync(join(homeDir, ".hermes"))).toBe(false);
    expect(existsSync(join(fixture, "elsewhere"))).toBe(false);
    expect(existsSync(join(projectRoot, "agent.md"))).toBe(false);
  });

  it("doctor reads the same home connect wrote", () => {
    ensureHermesConfig(homeDir, { actorId: "agent_hermes_test" }, { repoRoot, hermesHome });
    applyConnectMemoryBlocks(homeDir, projectRoot, ["hermes"], repoRoot, { hermesHome });

    const selected = inspectWiring(homeDir, ["hermes"], { hermesHome, cwd: projectRoot, repoRoot: projectRoot, canonicalRepoRoot: repoRoot }).surfaces[0]!;
    const check = (name: string) => selected.checks.find((entry) => entry.name === name);
    expect(check("hermes-home")).toEqual({ name: "hermes-home", ok: true, detail: `${hermesHome} (from HERMES_HOME)` });
    for (const name of ["runtime-contract", "runtime-attestation-key", "session-start-hook", "actor-bound", "hermes-plugin-current", "hermes-plugin-enabled", "memory-block-injected"]) {
      expect(check(name), name).toMatchObject({ ok: true });
    }
    expect(check("runtime-contract")?.detail).toContain(join(hermesHome, "serai.json"));

    // Without the selection the doctor looks at the default home and finds nothing there.
    const fallback = inspectWiring(homeDir, ["hermes"], { cwd: projectRoot, repoRoot: projectRoot, canonicalRepoRoot: repoRoot }).surfaces[0]!;
    expect(fallback.checks.find((entry) => entry.name === "hermes-home")?.detail).toBe(`${join(homeDir, ".hermes")} (default <home>/.hermes)`);
    expect(fallback.checks.find((entry) => entry.name === "runtime-contract")).toMatchObject({ ok: false });
  });

  it("doctor notes a legacy Soul.md left beside SOUL.md (case-sensitive filesystems only)", (context) => {
    writeFileSync(join(hermesHome, "Soul.md"), "legacy\n", "utf8");
    // On a case-insensitive filesystem this is the same file under another casing: no second entry.
    if (existsSync(join(hermesHome, "SOUL.md"))) return context.skip();
    writeFileSync(join(hermesHome, "SOUL.md"), "current\n", "utf8");

    const check = inspectWiring(homeDir, ["hermes"], { hermesHome, cwd: projectRoot, repoRoot: projectRoot, canonicalRepoRoot: repoRoot })
      .surfaces[0]!.checks.find((entry) => entry.name === "hermes-home")!;
    expect(check.ok).toBe(true);
    expect(check.detail).toContain(`note: ${join(hermesHome, "Soul.md")} sits beside SOUL.md and was left untouched`);
    expect(readFileSync(join(hermesHome, "Soul.md"), "utf8")).toBe("legacy\n");
  });

  it("disconnect and purge clean the selected home and leave user content in place", () => {
    writeFileSync(join(hermesHome, "config.yaml"), "# user comment stays\ntheme: dark\n", "utf8");
    ensureHermesConfig(homeDir, { actorId: "agent_hermes_test" }, { repoRoot, hermesHome });
    applyConnectMemoryBlocks(homeDir, projectRoot, ["hermes"], repoRoot, { hermesHome });

    const removed = removeConnectMemoryBlocks(homeDir, projectRoot, ["hermes"], { hermesHome });
    expect(removed.map((entry) => [entry.label, entry.action])).toEqual([["hermes:project", "removed"], ["hermes:soul", "removed"]]);
    const purged = purgeSeraiGlobalHookRegistrations(homeDir, { hermesHome }).filter((entry) => entry.surface === "hermes");
    expect(purged.length).toBeGreaterThan(0);
    expect(purged.every((entry) => entry.path.startsWith(hermesHome))).toBe(true);

    expect(readdirSync(hermesHome).filter((name) => name !== "plugins")).toEqual(["config.yaml"]);
    expect(existsSync(join(hermesHome, "plugins", "serai-hermes"))).toBe(false);
    const config = readFileSync(join(hermesHome, "config.yaml"), "utf8");
    expect(config).toContain("# user comment stays");
    expect(config).toContain("theme: dark");
    expect(config).not.toContain("serai-hermes");
    expect(existsSync(join(homeDir, ".hermes"))).toBe(false);
  });
});
