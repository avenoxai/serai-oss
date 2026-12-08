import { afterEach, describe, expect, it, vi } from "vitest";
import { mkdirSync, mkdtempSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createDemoDataset, planMcpImport } from "@serai/core";
import { scanImportableMcpServers, scanImportableSkills } from "../src/import-scan.js";
import { hostFlowlyPathOptions } from "../src/skill-roots.js";
import { listInstalledSkillPathsForSurface } from "../src/installed-skill-paths.js";

const tempHomes: string[] = [];

function makeHome(): string {
  const home = mkdtempSync(join(tmpdir(), "serai-import-scan-"));
  tempHomes.push(home);
  return home;
}

function writeSkill(home: string, relRoot: string[], name: string, body: string): string {
  const dir = join(home, ...relRoot, name);
  mkdirSync(dir, { recursive: true });
  writeFileSync(join(dir, "SKILL.md"), body);
  return dir;
}

function skillBody(name: string): string {
  return `---\nname: ${name}\ndescription: fixture skill ${name}\n---\n# ${name}\n\nBody.\n`;
}

afterEach(() => {
  vi.unstubAllEnvs();
  while (tempHomes.length > 0) {
    const home = tempHomes.pop();
    if (home) {
      try {
        rmSync(home, { recursive: true, force: true });
      } catch {
        // best-effort cleanup
      }
    }
  }
});

describe("scanImportableSkills", () => {
  it("scans the selected host root only when the caller explicitly forwards it", () => {
    const home = makeHome();
    const selected = makeHome();
    vi.stubEnv("FLOWLY_HOME", selected);
    writeSkill(home, [".flowly", "skills"], "boundary-skill", skillBody("boundary-skill"));
    const selectedDir = writeSkill(selected, ["skills"], "selected-skill", skillBody("selected-skill"));
    const paths = hostFlowlyPathOptions();
    expect(scanImportableSkills(home, "flowly", paths).map((skill) => skill.dirName)).toEqual(["selected-skill"]);
    expect(scanImportableSkills(home, "flowly").map((skill) => skill.dirName)).toEqual(["boundary-skill"]);
    expect(scanImportableSkills(home, "flowly", hostFlowlyPathOptions(home)).map((skill) => skill.dirName)).toEqual(["boundary-skill"]);
    expect(listInstalledSkillPathsForSurface(home, "flowly", paths).get("selected-skill")).toBe(join(selectedDir, "SKILL.md"));
  });

  it("dedupes a symlinked skill by realpath (walk() is symlink-blind)", () => {
    const home = makeHome();
    const realDir = writeSkill(home, [".agents", "skills"], "foo", skillBody("foo"));
    mkdirSync(join(home, ".claude", "skills"), { recursive: true });
    symlinkSync(realDir, join(home, ".claude", "skills", "foo"), "dir");
    const scanned = scanImportableSkills(home);
    expect(scanned).toHaveLength(1);
    expect(scanned[0]?.dirName).toBe("foo");
  });

  it("imports only the enabled Codex [[skills.config]] entries", () => {
    const home = makeHome();
    const alpha = writeSkill(home, [".codex", "skills"], "alpha", skillBody("alpha"));
    const beta = writeSkill(home, [".codex", "skills"], "beta", skillBody("beta"));
    writeFileSync(
      join(home, ".codex", "config.toml"),
      [
        "[[skills.config]]",
        `path = "${join(alpha, "SKILL.md")}"`,
        "enabled = true",
        "[[skills.config]]",
        `path = "${join(beta, "SKILL.md")}"`,
        "enabled = false"
      ].join("\n")
    );
    const names = scanImportableSkills(home, "codex").map((skill) => skill.dirName);
    expect(names).toContain("alpha");
    expect(names).not.toContain("beta");
  });

  it("tags both surfaces from their respective roots", () => {
    const home = makeHome();
    writeSkill(home, [".claude", "skills"], "claude-one", skillBody("claude-one"));
    writeSkill(home, [".agents", "skills"], "codex-one", skillBody("codex-one"));
    const bySurface = Object.fromEntries(scanImportableSkills(home).map((skill) => [skill.dirName, skill.surface]));
    expect(bySurface["claude-one"]).toBe("claude-code");
    expect(bySurface["codex-one"]).toBe("codex");
  });

  it("is DI-safe: an empty injected home yields nothing (never reads the real HOME)", () => {
    expect(scanImportableSkills(makeHome())).toEqual([]);
  });

  it("re-scans deterministically (stable order, identical results)", () => {
    const home = makeHome();
    writeSkill(home, [".claude", "skills"], "stable", skillBody("stable"));
    expect(scanImportableSkills(home)).toEqual(scanImportableSkills(home));
  });

  // `hub connect --surfaces flowly` installs managed skills under the active Flowly
  // profile, but flowly was not an ImportSurface, so nothing scanned that root and the
  // skills it installs could drift unseen.
  it("scans the flowly skills root and tags the surface", () => {
    const home = makeHome();
    writeSkill(home, [".flowly", "skills"], "flowly-one", skillBody("flowly-one"));
    const scanned = scanImportableSkills(home, "flowly");
    expect(scanned.map((skill) => skill.dirName)).toEqual(["flowly-one"]);
    expect(scanned[0]?.surface).toBe("flowly");
    expect(scanImportableSkills(home).some((skill) => skill.dirName === "flowly-one")).toBe(true);
  });

  it("scans the active flowly profile rather than the default root", () => {
    const home = makeHome();
    writeSkill(home, [".flowly", "profiles", "coder", "skills"], "profile-one", skillBody("profile-one"));
    writeSkill(home, [".flowly", "skills"], "default-one", skillBody("default-one"));
    mkdirSync(join(home, ".flowly"), { recursive: true });
    writeFileSync(join(home, ".flowly", "active_profile"), "coder\n");
    const names = scanImportableSkills(home, "flowly").map((skill) => skill.dirName);
    expect(names).toEqual(["profile-one"]);
    expect(names).not.toContain("default-one");
  });
});

