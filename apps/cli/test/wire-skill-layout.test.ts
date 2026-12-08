import { chmodSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { EXPECTED_INSTALLED_SKILLS, nestedSubSkills, ROUTER_SKILL, skillInstallRelativeDir, type SkillLayout } from "@serai/core";
import { skillsRootForSurface, writeSkillLayout } from "../src/onboard.js";
import { inspectWiring } from "../src/wire.js";

// SKR-9 / P1.5 doctor side. `sub-skills-present` used to hard-code the flat path, so a home that
// opted into the nested layout would have reported every domain sub-skill as missing, and a home
// that flipped the preference without re-installing would have reported clean.
let homeDir: string;
let repoRoot: string;

beforeEach(() => {
  homeDir = mkdtempSync(join(tmpdir(), "serai-wire-layout-"));
  repoRoot = mkdtempSync(join(tmpdir(), "serai-wire-layout-repo-"));
});

afterEach(() => {
  rmSync(homeDir, { recursive: true, force: true });
  rmSync(repoRoot, { recursive: true, force: true });
});

function writeFile(path: string, content: string): void {
  mkdirSync(dirname(path), { recursive: true });
  writeFileSync(path, content, "utf8");
}

/** Plant the manifest roster at its layout-correct location for the codex surface. */
function installSkills(layout: SkillLayout, options: { alsoFlat?: boolean } = {}): void {
  const root = skillsRootForSurface(homeDir, "codex")!;
  writeFile(join(root, ROUTER_SKILL, "SKILL.md"), `---\nname: ${ROUTER_SKILL}\n---\n`);
  for (const slug of EXPECTED_INSTALLED_SKILLS) {
    writeFile(join(root, ...skillInstallRelativeDir(slug, layout).split("/"), "SKILL.md"), `---\nname: ${slug}\n---\n`);
    if (options.alsoFlat) writeFile(join(root, slug, "SKILL.md"), `---\nname: ${slug}\n---\n`);
  }
}

function writeAgentToken(): void {
  const path = join(homeDir, ".serai", "agent.json");
  mkdirSync(dirname(path), { recursive: true, mode: 0o700 });
  writeFileSync(path, JSON.stringify({ token: "hub_FAKE_TEST_TOKEN_xxxxxxxxxxxx", agentId: "agent_fake" }), { mode: 0o600 });
  chmodSync(path, 0o600);
  chmodSync(dirname(path), 0o700);
}

function subSkillCheck() {
  writeAgentToken();
  const surface = inspectWiring(homeDir, ["codex"], { cwd: repoRoot, repoRoot }).surfaces[0];
  return surface?.checks.find((check) => check.name === "sub-skills-present");
}

describe("hub doctor sub-skills-present (layout aware)", () => {
  it("passes a flat install and names the layout", () => {
    installSkills("flat");
    const check = subSkillCheck();
    expect(check?.ok).toBe(true);
    expect(check?.detail).toContain("layout: flat");
    expect(check?.detail).toContain(`${EXPECTED_INSTALLED_SKILLS.length} sub/closeout skills found`);
  });

  it("fails a flat install that is missing a manifest slug, and names it", () => {
    installSkills("flat");
    const missing = EXPECTED_INSTALLED_SKILLS[0]!;
    rmSync(join(skillsRootForSurface(homeDir, "codex")!, missing), { recursive: true, force: true });
    const check = subSkillCheck();
    expect(check?.ok).toBe(false);
    expect(check?.detail).toContain(missing);
  });

  it("passes a nested install instead of calling every sub-skill missing", () => {
    writeSkillLayout(homeDir, "nested");
    installSkills("nested");
    const check = subSkillCheck();
    expect(check?.ok).toBe(true);
    expect(check?.detail).toContain("layout: nested");
  });

  it("fails a nested install that is missing a nested sub-skill", () => {
    writeSkillLayout(homeDir, "nested");
    installSkills("nested");
    const missing = nestedSubSkills()[0]!;
    rmSync(join(skillsRootForSurface(homeDir, "codex")!, ...skillInstallRelativeDir(missing, "nested").split("/")), {
      recursive: true,
      force: true
    });
    const check = subSkillCheck();
    expect(check?.ok).toBe(false);
    expect(check?.detail).toContain(missing);
    expect(check?.detail).toContain("layout: nested");
  });

  it("reads the nested layout as MISSING when only the flat copies exist", () => {
    writeSkillLayout(homeDir, "nested");
    installSkills("flat");
    const check = subSkillCheck();
    expect(check?.ok).toBe(false);
    expect(check?.detail).toMatch(/missing under /);
  });

  it("flags leftover flat copies as layout: legacy with the repair command", () => {
    writeSkillLayout(homeDir, "nested");
    installSkills("nested", { alsoFlat: true });
    const check = subSkillCheck();
    expect(check?.ok).toBe(false);
    expect(check?.detail).toContain("layout: legacy");
    expect(check?.detail).toContain("hub update --surface codex");
    for (const slug of nestedSubSkills()) expect(check?.detail).toContain(slug);
  });

  it("does not call a top-level skill a legacy copy — codex-fleet belongs at the root", () => {
    writeSkillLayout(homeDir, "nested");
    installSkills("nested");
    const check = subSkillCheck();
    expect(check?.ok).toBe(true);
    expect(check?.detail).not.toContain("layout: legacy");
  });

  it("treats a corrupt layout preference as flat rather than failing every home", () => {
    const path = join(homeDir, ".serai", "skill-layout.json");
    writeFile(path, "{not json");
    installSkills("flat");
    const check = subSkillCheck();
    expect(check?.ok).toBe(true);
    expect(check?.detail).toContain("layout: flat");
  });

  it("has no sub-skill check for the mcp surface", () => {
    writeAgentToken();
    const surface = inspectWiring(homeDir, ["mcp"], { cwd: repoRoot, repoRoot }).surfaces[0];
    expect(surface?.checks.some((check) => check.name === "sub-skills-present")).toBe(false);
  });
});
