import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterAll, describe, expect, it } from "vitest";
import { createDemoDataset, evaluateSkillHintExecutionContextFit, extractSkillHintExecutionRequirements, JsonlHubStore, type SkillCandidate } from "@serai/core";

import { nodeServerStdioAllowlistEnv, runHub, parseJson } from "./cli-subprocess-helpers.js";

describe("hub import command", () => {
  // agent_codex is the demo owner (admin + write), so it can land both skills and
  // MCP connections. --homeDir points the scanner at a temp fixture so it never
  // touches the operator's real ~/.claude or ~/.codex.
  const scope = ["--workspace", "ws_demo", "--project", "proj_serai", "--actor", "agent_codex", "--surface", "claude-code"];
  const importHomes: string[] = [];

  function makeImportHome(): string {
    const home = mkdtempSync(join(tmpdir(), "serai-import-e2e-"));
    importHomes.push(home);
    const skillDir = join(home, ".claude", "skills", "imported-fixture-skill");
    mkdirSync(skillDir, { recursive: true });
    writeFileSync(
      join(skillDir, "SKILL.md"),
      "---\nname: imported-fixture-skill\ndescription: an imported fixture\n---\n# Imported Fixture Skill\n\nBody.\n"
    );
    writeFileSync(
      join(home, ".claude.json"),
      JSON.stringify({
        mcpServers: {
          fixturemcp: { command: "node", args: ["server.js"], env: { OPENAI_API_KEY: "sk-FAKE_TEST_TOKEN_xxxxxxxxxxxxxxxxxxxxx" } }
        }
      })
    );
    return home;
  }

  afterAll(() => {
    for (const home of importHomes) {
      try {
        rmSync(home, { recursive: true, force: true });
      } catch {
        // best-effort cleanup
      }
    }
  });

  it("dry-runs by default: plans skills + MCP, surfaces the to-vault list, leaks no secret", async () => {
    const home = makeImportHome();
    const result = await runHub(["import", "--skills", "--mcp", "--json", "--homeDir", home, ...scope]);
    expect(result.code).toBe(0);
    const parsed = parseJson(result.stdout) as {
      mode: string;
      skills?: { toImport: Array<{ slug: string }> };
      toVault: Array<{ key: string; vaultRef: string }>;
    };
    expect(parsed.mode).toBe("plan");
    expect(parsed.skills?.toImport.some((skill) => skill.slug === "imported-fixture-skill")).toBe(true);
    expect(parsed.toVault.some((todo) => todo.key === "OPENAI_API_KEY" && todo.vaultRef.startsWith("vault://pending/mcp/"))).toBe(true);
    expect(result.stdout).not.toContain("sk-FAKE");
  });

  it("--apply imports skills as staged imported skills and MCP with a pending vault ref, via governed receipts", async () => {
    const home = makeImportHome();
    const result = await runHub(
      ["import", "--skills", "--mcp", "--apply", "--json", "--homeDir", home, ...scope],
      nodeServerStdioAllowlistEnv
    );
    expect(result.code).toBe(0);
    const parsed = parseJson(result.stdout) as {
      mode: string;
      applied: {
        skills: Array<{ decision: string; candidate?: { slug: string; origin: string; status: string }; receipt?: { toolName: string } }>;
        mcpServers: Array<{ decision: string; connection?: { credentialRef: string }; receipt?: { toolName: string } }>;
      };
    };
    expect(parsed.mode).toBe("apply");

    const skill = parsed.applied.skills.find((entry) => entry.candidate?.slug === "imported-fixture-skill");
    expect(skill?.decision).toBe("allow");
    expect(skill?.candidate?.origin).toBe("imported");
    expect(skill?.candidate?.status).toBe("candidate");
    expect(skill?.receipt?.toolName).toBe("hub_add_skill");

    const mcp = parsed.applied.mcpServers[0];
    expect(mcp?.decision).toBe("allow");
    expect(mcp?.connection?.credentialRef).toMatch(/^vault:\/\/pending\/mcp\//);
    expect(mcp?.receipt?.toolName).toBe("hub_register_mcp_connection");
    expect(result.stdout).not.toContain("sk-FAKE");
  });

  it("--apply round-trips normalized origin metadata and execution requirements", async () => {
    const home = makeImportHome();
    const skillPath = join(home, ".claude", "skills", "imported-fixture-skill", "SKILL.md");
    writeFileSync(skillPath, [
      "---",
      "name: imported-requirements-roundtrip",
      "description: browser queue retry compatibility fixture",
      "providers:",
      "  - claude",
      "surfaces:",
      "  - chatgpt-desktop",
      "taskKinds:",
      "  - reviewer",
      "requiredTools:",
      "  - mcp__browser__open",
      "---",
      "# Imported Requirements Round Trip",
      "",
      "Inspect browser queue retries."
    ].join("\n"), "utf8");
    const storePath = join(home, "requirements-store.jsonl");

    const result = await runHub(
      ["import", "--skills", "--apply", "--json", "--homeDir", home, ...scope],
      { SERAI_STORE_PATH: storePath }
    );
    expect(result.code).toBe(0);

    const persisted = new JsonlHubStore(createDemoDataset(), storePath).snapshot().skills.find(
      (skill) => skill.name === "imported-requirements-roundtrip"
    ) as SkillCandidate | undefined;
    expect(persisted?.evidence?.origin).toMatchObject({
      surface: "claude-code",
      raw: {
        providers: ["claude"],
        surfaces: ["chatgpt-desktop"],
        taskKinds: ["reviewer"],
        requiredTools: ["mcp__browser__open"]
      }
    });
    expect(extractSkillHintExecutionRequirements(persisted!)).toEqual({
      providers: ["claude"],
      surfaces: ["chatgpt-desktop"],
      taskKinds: ["reviewer"],
      mcpRequired: true
    });
    expect(evaluateSkillHintExecutionContextFit(persisted!, {
      provider: "codex/gpt-5.6-sol/high",
      surface: "codex",
      taskKind: "executor",
      mcpAvailable: false
    })).toMatchObject({
      fit: "mismatch",
      mismatchDimensions: ["provider", "surface", "task-kind", "mcp-availability"]
    });
  });

  it("rejects an unsupported --surface", async () => {
    const home = makeImportHome();
    const result = await runHub([
      "import", "--surface", "hermes", "--json", "--homeDir", home,
      "--workspace", "ws_demo", "--project", "proj_serai", "--actor", "agent_codex"
    ]);
    const parsed = parseJson(result.stdout) as { error?: { message?: string } };
    expect(parsed.error?.message).toMatch(/supports --surface claude-code or codex/);
  });

  it("reports blocked entries (never crashes) under a non-admin actor", async () => {
    const home = makeImportHome();
    const result = await runHub([
      "import", "--skills", "--mcp", "--apply", "--json", "--homeDir", home,
      "--workspace", "ws_demo", "--project", "proj_serai", "--actor", "agent_readonly", "--surface", "claude-code"
    ]);
    expect(result.code).toBe(0);
    const parsed = parseJson(result.stdout) as {
      applied: { skills: Array<{ decision: string; reason: string }>; mcpServers: Array<{ decision: string; reason: string }> };
    };
    expect(parsed.applied.mcpServers[0]?.decision).toBe("block");
    expect(parsed.applied.mcpServers[0]?.reason).toMatch(/admin-capable/i);
    expect(parsed.applied.skills[0]?.decision).toBe("block");
    expect(parsed.applied.skills[0]?.reason).toMatch(/editor-capable/i);
    expect(result.stdout).not.toContain("sk-FAKE");
  });

  it("is idempotent across separate --apply invocations against a shared JSONL store", async () => {
    const home = makeImportHome();
    const env = { SERAI_STORE_PATH: join(home, "import-store.jsonl") };
    const first = await runHub(["import", "--skills", "--apply", "--json", "--homeDir", home, ...scope], env);
    expect(first.code).toBe(0);
    const firstParsed = parseJson(first.stdout) as { applied: { skills: Array<{ candidate?: { slug: string } }> } };
    expect(firstParsed.applied.skills.some((entry) => entry.candidate?.slug === "imported-fixture-skill")).toBe(true);

    const second = await runHub(["import", "--skills", "--apply", "--json", "--homeDir", home, ...scope], env);
    expect(second.code).toBe(0);
    const secondParsed = parseJson(second.stdout) as {
      applied: { skills: unknown[] };
      skills?: { alreadyImported: Array<{ slug: string }> };
    };
    expect(secondParsed.applied.skills).toHaveLength(0);
    expect(secondParsed.skills?.alreadyImported.some((entry) => entry.slug === "imported-fixture-skill")).toBe(true);
  });
});