describe("scanImportableMcpServers", () => {
  it("reads ~/.claude.json mcpServers and never leaks the raw secret after normalization", () => {
    const home = makeHome();
    writeFileSync(
      join(home, ".claude.json"),
      JSON.stringify({
        mcpServers: {
          fixturemcp: { command: "node", args: ["server.js"], env: { OPENAI_API_KEY: "sk-FAKE_TEST_TOKEN_xxxxxxxxxxxxxxxxxxxxx" } }
        }
      })
    );
    const scan = scanImportableMcpServers(home, "claude-code");
    expect(scan.map((server) => server.name)).toContain("fixturemcp");

    const plan = planMcpImport({ dataset: createDemoDataset(), workspaceId: "ws_demo", scanned: scan });
    expect(plan.todos.some((todo) => todo.key === "OPENAI_API_KEY" && todo.vaultRef.startsWith("vault://pending/mcp/"))).toBe(true);
    expect(JSON.stringify(plan)).not.toContain("sk-FAKE");
  });

  it("scans an http MCP server, preserves the URL, strips header values to keys", () => {
    const home = makeHome();
    writeFileSync(
      join(home, ".claude.json"),
      JSON.stringify({
        mcpServers: {
          examplemcp: { type: "http", url: "https://mcp.example.com", headers: { Authorization: "bearer FAKE_TEST_TOKEN_xxxxxxxxxxxxxxxxxxxxx" } }
        }
      })
    );
    const scan = scanImportableMcpServers(home, "claude-code");
    const plan = planMcpImport({ dataset: createDemoDataset(), workspaceId: "ws_demo", scanned: scan });
    expect(plan.toImport[0]?.transport).toBe("http");
    expect(plan.toImport[0]?.endpoint).toBe("https://mcp.example.com");
    expect(plan.todos.some((todo) => todo.kind === "header" && todo.key === "Authorization")).toBe(true);
    expect(JSON.stringify(plan)).not.toContain("bearer FAKE");
  });

  it("degrades a corrupt ~/.claude.json to nothing, never throws", () => {
    const home = makeHome();
    writeFileSync(join(home, ".claude.json"), "{ not json");
    expect(() => scanImportableMcpServers(home, "claude-code")).not.toThrow();
    expect(scanImportableMcpServers(home, "claude-code")).toEqual([]);
  });

  it("coerces a non-object mcpServers to nothing", () => {
    const home = makeHome();
    writeFileSync(join(home, ".claude.json"), JSON.stringify({ mcpServers: 42 }));
    expect(scanImportableMcpServers(home, "claude-code")).toEqual([]);
  });

  it("degrades a broken ~/.codex/config.toml to nothing", () => {
    const home = makeHome();
    mkdirSync(join(home, ".codex"), { recursive: true });
    writeFileSync(join(home, ".codex", "config.toml"), "[mcp_servers.broken\ncommand = ");
    expect(() => scanImportableMcpServers(home, "codex")).not.toThrow();
    expect(scanImportableMcpServers(home, "codex")).toEqual([]);
  });

  it("never re-imports Serai's own MCP server entry", () => {
    const home = makeHome();
    writeFileSync(
      join(home, ".claude.json"),
      JSON.stringify({ mcpServers: { serai: { command: "pnpm", args: ["x"] }, other: { command: "node" } } })
    );
    expect(scanImportableMcpServers(home, "claude-code").map((server) => server.name)).toEqual(["other"]);
  });

  it("is DI-safe: an empty injected home yields nothing", () => {
    expect(scanImportableMcpServers(makeHome())).toEqual([]);
  });
});
