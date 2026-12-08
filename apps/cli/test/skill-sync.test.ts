import { existsSync, mkdtempSync, mkdirSync, readFileSync, readdirSync, rmSync, statSync, symlinkSync, utimesSync, writeFileSync } from "node:fs";
import { createHash } from "node:crypto";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { afterEach, beforeAll, describe, expect, it } from "vitest";
import type { EmbeddingProvider, EmbeddingRequest, EmbeddingResult, ScannedSkill } from "@serai/core";
import type {
  computeSkillSyncDrift as computeSkillSyncDriftType,
  formatSyncSkillsResult as formatSyncSkillsResultType,
  hermesHubSkillsRoot as hermesHubSkillsRootType,
  probeSkillSyncDrift as probeSkillSyncDriftType,
  renderSkillSyncDriftNudge as renderSkillSyncDriftNudgeType,
  runHermesHubGlobalSkillPull as runHermesHubGlobalSkillPullType,
  runSyncSkillsCommand as runSyncSkillsCommandType,
  writePlannedSkillFileAtomically as writePlannedSkillFileAtomicallyType
} from "../src/sync-skills.js";
import type { scanImportableSkills as scanImportableSkillsType } from "../src/import-scan.js";
import type { runtimeStore as runtimeStoreType } from "../src/runtime-store.js";

process.env.SERAI_RUNTIME_MODE = "demo";
process.env.SERAI_SKILL_FORGE_EMBEDDING_PROVIDER = "deterministic";

let scanImportableSkills: typeof scanImportableSkillsType;
let computeSkillSyncDrift: typeof computeSkillSyncDriftType;
let formatSyncSkillsResult: typeof formatSyncSkillsResultType;
let hermesHubSkillsRoot: typeof hermesHubSkillsRootType;
let probeSkillSyncDrift: typeof probeSkillSyncDriftType;
let renderSkillSyncDriftNudge: typeof renderSkillSyncDriftNudgeType;
let runHermesHubGlobalSkillPull: typeof runHermesHubGlobalSkillPullType;
let runSyncSkillsCommand: typeof runSyncSkillsCommandType;
let writePlannedSkillFileAtomically: typeof writePlannedSkillFileAtomicallyType;
let runtimeStore: typeof runtimeStoreType;

beforeAll(async () => {
  ({ scanImportableSkills } = await import("../src/import-scan.js"));
  ({
    computeSkillSyncDrift,
    formatSyncSkillsResult,
    hermesHubSkillsRoot,
    probeSkillSyncDrift,
    renderSkillSyncDriftNudge,
    runHermesHubGlobalSkillPull,
    runSyncSkillsCommand,
    writePlannedSkillFileAtomically
  } = await import("../src/sync-skills.js"));
  ({ runtimeStore } = await import("../src/runtime-store.js"));
});

// Every fixture home this file mkdtemps is tracked here and removed when the test that
// created it finishes, so a suite run leaves no `serai-skill-sync-*` trees behind in
// TMPDIR (a lane once aimed TMPDIR at the operator Desktop and the leak landed there).
const tempHomes: string[] = [];

function tempHome(): string {
  const home = mkdtempSync(join(tmpdir(), "serai-skill-sync-"));
  tempHomes.push(home);
  return home;
}

afterEach(() => {
  for (const home of tempHomes.splice(0)) rmSync(home, { recursive: true, force: true });
});

function writeSkill(home: string, rel: string, body?: string): string {
  const dir = join(home, rel);
  mkdirSync(dir, { recursive: true });
  writeFileSync(join(dir, "SKILL.md"), body ?? [
    "---",
    `name: ${rel.split("/").pop()}`,
    `description: ${rel} test skill`,
    "---",
    "",
    "# Skill"
  ].join("\n"), "utf8");
  return dir;
}

function ensureGlobalHubSkillFixture(): string {
  const id = "skill_test_hermes_global_materialization";
  const slug = "global-materialization-fixture";
  const existing = runtimeStore.snapshot().skills.find((skill) => skill.id === id);
  if (existing) {
    runtimeStore.appendSkillCandidate({ ...existing, status: "active", updatedAt: "2026-07-21T00:00:00.000Z" });
    return slug;
  }
  const base = runtimeStore.snapshot().skills.find((skill) => skill.status === "active");
  if (!base) throw new Error("expected an active demo skill fixture");
  runtimeStore.appendSkillCandidate({
    ...base,
    id,
    name: slug,
    scope: "global",
    projectId: undefined,
    canonicalKey: `skill:${slug}`,
    draftContent: `---\nname: ${slug}\ndescription: global fixture\n---\n\n# Global fixture\n`,
    createdAt: "2026-07-21T00:00:00.000Z",
    updatedAt: "2026-07-21T00:00:00.000Z"
  });
  return slug;
}

function countingRemoteEmbeddingProvider(): EmbeddingProvider & { requests: EmbeddingRequest[] } {
  const requests: EmbeddingRequest[] = [];
  const embed = async (input: EmbeddingRequest): Promise<EmbeddingResult> => {
    requests.push(input);
    const dimensions = input.dimensions ?? 8;
    return {
      model: "test-remote-embedding",
      dimensions,
      vector: Array.from({ length: dimensions }, (_, index) => index / dimensions)
    };
  };
  return {
    name: "gemini",
    defaultModel: "test-remote-embedding",
    requests,
    embed,
    embedBatch: async (inputs) => Promise.all(inputs.map(embed))
  };
}

describe("scanImportableSkills P2 coverage", () => {
  it("scans Hermes category/depth-1 skills, OpenClaw flat skills, and global agents skills", () => {
    const home = tempHome();
    writeSkill(home, ".hermes/skills/ops/hermes-cat");
    writeSkill(home, ".hermes/skills/hermes-flat");
    writeSkill(home, ".openclaw/workspace/skills/openclaw-skill");
    writeSkill(home, ".agents/skills/global-skill");

    const all = scanImportableSkills(home);
    expect(all.map((skill: ScannedSkill) => [skill.surface, skill.dirName, skill.category]).sort()).toEqual([
      ["codex", "global-skill", undefined],
      ["hermes", "hermes-cat", "ops"],
      ["hermes", "hermes-flat", undefined],
      ["openclaw", "openclaw-skill", undefined]
    ]);
    expect(scanImportableSkills(home, "hermes").map((skill: ScannedSkill) => skill.dirName).sort()).toEqual(["hermes-cat", "hermes-flat"]);
    expect(scanImportableSkills(home, "openclaw").map((skill: ScannedSkill) => skill.dirName)).toEqual(["openclaw-skill"]);
  });

  it("is lenient for missing dirs and dedupes symlinked SKILL.md realpaths", () => {
    const home = tempHome();
    expect(scanImportableSkills(home)).toEqual([]);
    const target = writeSkill(home, "real/shared");
    mkdirSync(join(home, ".agents", "skills"), { recursive: true });
    mkdirSync(join(home, ".hermes", "skills"), { recursive: true });
    symlinkSync(target, join(home, ".agents", "skills", "shared"));
    symlinkSync(target, join(home, ".hermes", "skills", "shared"));
    expect(scanImportableSkills(home).map((skill: ScannedSkill) => skill.dirName)).toEqual(["shared"]);
  });
});

