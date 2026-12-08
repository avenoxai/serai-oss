import { cpSync, existsSync, mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync, mkdirSync, statSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { ALL_SKILLS, ROUTER_SKILL } from "@serai/core";
import {
  applyOnboardPlan,
  assertOnboardSurface,
  detectOnboardSurfaces,
  discoverConnectContextSources,
  flowlyHomeDir,
  loadSkillFiles,
  onboardSurfaces,
  plannedOnboardSurfaces,
  parseConnectSurfaces,
  planConnect,
  planOnboard,
  planSkillCopy,
  skillInstallDir,
  skillsRootForSurface,
  summarizeOnboardPlan
} from "../src/onboard.js";
import { scanImportableSkills } from "../src/import-scan.js";
import { handleOnboardCommand } from "../src/handlers/onboard.js";
import { hostFlowlyPathOptions } from "../src/skill-roots.js";

const here = dirname(fileURLToPath(import.meta.url));
const repoRoot = resolve(here, "..", "..", "..");
const EXPECTED_INSTALLED_SKILLS = ALL_SKILLS.filter((skillName) => skillName !== ROUTER_SKILL);

function makeTempHome(): string {
  return mkdtempSync(join(tmpdir(), "serai-onboard-home-"));
}

describe("onboard module", () => {
  let homeDir: string;

  beforeEach(() => {
    homeDir = makeTempHome();
  });

  afterEach(() => {
    vi.unstubAllEnvs();
    rmSync(homeDir, { recursive: true, force: true });
  });

  describe("assertOnboardSurface", () => {
    it("accepts every documented onboard surface", () => {
      for (const surface of onboardSurfaces) {
        expect(assertOnboardSurface(surface)).toBe(surface);
      }
    });

    it.each(plannedOnboardSurfaces)("labels planned surface %s as not installable yet", (input) => {
      expect(() => assertOnboardSurface(input)).toThrowError(/planned but not installable yet/);
    });

    it.each([
      ["unknown-surface"],
      [""]
    ])("rejects %s with a helpful error", (input) => {
      expect(() => assertOnboardSurface(input)).toThrowError(/Unsupported onboard surface/);
    });
  });

  describe("loadSkillFiles", () => {
    it("loads at least the SKILL.md plus the two reference files", () => {
      const files = loadSkillFiles(repoRoot);
      const rels = files.map((f) => f.relPath);
      expect(rels).toContain("SKILL.md");
      expect(rels.some((r) => r.endsWith("references/hub-protocol.md"))).toBe(true);
      expect(rels.some((r) => r.endsWith("references/agent-surfaces.md"))).toBe(true);
      const skill = files.find((f) => f.relPath === "SKILL.md");
      expect(skill?.content).toMatch(/name: serai-agent-bootstrap/);
    });

    it("throws with a clear message when the repo root has no skill source", () => {
      const empty = mkdtempSync(join(tmpdir(), "serai-empty-"));
      try {
        expect(() => loadSkillFiles(empty)).toThrowError(/Skill source not found/);
      } finally {
        rmSync(empty, { recursive: true, force: true });
      }
    });
  });

  describe("planOnboard — claude-code", () => {
    it("plans writes under ~/.claude/skills/serai-agent-bootstrap on a fresh home", () => {
      const plan = planOnboard({ surface: "claude-code", homeDir, repoRoot });
      expect(plan.steps.length).toBeGreaterThan(0);
      const skillParent = join(homeDir, ".claude", "skills");
      for (const step of plan.steps) {
        expect(step.action).toBe("write");
        expect(step.path.startsWith(skillParent)).toBe(true);
      }
      expect(plan.steps.some((step) => step.path === join(skillParent, "serai-agent-bootstrap", "SKILL.md"))).toBe(true);
      for (const subskill of EXPECTED_INSTALLED_SKILLS) {
        expect(plan.steps.some((step) => step.path === join(skillParent, subskill, "SKILL.md"))).toBe(true);
      }
      expect(plan.snippets.some((s) => s.label.includes("~/.claude/settings.json"))).toBe(true);
      const nextSteps = plan.nextSteps.join("\n");
      expect(nextSteps).toContain("hub connect --surfaces claude-code");
      expect(nextSteps).toContain("SERAI_MCP_SURFACE=claude-code");
      expect(nextSteps).not.toContain("claude mcp add serai hub mcp serve");
    });

    it("emits a command-hook snippet whose SessionStart derives enrolled scope (R2/B2)", () => {
      const plan = planOnboard({ surface: "claude-code", homeDir, repoRoot });
      const snippet = plan.snippets.find((s) => s.language === "json");
      expect(snippet).toBeDefined();
      // R2/B2: SessionStart is a binding command hook now, not an mcp_tool with input:{} that
      // wrote receipts under ws_demo. It reads the enrolled scope from config at fire time.
      expect(snippet?.content).toContain("hub session-start --surface claude-code --harness");
      expect(snippet?.content).not.toContain('"type": "mcp_tool"');
      expect(snippet?.content).not.toContain("hub_get_agent_first_contract");
    });

    it("plans the full seven-event hook set (P0.R3 dogfood anti-drift)", () => {
      // The connect plan is the single source of truth for what hooks a repo
      // (and the Serai repo itself) should run. Pin every lifecycle command so a
      // committed/installed hook set that drops one turns this red.
      const plan = planOnboard({ surface: "claude-code", homeDir, repoRoot });
      const snippet = plan.snippets.find((s) => s.language === "json");
      expect(snippet).toBeDefined();
      for (const command of [
        "hub session-start --surface claude-code --harness",
        "hub hook-prompt --surface claude-code --harness",
        "hub hook-pretool --surface claude-code --harness",
        "hub hook-posttool --surface claude-code --harness",
        "hub hook-stop --surface claude-code --harness",
        "hub hook-precompact --surface claude-code --harness",
        "hub hook-postcompact --surface claude-code --harness"
      ]) {
        expect(snippet?.content).toContain(command);
      }
      // The four doctor-checked lifecycle hooks (inspectSurfaceWiring needles)
      // are all present, so a wired repo satisfies every gate.
      for (const needle of ["session-start", "hook-pretool", "hook-stop", "hook-precompact", "hook-postcompact"]) {
        expect(snippet?.content).toContain(`${needle} --surface claude-code`);
      }
      for (const governedNativeTool of ["Bash", "WebFetch", "WebSearch"]) {
        expect(snippet?.content).toContain(governedNativeTool);
      }
      expect(snippet?.content).toContain("Skill");
      expect(snippet?.content).toContain("Read");
    });
  });

  describe("planOnboard — codex", () => {
    it("installs under ~/.agents/skills and emits no skills.config snippet (R13)", () => {
      const plan = planOnboard({ surface: "codex", homeDir, repoRoot });
      const skillParent = join(homeDir, ".agents", "skills");
      expect(plan.steps.length).toBeGreaterThan(0);
      for (const step of plan.steps) {
        expect(step.path.startsWith(skillParent)).toBe(true);
      }
      expect(plan.steps.some((step) => step.path === join(skillParent, "serai-agent-bootstrap", "SKILL.md"))).toBe(true);
      for (const subskill of EXPECTED_INSTALLED_SKILLS) {
        expect(plan.steps.some((step) => step.path === join(skillParent, subskill, "SKILL.md"))).toBe(true);
      }
      // R13: no [[skills.config]] TOML snippet — Codex auto-discovers under ~/.agents/skills.
      expect(plan.snippets.find((s) => s.language === "toml")).toBeUndefined();
      const nextSteps = plan.nextSteps.join("\n");
      expect(nextSteps).toMatch(/auto-discover|\.agents\/skills/);
      expect(nextSteps).not.toMatch(/\[\[skills\.config\]\]/);
    });

    it("stamps the manual Codex MCP registration", () => {
      const plan = planOnboard({ surface: "codex", homeDir, repoRoot });
      const snippet = plan.snippets.find((item) => item.label.includes("config.toml"));

      expect(snippet?.content).toContain("[mcp_servers.serai.env]");
      expect(snippet?.content).toContain('SERAI_MCP_SURFACE = "codex"');
    });

    it("includes a known Codex hook-bug watch list", () => {
      const plan = planOnboard({ surface: "codex", homeDir, repoRoot });
      expect(plan.bugWatch.length).toBeGreaterThan(0);
      expect(plan.bugWatch.join("\n")).toMatch(/openai\/codex#\d+/);
    });
  });

  describe("planOnboard — flowly", () => {
    it("keeps connect detection, skill plans and memory sources on the selected host root", () => {
      const selectedHome = makeTempHome();
      try {
        vi.stubEnv("FLOWLY_HOME", selectedHome);
        mkdirSync(join(selectedHome, "workspace", "memory"), { recursive: true });
        const plan = planConnect({ homeDir, repoRoot, ...hostFlowlyPathOptions() });
        expect(plan.detectedSurfaces).toEqual(["flowly"]);
        expect(plan.surfaces).toEqual(["flowly"]);
        expect(plan.surfacePlans[0]?.files.every((file) => file.path.startsWith(join(selectedHome, "skills") + "/"))).toBe(true);
        expect(plan.contextSources.some((source) => source.path === join(selectedHome, "workspace", "memory") && source.status === "detected")).toBe(true);
        expect(planConnect({ homeDir, repoRoot }).detectedSurfaces).toEqual([]);
      } finally {
        rmSync(selectedHome, { recursive: true, force: true });
      }
    });

    it.each([false, true])("honors the host-selected Flowly root for onboarding (apply=%s)", (apply) => {
      const selectedHome = makeTempHome();
      try {
        vi.stubEnv("HOME", homeDir);
        vi.stubEnv("FLOWLY_HOME", selectedHome);
        const result = handleOnboardCommand({ flags: { surface: "flowly", repoRoot, apply } }) as {
          files: Array<{ path: string }>;
        };
        expect(result.files.length).toBeGreaterThan(0);
        expect(result.files.every((step) => step.path.startsWith(join(selectedHome, "skills") + "/"))).toBe(true);
        expect(existsSync(join(homeDir, ".flowly"))).toBe(false);
        expect(existsSync(join(selectedHome, "skills", "serai-agent-bootstrap", "SKILL.md"))).toBe(apply);
      } finally {
        rmSync(selectedHome, { recursive: true, force: true });
      }
    });

    it("keeps an explicit command home isolated from the host-selected Flowly root", () => {
      const selectedHome = makeTempHome();
      try {
        vi.stubEnv("HOME", selectedHome);
        vi.stubEnv("FLOWLY_HOME", selectedHome);
        const result = handleOnboardCommand({ flags: { surface: "flowly", homeDir, repoRoot, apply: true } }) as {
          files: Array<{ path: string }>;
        };
        expect(result.files.length).toBeGreaterThan(0);
        expect(result.files.every((step) => step.path.startsWith(join(homeDir, ".flowly", "skills") + "/"))).toBe(true);
        expect(readdirSync(selectedHome)).toEqual([]);
      } finally {
        rmSync(selectedHome, { recursive: true, force: true });
      }
    });

    it("installs managed skills and emits a surface-stamped MCP registration", () => {
      const plan = planOnboard({ surface: "flowly", homeDir, repoRoot });
      const skillParent = join(homeDir, ".flowly", "skills");
      expect(plan.steps.length).toBeGreaterThan(0);
      expect(plan.steps.every((step) => step.path.startsWith(skillParent))).toBe(true);
      expect(plan.steps.some((step) => step.path === join(skillParent, "serai-agent-bootstrap", "SKILL.md"))).toBe(true);
      for (const subskill of EXPECTED_INSTALLED_SKILLS) {
        expect(plan.steps.some((step) => step.path === join(skillParent, subskill, "SKILL.md"))).toBe(true);
      }
      const snippet = plan.snippets.find((item) => item.label.includes("Flowly MCP"));
      expect(snippet?.content).toContain('"SERAI_MCP_SURFACE": "flowly"');
      expect(snippet?.content).toContain('"mcpServers"');
      expect(plan.nextSteps.join("\n")).toContain("hub doctor --surface flowly");
    });

    it("targets Flowly's sticky active profile", () => {
      const profileHome = join(homeDir, ".flowly", "profiles", "coder");
      mkdirSync(profileHome, { recursive: true });
      writeFileSync(join(homeDir, ".flowly", "active_profile"), "coder\n", "utf8");

      expect(flowlyHomeDir(homeDir)).toBe(profileHome);
      const plan = planOnboard({ surface: "flowly", homeDir, repoRoot });
      expect(plan.steps.every((step) => step.path.startsWith(join(profileHome, "skills")))).toBe(true);
      expect(plan.snippets[0]?.label).toContain(join(profileHome, "config.json"));
    });

    it("honors an explicit FLOWLY_HOME", () => {
      const explicitHome = join(homeDir, "custom-flowly-home");
      expect(flowlyHomeDir(homeDir, { FLOWLY_HOME: explicitHome })).toBe(explicitHome);
    });

    it("refuses an invalid sticky profile instead of writing the default profile", () => {
      mkdirSync(join(homeDir, ".flowly"), { recursive: true });
      writeFileSync(join(homeDir, ".flowly", "active_profile"), "../escape\n", "utf8");
      expect(() => flowlyHomeDir(homeDir, {})).toThrowError(/Invalid Flowly active profile/);
    });

    it("contains parameterized installs and scans within homeDir despite ambient FLOWLY_HOME", () => {
      const ambientHome = makeTempHome();
      const previous = process.env.FLOWLY_HOME;
      try {
        process.env.FLOWLY_HOME = ambientHome;
        const fixtureSkill = join(homeDir, ".flowly", "skills", "fixture-skill");
        const ambientSkill = join(ambientHome, "skills", "ambient-skill");
        mkdirSync(fixtureSkill, { recursive: true });
        mkdirSync(ambientSkill, { recursive: true });
        writeFileSync(join(fixtureSkill, "SKILL.md"), "# fixture\n", "utf8");
        writeFileSync(join(ambientSkill, "SKILL.md"), "# ambient\n", "utf8");

        expect(flowlyHomeDir(homeDir)).toBe(join(homeDir, ".flowly"));
        expect(planOnboard({ surface: "flowly", homeDir, repoRoot }).steps.every(
          (step) => step.path.startsWith(join(homeDir, ".flowly", "skills"))
        )).toBe(true);
        expect(scanImportableSkills(homeDir, "flowly").map((skill) => skill.dirName)).toEqual(["fixture-skill"]);
      } finally {
        if (previous === undefined) delete process.env.FLOWLY_HOME;
        else process.env.FLOWLY_HOME = previous;
        rmSync(ambientHome, { recursive: true, force: true });
      }
    });
  });

  describe("detectOnboardSurfaces — codex (R13)", () => {
    it("detects codex from ~/.agents/skills and from legacy ~/.serai/skills, but not from an unrelated ~/.agents skill", () => {
      const newPath = makeTempHome();
      const legacy = makeTempHome();
      const unrelated = makeTempHome();
      try {
        // New install location (no ~/.codex dir) -> detected.
        mkdirSync(join(newPath, ".agents", "skills", "serai-agent-bootstrap"), { recursive: true });
        expect(detectOnboardSurfaces(newPath)).toContain("codex");
        // Legacy pre-R13 location -> still detected (no regression for un-migrated users).
        mkdirSync(join(legacy, ".serai", "skills", "serai-agent-bootstrap"), { recursive: true });
        expect(detectOnboardSurfaces(legacy)).toContain("codex");
        // Over-fire boundary: an unrelated skill under ~/.agents/skills (no serai skill, no
        // ~/.codex) must NOT spuriously detect codex.
        mkdirSync(join(unrelated, ".agents", "skills", "some-unrelated-skill"), { recursive: true });
        expect(detectOnboardSurfaces(unrelated)).not.toContain("codex");
      } finally {
        rmSync(newPath, { recursive: true, force: true });
        rmSync(legacy, { recursive: true, force: true });
        rmSync(unrelated, { recursive: true, force: true });
      }
    });
  });

  describe("planOnboard — mcp", () => {
    it("requires a trusted surface stamp in manual stdio guidance", () => {
      const plan = planOnboard({ surface: "mcp", homeDir, repoRoot });
      const guidance = plan.snippets.map((snippet) => snippet.content).join("\n");

      expect(plan.steps).toEqual([]);
      expect(plan.nextSteps.length).toBeGreaterThan(0);
      expect(guidance).toContain("SERAI_MCP_SURFACE=<intended-client-surface>");
      expect(guidance).not.toContain("stdio: `hub mcp serve`");
    });
  });

  describe("skillsRootForSurface (P1.R1)", () => {
    it.each([
      ["codex", () => join(homeDir, ".agents", "skills")],
      ["claude-code", () => join(homeDir, ".claude", "skills")],
      ["hermes", () => join(homeDir, ".hermes", "skills")],
      ["flowly", () => join(homeDir, ".flowly", "skills")]
    ] as const)("returns the parent of skillInstallDir for %s", (surface, expected) => {
      const root = skillsRootForSurface(homeDir, surface);
      expect(root).toBe(expected());
      // Single source of truth: the install root is exactly dirname(skillInstallDir).
      expect(root).toBe(dirname(skillInstallDir(homeDir, surface)!));
    });

    it("returns undefined for the mcp surface (no on-disk install)", () => {
      expect(skillsRootForSurface(homeDir, "mcp")).toBeUndefined();
    });

    it("a new skill slug installs under join(skillsRootForSurface, slug) where the doctor scans", () => {
      const root = skillsRootForSurface(homeDir, "codex")!;
      const steps = planSkillCopy(join(root, "my-skill"), [{ relPath: "SKILL.md", content: "# My Skill" }], false);
      expect(steps[0]?.action).toBe("write");
      expect(steps[0]?.path).toBe(join(homeDir, ".agents", "skills", "my-skill", "SKILL.md"));
      applyOnboardPlan({ surface: "codex", homeDir, steps, snippets: [], nextSteps: [], bugWatch: [] });
      expect(existsSync(join(homeDir, ".agents", "skills", "my-skill", "SKILL.md"))).toBe(true);
    });
  });

  describe("planOnboard — hermes", () => {
    it("plans writes under ~/.hermes/skills and emits the hybrid runtime contract", () => {
      const plan = planOnboard({ surface: "hermes", homeDir, repoRoot });
      expect(plan.steps.length).toBeGreaterThan(0);
      const skillParent = join(homeDir, ".hermes", "skills");
      expect(plan.steps.every((step) => step.path.startsWith(skillParent))).toBe(true);
      expect(plan.steps.some((step) => step.path === join(skillParent, "serai-agent-bootstrap", "SKILL.md"))).toBe(true);
      for (const subskill of EXPECTED_INSTALLED_SKILLS) {
        expect(plan.steps.some((step) => step.path === join(skillParent, subskill, "SKILL.md"))).toBe(true);
      }
      // Hermes no longer asks the operator to hand-wire hook commands: connect owns
      // the native plugin, runtime contract, and surface-stamped MCP registration.
      const snippetText = plan.snippets.map((s) => s.content).join("\n");
      expect(snippetText).toContain("native serai-hermes plugin");
      expect(snippetText).toContain("surface-stamped serai MCP server");
      expect(snippetText).not.toContain("Wire these calls into Hermes middleware");
      expect(plan.nextSteps.join("\n")).toContain("managed serai-hermes plugin");
      expect(plan.nextSteps.join("\n")).toContain("heartbeat/webhook");
    });
  });

  describe("connect planning", () => {
    // This repo no longer tracks CLAUDE.md/AGENTS.md (local-only, gitignored), so scanning the
    // real repo root for project agent docs would fail on a fresh clone. Use a self-contained
    // fixture project: the tracked skill tree copied in, plus stand-in agent docs.
    let projectRoot: string;
    beforeEach(() => {
      projectRoot = mkdtempSync(join(tmpdir(), "serai-onboard-project-"));
      cpSync(join(repoRoot, ".agents"), join(projectRoot, ".agents"), { recursive: true });
      writeFileSync(join(projectRoot, "AGENTS.md"), "# Project AGENTS\n", "utf8");
      writeFileSync(join(projectRoot, "CLAUDE.md"), "# Project CLAUDE\n", "utf8");
    });
    afterEach(() => {
      rmSync(projectRoot, { recursive: true, force: true });
    });

    it("auto-detects local Codex, Claude Code, Hermes, and Flowly surfaces from the home directory", () => {
      mkdirSync(join(homeDir, ".codex"), { recursive: true });
      mkdirSync(join(homeDir, ".claude"), { recursive: true });
      mkdirSync(join(homeDir, ".hermes"), { recursive: true });
      mkdirSync(join(homeDir, ".flowly"), { recursive: true });
      expect(detectOnboardSurfaces(homeDir)).toEqual(["codex", "claude-code", "hermes", "flowly"]);
      expect(parseConnectSurfaces(undefined, detectOnboardSurfaces(homeDir))).toEqual(["codex", "claude-code", "hermes", "flowly"]);
    });

    // Regression: detection resolved the Flowly profile eagerly, so a corrupt
    // `active_profile` threw out of detectOnboardSurfaces and took codex, claude-code,
    // and hermes detection down with it. Detection degrades; the write path still refuses.
    it("still detects every surface when the Flowly active profile is corrupt", () => {
      mkdirSync(join(homeDir, ".codex"), { recursive: true });
      mkdirSync(join(homeDir, ".claude"), { recursive: true });
      mkdirSync(join(homeDir, ".flowly"), { recursive: true });
      writeFileSync(join(homeDir, ".flowly", "active_profile"), "../escape\n", "utf8");

      expect(() => detectOnboardSurfaces(homeDir)).not.toThrow();
      expect(detectOnboardSurfaces(homeDir)).toEqual(["codex", "claude-code", "flowly"]);
      expect(() => flowlyHomeDir(homeDir, {})).toThrowError(/Invalid Flowly active profile/);
    });

    it("honors explicit comma-separated surfaces and all", () => {
      expect(parseConnectSurfaces("codex,claude-code,hermes,flowly", [])).toEqual(["codex", "claude-code", "hermes", "flowly"]);
      expect(parseConnectSurfaces("all", [])).toEqual(["codex", "claude-code", "hermes", "flowly", "mcp"]);
    });

    it("discovers project agent docs plus managed memory folders for selected surfaces", () => {
      mkdirSync(join(homeDir, ".codex", "memories"), { recursive: true });
      mkdirSync(join(homeDir, ".claude", "memories"), { recursive: true });
      mkdirSync(join(homeDir, ".hermes", "memories"), { recursive: true });
      const sources = discoverConnectContextSources(homeDir, projectRoot, ["codex", "claude-code", "hermes"]);
      expect(sources.find((source) => source.alias === "project-agents")?.status).toBe("detected");
      expect(sources.find((source) => source.alias === "project-claude")?.status).toBe("detected");
      expect(sources.find((source) => source.alias === "codex-memories")?.status).toBe("detected");
      expect(sources.find((source) => source.alias === "claude-memories")?.status).toBe("detected");
      expect(sources.find((source) => source.alias === "hermes-memories")?.status).toBe("detected");
    });

    it("builds a one-command plan spanning all detected surfaces", () => {
      mkdirSync(join(homeDir, ".codex"), { recursive: true });
      mkdirSync(join(homeDir, ".claude"), { recursive: true });
      mkdirSync(join(homeDir, ".hermes"), { recursive: true });
      const plan = planConnect({ homeDir, repoRoot: projectRoot });
      expect(plan.surfaces).toEqual(["codex", "claude-code", "hermes"]);
      expect(plan.surfacePlans.map((surfacePlan) => surfacePlan.surface)).toEqual(["codex", "claude-code", "hermes"]);
      expect(plan.verificationCommands.join("\n")).toContain("hub context --surface hermes");
      expect(plan.contextSources.some((source) => source.alias === "project-agents")).toBe(true);
    });

    it("uses projectRoot, not repoRoot, for project-local context sources", () => {
      mkdirSync(join(homeDir, ".codex"), { recursive: true });
      const plan = planConnect({ homeDir, repoRoot, projectRoot, surfaces: "codex" });
      const projectAgents = plan.contextSources.find((source) => source.alias === "project-agents");
      expect(projectAgents?.status).toBe("detected");
      expect(projectAgents?.rootUri).toBe(pathToFileURL(projectRoot).toString());
      expect(projectAgents?.rootUri).not.toBe(pathToFileURL(repoRoot).toString());
    });
  });

  describe("applyOnboardPlan", () => {
    it("writes all planned files for claude-code and creates parent dirs", () => {
      const plan = planOnboard({ surface: "claude-code", homeDir, repoRoot });
      const result = applyOnboardPlan(plan);
      expect(result.errors).toEqual([]);
      expect(result.written.length).toBe(plan.steps.length);
      for (const path of result.written) {
        expect(existsSync(path)).toBe(true);
        expect(statSync(path).isFile()).toBe(true);
      }
      const skillPath = join(homeDir, ".claude", "skills", "serai-agent-bootstrap", "SKILL.md");
      expect(readFileSync(skillPath, "utf8")).toMatch(/name: serai-agent-bootstrap/);
    });

    it("is idempotent — a second plan against an applied home produces zero writes", () => {
      const first = planOnboard({ surface: "claude-code", homeDir, repoRoot });
      applyOnboardPlan(first);
      const second = planOnboard({ surface: "claude-code", homeDir, repoRoot });
      const summary = summarizeOnboardPlan(second);
      expect(summary.willWrite).toBe(0);
      expect(summary.conflicts).toBe(0);
      expect(summary.willSkip).toBeGreaterThan(0);
    });

    it("flags conflicts when a target file differs and force is false", () => {
      const plan = planOnboard({ surface: "claude-code", homeDir, repoRoot });
      applyOnboardPlan(plan);
      const skillPath = join(homeDir, ".claude", "skills", "serai-agent-bootstrap", "SKILL.md");
      writeFileSync(skillPath, "user-edited content", "utf8");
      const next = planOnboard({ surface: "claude-code", homeDir, repoRoot });
      const summary = summarizeOnboardPlan(next);
      expect(summary.conflicts).toBeGreaterThan(0);
      const conflictStep = next.steps.find((step) => step.path === skillPath);
      expect(conflictStep?.action).toBe("skip-exists");
      expect(readFileSync(skillPath, "utf8")).toBe("user-edited content");
    });

    it("overwrites conflicting files only when force is true", () => {
      const plan = planOnboard({ surface: "claude-code", homeDir, repoRoot });
      applyOnboardPlan(plan);
      const skillPath = join(homeDir, ".claude", "skills", "serai-agent-bootstrap", "SKILL.md");
      writeFileSync(skillPath, "user-edited content", "utf8");
      const forced = planOnboard({ surface: "claude-code", homeDir, repoRoot, force: true });
      const forceStep = forced.steps.find((step) => step.path === skillPath);
      expect(forceStep?.action).toBe("write");
      const result = applyOnboardPlan(forced);
      expect(result.errors).toEqual([]);
      expect(readFileSync(skillPath, "utf8")).toMatch(/name: serai-agent-bootstrap/);
    });

    it("preserves unrelated user files in the same skill directory", () => {
      const userFile = join(homeDir, ".claude", "skills", "serai-agent-bootstrap", "user-notes.md");
      mkdirSync(dirname(userFile), { recursive: true });
      writeFileSync(userFile, "personal notes — keep me", "utf8");
      const plan = planOnboard({ surface: "claude-code", homeDir, repoRoot });
      applyOnboardPlan(plan);
      expect(existsSync(userFile)).toBe(true);
      expect(readFileSync(userFile, "utf8")).toBe("personal notes — keep me");
    });

    it("writes zero files for the mcp surface", () => {
      const plan = planOnboard({ surface: "mcp", homeDir, repoRoot });
      const result = applyOnboardPlan(plan);
      expect(result.written).toEqual([]);
      expect(result.errors).toEqual([]);
    });
  });

  describe("summarizeOnboardPlan", () => {
    it("counts write/skip/conflict actions distinctly", () => {
      const plan = planOnboard({ surface: "codex", homeDir, repoRoot });
      const initialCounts = summarizeOnboardPlan(plan);
      expect(initialCounts.willWrite).toBe(plan.steps.length);
      expect(initialCounts.willSkip).toBe(0);
      expect(initialCounts.conflicts).toBe(0);

      applyOnboardPlan(plan);
      const replayed = planOnboard({ surface: "codex", homeDir, repoRoot });
      const replaySummary = summarizeOnboardPlan(replayed);
      expect(replaySummary.willWrite).toBe(0);
      expect(replaySummary.willSkip).toBeGreaterThan(0);

      const oneFile = readdirSync(join(homeDir, ".agents", "skills", "serai-agent-bootstrap"));
      expect(oneFile.length).toBeGreaterThan(0);
    });
  });
});
