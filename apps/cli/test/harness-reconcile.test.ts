import { createHash } from "node:crypto";
import { chmodSync, cpSync, existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, unlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { skillCanonicalBody } from "@serai/core";
import { applyConnectConfigs } from "../src/connect-config.js";
import { writeAgentConfig } from "../src/agent-config.js";
import { applyConnectMemoryBlocks, SERAI_BLOCK_START, SERAI_BLOCK_END } from "../src/memory-blocks.js";
import { applyOnboardPlan, planOnboard, skillsRootForSurface } from "../src/onboard.js";
import { deriveReconcileOutcome, REPO_DOC_WRITE_SUPPRESSED_REASON, reconcileHarness, shouldSuppressRepoDocWrites, stampBaseline } from "../src/harness-reconcile.js";
import { harnessSessionStartNudge } from "../src/harness-session-start.js";
import { backupRunId, loadInstalled, writeInstalled } from "../src/harness-state.js";
import { seraiMcpServerEntry } from "../src/wire.js";

const here = dirname(fileURLToPath(import.meta.url));
const repoRoot = resolve(here, "..", "..", "..");
const NOW = Date.parse("2026-06-05T12:00:00.000Z");

function sha256(content: string): string {
  return createHash("sha256").update(content).digest("hex");
}
const ROUTER_SKILL_FILE = join("serai-agent-bootstrap", "SKILL.md");
const ROUTER_ID = "claude-code:skill:serai-agent-bootstrap/SKILL.md";

function connectClaude(homeDir: string, projectRoot: string): void {
  applyOnboardPlan(planOnboard({ surface: "claude-code", homeDir, repoRoot, force: true }));
  applyConnectConfigs(homeDir, ["claude-code"]);
  applyConnectMemoryBlocks(homeDir, projectRoot, ["claude-code"], repoRoot);
  stampBaseline({ homeDir, repoRoot, projectRoot, surfaces: ["claude-code"], nowMs: NOW });
}

function connectClaudeAndCodex(homeDir: string, projectRoot: string): void {
  connectClaude(homeDir, projectRoot);
  applyOnboardPlan(planOnboard({ surface: "codex", homeDir, repoRoot, force: true }));
  applyConnectConfigs(homeDir, ["codex"]);
  applyConnectMemoryBlocks(homeDir, projectRoot, ["codex"], repoRoot);
  stampBaseline({ homeDir, repoRoot, projectRoot, surfaces: ["claude-code", "codex"], nowMs: NOW });
}

interface HermesRuntimeFixture extends Record<string, unknown> {
  authoritativeBoundary: string;
  identityHint?: { actorId?: string };
  enforcement: string;
  hooks: Record<string, string>;
}

function routerSkillPath(homeDir: string): string {
  return join(skillsRootForSurface(homeDir, "claude-code")!, ROUTER_SKILL_FILE);
}

describe("reconcileHarness", () => {
  let homeDir: string;
  let projectRoot: string;
  const prior = process.env.SERAI_HUB_INVOCATION;

  beforeEach(() => {
    vi.useFakeTimers({ toFake: ["Date"] });
    vi.setSystemTime(NOW);
    process.env.SERAI_HUB_INVOCATION = "hub";
    homeDir = mkdtempSync(join(tmpdir(), "serai-reconcile-home-"));
    projectRoot = mkdtempSync(join(tmpdir(), "serai-reconcile-proj-"));
    connectClaude(homeDir, projectRoot);
  });
  afterEach(() => {
    vi.useRealTimers();
    rmSync(homeDir, { recursive: true, force: true });
    rmSync(projectRoot, { recursive: true, force: true });
    if (prior === undefined) delete process.env.SERAI_HUB_INVOCATION;
    else process.env.SERAI_HUB_INVOCATION = prior;
  });

  function opts(extra: Partial<Parameters<typeof reconcileHarness>[0]> = {}) {
    return { homeDir, repoRoot, projectRoot, surfaces: ["claude-code" as const], auto: false, nowMs: NOW, rand: "test", ...extra };
  }

  it("is a no-op right after connect", () => {
    const result = reconcileHarness(opts());
    expect(result.changed).toBe(false);
    expect(result.noop).toBe(true);
    expect(result.outcome).toBe("noop");
    expect(result.healed).toEqual([]);
  });

  it.each([
    ["applied", [{ surface: "codex", status: "applied", steps: ["hooks"] }], true],
    ["noop", [{ surface: "codex", status: "noop", steps: [] }], false],
    ["partial", [
      { surface: "codex", status: "applied", steps: ["hooks"] },
      { surface: "hermes", status: "failed", steps: [], error: { surface: "hermes", step: "runtime", message: "safe" } }
    ], true],
    ["failed", [
      { surface: "hermes", status: "failed", steps: [], error: { surface: "hermes", step: "runtime", message: "safe" } }
    ], false]
  ] as const)("derives the %s reconcile outcome from per-surface results", (expected, surfaceResults, changed) => {
    expect(deriveReconcileOutcome([...surfaceResults], changed)).toBe(expected);
  });

  it("isolates a Hermes runtime failure, continues later surfaces, and returns a safe partial summary", () => {
    const hostRoot = join(homeDir, ".hermes", "hermes-agent");
    mkdirSync(hostRoot, { recursive: true });
    writeFileSync(join(hostRoot, "README.md"), "fixture host with unknown reviewed pin\n", "utf8");
    const claudeSkill = routerSkillPath(homeDir);
    const canonicalClaudeSkill = readFileSync(claudeSkill, "utf8");
    const staleClaudeSkill = "# stale claude router\n";
    writeFileSync(claudeSkill, staleClaudeSkill, "utf8");
    const installed = loadInstalled(homeDir)!;
    installed.perSurface["claude-code"]![ROUTER_ID]!.installedHash = sha256(staleClaudeSkill);
    writeInstalled(homeDir, installed);
    const fakeSecret = "FAKE_SECRET_VALUE_MUST_NOT_LEAK";
    const previous = process.env.SERAI_FAKE_SECRET;
    process.env.SERAI_FAKE_SECRET = fakeSecret;
    try {
      const result = reconcileHarness(opts({
        surfaces: ["hermes", "claude-code"],
        includeLocalModified: true,
        rand: "surface-isolation"
      }));

      expect(result).toMatchObject({
        changed: true,
        outcome: "partial",
        noop: false,
        restartRequired: true,
        surfaceResults: [
          {
            surface: "hermes",
            status: "failed",
            steps: ["skills"],
            error: { surface: "hermes", step: "runtime" }
          },
          { surface: "claude-code", status: "applied" }
        ]
      });
      expect(readFileSync(claudeSkill, "utf8")).toBe(canonicalClaudeSkill);
      expect(JSON.stringify(result)).not.toContain(fakeSecret);
    } finally {
      if (previous === undefined) delete process.env.SERAI_FAKE_SECRET;
      else process.env.SERAI_FAKE_SECRET = previous;
    }
  });

  it("restamps an old installed bundle when disk already matches canonical", () => {
    const installed = loadInstalled(homeDir);
    expect(installed).toBeDefined();
    writeInstalled(homeDir, { ...installed!, bundleVersion: "legacy-bundle" });

    const result = reconcileHarness(opts());

    expect(result.changed).toBe(true);
    expect(result.noop).toBe(false);
    expect(result.restartRequired).toBe(false);
    expect(result.installedBundleVersion).toBe("legacy-bundle");
    expect(loadInstalled(homeDir)?.bundleVersion).toBe(result.bundleVersion);

    const second = reconcileHarness(opts());
    expect(second.changed).toBe(false);
    expect(second.noop).toBe(true);
  });

  it("restamps an already-current MCP entry whose provenance record was lost", () => {
    const installed = loadInstalled(homeDir)!;
    delete installed.perSurface["claude-code"]!["claude-code:mcp"];
    writeInstalled(homeDir, installed);

    const result = reconcileHarness(opts());

    expect(result).toMatchObject({
      changed: true,
      outcome: "applied",
      noop: false,
      restartRequired: false,
      skipped: [],
      surfaceResults: [{ surface: "claude-code", status: "applied", steps: ["manifest"] }]
    });
    expect(loadInstalled(homeDir)?.perSurface["claude-code"]?.["claude-code:mcp"]).toMatchObject({
      class: "mcp",
      ownership: "hub"
    });
    expect(harnessSessionStartNudge(homeDir, projectRoot, "claude-code", "startup")).toBeUndefined();

    const second = reconcileHarness(opts());
    expect(second).toMatchObject({ changed: false, outcome: "noop", noop: true });
  });

  it("preserves an unselected surface while restamping current MCP provenance", () => {
    connectClaudeAndCodex(homeDir, projectRoot);
    const installed = loadInstalled(homeDir)!;
    const codexRecords = structuredClone(installed.perSurface.codex);
    delete installed.perSurface["claude-code"]!["claude-code:mcp"];
    writeInstalled(homeDir, installed);

    const result = reconcileHarness(opts({ surfaces: ["claude-code"] }));

    expect(result.surfaceResults).toEqual([
      { surface: "claude-code", status: "applied", steps: ["manifest"] }
    ]);
    expect(loadInstalled(homeDir)?.perSurface.codex).toEqual(codexRecords);
  });

  it("reports a cross-surface fork without blocking either copy, and adoption clears it", () => {
    connectClaudeAndCodex(homeDir, projectRoot);
    const claudePath = join(skillsRootForSurface(homeDir, "claude-code")!, ROUTER_SKILL_FILE);
    const codexPath = join(skillsRootForSurface(homeDir, "codex")!, ROUTER_SKILL_FILE);
    const codexBody = readFileSync(codexPath, "utf8");
    writeFileSync(claudePath, `${codexBody}\n<!-- surface fork -->\n`, "utf8");

    const plain = reconcileHarness(opts({ surfaces: ["claude-code", "codex"] }));

    // The edited claude copy keeps its own status (and the command that resolves it); the
    // untouched codex copy is NOT dragged into a protected state by its neighbour.
    expect(plain.skipped).toEqual([
      expect.objectContaining({ id: ROUTER_ID, status: "locally-modified", reason: expect.stringContaining("--include-local-modified") })
    ]);
    expect(plain.skipped.some((item) => item.status === "diverged")).toBe(false);
    const fork = plain.crossSurfaceForks.find((entry) => entry.label === "serai-agent-bootstrap/SKILL.md")!;
    expect(fork.copies.map((copy) => copy.surface).sort()).toEqual(["claude-code", "codex"]);
    expect(fork.copies.find((copy) => copy.surface === "claude-code")!.remedy)
      .toBe("hub update --surface claude-code --surfaces claude-code --include-local-modified");
    expect(fork.copies.find((copy) => copy.surface === "codex")!.remedy).toBeUndefined();
    expect(readFileSync(claudePath, "utf8")).toContain("surface fork");

    const adopted = reconcileHarness(opts({ surfaces: ["claude-code", "codex"], includeLocalModified: true }));

    expect(adopted.crossSurfaceForks).toEqual([]);
    expect(readFileSync(claudePath, "utf8")).not.toContain("surface fork");
    expect(readFileSync(codexPath, "utf8")).toBe(codexBody);
    // A backup of the replaced body exists (today's behaviour, preserved).
    expect(adopted.backupDir).toBeDefined();
    expect(existsSync(adopted.backupDir!)).toBe(true);
  });

  it("reports mixed provenance refresh and protected MCP drift as partial without labeling the skipped surface applied", () => {
    connectClaudeAndCodex(homeDir, projectRoot);
    const codexConfigPath = join(homeDir, ".codex", "config.toml");
    const codexConfig = readFileSync(codexConfigPath, "utf8");
    const customConfig = codexConfig.replace(/(\[mcp_servers\.serai\][\s\S]*?\n)command\s*=\s*[^\n]+/, "$1command = \"custom-serai\"");
    expect(customConfig).not.toBe(codexConfig);
    writeFileSync(codexConfigPath, customConfig, "utf8");
    const installed = loadInstalled(homeDir)!;
    delete installed.perSurface["claude-code"]!["claude-code:mcp"];
    delete installed.perSurface.codex!["codex:mcp"];
    writeInstalled(homeDir, installed);

    const result = reconcileHarness(opts({ surfaces: ["claude-code", "codex"] }));

    expect(result).toMatchObject({ changed: true, outcome: "partial", noop: false, restartRequired: false });
    expect(result.surfaceResults).toEqual([
      { surface: "claude-code", status: "applied", steps: ["manifest"] },
      { surface: "codex", status: "noop", steps: [] }
    ]);
    expect(result.skipped).toEqual(expect.arrayContaining([
      expect.objectContaining({ id: "codex:mcp", status: "unmanaged" })
    ]));

    const nextSession = harnessSessionStartNudge(homeDir, projectRoot, "codex", "clear");
    expect(nextSession).toContain("Needs decision: codex:mcp");
    expect(nextSession).toContain("hub update --surface codex --surfaces codex --include-local-modified");
    expect(nextSession).not.toContain("auto-updated");
    expect(readFileSync(codexConfigPath, "utf8")).toContain('command = "custom-serai"');
  });

  it("heals a stale skill: backs up the old bytes, writes canonical, stamps the record, requests restart", () => {
    const path = routerSkillPath(homeDir);
    const canonicalBytes = readFileSync(path, "utf8"); // currently canonical
    const OLD = "# stale old router skill\n";
    writeFileSync(path, OLD, "utf8");
    const installed = loadInstalled(homeDir)!;
    installed.perSurface["claude-code"]![ROUTER_ID]!.installedHash = sha256(OLD); // disk == record -> stale
    writeInstalled(homeDir, installed);

    const result = reconcileHarness(opts());
    expect(result.changed).toBe(true);
    expect(result.restartRequired).toBe(true);
    expect(result.healed.map((h) => h.id)).toContain(ROUTER_ID);
    // Canonical content restored.
    expect(readFileSync(path, "utf8")).toBe(canonicalBytes);
    // Old bytes backed up.
    const backup = join(result.backupDir!, "claude-code", "serai-agent-bootstrap_SKILL.md");
    expect(readFileSync(backup, "utf8")).toBe(OLD);
    // Record re-stamped to canonical.
    expect(loadInstalled(homeDir)?.perSurface["claude-code"]?.[ROUTER_ID]?.installedHash).toBe(sha256(skillCanonicalBody(canonicalBytes)));
    expect(loadInstalled(homeDir)?.pendingRestart).toBe(true);
  });

  it("heals a missing skill file (writes it, no backup needed)", () => {
    const path = routerSkillPath(homeDir);
    const canonicalBytes = readFileSync(path, "utf8");
    unlinkSync(path);
    const result = reconcileHarness(opts());
    expect(result.changed).toBe(true);
    expect(result.healed.find((h) => h.id === ROUTER_ID)?.status).toBe("missing");
    expect(readFileSync(path, "utf8")).toBe(canonicalBytes);
  });

  it("never reports noop while protected drift is skipped, whether or not anything was applied", () => {
    const path = routerSkillPath(homeDir);
    const canonicalBytes = readFileSync(path, "utf8");
    writeFileSync(path, `${canonicalBytes}\n<!-- my local edit -->\n`, "utf8"); // -> locally-modified

    // Nothing applied + protected drift skipped. This is the branch that used to report
    // {noop:true, outcome:"noop"} and exit 0 while leaving the harness out of sync.
    const nothingApplied = reconcileHarness(opts());
    expect(nothingApplied.changed).toBe(false);
    expect(nothingApplied.surfaceResults.every((result) => result.status !== "applied")).toBe(true);
    expect(nothingApplied.skipped.some((item) => item.status === "locally-modified")).toBe(true);
    expect(nothingApplied.noop, "protected drift outstanding is not a no-op").toBe(false);
    expect(nothingApplied.outcome, "must match the applied-something variant's exit shape").toBe("partial");

    // The same protected drift alongside an applied artifact already reported partial.
    // Both branches of the same state must agree.
    unlinkSync(join(homeDir, ".claude", "settings.json"));
    const somethingApplied = reconcileHarness(opts());
    expect(somethingApplied.changed).toBe(true);
    expect(somethingApplied.skipped.some((item) => item.status === "locally-modified")).toBe(true);
    expect(somethingApplied.noop).toBe(false);
    expect(somethingApplied.outcome).toBe("partial");
  });

  it("still reports a clean no-op when the only skips are benign deferrals, not protected drift", () => {
    // Guard the narrowing: the honesty fix keys on PROTECTED drift (unmanaged /
    // locally-modified), not on `skipped` being non-empty. A benign deferral — here a
    // repo-doc write suppressed by lane context — must still read as a truthful no-op.
    const projectMemory = join(projectRoot, "CLAUDE.md");
    unlinkSync(projectMemory);
    rmSync(`${projectMemory}.serai-created`, { force: true });

    const benign = reconcileHarness(opts({ suppressRepoDocWrites: true }));

    expect(benign.skipped.length, "the benign deferral must actually be recorded").toBeGreaterThan(0);
    expect(benign.skipped.every((item) => item.status !== "locally-modified" && item.status !== "unmanaged")).toBe(true);
    expect(benign.noop).toBe(true);
    expect(benign.outcome).toBe("noop");
  });

  it("heals a skill through a staging name no other reconcile can share, leaving none behind", () => {
    const path = routerSkillPath(homeDir);
    const canonicalBytes = readFileSync(path, "utf8");
    // The fixed name every skill write used to stage under.
    writeFileSync(`${path}.serai-tmp`, "another reconcile's staging bytes", "utf8");
    unlinkSync(path);

    const result = reconcileHarness(opts());

    expect(result.healed.find((h) => h.id === ROUTER_ID)?.status).toBe("missing");
    expect(readFileSync(path, "utf8")).toBe(canonicalBytes);
    expect(readFileSync(`${path}.serai-tmp`, "utf8")).toBe("another reconcile's staging bytes");
    expect(readdirSync(dirname(path)).filter((name) => name.includes("tmp"))).toEqual(["SKILL.md.serai-tmp"]);
  });

  it.each([
    ["emptied", () => ""],
    ["cut short", (canonical: string) => canonical.slice(0, Math.floor(canonical.length / 2))]
  ])("does not repair an installed skill that is %s on its own: it reads as a local edit", (_label, tear) => {
    // Why the skill write is flushed: this state is not healed by the next reconcile.
    const path = routerSkillPath(homeDir);
    const canonicalBytes = readFileSync(path, "utf8");
    const torn = tear(canonicalBytes);
    writeFileSync(path, torn, "utf8");

    const skipped = reconcileHarness(opts());
    expect(skipped.changed).toBe(false);
    expect(skipped.skipped.map((s) => s.id)).toContain(ROUTER_ID);
    expect(readFileSync(path, "utf8")).toBe(torn);

    const forced = reconcileHarness(opts({ includeLocalModified: true }));
    expect(forced.changed).toBe(true);
    expect(readFileSync(path, "utf8")).toBe(canonicalBytes);
  });

  it("skips a locally-modified hub file by default, overwrites it with --include-local-modified (backed up)", () => {
    const path = routerSkillPath(homeDir);
    const canonicalBytes = readFileSync(path, "utf8");
    const EDIT = `${canonicalBytes}\n<!-- my local edit -->\n`;
    writeFileSync(path, EDIT, "utf8"); // disk != record(canonical) and != canonical -> locally-modified

    const skipped = reconcileHarness(opts());
    expect(skipped.changed).toBe(false);
    expect(skipped.skipped.map((s) => s.id)).toContain(ROUTER_ID);
    expect(skipped.skipped.find((s) => s.id === ROUTER_ID)?.reason).toContain("--include-local-modified");
    expect(readFileSync(path, "utf8")).toBe(EDIT); // untouched

    const forced = reconcileHarness(opts({ includeLocalModified: true }));
    expect(forced.changed).toBe(true);
    expect(readFileSync(path, "utf8")).toBe(canonicalBytes);
    const backup = join(forced.backupDir!, "claude-code", "serai-agent-bootstrap_SKILL.md");
    expect(readFileSync(backup, "utf8")).toBe(EDIT);
  });

  it("--dry-run reports the plan but writes nothing", () => {
    const path = routerSkillPath(homeDir);
    unlinkSync(path);
    const result = reconcileHarness(opts({ dryRun: true }));
    expect(result.changed).toBe(false);
    expect(result.healed.find((h) => h.id === ROUTER_ID)?.status).toBe("missing");
    expect(existsSync(path)).toBe(false); // not written
  });

  it("auto path skips a stale claude-code MCP entry (no .claude.json rewrite)", () => {
    // Make the installed serai MCP entry stale by editing .claude.json + recording the edited hash.
    const claudeJsonPath = join(homeDir, ".claude.json");
    const json = JSON.parse(readFileSync(claudeJsonPath, "utf8")) as Record<string, unknown>;
    const servers = json.mcpServers as Record<string, unknown>;
    servers.serai = { command: "pnpm", args: ["--filter", "@serai/mcp-server", "OLD"] };
    writeFileSync(claudeJsonPath, JSON.stringify(json, null, 2), "utf8");
    const installed = loadInstalled(homeDir)!;
    installed.perSurface["claude-code"]!["claude-code:mcp"] = {
      class: "mcp",
      installedHash: sha256(JSON.stringify({ command: "pnpm", args: ["--filter", "@serai/mcp-server", "OLD"] })),
      ownership: "hub"
    };
    writeInstalled(homeDir, installed);

    const result = reconcileHarness(opts({ auto: true }));
    // The MCP heal is skipped in the auto path; .claude.json is left as-is.
    expect(result.skipped.map((s) => s.id)).toContain("claude-code:mcp");
    const after = JSON.parse(readFileSync(claudeJsonPath, "utf8")) as Record<string, unknown>;
    expect((after.mcpServers as Record<string, Record<string, unknown>>).serai?.args).toEqual(["--filter", "@serai/mcp-server", "OLD"]);
  });

  it("manual (auto:false) path repairs a stale claude-code MCP entry with a backup", () => {
    const claudeJsonPath = join(homeDir, ".claude.json");
    const json = JSON.parse(readFileSync(claudeJsonPath, "utf8")) as Record<string, unknown>;
    const servers = json.mcpServers as Record<string, unknown>;
    servers.serai = { command: "pnpm", args: ["--filter", "@serai/mcp-server", "OLD"] };
    writeFileSync(claudeJsonPath, JSON.stringify(json, null, 2), "utf8");
    const installed = loadInstalled(homeDir)!;
    installed.perSurface["claude-code"]!["claude-code:mcp"] = {
      class: "mcp",
      installedHash: sha256(JSON.stringify({ command: "pnpm", args: ["--filter", "@serai/mcp-server", "OLD"] })),
      ownership: "hub"
    };
    writeInstalled(homeDir, installed);

    const result = reconcileHarness(opts({ auto: false }));
    expect(result.skipped.map((s) => s.id)).not.toContain("claude-code:mcp");
    expect(result.healed.map((h) => h.id)).toContain("claude-code:mcp");
    const after = JSON.parse(readFileSync(claudeJsonPath, "utf8")) as Record<string, unknown>;
    expect((after.mcpServers as Record<string, Record<string, unknown>>).serai).toEqual(seraiMcpServerEntry(undefined, "claude-code"));
    const backup = join(result.backupDir!, "claude-code", "mcp_serai");
    expect(readFileSync(backup, "utf8")).toContain("\"OLD\"");
  });

  it("manual (auto:false) path skips a locally-modified claude-code MCP entry that lacks canonical args", () => {
    const claudeJsonPath = join(homeDir, ".claude.json");
    const json = JSON.parse(readFileSync(claudeJsonPath, "utf8")) as Record<string, unknown>;
    const servers = json.mcpServers as Record<string, unknown>;
    servers.serai = { command: "custom-serai" };
    writeFileSync(claudeJsonPath, JSON.stringify(json, null, 2), "utf8");

    const result = reconcileHarness(opts({ auto: false }));
    expect(result.changed).toBe(false);
    expect(result.skipped.map((s) => s.id)).toContain("claude-code:mcp");
    expect(result.healed.map((h) => h.id)).not.toContain("claude-code:mcp");
    const after = JSON.parse(readFileSync(claudeJsonPath, "utf8")) as Record<string, unknown>;
    expect((after.mcpServers as Record<string, Record<string, unknown>>).serai).toEqual({ command: "custom-serai" });
  });

  it("manual (auto:false) path skips a claude-code MCP entry with extra local fields", () => {
    const claudeJsonPath = join(homeDir, ".claude.json");
    const json = JSON.parse(readFileSync(claudeJsonPath, "utf8")) as Record<string, unknown>;
    const servers = json.mcpServers as Record<string, unknown>;
    servers.serai = { ...seraiMcpServerEntry(undefined, "claude-code"), env: { SERAI_MCP_SURFACE: "claude-code", SERAI_MODE: "local-test" } };
    writeFileSync(claudeJsonPath, JSON.stringify(json, null, 2), "utf8");

    const result = reconcileHarness(opts({ auto: false }));
    expect(result.changed).toBe(false);
    expect(result.skipped.map((s) => s.id)).toContain("claude-code:mcp");
    expect(result.healed.map((h) => h.id)).not.toContain("claude-code:mcp");
    const after = JSON.parse(readFileSync(claudeJsonPath, "utf8")) as Record<string, unknown>;
    expect((after.mcpServers as Record<string, Record<string, unknown>>).serai).toEqual({
      ...seraiMcpServerEntry(undefined, "claude-code"),
      env: { SERAI_MCP_SURFACE: "claude-code", SERAI_MODE: "local-test" }
    });
  });

  it("reports an unmanaged MCP no-op truthfully and the next SessionStart requests an explicit adoption decision", () => {
    const claudeJsonPath = join(homeDir, ".claude.json");
    const json = JSON.parse(readFileSync(claudeJsonPath, "utf8")) as Record<string, unknown>;
    const servers = json.mcpServers as Record<string, unknown>;
    servers.serai = { command: "custom-serai", args: ["serve-local"] };
    writeFileSync(claudeJsonPath, JSON.stringify(json, null, 2), "utf8");
    const installed = loadInstalled(homeDir)!;
    delete installed.perSurface["claude-code"]!["claude-code:mcp"];
    writeInstalled(homeDir, installed);

    const update = reconcileHarness(opts());
    // Nothing was applied AND protected drift is still on disk: that is NOT a no-op. The
    // applied-something variant of this same state reports partial/exit 1, so this one must
    // too — otherwise `hub update` exits 0 while leaving the harness out of sync.
    expect(update).toMatchObject({ changed: false, outcome: "partial", noop: false });
    expect(update.skipped.find((item) => item.id === "claude-code:mcp")).toMatchObject({ status: "unmanaged" });
    expect(update.skipped.find((item) => item.id === "claude-code:mcp")?.reason).toContain(
      "hub update --surface claude-code --surfaces claude-code --include-local-modified"
    );

    const nextSession = harnessSessionStartNudge(homeDir, projectRoot, "claude-code", "clear");
    expect(nextSession).toContain("Needs decision: claude-code:mcp");
    expect(nextSession).toContain("hub update --surface claude-code --surfaces claude-code --include-local-modified");
    expect(nextSession).not.toContain("— run `hub update`.");
    expect((JSON.parse(readFileSync(claudeJsonPath, "utf8")) as { mcpServers: Record<string, unknown> }).mcpServers.serai).toEqual({
      command: "custom-serai",
      args: ["serve-local"]
    });
  });

  it.each(["stale", "missing"] as const)("keeps the safe update action for genuine %s MCP drift", (drift) => {
    const claudeJsonPath = join(homeDir, ".claude.json");
    const json = JSON.parse(readFileSync(claudeJsonPath, "utf8")) as Record<string, unknown>;
    const servers = json.mcpServers as Record<string, unknown>;
    if (drift === "stale") {
      const staleEntry = { command: "hub", args: ["mcp", "OLD"] };
      servers.serai = staleEntry;
      const installed = loadInstalled(homeDir)!;
      installed.perSurface["claude-code"]!["claude-code:mcp"] = {
        class: "mcp",
        installedHash: sha256(JSON.stringify(staleEntry)),
        ownership: "hub"
      };
      writeInstalled(homeDir, installed);
    } else {
      delete servers.serai;
    }
    writeFileSync(claudeJsonPath, JSON.stringify(json, null, 2), "utf8");

    const nextSession = harnessSessionStartNudge(homeDir, projectRoot, "claude-code", "clear");
    expect(nextSession).toContain("Needs you: claude-code:mcp");
    expect(nextSession).toContain("hub update --surface claude-code --surfaces claude-code");
    expect(nextSession).not.toContain("--include-local-modified");
  });

  it("keeps lane drift inspection-only and explicitly safe to defer", () => {
    const claudeJsonPath = join(homeDir, ".claude.json");
    const json = JSON.parse(readFileSync(claudeJsonPath, "utf8")) as Record<string, unknown>;
    delete (json.mcpServers as Record<string, unknown>).serai;
    writeFileSync(claudeJsonPath, JSON.stringify(json, null, 2), "utf8");
    writeFileSync(join(projectRoot, ".git"), "gitdir: /tmp/serai-fixture/worktrees/lane-a\n", "utf8");

    const nextSession = harnessSessionStartNudge(homeDir, projectRoot, "claude-code", "clear");
    expect(nextSession).toContain("Needs you: claude-code:mcp");
    expect(nextSession).toContain("hub update --surface claude-code --surfaces claude-code --dryRun");
    expect(nextSession).toContain("safe to defer in a lane");
    expect(nextSession).not.toContain("— run `hub update");
  });

  it("keeps snoozed lane drift inspection-only and explicitly safe to defer", () => {
    const claudeJsonPath = join(homeDir, ".claude.json");
    const json = JSON.parse(readFileSync(claudeJsonPath, "utf8")) as Record<string, unknown>;
    delete (json.mcpServers as Record<string, unknown>).serai;
    writeFileSync(claudeJsonPath, JSON.stringify(json, null, 2), "utf8");
    writeFileSync(join(projectRoot, ".git"), "gitdir: /tmp/serai-fixture/worktrees/lane-snoozed\n", "utf8");
    writeInstalled(homeDir, {
      ...loadInstalled(homeDir)!,
      snoozedUntil: new Date(Date.now() + 60_000).toISOString()
    });

    const nextSession = harnessSessionStartNudge(homeDir, projectRoot, "claude-code", "clear");
    expect(nextSession).toContain("drift detected (snoozed)");
    expect(nextSession).toContain("hub update --surface claude-code --surfaces claude-code --dryRun");
    expect(nextSession).toContain("safe to defer in a lane");
    expect(nextSession).not.toContain("Run `hub update");
  });

  it("keeps auto-update opt-out lane drift inspection-only and explicitly safe to defer", () => {
    const claudeJsonPath = join(homeDir, ".claude.json");
    const json = JSON.parse(readFileSync(claudeJsonPath, "utf8")) as Record<string, unknown>;
    delete (json.mcpServers as Record<string, unknown>).serai;
    writeFileSync(claudeJsonPath, JSON.stringify(json, null, 2), "utf8");
    writeFileSync(join(projectRoot, ".git"), "gitdir: /tmp/serai-fixture/worktrees/lane-opt-out\n", "utf8");
    const previous = process.env.SERAI_HARNESS_AUTOUPDATE;
    process.env.SERAI_HARNESS_AUTOUPDATE = "0";
    try {
      const nextSession = harnessSessionStartNudge(homeDir, projectRoot, "claude-code", "clear");
      expect(nextSession).toContain("auto-update is off");
      expect(nextSession).toContain("hub update --surface claude-code --surfaces claude-code --dryRun");
      expect(nextSession).toContain("safe to defer in a lane");
      expect(nextSession).not.toContain("Run `hub update");
      expect(nextSession).not.toContain("then restart this client");
    } finally {
      if (previous === undefined) delete process.env.SERAI_HARNESS_AUTOUPDATE;
      else process.env.SERAI_HARNESS_AUTOUPDATE = previous;
    }
  });

  it("collapses a stale duplicate hook entry whose winning copy is canonical (and re-runs clean)", () => {
    // Inject a second, stale `--json` Stop entry beside the canonical `--harness` one.
    // The winning entry hashes up-to-date, so the dup is invisible to a status-only
    // check — yet `mergeHookCommand` must dedup it on the reconcile write.
    const settingsPath = join(homeDir, ".claude", "settings.json");
    const settings = JSON.parse(readFileSync(settingsPath, "utf8")) as { hooks: Record<string, unknown[]> };
    settings.hooks.Stop = [
      ...(settings.hooks.Stop ?? []),
      { hooks: [{ type: "command", command: "hub hook-stop --surface claude-code --json" }] }
    ];
    writeFileSync(settingsPath, `${JSON.stringify(settings, null, 2)}\n`, "utf8");

    const result = reconcileHarness(opts());
    expect(result.changed).toBe(true);
    expect(result.restartRequired).toBe(true);
    expect(result.healed.map((h) => h.id)).toContain("claude-code:hook:Stop");

    // Exactly one serai Stop entry remains, and it is the canonical `--harness` form.
    const after = JSON.parse(readFileSync(settingsPath, "utf8")) as { hooks: Record<string, unknown[]> };
    const seraiStop = (after.hooks.Stop ?? []).filter((e) => JSON.stringify(e).includes("hook-stop --surface claude-code"));
    expect(seraiStop).toHaveLength(1);
    expect(JSON.stringify(seraiStop[0])).toContain("--harness");
    expect(JSON.stringify(seraiStop[0])).not.toContain("--json");

    // The dup is truly gone — a second reconcile is a clean no-op, not a re-detection loop.
    const second = reconcileHarness(opts());
    expect(second.changed).toBe(false);
    expect(second.noop).toBe(true);
  });

  it("collapses a stale duplicate hook entry even when it appears before the canonical entry", () => {
    const settingsPath = join(homeDir, ".claude", "settings.json");
    const settings = JSON.parse(readFileSync(settingsPath, "utf8")) as { hooks: Record<string, unknown[]> };
    settings.hooks.Stop = [
      { hooks: [{ type: "command", command: "hub hook-stop --surface claude-code --json" }] },
      ...(settings.hooks.Stop ?? [])
    ];
    writeFileSync(settingsPath, `${JSON.stringify(settings, null, 2)}\n`, "utf8");

    const result = reconcileHarness(opts());
    expect(result.changed).toBe(true);
    expect(result.restartRequired).toBe(true);
    expect(result.skipped.map((s) => s.id)).not.toContain("claude-code:hook:Stop");
    expect(result.healed.map((h) => h.id)).toContain("claude-code:hook:Stop");

    const after = JSON.parse(readFileSync(settingsPath, "utf8")) as { hooks: Record<string, unknown[]> };
    const seraiStop = (after.hooks.Stop ?? []).filter((e) => JSON.stringify(e).includes("hook-stop --surface claude-code"));
    expect(seraiStop).toHaveLength(1);
    expect(JSON.stringify(seraiStop[0])).toContain("--harness");
    expect(JSON.stringify(seraiStop[0])).not.toContain("--json");
  });

  it("backs up BOTH drifted claude-code memory files to distinct paths (no colliding 'memory' label)", () => {
    // claude-code drifts two memory files when ~/.claude exists: the project CLAUDE.md and the
    // global ~/.claude/CLAUDE.md. A shared literal "memory" backup label made the second overwrite
    // the first, silently losing one file's replaced bytes. Each must land at its own backup path.
    const projectMemory = join(projectRoot, "CLAUDE.md");
    const globalMemory = join(homeDir, ".claude", "CLAUDE.md");
    const PROJECT_OLD = "stale PROJECT memory body — unique";
    const GLOBAL_OLD = "stale GLOBAL memory body — different";
    writeFileSync(projectMemory, `${SERAI_BLOCK_START}\n${PROJECT_OLD}\n${SERAI_BLOCK_END}\n`, "utf8");
    writeFileSync(globalMemory, `${SERAI_BLOCK_START}\n${GLOBAL_OLD}\n${SERAI_BLOCK_END}\n`, "utf8");

    const installed = loadInstalled(homeDir)!;
    // disk-body-hash === record-hash !== canonical => "stale" for both targets.
    installed.perSurface["claude-code"]!["claude-code:memory:claude-code:project"] = { class: "memory", installedHash: sha256(PROJECT_OLD), ownership: "hub" };
    installed.perSurface["claude-code"]!["claude-code:memory:claude-code:global"] = { class: "memory", installedHash: sha256(GLOBAL_OLD), ownership: "hub" };
    writeInstalled(homeDir, installed);

    const result = reconcileHarness(opts());
    expect(result.changed).toBe(true);
    const projectBackup = join(result.backupDir!, "claude-code", "memory_claude-code_project");
    const globalBackup = join(result.backupDir!, "claude-code", "memory_claude-code_global");
    // Both backups exist as separate files...
    expect(existsSync(projectBackup)).toBe(true);
    expect(existsSync(globalBackup)).toBe(true);
    // ...each holding its own pre-overwrite bytes (proving neither clobbered the other).
    expect(readFileSync(projectBackup, "utf8")).toContain(PROJECT_OLD);
    expect(readFileSync(globalBackup, "utf8")).toContain(GLOBAL_OLD);
  });

  it("repairs and backs up a legacy project-bearing Hermes runtime contract", () => {
    const actorId = "agent_HERMES_TEST";
    applyOnboardPlan(planOnboard({ surface: "hermes", homeDir, repoRoot, force: true }));
    writeAgentConfig(homeDir, {
      token: "sat_FAKE_TEST_TOKEN_xxxxxxxxxxxxxxxxxxxxx",
      agentId: actorId,
      enrollmentId: "enroll_HERMES_TEST",
      surface: "hermes",
      hubUrl: "https://app.serai.run",
      createdAt: "2026-06-05T11:00:00.000Z"
    }, "hermes");
    applyConnectConfigs(homeDir, ["hermes"], { actorId, enforcement: "advisory" });
    applyConnectMemoryBlocks(homeDir, projectRoot, ["hermes"], repoRoot);
    stampBaseline({ homeDir, repoRoot, projectRoot, surfaces: ["hermes"], nowMs: NOW });

    const runtimePath = join(homeDir, ".hermes", "serai.json");
    const current = JSON.parse(readFileSync(runtimePath, "utf8")) as HermesRuntimeFixture;
    const legacy: HermesRuntimeFixture = {
      ...current,
      authoritativeBoundary: "cli-or-mcp",
      binding: { workspaceId: "ws_WRONG", projectId: "proj_WRONG", actorId },
      hooks: {
        ...current.hooks,
        sessionStart: current.hooks.sessionStart!.replace("session-start", "hook-start")
      }
    };
    delete legacy.identityHint;
    writeFileSync(runtimePath, `${JSON.stringify(legacy, null, 2)}\n`, "utf8");

    const result = reconcileHarness({
      homeDir,
      repoRoot,
      projectRoot,
      surfaces: ["hermes"],
      auto: false,
      includeLocalModified: true,
      nowMs: NOW,
      rand: "hermes-runtime"
    });
    expect(result.changed).toBe(true);
    expect(result.healed.map((entry) => entry.id)).toContain("hermes:runtime");
    expect(readFileSync(join(result.backupDir!, "hermes", "runtime_serai"), "utf8")).toContain("proj_WRONG");

    const repaired = JSON.parse(readFileSync(runtimePath, "utf8")) as HermesRuntimeFixture;
    expect(repaired).not.toHaveProperty("binding");
    expect(repaired.authoritativeBoundary).toBe("runtime-cwd-repo-config");
    expect(repaired.identityHint?.actorId).toBe(actorId);
    expect(repaired.enforcement).toBe("advisory");
    expect(repaired.hooks.sessionStart).toContain("session-start --surface hermes --harness");
    expect(repaired.hooks.sessionStart).toContain("--syncSkills");
    expect(repaired.hooks.sessionStart).not.toContain("hook-start");

    const second = reconcileHarness({
      homeDir,
      repoRoot,
      projectRoot,
      surfaces: ["hermes"],
      auto: false,
      nowMs: NOW,
      rand: "hermes-runtime-second"
    });
    expect(second.changed).toBe(false);
    expect(second.noop, JSON.stringify(second.skipped)).toBe(true);
  });

  it("migrates an existing Hermes install to required lifecycle governance through update", () => {
    const actorId = "agent_HERMES_GOVERNOR_MIGRATION";
    applyOnboardPlan(planOnboard({ surface: "hermes", homeDir, repoRoot, force: true }));
    writeAgentConfig(homeDir, {
      token: "sat_FAKE_TEST_TOKEN_xxxxxxxxxxxxxxxxxxxxx",
      agentId: actorId,
      enrollmentId: "enroll_HERMES_GOVERNOR_MIGRATION",
      surface: "hermes",
      hubUrl: "https://app.serai.run",
      createdAt: "2026-06-05T11:00:00.000Z"
    }, "hermes");
    applyConnectConfigs(homeDir, ["hermes"], { actorId, enforcement: "binding" });
    applyConnectMemoryBlocks(homeDir, projectRoot, ["hermes"], repoRoot);
    stampBaseline({ homeDir, repoRoot, projectRoot, surfaces: ["hermes"], nowMs: NOW });

    const runtimePath = join(homeDir, ".hermes", "serai.json");
    const runtime = JSON.parse(readFileSync(runtimePath, "utf8")) as HermesRuntimeFixture & {
      managedSkills: Record<string, unknown>;
    };
    delete runtime.managedSkills.previousLifecycleGovernorRequired;
    writeFileSync(runtimePath, `${JSON.stringify(runtime, null, 2)}\n`, "utf8");

    const configPath = join(homeDir, ".hermes", "config.yaml");
    const preMigrationConfig = readFileSync(configPath, "utf8")
      .replace("skills:\n", "skills:\n  creation_nudge_interval: 17\n")
      .replace(/^\s*lifecycle_governor_required:\s*true\s*\r?\n/m, "");
    writeFileSync(configPath, preMigrationConfig, "utf8");

    const result = reconcileHarness({
      homeDir,
      repoRoot,
      projectRoot,
      surfaces: ["hermes"],
      auto: false,
      includeLocalModified: true,
      nowMs: NOW,
      rand: "hermes-governor-migration"
    });

    expect(result.changed).toBe(true);
    expect(result.healed.map((entry) => entry.id)).toEqual(expect.arrayContaining([
      "hermes:runtime",
      "hermes:runtime:managed-skills-config"
    ]));
    const migratedConfig = readFileSync(configPath, "utf8");
    expect(migratedConfig).toContain("lifecycle_governor_required: true");
    expect(migratedConfig).toContain("creation_nudge_interval: 17");
    const migratedRuntime = JSON.parse(readFileSync(runtimePath, "utf8")) as {
      managedSkills: Record<string, unknown>;
    };
    expect(migratedRuntime.managedSkills.previousLifecycleGovernorRequired).toBeNull();

    const second = reconcileHarness({
      homeDir,
      repoRoot,
      projectRoot,
      surfaces: ["hermes"],
      auto: false,
      nowMs: NOW,
      rand: "hermes-governor-migration-second"
    });
    expect(second.changed).toBe(false);
    expect(second.noop).toBe(true);
  });

  it("repairs a plugin source upgrade through the Hermes runtime manifest and backs up the installed tree", () => {
    const isolatedRepo = mkdtempSync(join(tmpdir(), "serai-hermes-upgrade-repo-"));
    try {
      cpSync(join(repoRoot, ".agents"), join(isolatedRepo, ".agents"), { recursive: true });
      cpSync(join(repoRoot, "integrations", "hermes"), join(isolatedRepo, "integrations", "hermes"), { recursive: true });
      const actorId = "agent_HERMES_UPGRADE";
      applyOnboardPlan(planOnboard({ surface: "hermes", homeDir, repoRoot: isolatedRepo, force: true }));
      writeAgentConfig(homeDir, {
        token: "sat_FAKE_TEST_TOKEN_hermes_upgrade_xxxxx",
        agentId: actorId,
        enrollmentId: "enroll_HERMES_UPGRADE",
        surface: "hermes",
        hubUrl: "https://app.serai.run",
        createdAt: "2026-07-19T00:00:00.000Z"
      }, "hermes");
      applyConnectConfigs(homeDir, ["hermes"], { actorId, enforcement: "binding" }, { repoRoot: isolatedRepo });
      applyConnectMemoryBlocks(homeDir, projectRoot, ["hermes"], isolatedRepo);
      stampBaseline({ homeDir, repoRoot: isolatedRepo, projectRoot, surfaces: ["hermes"], nowMs: NOW });

      const sourceBridge = join(isolatedRepo, "integrations", "hermes", "serai-hermes", "serai_bridge.py");
      const installedBridge = join(homeDir, ".hermes", "plugins", "serai-hermes", "serai_bridge.py");
      const v1 = readFileSync(installedBridge, "utf8");
      writeFileSync(sourceBridge, `${readFileSync(sourceBridge, "utf8")}\n# canonical upgrade v2\n`, "utf8");

      const result = reconcileHarness({
        homeDir,
        repoRoot: isolatedRepo,
        projectRoot,
        surfaces: ["hermes"],
        auto: false,
        nowMs: NOW,
        rand: "hermes-plugin-upgrade"
      });
      expect(result.changed).toBe(true);
      expect(result.healed).toContainEqual({ id: "hermes:runtime:plugin", class: "runtime", status: "stale" });
      expect(readFileSync(installedBridge, "utf8")).toContain("canonical upgrade v2");
      expect(readFileSync(join(result.backupDir!, "hermes", "plugin_serai-hermes", "serai_bridge.py"), "utf8")).toBe(v1);

      const second = reconcileHarness({
        homeDir,
        repoRoot: isolatedRepo,
        projectRoot,
        surfaces: ["hermes"],
        auto: false,
        nowMs: NOW,
        rand: "hermes-plugin-upgrade-second"
      });
      expect(second.changed).toBe(false);
      expect(second.noop, JSON.stringify(second.skipped)).toBe(true);
    } finally {
      rmSync(isolatedRepo, { recursive: true, force: true });
    }
  });

  describe("lane-context repo-doc suppression (suppressRepoDocWrites)", () => {
    it("suppresses creation of a missing repo-local memory doc: no file, no .serai-created marker, no restart", () => {
      const projectMemory = join(projectRoot, "CLAUDE.md");
      unlinkSync(projectMemory);
      // connect planted the doc (and its marker) during setup; clear both so the
      // assertions below observe what RECONCILE writes, not the connect residue.
      rmSync(`${projectMemory}.serai-created`, { force: true });

      const result = reconcileHarness(opts({ suppressRepoDocWrites: true }));

      expect(existsSync(projectMemory)).toBe(false);
      expect(existsSync(`${projectMemory}.serai-created`)).toBe(false);
      const skip = result.skipped.find((s) => s.id === "claude-code:memory:claude-code:project");
      expect(skip?.reason).toBe(REPO_DOC_WRITE_SUPPRESSED_REASON);
      expect(result.changed).toBe(false);
      expect(result.restartRequired).toBe(false);
    });

    it("still heals the home-scoped global memory while the repo-local target stays suppressed", () => {
      // The surface carries BOTH targets: healing the global file must not drag the
      // suppressed project file along through applyConnectMemoryBlocks.
      const projectMemory = join(projectRoot, "CLAUDE.md");
      const globalMemory = join(homeDir, ".claude", "CLAUDE.md");
      unlinkSync(projectMemory);
      rmSync(`${projectMemory}.serai-created`, { force: true });
      const GLOBAL_OLD = "stale GLOBAL memory body";
      writeFileSync(globalMemory, `${SERAI_BLOCK_START}\n${GLOBAL_OLD}\n${SERAI_BLOCK_END}\n`, "utf8");
      const installed = loadInstalled(homeDir)!;
      installed.perSurface["claude-code"]!["claude-code:memory:claude-code:global"] = { class: "memory", installedHash: sha256(GLOBAL_OLD), ownership: "hub" };
      writeInstalled(homeDir, installed);

      const result = reconcileHarness(opts({ suppressRepoDocWrites: true }));

      expect(result.changed).toBe(true);
      expect(result.healed.map((h) => h.id)).toContain("claude-code:memory:claude-code:global");
      expect(readFileSync(globalMemory, "utf8")).not.toContain(GLOBAL_OLD);
      expect(existsSync(projectMemory)).toBe(false);
      expect(existsSync(`${projectMemory}.serai-created`)).toBe(false);
      expect(result.skipped.find((s) => s.id === "claude-code:memory:claude-code:project")?.reason).toBe(REPO_DOC_WRITE_SUPPRESSED_REASON);
    });

    it("suppresses the in-place rewrite of a stale repo-local memory block too (lane worktree stays byte-clean)", () => {
      const projectMemory = join(projectRoot, "CLAUDE.md");
      const PROJECT_OLD = "stale PROJECT memory body";
      const staleBytes = `${SERAI_BLOCK_START}\n${PROJECT_OLD}\n${SERAI_BLOCK_END}\n`;
      writeFileSync(projectMemory, staleBytes, "utf8");
      const installed = loadInstalled(homeDir)!;
      installed.perSurface["claude-code"]!["claude-code:memory:claude-code:project"] = { class: "memory", installedHash: sha256(PROJECT_OLD), ownership: "hub" };
      writeInstalled(homeDir, installed);

      const result = reconcileHarness(opts({ suppressRepoDocWrites: true }));

      expect(readFileSync(projectMemory, "utf8")).toBe(staleBytes);
      expect(result.skipped.find((s) => s.id === "claude-code:memory:claude-code:project")?.reason).toBe(REPO_DOC_WRITE_SUPPRESSED_REASON);
      expect(result.changed).toBe(false);
    });
  });
});

// Backlog S5, backup half: a backup that could not be written was swallowed, and the caller then
// replaced the operator's file with no copy of it anywhere.
describe("reconcileHarness when the backup cannot be written", () => {
  let homeDir: string;
  let projectRoot: string;
  const prior = process.env.SERAI_HUB_INVOCATION;
  const priorKeep = process.env.SERAI_HARNESS_BACKUP_KEEP;
  const OLD = "# stale old router skill\n";
  const CODEX_ROUTER_ID = "codex:skill:serai-agent-bootstrap/SKILL.md";
  /** Mode bits do not bind root and NTFS has none; those cases run where they are enforced. */
  const modeBitsEnforced = process.platform !== "win32" && process.getuid?.() !== 0;
  const restoreModes: string[] = [];

  beforeEach(() => {
    vi.useFakeTimers({ toFake: ["Date"] });
    vi.setSystemTime(NOW);
    process.env.SERAI_HUB_INVOCATION = "hub";
    homeDir = mkdtempSync(join(tmpdir(), "serai-reconcile-backup-home-"));
    projectRoot = mkdtempSync(join(tmpdir(), "serai-reconcile-backup-proj-"));
    connectClaude(homeDir, projectRoot);
  });
  afterEach(() => {
    vi.useRealTimers();
    for (const path of restoreModes.splice(0)) { try { chmodSync(path, 0o700); } catch { /* already removed */ } }
    rmSync(homeDir, { recursive: true, force: true });
    rmSync(projectRoot, { recursive: true, force: true });
    if (prior === undefined) delete process.env.SERAI_HUB_INVOCATION;
    else process.env.SERAI_HUB_INVOCATION = prior;
    if (priorKeep === undefined) delete process.env.SERAI_HARNESS_BACKUP_KEEP;
    else process.env.SERAI_HARNESS_BACKUP_KEEP = priorKeep;
  });

  function opts(extra: Partial<Parameters<typeof reconcileHarness>[0]> = {}) {
    return { homeDir, repoRoot, projectRoot, surfaces: ["claude-code" as const], auto: false, nowMs: NOW, rand: "test", ...extra };
  }
  const backupRoot = () => join(homeDir, ".serai", "backups", "harness");
  /** Make one surface's router skill stale (disk == record, both behind canonical). */
  function staleRouter(surface: "claude-code" | "codex", id: string): { path: string; canonical: string } {
    const path = join(skillsRootForSurface(homeDir, surface)!, ROUTER_SKILL_FILE);
    const canonical = readFileSync(path, "utf8");
    writeFileSync(path, OLD, "utf8");
    const installed = loadInstalled(homeDir)!;
    installed.perSurface[surface]![id]!.installedHash = sha256(OLD);
    writeInstalled(homeDir, installed);
    return { path, canonical };
  }
  /** A regular file where the backup tree has to be a directory: unwritable on every platform. */
  function blockBackupTreeWithFile(): void {
    mkdirSync(join(homeDir, ".serai"), { recursive: true });
    rmSync(join(homeDir, ".serai", "backups"), { recursive: true, force: true });
    writeFileSync(join(homeDir, ".serai", "backups"), "not a directory", "utf8");
  }

  it("fails the surface and leaves a stale skill byte-identical when the backup tree is not a directory", () => {
    const { path } = staleRouter("claude-code", ROUTER_ID);
    blockBackupTreeWithFile();

    const result = reconcileHarness(opts());

    expect(result.surfaceResults).toEqual([
      {
        surface: "claude-code",
        status: "failed",
        steps: [],
        error: { surface: "claude-code", step: "skills", message: expect.stringContaining("claude-code skills apply failed") }
      }
    ]);
    expect(result).toMatchObject({ changed: false, outcome: "failed", restartRequired: false, noop: false });
    expect(result.healed).toEqual([]);
    expect(result.backupDir).toBeUndefined();
    expect(readFileSync(path, "utf8")).toBe(OLD);
    expect(readFileSync(join(homeDir, ".serai", "backups"), "utf8")).toBe("not a directory");
    // The record still says stale, so the next run tries again instead of trusting an unwritten heal.
    expect(loadInstalled(homeDir)?.perSurface["claude-code"]?.[ROUTER_ID]?.installedHash).toBe(sha256(OLD));
    expect(loadInstalled(homeDir)?.pendingRestart).not.toBe(true);
  });

  it.skipIf(!modeBitsEnforced)("fails the surface and leaves the file untouched when the backup directory is read-only", () => {
    const { path } = staleRouter("claude-code", ROUTER_ID);
    mkdirSync(backupRoot(), { recursive: true });
    chmodSync(backupRoot(), 0o500); restoreModes.push(backupRoot());

    const result = reconcileHarness(opts());

    expect(result.surfaceResults).toEqual([
      expect.objectContaining({ surface: "claude-code", status: "failed", error: expect.objectContaining({ step: "skills" }) })
    ]);
    expect(result.changed).toBe(false);
    expect(readFileSync(path, "utf8")).toBe(OLD);
    expect(readdirSync(backupRoot())).toEqual([]);
  });

  it("leaves a stale MCP config file byte-identical and reports the mcp step", () => {
    const claudeJsonPath = join(homeDir, ".claude.json");
    const json = JSON.parse(readFileSync(claudeJsonPath, "utf8")) as Record<string, unknown>;
    (json.mcpServers as Record<string, unknown>).serai = { command: "pnpm", args: ["--filter", "@serai/mcp-server", "OLD"] };
    writeFileSync(claudeJsonPath, JSON.stringify(json, null, 2), "utf8");
    const installed = loadInstalled(homeDir)!;
    installed.perSurface["claude-code"]!["claude-code:mcp"] = {
      class: "mcp",
      installedHash: sha256(JSON.stringify({ command: "pnpm", args: ["--filter", "@serai/mcp-server", "OLD"] })),
      ownership: "hub"
    };
    writeInstalled(homeDir, installed);
    const before = readFileSync(claudeJsonPath, "utf8");
    blockBackupTreeWithFile();

    const result = reconcileHarness(opts());

    expect(result.surfaceResults).toEqual([
      expect.objectContaining({ surface: "claude-code", status: "failed", error: expect.objectContaining({ step: "mcp" }) })
    ]);
    expect(result.healed.map((entry) => entry.id)).not.toContain("claude-code:mcp");
    expect(readFileSync(claudeJsonPath, "utf8")).toBe(before);
  });

  it("still writes with backup: false, which is the explicit way to go without one", () => {
    const { path, canonical } = staleRouter("claude-code", ROUTER_ID);
    blockBackupTreeWithFile();

    const result = reconcileHarness(opts({ backup: false }));

    expect(result.surfaceResults).toEqual([{ surface: "claude-code", status: "applied", steps: ["skills"] }]);
    expect(result.changed).toBe(true);
    expect(result.backupDir).toBeUndefined();
    expect(readFileSync(path, "utf8")).toBe(canonical);
    expect(readFileSync(join(homeDir, ".serai", "backups"), "utf8")).toBe("not a directory");
  });

  it("fails only the surface whose backup failed; a second surface still applies with its backup", () => {
    connectClaudeAndCodex(homeDir, projectRoot);
    const claude = staleRouter("claude-code", ROUTER_ID);
    const codex = staleRouter("codex", CODEX_ROUTER_ID);
    // Only claude-code's backup directory for this run cannot be created.
    const runDir = join(backupRoot(), backupRunId(NOW, "two-surfaces"));
    mkdirSync(runDir, { recursive: true });
    writeFileSync(join(runDir, "claude-code"), "occupied", "utf8");

    const result = reconcileHarness(opts({ surfaces: ["claude-code", "codex"], rand: "two-surfaces" }));

    expect(result.surfaceResults).toEqual([
      expect.objectContaining({ surface: "claude-code", status: "failed", error: expect.objectContaining({ step: "skills" }) }),
      { surface: "codex", status: "applied", steps: ["skills"] }
    ]);
    expect(result).toMatchObject({ changed: true, outcome: "partial", restartRequired: true });
    expect(readFileSync(claude.path, "utf8")).toBe(OLD);
    expect(readFileSync(codex.path, "utf8")).toBe(codex.canonical);
    expect(result.healed.map((entry) => entry.id)).toEqual([CODEX_ROUTER_ID]);
    expect(readFileSync(join(result.backupDir!, "codex", "serai-agent-bootstrap_SKILL.md"), "utf8")).toBe(OLD);
    expect(readFileSync(join(runDir, "claude-code"), "utf8")).toBe("occupied");
  });

  // writeBackup also trims old runs. That is housekeeping after the backup is on disk.
  it.skipIf(!modeBitsEnforced)("does not count a failed prune of an older run as a failed backup", () => {
    process.env.SERAI_HARNESS_BACKUP_KEEP = "1";
    const { path, canonical } = staleRouter("claude-code", ROUTER_ID);
    const olderRun = join(backupRoot(), "2020-01-01T00-00-00-000Z-1-old");
    mkdirSync(join(olderRun, "claude-code"), { recursive: true });
    writeFileSync(join(olderRun, "claude-code", "kept"), "older backup", "utf8");
    chmodSync(join(olderRun, "claude-code"), 0o500); restoreModes.push(join(olderRun, "claude-code"));

    const result = reconcileHarness(opts());

    expect(result.surfaceResults).toEqual([{ surface: "claude-code", status: "applied", steps: ["skills"] }]);
    expect(readFileSync(path, "utf8")).toBe(canonical);
    expect(readFileSync(join(result.backupDir!, "claude-code", "serai-agent-bootstrap_SKILL.md"), "utf8")).toBe(OLD);
    // The run that could not be removed is still there, intact.
    expect(readFileSync(join(olderRun, "claude-code", "kept"), "utf8")).toBe("older backup");
  });
});

describe("shouldSuppressRepoDocWrites", () => {
  let root: string;
  beforeEach(() => { root = mkdtempSync(join(tmpdir(), "serai-lane-detect-")); });
  afterEach(() => { rmSync(root, { recursive: true, force: true }); });

  it("detects a detached worktree by its .git FILE (gitdir pointer)", () => {
    writeFileSync(join(root, ".git"), "gitdir: /somewhere/.git/worktrees/lane-1\n", "utf8");
    expect(shouldSuppressRepoDocWrites(root, {})).toBe(true);
  });

  it("a primary checkout's .git directory does not suppress", () => {
    mkdirSync(join(root, ".git"));
    expect(shouldSuppressRepoDocWrites(root, {})).toBe(false);
  });

  it.each([
    ["SERAI_TASK_ID", "11111111-2222-3333-4444-555555555555"],
    ["SERAI_FLEET_MANIFEST", "/tmp/fleets/x/manifest.json"],
    ["SERAI_LANE_ROLE", "executor"]
  ])("fleet lane env marker %s suppresses even in a primary checkout", (key, value) => {
    mkdirSync(join(root, ".git"));
    expect(shouldSuppressRepoDocWrites(root, { [key]: value })).toBe(true);
  });

  it("a plain directory without .git and without lane env does not suppress", () => {
    expect(shouldSuppressRepoDocWrites(root, {})).toBe(false);
  });
});