describe("sync-skills CLI runner", () => {
  const bodyBearingKeys = /"(?:rawBody|localBody|hubBody|bothBodies|candidate|draftContent|body)"\s*:/;

  it("preserves a local edit that lands between the expectation check and replacement", () => {
    const home = tempHome();
    const sourcePath = join(home, ".agents", "skills", "raced", "SKILL.md");
    const plannedBody = "# Planned local bytes\n";
    const concurrentBody = "# Concurrent operator edit\n";
    writeSkill(home, ".agents/skills/raced", plannedBody);

    expect(() => writePlannedSkillFileAtomically({
      sourcePath,
      body: "# Hub replacement\n",
      expectation: {
        kind: "content",
        contentSha: createHash("sha256").update(JSON.stringify(plannedBody), "utf8").digest("hex")
      },
      beforeReplace: () => writeFileSync(sourcePath, concurrentBody, "utf8")
    })).toThrow(/changed after the pull plan/i);
    expect(readFileSync(sourcePath, "utf8")).toBe(concurrentBody);
    expect(readdirSync(dirname(sourcePath)).filter((name) => name.includes(".serai-"))).toEqual([]);
  });

  it("preserves a concurrently created target after a missing-file pull plan", () => {
    const home = tempHome();
    const sourcePath = join(home, ".agents", "skills", "new-race", "SKILL.md");
    const concurrentBody = "# Concurrent local creation\n";

    expect(() => writePlannedSkillFileAtomically({
      sourcePath,
      body: "# Hub materialization\n",
      expectation: { kind: "missing" },
      beforeReplace: () => writeFileSync(sourcePath, concurrentBody, "utf8")
    })).toThrow(/changed after the pull plan/i);
    expect(readFileSync(sourcePath, "utf8")).toBe(concurrentBody);
    expect(readdirSync(dirname(sourcePath)).filter((name) => name.includes(".serai-"))).toEqual([]);
  });

  it("preflights secret-looking imports before remote embedding", async () => {
    const home = tempHome();
    const provider = countingRemoteEmbeddingProvider();
    writeSkill(home, ".agents/skills/unsafe-import", [
      "---",
      "name: unsafe import",
      "description: should never leave the laptop before preflight",
      "---",
      "",
      "# Unsafe Import",
      "",
      "Use token sk-FAKE_TEST_TOKEN_xxxxxxxxxxxxxxxxxxxxx to call the service."
    ].join("\n"));

    const result = await runSyncSkillsCommand({
      workspaceId: "ws_demo",
      projectId: "proj_serai",
      actorId: "agent_codex",
      homeDir: home,
      surface: "codex",
      apply: false,
      embeddingProvider: provider,
      now: "2026-06-11T00:00:00.000Z"
    });

    expect(provider.requests).toEqual([]);
    expect(result.mode).toBe("plan");
    if (result.mode !== "plan" || "direction" in result) throw new Error("expected push sync plan result");
    expect(result.plan.items[0]).toMatchObject({
      action: "import-proposal",
      autoApply: false,
      status: "queued",
      reason: "blocked by trust findings"
    });
    expect(result.plan.items[0]?.findings.some((finding) => finding.kind === "secret" && finding.severity === "block")).toBe(true);
  });

  it("preflights oversized SKILL.md (size-limit) before remote embedding", async () => {
    const home = tempHome();
    const provider = countingRemoteEmbeddingProvider();
    // SKILL.md body must exceed MAX_PREFLIGHT_SKILL_BYTES (100_000).
    const oversizedBody = [
      "---",
      "name: oversized import",
      "description: body exceeds the preflight byte ceiling",
      "---",
      "",
      "# Oversized Import",
      "",
      "x".repeat(120_000)
    ].join("\n");
    writeSkill(home, ".agents/skills/oversized-import", oversizedBody);

    const result = await runSyncSkillsCommand({
      workspaceId: "ws_demo",
      projectId: "proj_serai",
      actorId: "agent_codex",
      homeDir: home,
      surface: "codex",
      apply: false,
      embeddingProvider: provider,
      now: "2026-06-11T00:00:00.000Z"
    });

    expect(provider.requests).toEqual([]);
    expect(result.mode).toBe("plan");
    if (result.mode !== "plan" || "direction" in result) throw new Error("expected push sync plan result");
    expect(result.plan.items[0]?.findings.some((finding) => finding.kind === "size-limit" && finding.severity === "block")).toBe(true);
  });

  it("preflights path-escaping skills (path-escape) before remote embedding", async () => {
    const home = tempHome();
    const provider = countingRemoteEmbeddingProvider();
    // Real skill dir lives OUTSIDE skillScanRootForSurface(home, "codex") (~/.agents/skills),
    // symlinked into it so realpathSync(SKILL.md) resolves outside the scan root.
    const target = writeSkill(home, "outside/escaped-skill");
    mkdirSync(join(home, ".agents", "skills"), { recursive: true });
    symlinkSync(target, join(home, ".agents", "skills", "escaped-skill"));

    const result = await runSyncSkillsCommand({
      workspaceId: "ws_demo",
      projectId: "proj_serai",
      actorId: "agent_codex",
      homeDir: home,
      surface: "codex",
      apply: false,
      embeddingProvider: provider,
      now: "2026-06-11T00:00:00.000Z"
    });

    expect(provider.requests).toEqual([]);
    expect(result.mode).toBe("plan");
    if (result.mode !== "plan" || "direction" in result) throw new Error("expected push sync plan result");
    expect(result.plan.items[0]?.findings.some((finding) => finding.kind === "path-escape" && finding.severity === "block")).toBe(true);
  });

  it("preflights oversized skill scans (scan-count) before remote embedding", async () => {
    const home = tempHome();
    const provider = countingRemoteEmbeddingProvider();
    // MAX_PREFLIGHT_SKILL_COUNT + 1 (501) skill dirs trip the scan-count block.
    for (let index = 0; index <= 500; index += 1) {
      writeSkill(home, `.agents/skills/scan-count-${index}`);
    }

    const result = await runSyncSkillsCommand({
      workspaceId: "ws_demo",
      projectId: "proj_serai",
      actorId: "agent_codex",
      homeDir: home,
      surface: "codex",
      apply: false,
      embeddingProvider: provider,
      now: "2026-06-11T00:00:00.000Z"
    });

    expect(provider.requests).toEqual([]);
    expect(result.mode).toBe("plan");
    if (result.mode !== "plan" || "direction" in result) throw new Error("expected push sync plan result");
    expect(result.plan.items.every((item) =>
      item.findings.some((finding) => finding.kind === "scan-count" && finding.severity === "block")
    )).toBe(true);
  });

  it("routes a clean skill to the remote embedding provider (gate selectivity)", async () => {
    const home = tempHome();
    const provider = countingRemoteEmbeddingProvider();
    // Benign skill: no secret, under MAX_PREFLIGHT_SKILL_BYTES, in-root, low scan count.
    // prepareDedup runs before the !input.apply return, so the clean query text
    // routes to input.embeddingProvider rather than the offline fallback.
    writeSkill(home, ".agents/skills/clean-import");

    const result = await runSyncSkillsCommand({
      workspaceId: "ws_demo",
      projectId: "proj_serai",
      actorId: "agent_codex",
      homeDir: home,
      surface: "codex",
      apply: false,
      embeddingProvider: provider,
      now: "2026-06-11T00:00:00.000Z"
    });

    // Positive half of the preflight gate: with the secret case asserting
    // provider.requests === [], an always-offline regression would make this fail.
    expect(provider.requests.length).toBeGreaterThan(0);
    expect(result.mode).toBe("plan");
    if (result.mode !== "plan" || "direction" in result) throw new Error("expected push sync plan result");
  });

  it("dry-runs without writing ledger or manifest files", async () => {
    const home = tempHome();
    writeSkill(home, ".hermes/skills/ops/dry-run-skill");
    const result = await runSyncSkillsCommand({
      workspaceId: "ws_demo",
      projectId: "proj_serai",
      actorId: "agent_codex",
      homeDir: home,
      surface: "hermes",
      apply: false,
      now: "2026-06-11T00:00:00.000Z"
    });
    expect(result.mode).toBe("plan");
    if (result.mode !== "plan" || "direction" in result) throw new Error("expected push sync plan result");
    expect(result.plan.summary.importProposals).toBe(1);
    const compact = formatSyncSkillsResult(result);
    expect(compact.mode).toBe("plan");
    expect(compact.note).toMatch(/^Preview only \(dry run\).*--apply/);
    expect(compact.plan).toMatchObject({
      summary: expect.objectContaining({ total: 1, importProposals: 1 }),
      itemsReturned: 1,
      itemsOmitted: 0,
      itemLimit: 100,
      items: [expect.objectContaining({
        id: expect.stringMatching(/^sync_[a-f0-9]{24}$/),
        slug: "dry-run-skill",
        action: "import-proposal",
        reason: expect.any(String),
        findings: expect.any(Array)
      })]
    });
    expect(JSON.stringify(compact)).not.toMatch(bodyBearingKeys);
    expect(formatSyncSkillsResult(result, true)).toBe(result);
    expect(JSON.stringify(formatSyncSkillsResult(result, true))).toMatch(/"rawBody"\s*:/);
    expect(() => readdirSync(join(home, ".serai"))).toThrow();
  });

  it("keeps compact item identifiers stable and caps the default plan", async () => {
    const home = tempHome();
    for (let index = 0; index < 105; index += 1) {
      writeSkill(home, `.agents/skills/bounded-${index.toString().padStart(3, "0")}`);
    }
    const first = await runSyncSkillsCommand({
      workspaceId: "ws_demo",
      projectId: "proj_serai",
      actorId: "agent_codex",
      homeDir: home,
      surface: "codex",
      apply: false,
      now: "2026-06-11T00:00:00.000Z"
    });
    const second = await runSyncSkillsCommand({
      workspaceId: "ws_demo",
      projectId: "proj_serai",
      actorId: "agent_codex",
      homeDir: home,
      surface: "codex",
      apply: false,
      now: "2026-06-12T00:00:00.000Z"
    });
    const firstCompact = formatSyncSkillsResult(first);
    const secondCompact = formatSyncSkillsResult(second);

    expect(firstCompact.plan.summary.total).toBe(105);
    expect(firstCompact.plan.items).toHaveLength(100);
    expect(firstCompact.plan.itemsOmitted).toBe(5);
    expect(firstCompact.plan.items.map((item) => item.id)).toEqual(secondCompact.plan.items.map((item) => item.id));
    const persistedLedger = {
      ...first,
      plan: {
        ...first.plan,
        items: first.plan.items.map((item, index) => index === 0 ? {
          ...item,
          ledger: {
            id: "bd8081c1-7f24-4b19-b250-bfab353add35",
            workspaceId: first.plan.workspaceId,
            projectId: first.plan.projectId,
            scope: "project" as const,
            surface: item.surface,
            rootPath: item.rootPath,
            slug: item.slug,
            contentSha: item.contentSha,
            lastSyncedAt: "2026-06-10T00:00:00.000Z",
            status: "local-new" as const,
            createdAt: "2026-06-10T00:00:00.000Z",
            updatedAt: "2026-06-10T00:00:00.000Z"
          }
        } : item)
      }
    };
    const persistedCompact = formatSyncSkillsResult(persistedLedger as unknown as Parameters<typeof formatSyncSkillsResult>[0]);
    expect(persistedCompact.plan.items[0]?.id).toBe(firstCompact.plan.items[0]?.id);
    expect(persistedCompact.plan.items[0]?.id).toMatch(/^sync_[a-f0-9]{24}$/);
    expect(persistedCompact.plan.items[0]?.id).not.toBe("bd8081c1-7f24-4b19-b250-bfab353add35");
    expect(JSON.stringify(firstCompact)).not.toMatch(bodyBearingKeys);
  });

  it("--apply writes ledger and an imported candidate for allowlisted clean roots", async () => {
    const home = tempHome();
    writeSkill(home, ".hermes/skills/ops/apply-skill");
    const result = await runSyncSkillsCommand({
      workspaceId: "ws_demo",
      projectId: "proj_serai",
      actorId: "agent_codex",
      homeDir: home,
      surface: "hermes",
      apply: true,
      now: "2026-06-11T00:00:00.000Z"
    });
    expect(result.mode).toBe("apply");
    if (result.mode !== "apply" || "direction" in result) throw new Error("expected push sync apply result");
    expect(result.applied.ledger).toBeGreaterThanOrEqual(1);
    expect(result.applied.imports.some((item) => item.decision === "allow" && item.candidate?.origin === "imported")).toBe(true);
    const compact = formatSyncSkillsResult(result);
    if (compact.mode !== "apply" || !("applied" in compact) || !("imports" in compact.applied) || !compact.applied.imports) {
      throw new Error("expected compact push sync apply result");
    }
    const compactImports = compact.applied.imports;
    expect(compact.note).toMatch(/^Apply mode/);
    expect(compact.applied.summary.imports).toBeGreaterThanOrEqual(1);
    expect(compactImports[0]).toEqual(expect.objectContaining({
      slug: "apply-skill",
      decision: "allow",
      candidateId: expect.any(String)
    }));
    expect(JSON.stringify(compact)).not.toMatch(bodyBearingKeys);
  });

  it("shares one 100-item budget across every push apply collection with honest counts", async () => {
    const home = tempHome();
    writeSkill(home, ".hermes/skills/ops/bounded-apply-skill");
    const result = await runSyncSkillsCommand({
      workspaceId: "ws_demo",
      projectId: "proj_serai",
      actorId: "agent_codex",
      homeDir: home,
      surface: "hermes",
      apply: true,
      now: "2026-06-11T00:00:00.000Z"
    });
    if (result.mode !== "apply" || "direction" in result) throw new Error("expected push sync apply result");
    const oversized = {
      ...result,
      applied: {
        ledger: 1_200,
        adoptions: Array.from({ length: 150 }, (_, index) => ({ slug: `adopt-${index}`, skillId: `skill-adopt-${index}`, mode: "explicit-local-modified" })),
        imports: Array.from({ length: 150 }, (_, index) => ({
          slug: `import-${index}`,
          decision: "allow",
          reason: "allowlisted fixture",
          candidate: { id: `candidate-${index}`, draftContent: "BODY_SENTINEL_PUSH_BUDGET" }
        })),
        acceptedContributions: Array.from({ length: 150 }, (_, index) => ({ slug: `contribution-${index}`, hubSkillId: `skill-${index}`, hubRevision: index })),
        receipts: Array.from({ length: 150 }, (_, index) => ({ id: `receipt-${index}`, body: "BODY_SENTINEL_PUSH_BUDGET" })),
        queued: Array.from({ length: 150 }, (_, index) => ({ slug: `queued-${index}`, action: "conflict", reason: "manual review" })),
        refreshLocal: Array.from({ length: 150 }, (_, index) => ({
          surface: "codex",
          written: Array.from({ length: 25 }, (__, nestedIndex) => nestedIndex === 24 ? `BODY_SENTINEL_REFRESH_${index}` : `/written/${index}/${nestedIndex}`),
          skipped: Array.from({ length: 25 }, (__, nestedIndex) => `/skipped/${index}/${nestedIndex}`),
          errors: Array.from({ length: 25 }, (__, nestedIndex) => ({ path: `/error/${index}/${nestedIndex}`, message: "fixture error" }))
        })),
        secretExtractions: Array.from({ length: 150 }, (_, index) => ({
          slug: `secret-${index}`,
          sourcePath: `/fixture/${index}/SKILL.md`,
          extracted: Array.from({ length: 25 }, (__, extractedIndex) => ({ placeholder: `{{vault:${index}:${extractedIndex}}}` })),
          sanitizedBody: "BODY_SENTINEL_PUSH_BUDGET"
        })),
        secretRewrites: Array.from({ length: 150 }, (_, index) => ({
          slug: `rewrite-${index}`,
          sourcePath: `/fixture/${index}/SKILL.md`,
          placeholders: Array.from({ length: 25 }, (__, nestedIndex) => nestedIndex === 24 ? `BODY_SENTINEL_REWRITE_${index}` : `{{vault:rewrite:${index}:${nestedIndex}}}`)
        }))
      }
    } as unknown as Parameters<typeof formatSyncSkillsResult>[0];
    const compact = formatSyncSkillsResult(oversized);
    if (compact.mode !== "apply" || !("applied" in compact) || !("imports" in compact.applied)) {
      throw new Error("expected compact push sync apply result");
    }
    const collectionNames = [
      "adoptions",
      "imports",
      "acceptedContributions",
      "queued",
      "refreshLocal",
      "secretExtractions",
      "secretRewrites",
      "receiptIds"
    ] as const;
    const appliedProjection = compact.applied as unknown as {
      [K in (typeof collectionNames)[number]]: unknown[];
    } & {
      collectionCounts: Record<(typeof collectionNames)[number], { total: number; returned: number; omitted: number }>;
      secretExtractions: Array<{ extractedCount: number; placeholdersOmitted: number }>;
      secretRewrites: Array<{ placeholders: string[]; placeholdersOmitted: number }>;
      refreshLocal: Array<{
        entriesReturned: number;
        entriesOmitted: number;
        written: string[];
        skipped: string[];
        errors: Array<{ path: string; message: string }>;
        collectionCounts: Record<"written" | "skipped" | "errors", { total: number; returned: number; omitted: number }>;
      }>;
    };
    const totalReturned = collectionNames.reduce((sum, name) => sum + appliedProjection[name].length, 0);
    expect(totalReturned).toBe(100);
    expect(appliedProjection).toMatchObject({ itemLimit: 100, itemsReturned: 100, itemsOmitted: 1_100 });
    for (const name of collectionNames) {
      expect(appliedProjection.collectionCounts[name]).toEqual({
        total: 150,
        returned: appliedProjection[name].length,
        omitted: 150 - appliedProjection[name].length
      });
    }
    expect(appliedProjection.secretExtractions[0]).toMatchObject({ extractedCount: 25, placeholdersOmitted: 5 });
    expect(appliedProjection.secretRewrites[0]).toMatchObject({ placeholdersOmitted: 5 });
    expect(appliedProjection.secretRewrites[0]?.placeholders).toHaveLength(20);
    const compactRefresh = appliedProjection.refreshLocal[0]!;
    expect(compactRefresh).toMatchObject({ entriesReturned: 20, entriesOmitted: 55 });
    expect(compactRefresh.written.length + compactRefresh.skipped.length + compactRefresh.errors.length).toBe(20);
    expect(compactRefresh.collectionCounts).toEqual({
      written: { total: 25, returned: compactRefresh.written.length, omitted: 25 - compactRefresh.written.length },
      skipped: { total: 25, returned: compactRefresh.skipped.length, omitted: 25 - compactRefresh.skipped.length },
      errors: { total: 25, returned: compactRefresh.errors.length, omitted: 25 - compactRefresh.errors.length }
    });
    expect(JSON.stringify(compact)).not.toContain("BODY_SENTINEL_REWRITE");
    expect(JSON.stringify(compact)).not.toContain("BODY_SENTINEL_REFRESH");
    expect(JSON.stringify(compact)).not.toContain("BODY_SENTINEL_PUSH_BUDGET");
    expect(JSON.stringify(compact)).not.toMatch(bodyBearingKeys);
  });

  // autoskill-0912 (L3 §5): the nudge must name the flag that converges the drift it reports, and
  // say what that flag does — `sync-skills` has six orthogonal booleans and the old copy named one
  // without explaining it. One verb, one remedy, correct plural.
  it("names the one flag that converges local drift, and what it converges", () => {
    expect(renderSkillSyncDriftNudge(2)).toBe(
      "skill drift detected: 2 local changes — `hub sync-skills` previews what would move; `hub sync-skills --apply` converges your local edits into the hub, and nothing else does"
    );
    expect(renderSkillSyncDriftNudge(1)).toContain("1 local change —");
    // One verb only: the line must not send the model hunting through the other five booleans.
    for (const flag of ["--pull", "--acceptLocal", "--adoptUnmanaged", "--extractSecrets", "--rewriteLocal"]) {
      expect(renderSkillSyncDriftNudge(3)).not.toContain(flag);
    }
  });

  it("SessionStart drift probe writes only the manifest cache", () => {
    const home = tempHome();
    const skillDir = writeSkill(home, ".hermes/skills/ops/probe-skill");
    const before = readFileSync(join(skillDir, "SKILL.md"), "utf8");
    const result = probeSkillSyncDrift({ homeDir: home, surface: "hermes" });
    expect(result).toMatchObject({ drifted: true, changes: 1 });
    expect(readFileSync(join(skillDir, "SKILL.md"), "utf8")).toBe(before);
    expect(readdirSync(join(home, ".serai"))).toEqual(["skill-sync-manifest.hermes.json"]);
  });

  it("keeps SessionStart drift manifests isolated per surface", () => {
    const home = tempHome();
    writeSkill(home, ".hermes/skills/ops/hermes-skill");
    writeSkill(home, ".agents/skills/codex-skill");

    const hermesFirst = probeSkillSyncDrift({ homeDir: home, surface: "hermes" });
    const codexFirst = probeSkillSyncDrift({ homeDir: home, surface: "codex" });

    expect(hermesFirst).toMatchObject({ drifted: true, changes: 1 });
    expect(codexFirst).toMatchObject({ drifted: true, changes: 1 });
    expect(hermesFirst.manifestPath).not.toBe(codexFirst.manifestPath);
    expect(probeSkillSyncDrift({ homeDir: home, surface: "hermes" })).toMatchObject({ drifted: false, changes: 0 });
    expect(probeSkillSyncDrift({ homeDir: home, surface: "codex" })).toMatchObject({ drifted: false, changes: 0 });
  });

  it("--pull plans and materializes hub skills into the requested surface root", async () => {
    const home = tempHome();
    const dryRun = await runSyncSkillsCommand({
      workspaceId: "ws_demo",
      projectId: "proj_serai",
      actorId: "agent_codex",
      homeDir: home,
      surface: "codex",
      pull: true,
      apply: false,
      now: "2026-06-11T00:00:00.000Z"
    });
    expect(dryRun.mode).toBe("plan");
    expect(dryRun.direction).toBe("pull");
    if (dryRun.mode !== "plan" || dryRun.direction !== "pull") throw new Error("expected pull plan result");
    const materialize = dryRun.plan.items.find((item) => item.action === "materialize-new");
    expect(materialize?.sourcePath.startsWith(join(home, ".agents", "skills"))).toBe(true);
    expect(existsSync(materialize!.sourcePath)).toBe(false);
    const compactDryRun = formatSyncSkillsResult(dryRun);
    expect(compactDryRun.direction).toBe("pull");
    expect(compactDryRun.plan.items[0]).toEqual(expect.objectContaining({
      id: expect.stringMatching(/^pull_[a-f0-9]{24}$/),
      action: expect.any(String),
      findings: []
    }));
    const persistedLedger = {
      ...dryRun,
      plan: {
        ...dryRun.plan,
        items: dryRun.plan.items.map((item, index) => index === 0 ? {
          ...item,
          ledger: {
            id: "2bb1882a-c273-40f0-b075-518ce63ef11f",
            workspaceId: dryRun.plan.workspaceId,
            projectId: dryRun.plan.projectId,
            scope: "project" as const,
            surface: item.surface,
            rootPath: item.rootPath,
            slug: item.slug,
            contentSha: item.contentSha,
            lastSyncedAt: "2026-06-10T00:00:00.000Z",
            status: "hub-changed" as const,
            createdAt: "2026-06-10T00:00:00.000Z",
            updatedAt: "2026-06-10T00:00:00.000Z"
          }
        } : item)
      }
    };
    const persistedCompact = formatSyncSkillsResult(persistedLedger);
    expect(persistedCompact.plan.items[0]?.id).toBe(compactDryRun.plan.items[0]?.id);
    expect(persistedCompact.plan.items[0]?.id).toMatch(/^pull_[a-f0-9]{24}$/);
    expect(persistedCompact.plan.items[0]?.id).not.toBe("2bb1882a-c273-40f0-b075-518ce63ef11f");
    expect(JSON.stringify(compactDryRun)).not.toMatch(bodyBearingKeys);
    expect(JSON.stringify(formatSyncSkillsResult(dryRun, true))).toMatch(/"hubBody"\s*:/);

    const applied = await runSyncSkillsCommand({
      workspaceId: "ws_demo",
      projectId: "proj_serai",
      actorId: "agent_codex",
      homeDir: home,
      surface: "codex",
      pull: true,
      apply: true,
      now: "2026-06-11T00:00:00.000Z"
    });
    expect(applied.mode).toBe("apply");
    expect(applied.direction).toBe("pull");
    if (applied.mode !== "apply" || applied.direction !== "pull") throw new Error("expected pull apply result");
    expect(applied.applied.writes.length).toBeGreaterThan(0);
    expect(applied.writtenPaths).toEqual(applied.applied.writes.map((write) => write.sourcePath));
    expect(applied.writtenPaths.every((path) => existsSync(path))).toBe(true);
    const compactApplied = formatSyncSkillsResult(applied);
    if (compactApplied.mode !== "apply" || !("applied" in compactApplied) || !("writes" in compactApplied.applied)) {
      throw new Error("expected compact pull apply result");
    }
    expect(compactApplied.note).toMatch(/^Apply mode/);
    expect(compactApplied.applied).toMatchObject({
      itemLimit: 100,
      summary: expect.objectContaining({ writes: expect.any(Number), receipts: expect.any(Number) })
    });
    expect(JSON.stringify(compactApplied)).not.toMatch(bodyBearingKeys);

    const pullPlanItem = applied.plan.items[0]!;
    const oversized = {
      ...applied,
      applied: {
        ledger: 600,
        writes: Array.from({ length: 150 }, (_, index) => ({ slug: `write-${index}`, surface: "codex", sourcePath: `/fixture/${index}/SKILL.md`, contentSha: `sha-${index}` })),
        conflicts: Array.from({ length: 150 }, (_, index) => ({
          ...pullPlanItem,
          slug: `conflict-${index}`,
          action: "conflict",
          bothBodies: { local: "BODY_SENTINEL_PULL_BUDGET", hub: "BODY_SENTINEL_PULL_BUDGET" }
        })),
        noop: Array.from({ length: 150 }, (_, index) => ({
          ...pullPlanItem,
          slug: `noop-${index}`,
          action: "noop",
          hubBody: "BODY_SENTINEL_PULL_BUDGET"
        })),
        receipts: Array.from({ length: 150 }, (_, index) => ({ id: `pull-receipt-${index}`, body: "BODY_SENTINEL_PULL_BUDGET" }))
      }
    } as unknown as Parameters<typeof formatSyncSkillsResult>[0];
    const oversizedCompact = formatSyncSkillsResult(oversized);
    if (oversizedCompact.mode !== "apply" || !("direction" in oversizedCompact) || oversizedCompact.direction !== "pull") {
      throw new Error("expected compact pull sync apply result");
    }
    const pullCollectionNames = ["writes", "conflicts", "noop", "receiptIds"] as const;
    expect(pullCollectionNames.reduce((sum, name) => sum + oversizedCompact.applied[name].length, 0)).toBe(100);
    expect(oversizedCompact.applied).toMatchObject({ itemLimit: 100, itemsReturned: 100, itemsOmitted: 500 });
    for (const name of pullCollectionNames) {
      expect(oversizedCompact.applied.collectionCounts[name]).toEqual({
        total: 150,
        returned: oversizedCompact.applied[name].length,
        omitted: 150 - oversizedCompact.applied[name].length
      });
    }
    expect(JSON.stringify(oversizedCompact)).not.toContain("BODY_SENTINEL_PULL_BUDGET");
    expect(JSON.stringify(oversizedCompact)).not.toMatch(bodyBearingKeys);
    const firstWrite = applied.applied.writes[0]!;
    expect(firstWrite.sourcePath.startsWith(join(home, ".agents", "skills"))).toBe(true);
    expect(readFileSync(firstWrite.sourcePath, "utf8").length).toBeGreaterThan(0);
  });

  it("materializes only workspace-global Hub skills into the dedicated Hermes external root", async () => {
    const home = tempHome();
    ensureGlobalHubSkillFixture();
    const dryRun = await runHermesHubGlobalSkillPull({
      workspaceId: "ws_demo",
      projectId: "proj_serai",
      actorId: "agent_hermes",
      homeDir: home,
      apply: false,
      now: "2026-07-21T00:00:00.000Z"
    });
    expect(dryRun.direction).toBe("pull");
    expect(dryRun.plan.projectId).toBeUndefined();
    const materialized = dryRun.plan.items.filter((item) => item.action === "materialize-new");
    expect(materialized.length).toBeGreaterThan(0);
    expect(materialized.every((item) => item.sourcePath.startsWith(`${hermesHubSkillsRoot(home)}/`))).toBe(true);
    expect(materialized.every((item) => !item.sourcePath.startsWith(join(home, ".hermes", "skills")))).toBe(true);
    expect(materialized.map((item) => item.slug)).not.toContain("serai-agent-bootstrap");
    expect(materialized.map((item) => item.slug)).not.toContain("serai-skill-forge");

    const applied = await runHermesHubGlobalSkillPull({
      workspaceId: "ws_demo",
      projectId: "proj_serai",
      actorId: "agent_hermes",
      homeDir: home,
      apply: true,
      now: "2026-07-21T00:00:00.000Z"
    });
    expect(applied.mode).toBe("apply");
    if (applied.mode !== "apply") throw new Error("expected Hermes global pull apply result");
    if (!("writes" in applied.applied) || !applied.applied.writes) throw new Error("expected Hermes pull writes");
    expect(applied.applied.writes.length).toBeGreaterThan(0);
    expect(applied.applied.writes.every((write) => write.sourcePath.startsWith(`${hermesHubSkillsRoot(home)}/`))).toBe(true);
    expect(existsSync(join(hermesHubSkillsRoot(home), "serai-agent-bootstrap", "SKILL.md"))).toBe(false);
    const pushPlan = await runSyncSkillsCommand({
      workspaceId: "ws_demo",
      projectId: "proj_serai",
      actorId: "agent_hermes",
      homeDir: home,
      surface: "hermes",
      apply: false,
      now: "2026-07-21T00:00:00.000Z"
    });
    expect(pushPlan.plan.items.map((item) => item.slug)).not.toContain("global-materialization-fixture");
  });

  it.each(["archived", "deprecated"] as const)("removes an unchanged Hub-owned Hermes skill after it becomes %s", async (status) => {
    const home = tempHome();
    const slug = ensureGlobalHubSkillFixture();
    await runHermesHubGlobalSkillPull({
      workspaceId: "ws_demo",
      actorId: "agent_hermes",
      homeDir: home,
      apply: true,
      now: "2026-07-21T00:00:00.000Z"
    });
    const sourcePath = join(hermesHubSkillsRoot(home), slug, "SKILL.md");
    expect(existsSync(sourcePath)).toBe(true);
    const candidate = runtimeStore.snapshot().skills.find((skill) => skill.id === "skill_test_hermes_global_materialization")!;
    runtimeStore.appendSkillCandidate({ ...candidate, status, updatedAt: "2026-07-21T00:01:00.000Z" });

    const dryRun = await runHermesHubGlobalSkillPull({
      workspaceId: "ws_demo",
      actorId: "agent_hermes",
      homeDir: home,
      apply: false,
      now: "2026-07-21T00:02:00.000Z"
    });
    expect(dryRun.retiredRemovals).toEqual([{ slug, sourcePath, status }]);
    expect(existsSync(sourcePath)).toBe(true);

    const applied = await runHermesHubGlobalSkillPull({
      workspaceId: "ws_demo",
      actorId: "agent_hermes",
      homeDir: home,
      apply: true,
      now: "2026-07-21T00:03:00.000Z"
    });
    expect(applied.retiredRemovals).toEqual([{ slug, sourcePath, status }]);
    expect(existsSync(sourcePath)).toBe(false);
  });

  it("preserves a retired Hermes skill whose managed bytes were edited locally", async () => {
    const home = tempHome();
    const slug = ensureGlobalHubSkillFixture();
    await runHermesHubGlobalSkillPull({
      workspaceId: "ws_demo",
      actorId: "agent_hermes",
      homeDir: home,
      apply: true,
      now: "2026-07-21T00:00:00.000Z"
    });
    const sourcePath = join(hermesHubSkillsRoot(home), slug, "SKILL.md");
    writeFileSync(sourcePath, `${readFileSync(sourcePath, "utf8")}\n# operator edit\n`, "utf8");
    const candidate = runtimeStore.snapshot().skills.find((skill) => skill.id === "skill_test_hermes_global_materialization")!;
    runtimeStore.appendSkillCandidate({ ...candidate, status: "archived", updatedAt: "2026-07-21T00:01:00.000Z" });

    await expect(runHermesHubGlobalSkillPull({
      workspaceId: "ws_demo",
      actorId: "agent_hermes",
      homeDir: home,
      apply: true,
      now: "2026-07-21T00:02:00.000Z"
    })).rejects.toThrow(/changed since its last Hub sync/i);
    expect(existsSync(sourcePath)).toBe(true);
  });

  it("fails closed when a mutable Hermes-local skill collides with a Hub-owned external slug", async () => {
    const home = tempHome();
    const collision = ensureGlobalHubSkillFixture();
    writeSkill(home, `.hermes/skills/${collision}`);

    await expect(runHermesHubGlobalSkillPull({
      workspaceId: "ws_demo",
      projectId: "proj_serai",
      actorId: "agent_hermes",
      homeDir: home,
      apply: true,
      now: "2026-07-21T00:00:00.000Z"
    })).rejects.toThrow(new RegExp(`collision.*${collision}`, "i"));
    expect(existsSync(join(hermesHubSkillsRoot(home), collision, "SKILL.md"))).toBe(false);
  });

  it("detects Hermes collisions by frontmatter name across flat and category directories", async () => {
    for (const relativeRoot of [".hermes/skills/local-alias", ".hermes/skills/ops/local-alias"]) {
      const home = tempHome();
      const collision = ensureGlobalHubSkillFixture();
      writeSkill(home, relativeRoot, [
        "---",
        `name: ${collision}`,
        "description: Mutable local alias with a colliding runtime identity",
        "---",
        "",
        "# Local alias"
      ].join("\n"));

      await expect(runHermesHubGlobalSkillPull({
        workspaceId: "ws_demo",
        projectId: "proj_serai",
        actorId: "agent_hermes",
        homeDir: home,
        apply: true,
        now: "2026-07-21T00:00:00.000Z"
      })).rejects.toThrow(new RegExp(`collision.*${collision}`, "i"));
      expect(existsSync(join(hermesHubSkillsRoot(home), collision, "SKILL.md"))).toBe(false);
    }
  });

  it("rejects a symlinked Hub-owned Hermes materialization root", async () => {
    const home = tempHome();
    const outside = join(home, "outside-hermes-hub-root");
    mkdirSync(outside, { recursive: true });
    mkdirSync(join(home, ".serai", "materialized", "hermes"), { recursive: true });
    symlinkSync(outside, hermesHubSkillsRoot(home));

    await expect(runHermesHubGlobalSkillPull({
      workspaceId: "ws_demo",
      projectId: "proj_serai",
      actorId: "agent_hermes",
      homeDir: home,
      apply: true,
      now: "2026-07-21T00:00:00.000Z"
    })).rejects.toThrow(/symlink/i);
  });

  it("rejects a symlinked final Hermes skill file without overwriting its target", async () => {
    const home = tempHome();
    const slug = ensureGlobalHubSkillFixture();
    const candidate = runtimeStore.snapshot().skills.find((skill) => skill.name === slug)!;
    const original = candidate.draftContent ?? "";
    runtimeStore.appendSkillCandidate({
      ...candidate,
      draftContent: `${candidate.draftContent ?? ""}\nUpdated for symlink guard.\n`,
      draftManifest: { ...(candidate.draftManifest ?? {}), version: 1 },
      updatedAt: "2026-07-21T00:01:00.000Z"
    });
    const outside = join(home, "operator-owned-skill.md");
    writeFileSync(outside, original, "utf8");
    const skillDir = join(hermesHubSkillsRoot(home), slug);
    mkdirSync(skillDir, { recursive: true });
    symlinkSync(outside, join(skillDir, "SKILL.md"));

    await expect(runHermesHubGlobalSkillPull({
      workspaceId: "ws_demo",
      projectId: "proj_serai",
      actorId: "agent_hermes",
      homeDir: home,
      apply: true,
      now: "2026-07-21T00:00:00.000Z"
    })).rejects.toThrow(/symlink target/i);
    expect(readFileSync(outside, "utf8")).toBe(original);
  });
});

