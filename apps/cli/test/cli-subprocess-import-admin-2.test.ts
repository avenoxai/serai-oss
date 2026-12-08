import { spawnSync } from "node:child_process";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterAll, describe, expect, it } from "vitest";

import { assertArchivePlanSafe } from "../src/vault-sync.js";
import { installVaultHooks } from "../src/vault-hooks.js";

import { runHub, parseJson, approveGeneratedApproval } from "./cli-subprocess-helpers.js";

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
describe("mode commands", () => {
    it("lists the five prebuilt modes with no mode active on a fresh scope", async () => {
      const result = await runHub(["mode", "list", "--json"]);
      expect(result.code).toBe(0);
      const parsed = parseJson(result.stdout) as { modes: Array<{ name: string }>; active: { mode?: string } };
      expect(parsed.modes.map((mode) => mode.name).sort()).toEqual(["dogfood", "read-only", "safe", "standard", "yolo"]);
      expect(parsed.active.mode ?? null).toBeNull();
    });

    it("sets, shows, and clears a mode against a persistent JSONL store", async () => {
      const storeDir = mkdtempSync(join(tmpdir(), "serai-cli-mode-"));
      const env = { SERAI_STORE_PATH: join(storeDir, "store.jsonl") };
      // mode set/clear are governed since 64d0b7ca (hub.set_mode / hub.clear_mode are
      // write-risk gated tools), so each mutation is a needs_approval → approve →
      // re-invoke round-trip, and the demo-store scope must be explicit — the
      // repo-binding workspace does not exist in the seeded demo store.
      const scope = ["--workspace", "ws_demo", "--project", "proj_serai", "--actor", "agent_codex", "--surface", "codex"];
      const runGovernedMode = async (args: string[]) => {
        const gate = await runHub([...args, ...scope], env);
        const gateParsed = parseJson(gate.stdout) as { decision: string; approval?: { id: string } };
        // Exit 0 only when the mode write actually ran; a pending approval exits 1.
        expect(gate.code).toBe(gateParsed.decision === "executed" ? 0 : 1);
        // Under an active auto-allow mode (yolo) the write executes on the first
        // call — that IS the modes contract, not a gate bypass.
        if (gateParsed.decision === "executed") return gate;
        expect(gateParsed.decision).toBe("needs_approval");
        const approvalId = gateParsed.approval?.id;
        expect(approvalId).toBeTruthy();
        await approveGeneratedApproval(approvalId as string, env);
        return await runHub([...args, "--approvalId", approvalId as string, ...scope], env);
      };
      try {
        const set = await runGovernedMode(["mode", "set", "--name", "safe", "--json"]);
        expect(set.code).toBe(0);
        const setParsed = parseJson(set.stdout) as { decision: string; mode: { name: string }; presets: unknown[] };
        expect(setParsed.decision).toBe("executed");
        expect(setParsed.mode.name).toBe("safe");
        expect(setParsed.presets).toHaveLength(4);

        const show = await runHub(["mode", "show", "--json", ...scope], env);
        expect(show.code).toBe(0);
        expect((parseJson(show.stdout) as { active: { mode?: string } }).active.mode).toBe("safe");

        const yolo = await runGovernedMode(["mode", "set", "--name", "yolo", "--ttlHours", "1", "--json"]);
        expect(yolo.code).toBe(0);
        const yoloParsed = parseJson(yolo.stdout) as {
          mode: { name: string };
          expiresAt?: string;
          presets: Array<{ preset: { decision: string; expiresAt?: string } }>;
        };
        expect(yoloParsed.mode.name).toBe("yolo");
        expect(yoloParsed.expiresAt).toBeTruthy();
        expect(yoloParsed.presets).toHaveLength(4);
        expect(yoloParsed.presets.every((plan) => plan.preset.decision === "always_allow")).toBe(true);

        const clear = await runGovernedMode(["mode", "clear", "--json"]);
        expect(clear.code).toBe(0);

        const after = await runHub(["mode", "show", "--json", ...scope], env);
        expect((parseJson(after.stdout) as { active: { mode?: string } }).active.mode ?? null).toBeNull();
      } finally {
        rmSync(storeDir, { recursive: true, force: true });
      }
    });

    it("rejects an unknown mode name", async () => {
      const result = await runHub(["mode", "set", "--name", "ludicrous", "--json"]);
      expect(result.code).not.toBe(0);
      expect(`${result.stdout}${result.stderr}`).toMatch(/Unknown mode/);
    });
  });
});
describe("hub CLI --json error envelope (finding #15)", () => {
  it("exits non-zero when help targets an unknown command", async () => {
    const result = await runHub(["attend", "--help"]);
    expect(result.code).toBe(1);
    expect(`${result.stdout}${result.stderr}`).toContain('Unknown command "attend".');
    expect(`${result.stdout}${result.stderr}`).toContain("fleet:attend");
  });

  it("keeps unknown-command JSON help bounded and omits the global flag catalog", async () => {
    const result = await runHub(["attend", "--help", "--json"]);
    expect(result.code).toBe(1);
    expect(result.stderr).toBe("");
    expect(result.stdout.length).toBeLessThan(2_000);
    const payload = parseJson(result.stdout) as {
      command?: string;
      known?: boolean;
      commands?: string[];
      flags?: unknown[];
    };
    expect(payload).toMatchObject({ command: "attend", known: false, flags: [] });
    expect(payload.commands).toContain("fleet:attend");
  });

  it("surfaces unknown flags without command-not-found help noise", async () => {
    const result = await runHub(["task-complete", "--definitelyUnknownFlag", "{}"]);
    expect(result.code).not.toBe(0);
    const combined = `${result.stdout}${result.stderr}`;
    expect(combined).toContain("Nonexistent flag: --definitelyUnknownFlag");
    expect(combined).not.toContain("Command task-complete not found");
  });

  it("emits a machine-readable error and exits non-zero when a command throws under --json", async () => {
    // bind-agent requires --resourceId; omitting it makes dispatch throw. Under
    // --json the failure must be a parseable {error:{...}} on stdout with a non-zero
    // exit, not oclif's human stack trace on stderr.
    const result = await runHub([
      "bind-agent",
      "--workspace", "ws_demo",
      "--project", "proj_serai",
      "--actor", "agent_codex",
      "--json"
    ]);
    expect(result.code).not.toBe(0);
    const parsed = JSON.parse(result.stdout) as { error?: { code?: string; message?: string } };
    expect(parsed.error).toBeDefined();
    expect(typeof parsed.error?.code).toBe("string");
    expect((parsed.error?.message ?? "").length).toBeGreaterThan(0);
  });

  it("exits non-zero when dispatch RETURNS an {error} envelope, not only when it throws", async () => {
    // `list-tools` is not a verb; the dispatch default RETURNS {error:"Unknown command"}
    // rather than throwing. Before the fix that printed at exit 0, so a script keying on the
    // exit code read a failure as success. (The real verb is `tools`.)
    const result = await runHub([
      "list-tools",
      "--workspace", "ws_demo",
      "--project", "proj_serai",
      "--surface", "codex",
      "--json"
    ]);
    expect(result.code).toBe(1);
    const parsed = JSON.parse(result.stdout) as { error?: { code?: string; message?: string } };
    expect(parsed.error).toBeDefined();
    expect(parsed.error?.code).toBe("unknown_command");
    expect(parsed.error?.message).toMatch(/Unknown command/i);
  });

  it("keeps a successful verb at exit 0 with no error field", async () => {
    const result = await runHub([
      "tools",
      "--workspace", "ws_demo",
      "--project", "proj_serai",
      "--surface", "codex",
      "--json"
    ]);
    expect(result.code).toBe(0);
    const parsed = JSON.parse(result.stdout) as { tools?: unknown; error?: unknown };
    expect(parsed.error).toBeUndefined();
    expect(Array.isArray(parsed.tools)).toBe(true);
  });
});
describe("vault hook installation is injection-safe", () => {
  it("shell-quotes contextSourceId and vaultRoot written into the executable git hook", () => {
    const repoRoot = mkdtempSync(join(tmpdir(), "serai-vault-hook-"));
    try {
      spawnSync("git", ["init"], { cwd: repoRoot });
      const evilId = "ctx; touch /tmp/serai_pwned #";
      const evilRoot = "/tmp/$(touch /tmp/serai_pwned2)";
      installVaultHooks({ repoRoot, contextSourceId: evilId, vaultRoot: evilRoot });
      const hook = readFileSync(join(repoRoot, ".git", "hooks", "post-commit"), "utf8");
      // Metacharacters must be neutralized inside single quotes — not left as live shell.
      expect(hook).toContain("'ctx; touch /tmp/serai_pwned #'");
      expect(hook).toContain("'/tmp/$(touch /tmp/serai_pwned2)'");
      // The ONLY command substitution may be the intentional, hard-coded git rev-parse.
      expect(hook).toContain('--head "$(git rev-parse HEAD)"');
    } finally {
      rmSync(repoRoot, { recursive: true, force: true });
    }
  });
});
describe("assertArchivePlanSafe (mass-archive guard)", () => {
  const planWith = (archives: number) =>
    ({ archives: Array.from({ length: archives }, () => ({})) }) as unknown as Parameters<typeof assertArchivePlanSafe>[0];

  it("allows a small, low-ratio archive set", () => {
    expect(() => assertArchivePlanSafe(planWith(4), 10)).not.toThrow();
  });

  it("refuses archiving exactly half the vault (the >= 50% boundary)", () => {
    expect(() => assertArchivePlanSafe(planWith(5), 10)).toThrow(/refusing mass archive/);
  });

  it("refuses an absolute blast of 20+ archives even on a large vault", () => {
    expect(() => assertArchivePlanSafe(planWith(20), 1000)).toThrow(/refusing mass archive/);
  });

  it("permits any archive count under --full", () => {
    expect(() => assertArchivePlanSafe(planWith(50), 60, true)).not.toThrow();
  });
});
