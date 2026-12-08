import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { describe, expect, it } from "vitest";
import { parseJson, runHub, workspaceRoot } from "./cli-subprocess-helpers.js";

const indexSource = readFileSync(resolve("src/index.ts"), "utf8");

describe("connect onboarding wiring", () => {
  it.each([false, true])("uses the host-selected Flowly root only without --homeDir (explicitHome=%s)", async (explicitHome) => {
    const fixture = mkdtempSync(join(tmpdir(), "serai-connect-flowly-host-"));
    const home = join(fixture, "home");
    const selected = join(fixture, "selected");
    const project = join(fixture, "project");
    try {
      mkdirSync(home);
      mkdirSync(join(project, ".git"), { recursive: true });
      mkdirSync(join(selected, "skills", "selected-procedure"), { recursive: true });
      writeFileSync(join(selected, "skills", "selected-procedure", "SKILL.md"), "---\nname: selected-procedure\ndescription: Fixture local procedure\n---\n# Fixture\n");
      const result = await runHub([
        "connect", "--dry-run", "--surfaces", "flowly", "--repoRoot", workspaceRoot,
        "--projectRoot", project, "--json", ...(explicitHome ? ["--homeDir", home] : [])
      ], { HOME: home, FLOWLY_HOME: selected, SERAI_STORE_PATH: join(fixture, "store.jsonl") }, "", project);
      expect(result.code, result.stderr).toBe(0);
      const plan = parseJson(result.stdout) as {
        surfacePlans: Array<{ files: Array<{ path: string }> }>;
        skillMirror: { skills: Array<{ slug: string; sourcePath: string }> };
      };
      const files = plan.surfacePlans.flatMap((surface) => surface.files);
      const expectedRoot = explicitHome ? join(home, ".flowly") : selected;
      expect(files.length).toBeGreaterThan(0);
      expect(files.every((file) => file.path.startsWith(join(expectedRoot, "skills") + "/"))).toBe(true);
      expect(plan.skillMirror.skills.map((skill) => skill.slug)).toEqual(explicitHome ? [] : ["selected-procedure"]);
    } finally {
      rmSync(fixture, { recursive: true, force: true });
    }
  });

  // Issue #249. D56 precedence, through the real CLI: --homeDir > HERMES_HOME > ~/.hermes.
  it.each([
    { name: "HERMES_HOME selects the home when no --homeDir is given", explicitHome: false, hermesEnv: true },
    { name: "an explicit --homeDir outranks HERMES_HOME", explicitHome: true, hermesEnv: true },
    { name: "the default stays <home>/.hermes without either", explicitHome: false, hermesEnv: false }
  ])("plans the Hermes install under the resolved home: $name", async ({ explicitHome, hermesEnv }) => {
    const fixture = mkdtempSync(join(tmpdir(), "serai-connect-hermes-host-"));
    const home = join(fixture, "home");
    const selected = join(fixture, "opt-data");
    const project = join(fixture, "project");
    try {
      mkdirSync(home);
      mkdirSync(selected);
      mkdirSync(join(project, ".git"), { recursive: true });
      const result = await runHub([
        "connect", "--dry-run", "--surfaces", "hermes", "--repoRoot", workspaceRoot,
        "--projectRoot", project, "--json", ...(explicitHome ? ["--homeDir", home] : [])
      ], { HOME: home, ...(hermesEnv ? { HERMES_HOME: selected } : {}), SERAI_STORE_PATH: join(fixture, "store.jsonl") }, "", project);
      expect(result.code, result.stderr).toBe(0);
      const plan = parseJson(result.stdout) as { surfacePlans: Array<{ files: Array<{ path: string }> }> };
      const files = plan.surfacePlans.flatMap((surface) => surface.files);
      const expectedRoot = hermesEnv && !explicitHome ? selected : join(home, ".hermes");
      expect(files.length).toBeGreaterThan(0);
      expect(files.filter((file) => !file.path.startsWith(join(expectedRoot, "skills") + "/"))).toEqual([]);
    } finally {
      rmSync(fixture, { recursive: true, force: true });
    }
  });

  it.each([
    { value: "relative/hermes", message: /Invalid HERMES_HOME \\"relative\/hermes\\": it must be an absolute path/ },
    { value: "/opt/data/../../etc", message: /Invalid HERMES_HOME .*it must not contain \\"\.\.\\" path traversal/ }
  ])("connect fails closed on an unusable HERMES_HOME ($value) and writes nothing", async ({ value, message }) => {
    const fixture = mkdtempSync(join(tmpdir(), "serai-connect-hermes-invalid-"));
    const home = join(fixture, "home");
    const project = join(fixture, "project");
    try {
      mkdirSync(home);
      mkdirSync(join(project, ".git"), { recursive: true });
      const result = await runHub([
        "connect", "--surfaces", "hermes", "--repoRoot", workspaceRoot, "--projectRoot", project, "--json"
      ], { HOME: home, HERMES_HOME: value, SERAI_STORE_PATH: join(fixture, "store.jsonl") }, "", project);
      expect(result.code).toBe(1);
      expect(result.stdout + result.stderr).toMatch(message);
      // No silent fallback to the default home, and no project binding half-written.
      expect(existsSync(join(home, ".hermes"))).toBe(false);
      expect(existsSync(join(project, ".serai"))).toBe(false);
      expect(existsSync(join(project, "relative"))).toBe(false);
    } finally {
      rmSync(fixture, { recursive: true, force: true });
    }
  });

  it("wires connect --never before enrollment and returns the one-line human confirmation payload", () => {
    const flagIndex = indexSource.indexOf("never: Flags.boolean");
    const neverBranch = indexSource.indexOf("if (flags.never === true)");
    // Pin to connect's own enrollment statement: other verbs (fleet onboard) may
    // reference this.ensureAgentEnrollment earlier in the file via callbacks.
    const enrollment = indexSource.indexOf("const enrollment = await this.ensureAgentEnrollment");
    const oneLine = indexSource.indexOf("payload.mode === \"never\"");

    expect(flagIndex).toBeGreaterThan(-1);
    expect(neverBranch).toBeGreaterThan(flagIndex);
    expect(enrollment).toBeGreaterThan(neverBranch);
    expect(oneLine).toBeGreaterThan(-1);
    expect(indexSource).toContain("applyConnectNever(connectGitRoot, home)");
    expect(indexSource).toContain("enrollmentSkipped: true");
  });

  it("records connect success hygiene and purge-time global hook cleanup", () => {
    const successHygiene = indexSource.indexOf("applyConnectSuccessHygiene(connectGitRoot, home)");
    const connectReturn = indexSource.indexOf("mode: \"apply\"");
    // The call now also carries the captured Hermes home (issue #249); the invariant pinned
    // here is that --purge runs the global hook cleanup against `home`.
    const purgeCleanup = indexSource.indexOf("purgeSeraiGlobalHookRegistrations(home, { hermesHome: opts.hermesHome })");

    expect(successHygiene).toBeGreaterThan(-1);
    expect(connectReturn).toBeGreaterThan(successHygiene);
    expect(indexSource).toContain("connectHygiene,");
    expect(purgeCleanup).toBeGreaterThan(-1);
  });
});