describe("skill drift probe — content-hash fingerprint (ctx-v3 T6.1)", () => {
  // Establishes the baseline manifest for `home`/`surface` and asserts the first probe
  // treats the fresh skill as one change (empty prior manifest).
  // Regression: the flowly surface installs managed skills under the active profile but
  // fingerprintManifest never scanned that root, so every Flowly skill edit read as clean.
  it("detects drift in the flowly profile's managed skills", () => {
    const home = tempHome();
    const dir = writeSkill(home, ".flowly/skills/flowly-skill", "# Skill\n\nv1\n");

    const first = probeSkillSyncDrift({ homeDir: home, surface: "flowly" });
    expect(first).toMatchObject({ drifted: true, changes: 1 });
    expect(probeSkillSyncDrift({ homeDir: home, surface: "flowly" })).toMatchObject({ drifted: false, changes: 0 });

    writeFileSync(join(dir, "SKILL.md"), "# Skill\n\nv2 changed\n", "utf8");
    expect(probeSkillSyncDrift({ homeDir: home, surface: "flowly" })).toMatchObject({ drifted: true, changes: 1 });
  });

  function baseline(home: string, surface: "codex" | "hermes" = "codex"): string {
    const first = probeSkillSyncDrift({ homeDir: home, surface });
    expect(first).toMatchObject({ drifted: true, changes: 1 });
    return first.manifestPath;
  }

  it("detects a content edit that preserves both size and mtime", () => {
    const home = tempHome();
    // Equal byte length so the old size:mtime fingerprint would see no size delta.
    const bodyA = "# Skill\n\nAAAAAAAA\n";
    const bodyB = "# Skill\n\nBBBBBBBB\n";
    expect(bodyA.length).toBe(bodyB.length);
    const dir = writeSkill(home, ".agents/skills/hash-skill", bodyA);
    const skillFile = join(dir, "SKILL.md");

    baseline(home);
    const original = statSync(skillFile);

    // Different bytes, identical size, and we pin mtime back to the original value.
    writeFileSync(skillFile, bodyB, "utf8");
    utimesSync(skillFile, original.atime, original.mtime);
    const after = statSync(skillFile);
    // The old fingerprint was `${size}:${Math.round(mtimeMs)}`; assert it is byte-for-byte
    // identical here (fs mtime has sub-ms jitter, but the rounded value is unchanged), so
    // the v1 heuristic would have seen no drift at all — that is the defect being fixed.
    const v1Fingerprint = (s: typeof after) => `${s.size}:${Math.round(s.mtimeMs)}`;
    expect(v1Fingerprint(after)).toBe(v1Fingerprint(original));

    // The whole point of the fix: identical size + mtime, different content IS drift.
    const drift = probeSkillSyncDrift({ homeDir: home, surface: "codex" });
    expect(drift).toMatchObject({ drifted: true, changes: 1 });
  });

  it("does not report drift for a byte-identical rewrite with a changed mtime", () => {
    const home = tempHome();
    const body = "# Skill\n\nstable bytes\n";
    const dir = writeSkill(home, ".agents/skills/touch-skill", body);
    const skillFile = join(dir, "SKILL.md");

    baseline(home);

    // Rewrite the exact same bytes, then bump mtime forward — a touch/rebuild.
    writeFileSync(skillFile, body, "utf8");
    const bumped = new Date(statSync(skillFile).mtimeMs + 60_000);
    utimesSync(skillFile, bumped, bumped);

    // Same bytes → same hash → no drift, even though the old fingerprint would flag mtime.
    const drift = probeSkillSyncDrift({ homeDir: home, surface: "codex" });
    expect(drift).toMatchObject({ drifted: false, changes: 0 });
  });

  it("computeSkillSyncDrift is pure — it leaves the stored manifest untouched", () => {
    const home = tempHome();
    const dir = writeSkill(home, ".agents/skills/pure-skill", "# Skill\n\nv1\n");
    const skillFile = join(dir, "SKILL.md");

    const manifestFile = baseline(home);
    const manifestBefore = readFileSync(manifestFile, "utf8");

    // Change the skill so a probe would otherwise rewrite the manifest.
    writeFileSync(skillFile, "# Skill\n\nv2 changed\n", "utf8");

    const report = computeSkillSyncDrift({ homeDir: home, surface: "codex" });
    expect(report).toMatchObject({ drifted: true, changes: 1 });
    // Core computed drift and returned the next fingerprint set, but wrote nothing.
    expect(report.next.length).toBe(1);
    expect(readFileSync(manifestFile, "utf8")).toBe(manifestBefore);
  });

  it("wrapper probe reports a change once, then the next probe is clean", () => {
    const home = tempHome();
    const dir = writeSkill(home, ".agents/skills/once-skill", "# Skill\n\nv1\n");
    const skillFile = join(dir, "SKILL.md");

    baseline(home);
    writeFileSync(skillFile, "# Skill\n\nv2\n", "utf8");

    expect(probeSkillSyncDrift({ homeDir: home, surface: "codex" })).toMatchObject({ drifted: true, changes: 1 });
    // Manifest was committed with the v2 hash, so the very next probe reports clean.
    expect(probeSkillSyncDrift({ homeDir: home, surface: "codex" })).toMatchObject({ drifted: false, changes: 0 });
  });

  it("migrates a legacy size:mtime manifest — counts once, then rewrites to hash format", () => {
    const home = tempHome();
    writeSkill(home, ".agents/skills/legacy-skill", "# Skill\n\nstable\n");

    const manifestFile = baseline(home);
    // Downgrade the committed manifest to the pre-upgrade v1 shape (size:mtime, no hash),
    // keeping the same paths so the probe matches them by path but cannot compare hashes.
    const v2 = JSON.parse(readFileSync(manifestFile, "utf8")) as Array<{ path: string; hash: string }>;
    expect(v2.every((entry) => typeof entry.hash === "string")).toBe(true);
    const legacy = v2.map((entry) => ({ path: entry.path, size: 123, mtimeMs: 1000 }));
    writeFileSync(manifestFile, JSON.stringify(legacy, null, 2), "utf8");

    // First post-upgrade probe: legacy entries have no hash → changed exactly once.
    expect(probeSkillSyncDrift({ homeDir: home, surface: "codex" })).toMatchObject({ drifted: true, changes: 1 });
    // Manifest is now v2 hash format, so the next probe is clean (no perpetual drift).
    const migrated = JSON.parse(readFileSync(manifestFile, "utf8")) as Array<{ path: string; hash?: string }>;
    expect(migrated.every((entry) => typeof entry.hash === "string")).toBe(true);
    expect(probeSkillSyncDrift({ homeDir: home, surface: "codex" })).toMatchObject({ drifted: false, changes: 0 });
  });
});
