import { afterAll, afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import {
  assertDeclaredNoSkillReason,
  CROSS_ACTOR_RECOMMENDATION_TOOL_NAME,
  createDemoDataset,
  createReceipt,
  createSkillCandidate,
  createResourceMarking,
  createSkillForgeObservation,
  defaultSkillForgeEmbeddingProvider,
  DEFAULT_CODEX_FLEET_PROVIDER_ADAPTER,
  DECLARED_NO_SKILL_REASON_MIN_LENGTH,
  DECLARED_NO_SKILL_REASON_SHAPE,
  InMemoryHubStore,
  LEGACY_SESSIONLESS_NO_SKILL_REASON,
  recordSkillForgeEvaluationAction,
  SKILL_CLOSEOUT_UNAVAILABLE_CODES,
  SKILL_CLOSEOUT_UNAVAILABLE_EXPLANATIONS,
  RemoteEmbeddingProvider,
  sha256,
  skillForgeRemoteEmbeddingInputVersion,
  skillForgeEmbeddingDimensions,
  skillForgeEmbeddingMetadata,
  skillForgeRemoteEmbeddingProviderName,
  skillViewEvidence,
  type ImportSurface,
  type SkillCandidate,
  type SkillUsageRecord
} from "@serai/core";
import { handleSkillsCommand, type SkillsCommandInput } from "../src/handlers/skills.js";
import { handleDelegationCommand } from "../src/handlers/delegation.js";
import { buildCommandHelpPayload, renderCommandHelp } from "../src/cli-help.js";
import { asCliProblem } from "../src/cli-problem.js";
import { executeWithHonestWrites } from "../src/dispatch/honest-writes.js";
import { flushStoreUnlessFinalized } from "../src/handlers/scratchpad.js";

// Obvious placeholder secret for exercising auth plumbing — not a real credential.
const FAKE_REMOTE_KEY = "sk-FAKE_TEST_TOKEN_xxxxxxxxxxxxxxxxxxxxx";

const WS = "ws_demo";
const PROJECT = "proj_serai";
const ACTOR = "agent_codex";
const SEMANTIC_ONLY_QUERY = "quasar reliquary zephyr";

function semanticEmbeddingFor(text: string) {
  return {
    embedding: defaultSkillForgeEmbeddingProvider.embedText(text),
    embeddingMetadata: skillForgeEmbeddingMetadata({
      provider: defaultSkillForgeEmbeddingProvider.name,
      model: defaultSkillForgeEmbeddingProvider.model,
      inputVersion: defaultSkillForgeEmbeddingProvider.inputVersion,
      dims: skillForgeEmbeddingDimensions
    })
  };
}


// CD-12: every fixture home this file materializes is registered here and removed when the
// file finishes. `input()` mints one per call, so an unswept run leaked dozens of
// `serai-skills-handler-*` directories into TMPDIR — which is not always a throwaway path.
const tempDirs: string[] = [];

function makeTempDir(prefix: string): string {
  const dir = mkdtempSync(join(tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
}

afterAll(() => {
  for (const dir of tempDirs.splice(0)) {
    rmSync(dir, { recursive: true, force: true });
  }
});

function writeLocalSkill(homeDir: string, slug: string, body: string): void {
  const dir = join(homeDir, ".agents", "skills", slug);
  mkdirSync(dir, { recursive: true });
  writeFileSync(join(dir, "SKILL.md"), body, "utf8");
}

function skill(overrides: Partial<Parameters<typeof createSkillCandidate>[0]> = {}): SkillCandidate {
  return createSkillCandidate({
    workspaceId: WS,
    projectId: PROJECT,
    name: "Deploy Check",
    description: "Verify deploy state before reporting.",
    triggerReason: "Repeated deploy verification.",
    status: "active",
    ...overrides
  });
}

function input(overrides: Partial<SkillsCommandInput>): SkillsCommandInput {
  const defaultFlags = { homeDir: makeTempDir("serai-skills-handler-home-") };
  const { flags: overrideFlags, ...rest } = overrides;
  return {
    command: "skill-list",
    flags: { ...defaultFlags, ...(overrideFlags ?? {}) },
    runtimeStore: new InMemoryHubStore(createDemoDataset()),
    workspaceId: WS,
    projectId: PROJECT,
    actorId: ACTOR,
    argv: [],
    requireActorForCommand: (actorId, command) => {
      if (!actorId) throw new Error(`${command} requires an actor; pass --actor or use a bound agent token/surface.`);
      return actorId;
    },
    assertImportSurface: (value) => value as ImportSurface,
    persistSkillForgeEvaluation: (result) => result,
    flushRuntimeStore: async () => undefined,
    ...rest
  };
}

describe("handleSkillsCommand", () => {
  it("defaults sync-skills to a body-free plan and reserves the full plan for --verbose", async () => {
    const homeDir = makeTempDir("serai-sync-skills-handler-");
    writeLocalSkill(homeDir, "compact-plan", [
      "---",
      "name: compact plan",
      "description: Pins compact sync output",
      "---",
      "",
      "# Compact plan",
      "",
      "BODY_SENTINEL_SYNC_VERBOSE"
    ].join("\n"));
    const common = {
      command: "sync-skills" as const,
      flags: { homeDir, surface: "codex" },
      argv: ["--surface", "codex"]
    };

    const compact = await handleSkillsCommand(input(common));
    const verbose = await handleSkillsCommand(input({
      ...common,
      flags: { ...common.flags, verbose: true }
    }));

    expect(JSON.stringify(compact)).not.toContain("BODY_SENTINEL_SYNC_VERBOSE");
    expect(JSON.stringify(compact)).not.toMatch(/"(?:rawBody|localBody|hubBody|bothBodies|candidate)"\s*:/);
    expect(JSON.stringify(verbose)).toContain("BODY_SENTINEL_SYNC_VERBOSE");
    expect(JSON.stringify(verbose)).toMatch(/"candidate"\s*:/);
  });

  it("degrades transient sync-skills outages to an honest local drift report", async () => {
    const homeDir = makeTempDir("serai-sync-skills-degraded-");
    writeLocalSkill(homeDir, "outage-drift", [
      "---",
      "name: outage drift",
      "description: Local drift fallback fixture.",
      "---",
      "",
      "# Outage drift"
    ].join("\n"));
    const transient = Object.assign(new Error("connect ETIMEDOUT"), { code: "ETIMEDOUT" });

    const result = await handleSkillsCommand(input({
      command: "sync-skills",
      flags: { homeDir, apply: true },
      syncSkillsRunner: async () => { throw transient; }
    })) as {
      degraded: boolean;
      hubSideReconciliation: string;
      requested: { apply: boolean };
      localDrift: { drifted: boolean; changes: number; nudge?: string };
      note: string;
    };

    expect(result).toMatchObject({
      degraded: true,
      hubSideReconciliation: "deferred",
      requested: { apply: true },
      localDrift: { drifted: true, changes: 1 }
    });
    expect(result.localDrift.nudge).toContain("skill drift detected: 1 local change");
    expect(result.note).toContain("hub-side reconciliation deferred");
    expect(result.note).toContain("No hub-side apply was claimed");
  });

  it("does not hide non-transient sync-skills failures behind the local fallback", async () => {
    await expect(handleSkillsCommand(input({
      command: "sync-skills",
      flags: { homeDir: makeTempDir("serai-sync-skills-invalid-") },
      syncSkillsRunner: async () => { throw new Error("invalid sync contract"); }
    }))).rejects.toThrow("invalid sync contract");
  });

  it("renders scoped help for skill-get instead of the global flag dump", () => {
    const text = renderCommandHelp(buildCommandHelpPayload("skill-get", [
      { name: "json", description: "Emit JSON." },
      { name: "workspace", char: "w", description: "Workspace id." }
    ]));

    expect(text).toContain("Usage: hub skill-get [flags]");
    expect(text).toContain("hub skill-get --skillId serai-agent-bootstrap --json");
    expect(text).toContain("skill_not_found");
    expect(text).toContain("hub --help");
    expect(text).not.toContain("Flags (hub shares one global flag set");
    expect(text).not.toMatch(/^ {2}-w, --workspace/m);
  });

  it("lists project skills with query filtering", async () => {
    const dataset = createDemoDataset();
    dataset.skills = [
      skill({ id: "skill_deploy_check", name: "Deploy Check" }),
      skill({
        id: "skill_memory_import",
        name: "Memory Import",
        description: "Import durable memories.",
        triggerReason: "Repeated memory migration."
      })
    ];
    const runtimeStore = new InMemoryHubStore(dataset);

    const result = await handleSkillsCommand(input({
      command: "skill-list",
      flags: { query: "deploy" },
      runtimeStore
    })) as { skills: SkillCandidate[] };

    expect(result.skills.map((item) => item.id)).toEqual(["skill_deploy_check"]);
  });

  it("keeps a live canonical skill from being shadowed by its deprecated history", async () => {
    const dataset = createDemoDataset();
    const current = skill({
      id: "skill_exa_current",
      actorId: ACTOR,
      name: "exa-research",
      status: "candidate",
      draftContent: "# Exa Research\n\nCurrent candidate."
    });
    const deprecated = skill({
      id: "skill_exa_deprecated",
      actorId: ACTOR,
      name: "exa-research",
      status: "deprecated",
      draftContent: "# Exa Research\n\nHistorical body."
    });
    dataset.skills = [deprecated, current];
    const runtimeStore = new InMemoryHubStore(dataset);

    const listed = await handleSkillsCommand(input({
      command: "skill-list",
      flags: { query: "exa-research", full: true },
      runtimeStore
    })) as { skills: Array<{ id: string; status: string }> };
    const fetched = await handleSkillsCommand(input({
      command: "skill-get",
      flags: { name: "exa-research" },
      runtimeStore
    })) as { skill: { id: string; status: string } };

    expect(listed.skills).toEqual([expect.objectContaining({ id: current.id, status: "candidate" })]);
    expect(listed.skills[0]).not.toHaveProperty("body");
    expect(fetched.skill).toMatchObject({ id: current.id, status: "candidate" });
  });

  it("collapses targeted summaries toward the live lifecycle record", async () => {
    const runtimeStore = new InMemoryHubStore(createDemoDataset()) as InMemoryHubStore & {
      listSkillSummariesTargeted: () => Promise<Array<{
        id: string;
        name: string;
        slug: string;
        description: string;
        version: string;
        provenance: string;
        sourceOfTruth: "hub-store";
        scope: "project";
        status: "candidate" | "deprecated";
        bodySize: number;
        useCount: number;
      }>>;
    };
    const summary = {
      name: "exa-research",
      slug: "exa-research",
      description: "Research with Exa.",
      version: "0.1.0",
      provenance: "agent:hub-store",
      sourceOfTruth: "hub-store" as const,
      scope: "project" as const,
      bodySize: 100,
      useCount: 0
    };
    runtimeStore.listSkillSummariesTargeted = vi.fn(async () => [
      { ...summary, id: "skill_exa_deprecated", status: "deprecated" as const },
      { ...summary, id: "skill_exa_current", status: "candidate" as const }
    ]);

    const result = await handleSkillsCommand(input({
      command: "skill-list",
      flags: { query: "exa-research" },
      runtimeStore
    })) as { skills: Array<{ id: string; status: string }> };

    expect(result.skills).toEqual([expect.objectContaining({ id: "skill_exa_current", status: "candidate" })]);
  });

  it("gets a single skill by id and attributes a sessionless serve through the bounded actor fallback", async () => {
    const dataset = createDemoDataset();
    dataset.skills = [skill({ id: "skill_deploy_check", draftContent: "# Deploy Check\n\nRun the smoke gate." })];
    dataset.skillAttributionEvents = [];
    const runtimeStore = new InMemoryHubStore(dataset);

    const result = await handleSkillsCommand(input({
      command: "skill-get",
      flags: { skillId: "skill_deploy_check" },
      runtimeStore
    })) as { skill: { id: string; body?: string } };

    expect(result.skill.id).toBe("skill_deploy_check");
    expect(result.skill.body).toBe("# Deploy Check\n\nRun the smoke gate.");
    expect(runtimeStore.snapshot().skillAttributionEvents).toEqual([expect.objectContaining({
      sessionId: undefined,
      metadata: expect.objectContaining({
        actorId: ACTOR,
        applicationSource: "serve-boundary",
        sessionAttribution: "actor-bounded",
        sessionlessLookbackMs: 6 * 60 * 60 * 1_000,
        loaded: true,
        applied: false
      })
    })]);
  });

  it("gets an on-disk-only skill by slug with local-file metadata", async () => {
    const homeDir = makeTempDir("serai-local-skill-get-");
    const body = [
      "---",
      "name: serai-agent-bootstrap",
      "description: Router skill",
      "---",
      "",
      "# Router",
      "",
      "Use the router first."
    ].join("\n");
    writeLocalSkill(homeDir, "serai-agent-bootstrap", body);
    const dataset = createDemoDataset();
    dataset.skills = [];
    dataset.skillUsage = [];
    dataset.skillAttributionEvents = [];
    const runtimeStore = new InMemoryHubStore(dataset);

    const result = await handleSkillsCommand(input({
      command: "skill-get",
      flags: { name: "serai-agent-bootstrap", homeDir },
      runtimeStore
    })) as { skill: { name: string; body: string; contentHash: string; sourceOfTruth: string; sourcePath: string } };

    expect(result.skill).toMatchObject({
      name: "serai-agent-bootstrap",
      body,
      contentHash: sha256(body),
      sourceOfTruth: "local-file",
      sourcePath: join(homeDir, ".agents", "skills", "serai-agent-bootstrap", "SKILL.md")
    });
    expect(runtimeStore.snapshot().skillUsage).toEqual([]);
    expect(runtimeStore.snapshot().skillAttributionEvents).toEqual([]);
  });

  it("prefers the local materialized body and marks drift when hub-store content differs", async () => {
    const homeDir = makeTempDir("serai-local-skill-drift-");
    const localBody = [
      "---",
      "name: Deploy Check",
      "description: Local deploy check",
      "---",
      "",
      "# Deploy Check",
      "",
      "Local body is fresher."
    ].join("\n");
    writeLocalSkill(homeDir, "deploy-check", localBody);
    const dataset = createDemoDataset();
    dataset.skills = [skill({ id: "skill_deploy_check", draftContent: "# Deploy Check\n\nHub body is stale." })];
    dataset.skillUsage = [];
    dataset.skillAttributionEvents = [];
    const runtimeStore = new InMemoryHubStore(dataset);

    const result = await handleSkillsCommand(input({
      command: "skill-get",
      flags: { name: "deploy-check", homeDir },
      runtimeStore
    })) as { skill: { id: string; body: string; contentHash: string; sourceOfTruth: string; drift?: boolean } };

    expect(result.skill).toMatchObject({
      id: "skill_deploy_check",
      body: localBody,
      contentHash: sha256(localBody),
      sourceOfTruth: "local-file",
      drift: true
    });
    expect(runtimeStore.snapshot().skillUsage).toEqual([]);
    expect(runtimeStore.snapshot().skillAttributionEvents).toEqual([]);
  });

  it("lists the union of hub-store and materialized local skills", async () => {
    const homeDir = makeTempDir("serai-local-skill-list-");
    writeLocalSkill(homeDir, "serai-agent-bootstrap", [
      "---",
      "name: serai-agent-bootstrap",
      "description: Router skill",
      "---",
      "",
      "# Router"
    ].join("\n"));
    const dataset = createDemoDataset();
    dataset.skills = [skill({ id: "skill_deploy_check", name: "Deploy Check" })];

    const result = await handleSkillsCommand(input({
      command: "skill-list",
      flags: { homeDir },
      runtimeStore: new InMemoryHubStore(dataset)
    })) as { skills: Array<{ name: string; sourceOfTruth: string }> };

    expect(result.skills.map((item) => [item.name, item.sourceOfTruth])).toEqual([
      ["Deploy Check", "hub-store"],
      ["serai-agent-bootstrap", "local-file"]
    ]);
  });

  it("returns a structured skill_not_found error when skill-get misses", async () => {
    const runtimeStore = new InMemoryHubStore(createDemoDataset());

    const result = await handleSkillsCommand(input({
      command: "skill-get",
      flags: { skillId: "missing-local-skill" },
      runtimeStore
    })) as { error: { code: string; skill: string; hint: string } };

    expect(result).toEqual({
      error: {
        code: "skill_not_found",
        skill: "missing-local-skill",
        hint: "hub skill-find --query \"<your task>\" to search by intent; hub skill-list --json to enumerate; local file may exist at .agents/skills/<slug>/SKILL.md"
      }
    });
  });

  it("labels skill-list when the skills hydration facet degraded", async () => {
    const runtimeStore = new InMemoryHubStore(createDemoDataset()) as InMemoryHubStore & {
      lastHydrationDegrade?: { facets: string[]; at: string };
    };
    runtimeStore.lastHydrationDegrade = { facets: ["skills"], at: "2026-07-06T00:00:00.000Z" };

    const result = await handleSkillsCommand(input({
      command: "skill-list",
      runtimeStore
    })) as { degraded?: { facets: string[]; reason: string; retryHint: string } };

    expect(result.degraded).toEqual({
      facets: ["skills"],
      reason: "refresh_degraded",
      retryHint: "Retry after hub hydration recovers, or use a narrower skill-get when possible."
    });
  });

  it("labels skill-get miss when the skills hydration facet degraded", async () => {
    const runtimeStore = new InMemoryHubStore(createDemoDataset()) as InMemoryHubStore & {
      lastHydrationDegrade?: { facets: string[]; at: string };
    };
    runtimeStore.lastHydrationDegrade = { facets: ["skills"], at: "2026-07-06T00:00:00.000Z" };

    const result = await handleSkillsCommand(input({
      command: "skill-get",
      flags: { name: "missing-skill" },
      runtimeStore
    })) as { error: { code: string }; degraded?: { facets: string[]; reason: string; retryHint: string } };

    expect(result.error.code).toBe("skill_not_found");
    expect(result.degraded).toEqual({
      facets: ["skills"],
      reason: "refresh_degraded",
      retryHint: "Retry after hub hydration recovers, or use a narrower skill-get when possible."
    });
  });

  it("records forced-read evidence and one truthful serve-boundary checkpoint on skill-get", async () => {
    const dataset = createDemoDataset();
    dataset.skills = [skill({ id: "skill_deploy_check" })];
    dataset.skillAttributionEvents = [];
    const runtimeStore = new InMemoryHubStore(dataset);

    await handleSkillsCommand(input({
      command: "skill-get",
      flags: { skillId: "skill_deploy_check", session: "sess_cli" },
      runtimeStore
    }));

    const usage = runtimeStore.snapshot().skillUsage.find((record) => record.skillId === "skill_deploy_check");
    expect(usage?.viewCount).toBe(1);
    expect(skillViewEvidence(usage!)).toEqual([
      expect.objectContaining({ actorId: ACTOR, sessionId: "sess_cli" })
    ]);
    expect(runtimeStore.snapshot().skillAttributionEvents).toEqual([expect.objectContaining({
      skillId: "skill_deploy_check",
      eventKind: "load",
      sourceKind: "skill_read",
      sessionId: "sess_cli",
      metadata: expect.objectContaining({
        applicationSource: "serve-boundary",
        servePath: "skill-get",
        loaded: true,
        applied: false
      })
    })]);
  });

  it("skill-find returns lean matches without recording reads, usage, or attribution", async () => {
    const dataset = createDemoDataset();
    dataset.skills = [skill({
      id: "skill_deploy_check",
      name: "Deploy Check",
      draftContent: "# Deploy Check\n\nRun the deploy verifier before reporting."
    })];
    dataset.skillUsage = [];
    dataset.skillAttributionEvents = [];
    const runtimeStore = new InMemoryHubStore(dataset);

    const result = await handleSkillsCommand(input({
      command: "skill-find",
      flags: { query: "deploy verifier" },
      runtimeStore
    })) as { skills: Array<{ id: string; slug: string; useCount: number }> };

    // Discovery stays lean: summaries only, bodies load through skill-use.
    expect(result.skills.map((item) => item.id)).toEqual(["skill_deploy_check"]);
    expect(result.skills[0]).not.toHaveProperty("body");
    expect(runtimeStore.snapshot().skillUsage).toEqual([]);
    expect(runtimeStore.snapshot().skillAttributionEvents).toEqual([]);
  });

  it("skill-find stays summary-only even when --full is requested", async () => {
    const dataset = createDemoDataset();
    dataset.skills = [
      skill({
        id: "skill_deploy_check",
        name: "Deploy Check",
        draftContent: "# Deploy Check\n\nRun the deploy verifier before reporting."
      }),
      skill({
        id: "skill_deploy_recovery",
        name: "Deploy Recovery",
        draftContent: "# Deploy Recovery\n\nRecover a failed deploy verifier run."
      })
    ];
    dataset.skillAttributionEvents = [];
    const runtimeStore = new InMemoryHubStore(dataset);
    const result = await handleSkillsCommand(input({
      command: "skill-find",
      flags: {
        query: "deploy verifier",
        full: true
      },
      runtimeStore
    })) as { skills: Array<{ id: string }> };

    expect(result.skills).toHaveLength(2);
    expect(result.skills.every((item) => !("body" in item))).toBe(true);
    expect(runtimeStore.snapshot().skillAttributionEvents).toEqual([]);
  });

  it("keeps another seat's private skill out of CLI get, list, find, use, and semantic diagnostics", async () => {
    const dataset = createDemoDataset();
    const privateSkill = skill({
      id: "skill_cli_private_operator",
      actorId: ACTOR,
      name: "Private Operator Runbook",
      description: "Owner-only operating procedure.",
      triggerReason: "Private operator task.",
      draftContent: "# Private Operator Runbook\n\nNever expose this body cross-seat.",
      status: "active",
      ...semanticEmbeddingFor(SEMANTIC_ONLY_QUERY)
    });
    dataset.skills = [privateSkill];
    dataset.skillUsage = [];
    dataset.skillAttributionEvents = [];
    dataset.resourceMarkings.push(createResourceMarking({
      workspaceId: WS,
      projectId: PROJECT,
      resourceKind: "skill",
      resourceId: privateSkill.id,
      audience: "seat-private",
      seatOwnerId: "user_avenox",
      createdBy: ACTOR
    }));
    const runtimeStore = new InMemoryHubStore(dataset);
    const asReader = { runtimeStore, actorId: "agent_readonly" };

    const got = await handleSkillsCommand(input({
      ...asReader,
      command: "skill-get",
      flags: { skillId: privateSkill.id }
    })) as { error?: { code: string } };
    expect(got.error?.code).toBe("skill_not_found");

    const listed = await handleSkillsCommand(input({ ...asReader, command: "skill-list" })) as { skills: unknown[] };
    expect(listed.skills).toEqual([]);

    const found = await handleSkillsCommand(input({
      ...asReader,
      command: "skill-find",
      flags: { query: SEMANTIC_ONLY_QUERY }
    })) as { skills: unknown[]; semantic: Record<string, unknown> };
    expect(found.skills).toEqual([]);
    expect(found.semantic).toMatchObject({ candidateCount: 0 });
    expect(found.semantic).not.toHaveProperty("annCandidates");

    const used = await handleSkillsCommand(input({
      ...asReader,
      command: "skill-use",
      flags: { skillId: privateSkill.id }
    })) as { found: boolean };
    expect(used.found).toBe(false);
    expect(runtimeStore.snapshot().skillUsage).toEqual([]);
    expect(runtimeStore.snapshot().skillAttributionEvents).toEqual([]);
  });

  it("keeps a foreign candidate out of every CLI body-load surface without usage or attribution side effects", async () => {
    const bodySentinel = "CLI_FOREIGN_CANDIDATE_BODY_SENTINEL";
    const query = "foreign candidate body quasar";
    const dataset = createDemoDataset();
    const foreignCandidate = skill({
      id: "skill_cli_foreign_candidate",
      actorId: ACTOR,
      name: "Foreign Candidate Body",
      description: query,
      triggerReason: query,
      draftContent: `# Foreign Candidate\n\n${bodySentinel}`,
      status: "candidate",
      ...semanticEmbeddingFor(query)
    });
    dataset.skills = [foreignCandidate];
    dataset.skillUsage = [];
    dataset.skillAttributionEvents = [];
    const runtimeStore = new InMemoryHubStore(dataset);
    const asForeignViewer = { runtimeStore, actorId: "agent_readonly" };

    const responses = {
      get: await handleSkillsCommand(input({
        ...asForeignViewer,
        command: "skill-get",
        flags: { skillId: foreignCandidate.id }
      })),
      list: await handleSkillsCommand(input({
        ...asForeignViewer,
        command: "skill-list",
        flags: { full: true }
      })),
      find: await handleSkillsCommand(input({
        ...asForeignViewer,
        command: "skill-find",
        flags: { query }
      })),
      use: await handleSkillsCommand(input({
        ...asForeignViewer,
        command: "skill-use",
        flags: { query }
      }))
    } as const;

    expect(responses.get).toMatchObject({ error: { code: "skill_not_found" } });
    expect(responses.list).toMatchObject({ skills: [] });
    expect(responses.find).toMatchObject({ skills: [], semantic: { candidateCount: 0 } });
    expect(responses.use).toMatchObject({ found: false, attributionEvents: [] });
    expect(JSON.stringify(responses)).not.toContain(bodySentinel);
    expect(runtimeStore.snapshot().skillUsage).toEqual([]);
    expect(runtimeStore.snapshot().skillAttributionEvents).toEqual([]);
  });

  it("filters task:brief skill pointers by the READING actor, not the assignee", async () => {
    // SEC-1 caller-wiring pin: the brief renders to the caller, so the quarantine viewer must
    // be the reading actor. An assignee-keyed read would (a) go dark on unassigned tasks and
    // (b) hand the reader another user's pre-publication pointers.
    const dataset = createDemoDataset();
    dataset.skills = [
      skill({
        id: "skill_brief_owned_active",
        name: "queue retry owned ops",
        triggerReason: "retry queue backoff",
        actorId: ACTOR,
        status: "active"
      }),
      skill({
        id: "skill_brief_foreign_candidate",
        name: "queue retry foreign candidate",
        triggerReason: "retry queue backoff",
        actorId: "agent_readonly",
        status: "candidate"
      })
    ];
    const runtimeStore = new InMemoryHubStore(dataset);
    const briefInput = (taskId: string) => ({
      command: "task:brief",
      flags: { taskId, surface: "codex" },
      runtimeStore,
      workspaceId: WS,
      projectId: PROJECT,
      actorId: ACTOR,
      argv: ["node", "hub", "task:brief"],
      flushRuntimeStore: async () => {},
      refreshRuntimeStoreForPoll: async () => {}
    });

    const unassigned = runtimeStore.delegateTask({
      workspaceId: WS,
      projectId: PROJECT,
      actorId: ACTOR,
      surface: "codex",
      instructions: "fix the retry queue worker"
    });
    const unassignedBrief = await handleDelegationCommand(briefInput(unassigned.task.id)) as { brief: string };
    expect(unassignedBrief.brief).toContain(".agents/skills/queue-retry-owned-ops");
    expect(unassignedBrief.brief).not.toContain("queue-retry-foreign-candidate");

    const assignedForeign = runtimeStore.delegateTask({
      workspaceId: WS,
      projectId: PROJECT,
      actorId: ACTOR,
      surface: "codex",
      instructions: "fix the retry queue worker",
      assignedActorId: "agent_readonly",
      assignedSurface: "codex"
    });
    const assignedBrief = await handleDelegationCommand(briefInput(assignedForeign.task.id)) as { brief: string };
    expect(assignedBrief.brief).toContain(".agents/skills/queue-retry-owned-ops");
    expect(assignedBrief.brief).not.toContain("queue-retry-foreign-candidate");
  });

  it("skill-find returns a semantic-only ANN match with semantic basis and no usage side effects", async () => {
    const dataset = createDemoDataset();
    dataset.skills = [skill({
      id: "skill_semantic_only_find",
      name: "Atlas Route Manual",
      description: "Map crew handoffs without sharing query vocabulary.",
      triggerReason: "Coordinate review lanes with stable owners.",
      draftContent: "# Atlas Route Manual\n\nUse this when routing work across maintainers.",
      status: "active",
      ...semanticEmbeddingFor(SEMANTIC_ONLY_QUERY)
    })];
    dataset.skillUsage = [];
    dataset.skillAttributionEvents = [];
    const runtimeStore = new InMemoryHubStore(dataset);

    const result = await handleSkillsCommand(input({
      command: "skill-find",
      flags: { query: SEMANTIC_ONLY_QUERY },
      runtimeStore
    })) as { skills: Array<{ id: string; basis: string[]; score: number }> };

    expect(result.skills[0]).toMatchObject({
      id: "skill_semantic_only_find",
      basis: ["semantic"]
    });
    expect(result.skills[0]).not.toHaveProperty("body");
    expect(result.skills[0]!.score).toBeGreaterThan(0);
    expect(runtimeStore.snapshot().skillUsage).toEqual([]);
    expect(runtimeStore.snapshot().skillAttributionEvents).toEqual([]);
  });

  it("skill-find returns an ANN result that is outside the hydrated candidate snapshot", async () => {
    const dataset = createDemoDataset();
    dataset.skills = [skill({
      id: "skill_cli_ann_space_anchor",
      name: "Embedding Space Anchor",
      description: "Select the legacy embedding space for this regression.",
      triggerReason: "ANN test fixture.",
      ...semanticEmbeddingFor("embedding space anchor")
    })];
    dataset.skillUsage = [];
    dataset.skillAttributionEvents = [];
    const runtimeStore = new InMemoryHubStore(dataset);
    const annOnly = skill({
      id: "skill_cli_ann_outside_snapshot",
      name: "Atlas Route Manual",
      description: "Map crew handoffs without sharing query vocabulary.",
      triggerReason: "Coordinate review lanes with stable owners.",
      draftContent: "# Atlas Route Manual\n\nUse this when routing work across maintainers.",
      status: "active",
      ...semanticEmbeddingFor(SEMANTIC_ONLY_QUERY)
    });
    vi.spyOn(runtimeStore, "searchSkillsByEmbedding").mockResolvedValue([annOnly]);

    const result = await handleSkillsCommand(input({
      command: "skill-find",
      flags: { query: SEMANTIC_ONLY_QUERY },
      runtimeStore
    })) as { skills: Array<{ id: string; basis: string[] }> };

    expect(runtimeStore.snapshot().skills).not.toContainEqual(expect.objectContaining({ id: annOnly.id }));
    expect(result.skills[0]).toMatchObject({ id: annOnly.id, basis: ["semantic"] });
    expect(runtimeStore.snapshot().skillUsage).toEqual([]);
    expect(runtimeStore.snapshot().skillAttributionEvents).toEqual([]);
  });


  it("skill-use returns the full skill body, increments usage, and records load without claiming application", async () => {
    vi.useFakeTimers();
    vi.setSystemTime(new Date("2026-07-08T10:30:00.000Z"));
    const dataset = createDemoDataset();
    dataset.skills = [skill({
      id: "skill_deploy_check",
      name: "Deploy Check",
      draftContent: "# Deploy Check\n\nRun the deploy verifier before reporting."
    })];
    dataset.skillUsage = [{
      id: "usage_cli_deploy_check",
      workspaceId: WS,
      projectId: PROJECT,
      scope: "project",
      skillId: "skill_deploy_check",
      name: "Deploy Check",
      origin: "agent",
      lifecycleState: "active",
      agentCreated: true,
      pinned: false,
      viewCount: 4,
      useCount: 2,
      patchCount: 0,
      createdAt: "2026-07-01T00:00:00.000Z",
      updatedAt: "2026-07-01T00:00:00.000Z"
    } satisfies SkillUsageRecord];
    dataset.skillAttributionEvents = [];
    const runtimeStore = new InMemoryHubStore(dataset);

    const result = await handleSkillsCommand(input({
      command: "skill-use",
      flags: {
        skillId: "skill_deploy_check",
        session: "sess_cli_use",
        runId: "run_cli_use",
        intent: "load the deploy verifier before reporting"
      },
      runtimeStore
    })) as { skill: { id: string; body: string; useCount: number; lastUsedAt?: string }; attributionEvents: Array<{ id: string }> };

    expect(result.skill).toMatchObject({
      id: "skill_deploy_check",
      body: "# Deploy Check\n\nRun the deploy verifier before reporting.",
      useCount: 3,
      lastUsedAt: "2026-07-08T10:30:00.000Z"
    });
    const usage = runtimeStore.snapshot().skillUsage.find((record) => record.skillId === "skill_deploy_check");
    expect(usage).toMatchObject({
      skillId: "skill_deploy_check",
      useCount: 3,
      viewCount: 5,
      lastUsedAt: "2026-07-08T10:30:00.000Z"
    });
    expect(runtimeStore.snapshot().skillAttributionEvents).toEqual([expect.objectContaining({
      skillId: "skill_deploy_check",
      eventKind: "load",
      sourceKind: "hub_use_skill",
      sessionId: "sess_cli_use",
      metadata: expect.objectContaining({
        actorId: ACTOR,
        intent: "load the deploy verifier before reporting",
        applicationSource: "serve-boundary",
        loaded: true,
        applied: false,
        rated: false
      })
    })]);
    expect(result.attributionEvents.map((event) => event.id)).toEqual(runtimeStore.snapshot().skillAttributionEvents.map((event) => event.id));
    vi.setSystemTime(new Date("2026-07-08T10:31:00.000Z"));
    const replay = await handleSkillsCommand(input({
      command: "skill-use",
      flags: { skillId: "skill_deploy_check", session: "sess_cli_use" },
      runtimeStore
    })) as { attributionEvents: Array<{ id: string }> };
    expect(replay.attributionEvents).toEqual([]);
    expect(runtimeStore.snapshot().skillAttributionEvents).toHaveLength(1);
  });

  it("skill-use and skill-apply read through an exact id missing from the hydrated snapshot", async () => {
    vi.useFakeTimers();
    vi.setSystemTime(new Date("2026-08-08T12:00:00.000Z"));
    const dataset = createDemoDataset();
    dataset.skills = [];
    dataset.skillUsage = [];
    dataset.skillAttributionEvents = [];
    dataset.receipts = [];
    const runtimeStore = new InMemoryHubStore(dataset) as InMemoryHubStore & {
      getSkillTargeted: (input: { requested: string }) => Promise<{ candidate?: SkillCandidate; summaries: unknown[] }>;
    };
    const target = skill({
      id: "00000000-0000-4000-8000-000000000101",
      name: "Exact Reachability Contract",
      draftContent: "# Exact Reachability Contract\n\nLoad by durable id."
    });
    runtimeStore.getSkillTargeted = vi.fn(async ({ requested }) => ({
      candidate: requested === target.id ? target : undefined,
      summaries: []
    }));

    const loaded = await handleSkillsCommand(input({
      command: "skill-use",
      flags: { skillId: target.id, session: "session_cli_targeted" },
      runtimeStore
    })) as { found: boolean; skill?: { id: string; body: string } };

    expect(loaded).toMatchObject({
      found: true,
      skill: { id: target.id, body: "# Exact Reachability Contract\n\nLoad by durable id." }
    });
    expect(runtimeStore.getSkillTargeted).toHaveBeenCalledWith(expect.objectContaining({ requested: target.id }));

    vi.setSystemTime(new Date("2026-08-08T12:01:00.000Z"));
    const workReceipt = runtimeStore.appendReceipt(createReceipt({
      workspaceId: WS,
      projectId: PROJECT,
      actorId: ACTOR,
      sessionId: "session_cli_targeted",
      toolName: "exec_command",
      riskLevel: "write",
      status: "executed",
      input: { cmd: "targeted skill canary" }
    }));
    runtimeStore.snapshot().skills = [];

    const applied = await handleSkillsCommand(input({
      command: "skill-apply",
      flags: { skillId: target.id, session: "session_cli_targeted", receiptId: workReceipt.id },
      runtimeStore
    })) as { recorded: boolean; skill: { id: string } };

    expect(applied).toMatchObject({ recorded: true, skill: { id: target.id } });
    expect(runtimeStore.getSkillTargeted).toHaveBeenCalledTimes(2);
  });

  it("skill-use read-through supplies lexical bodies when the hydration diet omits skills", async () => {
    const dataset = createDemoDataset();
    dataset.skills = [];
    dataset.skillUsage = [];
    dataset.skillAttributionEvents = [];
    const runtimeStore = new InMemoryHubStore(dataset) as InMemoryHubStore & {
      listSkillBodiesTargeted: () => Promise<{ candidates: SkillCandidate[] }>;
    };
    const target = skill({
      id: "00000000-0000-4000-8000-000000000102",
      name: "Receipt Evidence Contract",
      description: "Bind applications to executed receipt evidence.",
      draftContent: "# Receipt Evidence Contract\n\nRequire a later executed work receipt."
    });
    runtimeStore.listSkillBodiesTargeted = vi.fn(async () => ({ candidates: [target] }));

    const result = await handleSkillsCommand(input({
      command: "skill-use",
      flags: { query: "receipt evidence", session: "session_cli_targeted_query" },
      runtimeStore
    })) as { found: boolean; skill?: { id: string } };

    expect(result).toMatchObject({ found: true, skill: { id: target.id } });
    expect(runtimeStore.listSkillBodiesTargeted).toHaveBeenCalledWith(expect.objectContaining({ limit: 200 }));
  });

  it("skill-use resolves a semantic-only ANN match by query and stamps hub_use_skill attribution", async () => {
    vi.useFakeTimers();
    vi.setSystemTime(new Date("2026-07-08T10:31:00.000Z"));
    const dataset = createDemoDataset();
    dataset.skills = [skill({
      id: "skill_semantic_only_use",
      name: "Atlas Route Manual",
      description: "Map crew handoffs without sharing query vocabulary.",
      triggerReason: "Coordinate review lanes with stable owners.",
      draftContent: "# Atlas Route Manual\n\nUse this when routing work across maintainers.",
      status: "active",
      ...semanticEmbeddingFor(SEMANTIC_ONLY_QUERY)
    })];
    dataset.skillUsage = [];
    dataset.skillAttributionEvents = [];
    const runtimeStore = new InMemoryHubStore(dataset);

    const result = await handleSkillsCommand(input({
      command: "skill-use",
      flags: {
        query: SEMANTIC_ONLY_QUERY,
        session: "sess_cli_semantic_use",
        runId: "run_cli_semantic_use",
        intent: "load the semantic-only routing skill"
      },
      runtimeStore
    })) as { found: boolean; skill?: { id: string; body: string; useCount: number; lastUsedAt?: string }; attributionEvents: Array<{ id: string; sourceKind: string; eventKind: string; metadata?: Record<string, unknown> }> };

    expect(result.found).toBe(true);
    expect(result.skill).toMatchObject({
      id: "skill_semantic_only_use",
      body: "# Atlas Route Manual\n\nUse this when routing work across maintainers.",
      useCount: 1,
      lastUsedAt: "2026-07-08T10:31:00.000Z"
    });
    expect(result.attributionEvents).toEqual([expect.objectContaining({
      eventKind: "load",
      sourceKind: "hub_use_skill",
      metadata: expect.objectContaining({
        actorId: ACTOR,
        query: SEMANTIC_ONLY_QUERY,
        intent: "load the semantic-only routing skill"
      })
    })]);
    expect(runtimeStore.snapshot().skillAttributionEvents.map((event) => event.id)).toEqual(result.attributionEvents.map((event) => event.id));
  });

  it("skill-apply records a receipt-linked application only after a same-session load", async () => {
    vi.useFakeTimers();
    const dataset = createDemoDataset();
    dataset.skills = [skill({
      id: "skill_cli_apply",
      name: "Apply Me",
      status: "active",
      draftContent: "# Apply Me\n\nUse the same-session load evidence before recording application."
    })];
    dataset.skillUsage = [];
    dataset.skillAttributionEvents = [];
    dataset.receipts = [];
    const runtimeStore = new InMemoryHubStore(dataset);

    vi.setSystemTime(new Date("2026-08-06T12:00:00.000Z"));
    await handleSkillsCommand(input({
      command: "skill-use",
      flags: { skillId: "skill_cli_apply", session: "session_cli_apply" },
      runtimeStore
    }));
    vi.setSystemTime(new Date("2026-08-06T12:01:00.000Z"));
    const workReceipt = runtimeStore.appendReceipt(createReceipt({
      workspaceId: WS,
      projectId: PROJECT,
      actorId: ACTOR,
      sessionId: "session_cli_apply",
      toolName: "exec_command",
      riskLevel: "write",
      status: "executed",
      input: { cmd: "pnpm test" }
    }));

    const result = await handleSkillsCommand(input({
      command: "skill-apply",
      flags: {
        skillId: "skill_cli_apply",
        session: "session_cli_apply",
        receiptId: workReceipt.id,
        intent: "apply the test contract"
      },
      runtimeStore
    })) as { recorded: boolean; applicationEvent: { sourceKind: string; receiptIds: string[]; metadata?: Record<string, unknown> } };

    expect(result.recorded).toBe(true);
    expect(result.applicationEvent).toMatchObject({
      sourceKind: "tool_receipt",
      receiptIds: [workReceipt.id],
      metadata: expect.objectContaining({
        causalClaim: "actor-attested",
        workReceiptId: workReceipt.id
      })
    });
    expect(runtimeStore.snapshot().skillAttributionEvents.map((event) => event.eventKind)).toEqual(["load", "application"]);
    expect(runtimeStore.snapshot().skillAttributionEvents[0]?.metadata).toMatchObject({
      applicationSource: "serve-boundary",
      loaded: true,
      applied: false
    });
    expect(result.applicationEvent.metadata).not.toHaveProperty("applicationSource");
  });


  it("skill-apply answers an unknown skill with the skill_not_found code that skill-get uses", async () => {
    const dataset = createDemoDataset();
    dataset.skills = [];
    const runtimeStore = new InMemoryHubStore(dataset);
    const apply = handleSkillsCommand(input({
      command: "skill-apply",
      flags: { skillId: "skill_missing", session: "session_miss", receiptId: "receipt_miss" },
      runtimeStore
    }));
    await expect(apply).rejects.toMatchObject({ code: "skill_not_found", skill: "skill_missing" });
    const get = await handleSkillsCommand(input({
      command: "skill-get",
      argv: ["skill-get", "skill_missing"],
      flags: {},
      runtimeStore
    })) as { error: { code: string } };
    expect(get.error.code).toBe("skill_not_found");
  });

  // The CLI builds the failure envelope from the thrown error and runs its message through the
  // transient classifier. A miss that repeated the requested id let the id decide the verdict:
  // `--skillId fix-timeout-handling` came back as backend_unavailable / retryable, so a caller
  // keying on skill_not_found retried a miss that can never succeed.
  it.each([
    "fix-timeout-handling",
    "skill-503",
    "service unavailable",
    "ECONNRESET"
  ])("skill-apply keeps the miss for %s a non-retryable skill_not_found", async (skillId) => {
    const dataset = createDemoDataset();
    dataset.skills = [];
    const thrown = await handleSkillsCommand(input({
      command: "skill-apply",
      flags: { skillId, session: "session_miss", receiptId: "receipt_miss" },
      runtimeStore: new InMemoryHubStore(dataset)
    })).then(() => undefined, (error: unknown) => error);

    expect(asCliProblem(thrown)).toEqual({
      code: "skill_not_found",
      message: "Skill not found in scope.",
      skill: skillId,
      hint: expect.stringContaining("hub skill-find"),
      retryable: false
    });
  });

  it.each([
    ["another workspace", { workspaceId: "ws_other", projectId: "proj_other" }],
    ["another project of the same workspace", { projectId: "proj_other" }]
  ])("skill-apply answers a skill in %s exactly like an id that does not exist", async (_label, scope) => {
    const foreign = skill({ ...scope, name: "Foreign Skill" });
    const dataset = createDemoDataset();
    dataset.skills = [foreign];
    const problemFor = async (skillId: string) => asCliProblem(await handleSkillsCommand(input({
      command: "skill-apply",
      flags: { skillId, session: "session_miss", receiptId: "receipt_miss" },
      runtimeStore: new InMemoryHubStore(dataset)
    })).then(() => undefined, (error: unknown) => error));

    const outOfScope = await problemFor(foreign.id);
    const missing = await problemFor("skill_missing");
    expect(outOfScope).toEqual({ ...missing, skill: foreign.id });
    expect(outOfScope.code).toBe("skill_not_found");
  });

  it("emits a durable cross-actor recommendation receipt from skill-forge-aggregate (D5)", async () => {
    const dataset = createDemoDataset();
    dataset.skills = [];
    dataset.skillForgeClusters = [];
    dataset.receipts = [];
    const base = {
      workspaceId: WS,
      projectId: PROJECT,
      surface: "codex" as const,
      eventName: "Stop" as const,
      task: "shared cross actor deploy verify workflow",
      signalKinds: ["tool-sequence" as const],
      sourceReceiptIds: ["receipt_shared"]
    };
    dataset.skillForgeObservations = [
      { ...createSkillForgeObservation({ ...base, actorId: "agent_codex", sessionId: "session_a", toolName: "pnpm.test" }), id: "obs_c1", workflowFingerprint: "wf_shared", summary: "shared cross actor deploy verify harden pnpm.test", embedding: [1, 0] },
      { ...createSkillForgeObservation({ ...base, actorId: "agent_readonly", sessionId: "session_b", toolName: "pnpm.typecheck" }), id: "obs_c2", workflowFingerprint: "wf_shared", summary: "shared cross actor deploy verify harden pnpm.typecheck", embedding: [1, 0] },
      { ...createSkillForgeObservation({ ...base, actorId: "agent_readonly", sessionId: "session_b", toolName: "pnpm.build" }), id: "obs_c3", workflowFingerprint: "wf_shared", summary: "shared cross actor deploy verify harden pnpm.build", embedding: [1, 0] }
    ];
    const runtimeStore = new InMemoryHubStore(dataset);

    const result = await handleSkillsCommand(input({
      command: "skill-forge-aggregate",
      flags: { verbose: true },
      runtimeStore
    })) as { crossActorArtifacts: unknown[]; crossActorRecommendations: Array<{ clusterId: string }> };

    expect(result.crossActorRecommendations).toHaveLength(1);
    expect(result.crossActorArtifacts).toHaveLength(1);
    const receipts = runtimeStore.snapshot().receipts.filter((receipt) => receipt.toolName === CROSS_ACTOR_RECOMMENDATION_TOOL_NAME);
    expect(receipts).toHaveLength(1);
    expect(receipts[0]?.metadata?.verdict).toBeNull();
  });

  it("throws the command-specific validation error", async () => {
    await expect(handleSkillsCommand(input({
      command: "record-contribution",
      flags: {}
    }))).rejects.toThrow(/record-contribution requires --name and --content/);
  });

  /**
   * skr-p1-0905 SKR-19 — `hub skill-forge --noSkillReason` must apply the SAME floor as
   * `hub hook-stop --noSkillReason`.
   *
   * Wave 1 put the floor on the hook verb only, and both verbs run the one core
   * `declaredNoSkillReason` path, so the standalone verb was a way to write exactly the rows the
   * floor exists to keep out of `forge_action_events`: "n/a" recorded as a durable no-skill verdict.
   * Expectations here are derived from the core primitive the hook verb calls, never restated.
   */
  describe("skill-forge --noSkillReason floor (SKR-19)", () => {
    const REJECTED = [
      { name: "under the length floor", reason: "too short ok" },
      { name: "generic and short", reason: "nothing durable" },
      { name: "long enough but built only from generic words", reason: "no new reusable skill needed" },
      { name: "exactly one character under the floor", reason: "x".repeat(DECLARED_NO_SKILL_REASON_MIN_LENGTH - 1) }
    ] as const;

    type ForgeResponse = {
      decision: {
        action: string;
        noSkillReason?: string;
        evidence: Record<string, unknown> & {
          closeoutUnavailable?: { reasonCode?: string; explanation?: string; legacy?: boolean };
        };
      };
      recommendation: { suggestedAction: string };
    };

    async function forge(flags: Record<string, unknown>, runtimeStore?: InMemoryHubStore): Promise<ForgeResponse> {
      return await handleSkillsCommand(input({
        command: "skill-forge",
        flags: { surface: "codex", verbose: true, ...flags },
        ...(runtimeStore ? { runtimeStore } : {})
      })) as ForgeResponse;
    }

    it.each(REJECTED)("rejects the $name reason with the hook verb's own message", async (testCase) => {
      // The hook verb rejects the identical string through the same core primitive.
      expect(() => assertDeclaredNoSkillReason(testCase.reason)).toThrow(new RegExp(DECLARED_NO_SKILL_REASON_SHAPE));

      await expect(forge({ noSkillReason: testCase.reason }))
        .rejects.toThrow(new RegExp(DECLARED_NO_SKILL_REASON_SHAPE));
    });

    it("points a lane that cannot rate skills at the honest alternative instead", async () => {
      await expect(forge({ noSkillReason: "n/a" })).rejects.toThrow(/--skillCloseoutUnavailable/);
    });

    it("still records a real verdict verbatim", async () => {
      const reason = "Repaired one lane-specific fixture path; not reusable anywhere else.";

      const result = await forge({ noSkillReason: reason });

      expect(result.decision.noSkillReason).toBe(reason);
      expect(result.decision.action).toBe("record-no-skill");
      expect(result.decision.evidence.explicitNoSkillCloseout).toBe(true);
    });

    it("accepts a reason exactly at the floor, so the rejection is a boundary and not a mood", async () => {
      const atFloor = "reviewed;".padEnd(DECLARED_NO_SKILL_REASON_MIN_LENGTH, "x");
      expect(atFloor).toHaveLength(DECLARED_NO_SKILL_REASON_MIN_LENGTH);

      const result = await forge({ noSkillReason: atFloor });

      expect(result.decision.noSkillReason).toBe(atFloor);
      expect(result.decision.action).toBe("record-no-skill");
    });

    it("lets the legacy sessionless sentence through the floor so the bridge can reclassify it", async () => {
      // The floor must not reject what the legacy bridge is supposed to convert; rejecting here
      // would turn every in-flight fleet lane's closeout into a hard failure instead of a
      // deprecation.
      const result = await forge({ noSkillReason: LEGACY_SESSIONLESS_NO_SKILL_REASON });

      expect(result.decision.action).toBe("closeout-unavailable");
      expect(result.decision.action).not.toBe("record-no-skill");
      expect(result.decision.noSkillReason).toBeUndefined();
    });

    it("control: the same verb without the flag still reports the evaluator's derived reason", async () => {
      const result = await forge({});

      expect(result.decision.noSkillReason).toMatch(/No repeatable workflow/);
      expect(result.decision.evidence.explicitNoSkillCloseout).toBeUndefined();
    });
  });


  /**
   * skr-p1-0905 SKR-19 review finding 3 — `hub skill-forge --skillCloseoutUnavailable <code>`.
   *
   * `--skillCloseoutUnavailable` is a GLOBAL oclif flag, so it always PARSED on this verb and was
   * then silently dropped: the run exited 0 and recorded the evaluator's derived sentence as a
   * no-skill verdict. That made the floor's own remediation a trap — the rejection message tells an
   * agent to "use --skillCloseoutUnavailable <code>", and following it on this verb wrote exactly
   * the `forge_action_events` row the unavailable closeout exists to keep out.
   */
  describe("skill-forge --skillCloseoutUnavailable (SKR-19 finding 3)", () => {
    type ForgeCloseout = {
      decision: {
        action: string;
        noSkillReason?: string;
        evidence: Record<string, unknown> & {
          closeoutUnavailable?: { reasonCode?: string; explanation?: string; legacy?: boolean };
        };
      };
    };

    async function forgeUnavailable(flags: Record<string, unknown>): Promise<ForgeCloseout> {
      return await handleSkillsCommand(input({
        command: "skill-forge",
        flags: { surface: "codex", verbose: true, ...flags }
      })) as ForgeCloseout;
    }

    it.each(SKILL_CLOSEOUT_UNAVAILABLE_CODES)(
      "records %s as an unratable closeout instead of a derived no-skill verdict",
      async (code) => {
        const result = await forgeUnavailable({ skillCloseoutUnavailable: code });

        expect(result.decision.action).toBe("closeout-unavailable");
        expect(result.decision.action).not.toBe("record-no-skill");
        // Every verdict reader keys on a non-empty noSkillReason; an unratable closeout has none.
        expect(result.decision.noSkillReason).toBeUndefined();
        expect(result.decision.evidence.closeoutUnavailable?.reasonCode).toBe(code);
        expect(result.decision.evidence.closeoutUnavailable?.explanation)
          .toBe(SKILL_CLOSEOUT_UNAVAILABLE_EXPLANATIONS[code]);
        expect(result.decision.evidence.closeoutUnavailable?.legacy).toBeUndefined();
      }
    );

    it("does not write a forge-action ledger row for the unavailable closeout", async () => {
      const runtimeStore = new InMemoryHubStore(createDemoDataset());
      const before = runtimeStore.snapshot().forgeActionEvents.length;

      await handleSkillsCommand(input({
        command: "skill-forge",
        flags: { surface: "codex", verbose: true, skillCloseoutUnavailable: "no_skills_loaded" },
        runtimeStore,
        persistSkillForgeEvaluation: (result) => {
          recordSkillForgeEvaluationAction(runtimeStore, result);
          return result;
        }
      }));
      const afterUnavailable = runtimeStore.snapshot().forgeActionEvents.length;

      // Positive control on the same store: a real verdict DOES mint a row, so the assertion above
      // is about the action kind and not about the ledger being unreachable from this verb.
      await handleSkillsCommand(input({
        command: "skill-forge",
        flags: {
          surface: "codex",
          verbose: true,
          noSkillReason: "Repaired one lane-specific fixture path; not reusable anywhere else."
        },
        runtimeStore,
        persistSkillForgeEvaluation: (result) => {
          recordSkillForgeEvaluationAction(runtimeStore, result);
          return result;
        }
      }));

      expect(afterUnavailable).toBe(before);
      expect(runtimeStore.snapshot().forgeActionEvents.length).toBe(before + 1);
    });

    it("rejects an unknown code with the allowed set instead of recording anything", async () => {
      await expect(forgeUnavailable({ skillCloseoutUnavailable: "budget_exhausted" }))
        .rejects.toThrow(new RegExp(SKILL_CLOSEOUT_UNAVAILABLE_CODES.join(", ")));
    });

    it("rejects no_session_scope when --session asserts real scope, exactly like hook-stop", async () => {
      await expect(forgeUnavailable({
        skillCloseoutUnavailable: "no_session_scope",
        session: "5e1a0045-0000-4000-8000-000000000045"
      })).rejects.toThrow(/contradicts the resolved session scope/);
    });

    it.each(["no_skills_loaded", "harness_unsupported"] as const)(
      "accepts %s alongside --session — those claims stay true with scope",
      async (code) => {
        const result = await forgeUnavailable({
          skillCloseoutUnavailable: code,
          session: "5e1a0045-0000-4000-8000-000000000045"
        });

        expect(result.decision.evidence.closeoutUnavailable?.reasonCode).toBe(code);
      }
    );

    it("lets the code outrank a declared reason when both are sent", async () => {
      const result = await forgeUnavailable({
        skillCloseoutUnavailable: "harness_unsupported",
        noSkillReason: "Repaired one lane-specific fixture path; not reusable anywhere else."
      });

      expect(result.decision.action).toBe("closeout-unavailable");
      expect(result.decision.noSkillReason).toBeUndefined();
      expect(result.decision.evidence.closeoutUnavailable?.reasonCode).toBe("harness_unsupported");
    });

    it("control: the same verb without the flag still derives a no-skill verdict", async () => {
      const result = await forgeUnavailable({});

      expect(result.decision.action).toBe("record-no-skill");
      expect(result.decision.evidence.closeoutUnavailable).toBeUndefined();
    });
  });

  describe("skill-embed-backfill (D1 hardening)", () => {
    afterEach(() => {
      vi.unstubAllEnvs();
    });

    // Under vitest the runtime selects the deterministic provider (hermetic), so these exercise the
    // real backfill loop, --limit bounding, summary shape, and idempotency without any network.
    it("refuses a bare invocation without embedding, mutating, or flushing", async () => {
      const dataset = createDemoDataset();
      dataset.skills = [skill({ id: "skill_bare", name: "Bare Invocation" })];
      const runtimeStore = new InMemoryHubStore(dataset);
      const embed = vi.fn(async () => ({
        model: "deterministic-test",
        dimensions: 1536,
        vector: Array.from({ length: 1536 }, () => 0.01)
      }));
      const flushRuntimeStore = vi.fn(async () => undefined);

      await expect(handleSkillsCommand(input({
        command: "skill-embed-backfill",
        runtimeStore,
        embeddingProvider: { name: "deterministic-test", defaultModel: "deterministic-test", embed },
        flushRuntimeStore
      }))).rejects.toThrow(/refuses to rewrite embeddings without --apply/);

      expect(embed).not.toHaveBeenCalled();
      expect(flushRuntimeStore).not.toHaveBeenCalled();
      const stored = runtimeStore.snapshot().skills.find((item) => item.id === "skill_bare");
      expect(stored?.embedding).toBeUndefined();
      expect(stored?.embeddingMetadata).toBeUndefined();
    });

    it("backfills embeddings for skills that lack them and reports a summary", async () => {
      const dataset = createDemoDataset();
      dataset.skills = [
        skill({ id: "skill_a", name: "Alpha" }),
        skill({ id: "skill_b", name: "Bravo" })
      ];
      const runtimeStore = new InMemoryHubStore(dataset);

      const result = await handleSkillsCommand(input({
        command: "skill-embed-backfill",
        flags: { apply: true },
        argv: ["--apply"],
        runtimeStore
      })) as {
        scanned: number; updated: number; skipped: number; failedBatches: number;
        batches: number; batchSize: number; limit: number | null; provider: string;
        remote: boolean; progress: unknown[];
      };

      expect(result.scanned).toBe(2);
      expect(result.updated).toBe(2);
      expect(result.skipped).toBe(0);
      expect(result.failedBatches).toBe(0);
      expect(result.batches).toBe(1);
      expect(result.batchSize).toBe(100);
      expect(result.limit).toBeNull();
      expect(result.provider).toBe("deterministic-test");
      expect(result.remote).toBe(false);
      expect(result.progress).toHaveLength(1);

      const stored = runtimeStore.snapshot().skills.find((item) => item.id === "skill_a");
      expect(stored?.embedding).toHaveLength(1536); // matches vector(1536)
      expect(stored?.embeddingMetadata?.provider).toBe("deterministic-test");
    });

    it("respects an explicit --limit", async () => {
      const dataset = createDemoDataset();
      dataset.skills = [
        skill({ id: "skill_a", name: "Alpha" }),
        skill({ id: "skill_b", name: "Bravo" }),
        skill({ id: "skill_c", name: "Charlie" })
      ];
      const runtimeStore = new InMemoryHubStore(dataset);

      const result = await handleSkillsCommand(input({
        command: "skill-embed-backfill",
        flags: { apply: true, limit: 2 },
        argv: ["--apply", "--limit=2"],
        runtimeStore
      })) as { scanned: number; updated: number; limit: number | null };

      expect(result.scanned).toBe(2);
      expect(result.updated).toBe(2);
      expect(result.limit).toBe(2);
    });

    it("is idempotent — a second pass updates nothing", async () => {
      const dataset = createDemoDataset();
      dataset.skills = [skill({ id: "skill_a" })];
      const runtimeStore = new InMemoryHubStore(dataset);

      await handleSkillsCommand(input({
        command: "skill-embed-backfill",
        flags: { apply: true },
        argv: ["--apply"],
        runtimeStore
      }));
      const second = await handleSkillsCommand(input({
        command: "skill-embed-backfill",
        flags: { apply: true },
        argv: ["--apply"],
        runtimeStore
      })) as { scanned: number; updated: number; skipped: number };

      expect(second.scanned).toBe(1);
      expect(second.updated).toBe(0);
      expect(second.skipped).toBe(1);
    });

    it("plans only rows outside the current canonical space without calling the provider or flushing", async () => {
      const remoteSpace = skillForgeEmbeddingMetadata({
        provider: skillForgeRemoteEmbeddingProviderName,
        model: "text-embedding-3-small",
        inputVersion: skillForgeRemoteEmbeddingInputVersion,
        dims: 1536
      });
      const geminiSpace = skillForgeEmbeddingMetadata({
        provider: "gemini",
        model: "gemini-embedding-2",
        inputVersion: "gemini-embedding-2-task-prefix-v1",
        dims: 1536
      });
      const dataset = createDemoDataset();
      dataset.skills = [
        skill({ id: "skill_gemini", name: "Gemini Skill", embedding: [1], embeddingMetadata: geminiSpace }),
        skill({ id: "skill_remote", name: "Remote Skill", embedding: [1], embeddingMetadata: remoteSpace })
      ];
      const runtimeStore = new InMemoryHubStore(dataset);
      const fetchMock = vi.fn();
      const flushRuntimeStore = vi.fn(async () => undefined);
      const embeddingProvider = new RemoteEmbeddingProvider({ apiKey: FAKE_REMOTE_KEY, fetch: fetchMock });

      const result = await handleSkillsCommand(input({
        command: "skill-embed-backfill",
        flags: { spaceUnify: true },
        argv: ["--space-unify"],
        runtimeStore,
        embeddingProvider,
        flushRuntimeStore
      })) as {
        mode: string; scanned: number; planned: number; eligible: number;
        plan: Array<{ slug: string; fromSpace: unknown; toSpace: unknown }>;
      };

      expect(result).toMatchObject({ mode: "plan", scanned: 2, planned: 1, eligible: 1 });
      expect(result.plan).toEqual([{
        id: "skill_gemini",
        slug: "gemini-skill",
        status: "active",
        scope: "project",
        projectId: PROJECT,
        fromSpace: geminiSpace,
        toSpace: remoteSpace
      }]);
      expect(fetchMock).not.toHaveBeenCalled();
      expect(flushRuntimeStore).not.toHaveBeenCalled();
      expect(runtimeStore.snapshot().skills.find((item) => item.id === "skill_gemini")?.embeddingMetadata).toEqual(geminiSpace);
    });

    it("rejects a non-remote target provider before planning or embedding", async () => {
      const embed = vi.fn(async () => ({
        model: "google/gemini-embedding-2",
        dimensions: 1536,
        vector: Array.from({ length: 1536 }, () => 0.01)
      }));
      const dataset = createDemoDataset();
      dataset.skills = [skill({ id: "skill_remote" })];
      const runtimeStore = new InMemoryHubStore(dataset);

      await expect(handleSkillsCommand(input({
        command: "skill-embed-backfill",
        flags: { spaceUnify: true },
        argv: ["--space-unify"],
        runtimeStore,
        embeddingProvider: {
          name: "gemini",
          defaultModel: "google/gemini-embedding-2",
          embed
        }
      }))).rejects.toThrow(/only supports the configured remote\/OpenAI-compatible provider/);
      expect(embed).not.toHaveBeenCalled();
    });

    it("requires explicit confirmation before overwriting vectors", async () => {
      const geminiSpace = skillForgeEmbeddingMetadata({
        provider: "gemini",
        model: "gemini-embedding-2",
        inputVersion: "gemini-embedding-2-task-prefix-v1",
        dims: 1536
      });
      const dataset = createDemoDataset();
      dataset.skills = [skill({
        id: "skill_approved",
        status: "approved",
        embedding: [1],
        embeddingMetadata: geminiSpace
      })];
      const runtimeStore = new InMemoryHubStore(dataset);
      const fetchMock = vi.fn();
      const flushRuntimeStore = vi.fn(async () => undefined);
      const embeddingProvider = new RemoteEmbeddingProvider({ apiKey: FAKE_REMOTE_KEY, fetch: fetchMock });

      await expect(handleSkillsCommand(input({
        command: "skill-embed-backfill",
        flags: { spaceUnify: true, apply: true },
        argv: ["--space-unify", "--apply"],
        runtimeStore,
        embeddingProvider,
        flushRuntimeStore
      }))).rejects.toThrow(/including 1 approved row\(s\).*--yes/);
      expect(fetchMock).not.toHaveBeenCalled();
      expect(flushRuntimeStore).not.toHaveBeenCalled();
    });

    it("applies space unification in batches of 100 and leaves current-space rows untouched", async () => {
      const remoteSpace = skillForgeEmbeddingMetadata({
        provider: skillForgeRemoteEmbeddingProviderName,
        model: "text-embedding-3-small",
        inputVersion: skillForgeRemoteEmbeddingInputVersion,
        dims: 1536
      });
      const geminiSpace = skillForgeEmbeddingMetadata({
        provider: "gemini",
        model: "gemini-embedding-2",
        inputVersion: "gemini-embedding-2-task-prefix-v1",
        dims: 1536
      });
      const dataset = createDemoDataset();
      dataset.skills = [
        ...Array.from({ length: 101 }, (_, index) => skill({
          id: `skill_gemini_${index}`,
          name: `Gemini ${index}`,
          embedding: [1],
          embeddingMetadata: geminiSpace
        })),
        skill({ id: "skill_remote", name: "Remote", embedding: [1], embeddingMetadata: remoteSpace })
      ];
      const runtimeStore = new InMemoryHubStore(dataset);
      const requestBatchSizes: number[] = [];
      const fetchMock = vi.fn(async (_url: string | URL, init?: RequestInit) => {
        const body = JSON.parse(String(init?.body)) as { input: string[] };
        requestBatchSizes.push(body.input.length);
        return new Response(JSON.stringify({
          data: body.input.map((_, index) => ({ index, embedding: Array.from({ length: 1536 }, () => 0.01) })),
          model: "openai/text-embedding-3-small"
        }), { status: 200 });
      });
      const embeddingProvider = new RemoteEmbeddingProvider({ apiKey: FAKE_REMOTE_KEY, fetch: fetchMock });

      const result = await handleSkillsCommand(input({
        command: "skill-embed-backfill",
        flags: { spaceUnify: true, apply: true, yes: true },
        argv: ["--space-unify", "--apply", "--yes"],
        runtimeStore,
        embeddingProvider
      })) as {
        mode: string; scanned: number; updated: number; batches: number; batchSize: number;
        plan: unknown[]; converged: boolean; remainingOutsideTargetSpace: number;
      };

      expect(result).toMatchObject({
        mode: "apply",
        scanned: 101,
        updated: 101,
        batches: 2,
        batchSize: 100,
        converged: true,
        remainingOutsideTargetSpace: 0
      });
      expect(result.plan).toHaveLength(101);
      expect(requestBatchSizes).toEqual([100, 1]);
      expect(runtimeStore.snapshot().skills.find((item) => item.id === "skill_gemini_0")?.embeddingMetadata).toEqual(remoteSpace);
      expect(runtimeStore.snapshot().skills.find((item) => item.id === "skill_remote")?.embeddingMetadata).toEqual(remoteSpace);
    });

    it("refuses to flush when provider results diverge from the planned target space", async () => {
      const geminiSpace = skillForgeEmbeddingMetadata({
        provider: "gemini",
        model: "gemini-embedding-2",
        inputVersion: "gemini-embedding-2-task-prefix-v1",
        dims: 1536
      });
      const dataset = createDemoDataset();
      dataset.skills = [skill({ id: "skill_gemini", embedding: [1], embeddingMetadata: geminiSpace })];
      const runtimeStore = new InMemoryHubStore(dataset);
      const flushRuntimeStore = vi.fn(async () => undefined);
      const embeddingProvider = new RemoteEmbeddingProvider({
        apiKey: FAKE_REMOTE_KEY,
        fetch: async (_url: string | URL, init?: RequestInit) => {
          const body = JSON.parse(String(init?.body)) as { input: string[] };
          return new Response(JSON.stringify({
            data: body.input.map((_, index) => ({
              index,
              embedding: Array.from({ length: 1536 }, () => 0.01)
            })),
            model: "openai/text-embedding-3-large"
          }), { status: 200 });
        }
      });

      await expect(handleSkillsCommand(input({
        command: "skill-embed-backfill",
        flags: { spaceUnify: true, apply: true, yes: true },
        argv: ["--space-unify", "--apply", "--yes"],
        runtimeStore,
        embeddingProvider,
        flushRuntimeStore
      }))).rejects.toThrow(/did not converge on the planned target space/);
      expect(flushRuntimeStore).not.toHaveBeenCalled();
      expect(runtimeStore.snapshot().skills.find((item) => item.id === "skill_gemini")?.embeddingMetadata)
        .toEqual(geminiSpace);
    });

    it("keeps prior queued batches unflushed when the second batch diverges", async () => {
      const geminiSpace = skillForgeEmbeddingMetadata({
        provider: "gemini",
        model: "gemini-embedding-2",
        inputVersion: "gemini-embedding-2-task-prefix-v1",
        dims: 1536
      });
      const dataset = createDemoDataset();
      dataset.skills = Array.from({ length: 101 }, (_, index) => skill({
        id: `skill_gemini_${index}`,
        name: `Gemini ${index}`,
        embedding: [1],
        embeddingMetadata: geminiSpace
      }));
      const durableStore = new InMemoryHubStore(dataset);
      const queued: SkillCandidate[] = [];
      const runtimeStore = {
        snapshot: () => durableStore.snapshot(),
        appendSkillCandidate: (candidate: SkillCandidate) => {
          queued.push(candidate);
          return candidate;
        }
      } as unknown as SkillsCommandInput["runtimeStore"];
      const flushRuntimeStore = vi.fn(async () => {
        for (const candidate of queued.splice(0)) durableStore.appendSkillCandidate(candidate);
      });
      let requestCount = 0;
      const embeddingProvider = new RemoteEmbeddingProvider({
        apiKey: FAKE_REMOTE_KEY,
        fetch: async (_url: string | URL, init?: RequestInit) => {
          const body = JSON.parse(String(init?.body)) as { input: string[] };
          const model = requestCount++ === 0
            ? "openai/text-embedding-3-small"
            : "openai/text-embedding-3-large";
          return new Response(JSON.stringify({
            data: body.input.map((_, index) => ({
              index,
              embedding: Array.from({ length: 1536 }, () => 0.01)
            })),
            model
          }), { status: 200 });
        }
      });

      const execution = await executeWithHonestWrites({
        dispatch: () => handleSkillsCommand(input({
          command: "skill-embed-backfill",
          flags: { spaceUnify: true, apply: true, yes: true },
          argv: ["--space-unify", "--apply", "--yes"],
          runtimeStore,
          embeddingProvider,
          flushRuntimeStore
        })),
        flushUnlessFinalized: (value) => flushStoreUnlessFinalized(value, flushRuntimeStore)
      });

      expect(execution.status).toBe("failure");
      expect(flushRuntimeStore).not.toHaveBeenCalled();
      expect(queued).toHaveLength(100);
      expect(durableStore.snapshot().skills).toHaveLength(101);
      expect(durableStore.snapshot().skills.every((item) =>
        item.embedding?.[0] === 1 &&
        item.embeddingMetadata?.provider === geminiSpace.provider &&
        item.embeddingMetadata?.model === geminiSpace.model
      )).toBe(true);
    });

    it("skips a failed remote space-unify batch without writing a lexical fallback", async () => {
      vi.stubEnv("SERAI_EMBEDDINGS_BACKFILL_RETRIES", "0");
      vi.stubEnv("SERAI_EMBEDDINGS_BACKFILL_BACKOFF_MS", "0");
      const geminiSpace = skillForgeEmbeddingMetadata({
        provider: "gemini",
        model: "gemini-embedding-2",
        inputVersion: "gemini-embedding-2-task-prefix-v1",
        dims: 1536
      });
      const dataset = createDemoDataset();
      dataset.skills = [skill({ id: "skill_gemini", embedding: [1], embeddingMetadata: geminiSpace })];
      const runtimeStore = new InMemoryHubStore(dataset);
      const embeddingProvider = new RemoteEmbeddingProvider({
        apiKey: FAKE_REMOTE_KEY,
        fetch: async () => new Response("upstream down", { status: 503 }),
        maxRetries: 0,
        sleep: async () => {}
      });

      const result = await handleSkillsCommand(input({
        command: "skill-embed-backfill",
        flags: { spaceUnify: true, apply: true, yes: true },
        argv: ["--space-unify", "--apply", "--yes"],
        runtimeStore,
        embeddingProvider
      })) as {
        updated: number;
        skipped: number;
        failedBatches: number;
        converged: boolean;
        remainingOutsideTargetSpace: number;
      };

      expect(result).toMatchObject({
        updated: 0,
        skipped: 1,
        failedBatches: 1,
        converged: false,
        remainingOutsideTargetSpace: 1
      });
      const stored = runtimeStore.snapshot().skills.find((item) => item.id === "skill_gemini");
      expect(stored?.embedding).toEqual([1]);
      expect(stored?.embeddingMetadata).toEqual(geminiSpace);
    });

    describe("remote provider path (injected fetch boundary)", () => {
      it("stamps remote metadata end-to-end through the injected provider", async () => {
        const dataset = createDemoDataset();
        dataset.skills = [skill({ id: "skill_a", name: "Alpha" }), skill({ id: "skill_b", name: "Bravo" })];
        const runtimeStore = new InMemoryHubStore(dataset);
        const fetchMock = vi.fn(async (_url: string | URL, init?: RequestInit) => {
          const body = JSON.parse(String(init?.body)) as { input: string[] };
          return new Response(JSON.stringify({
            data: body.input.map((_, index) => ({ index, embedding: Array.from({ length: 1536 }, () => 0.01) })),
            model: "openai/text-embedding-3-small"
          }), { status: 200 });
        });
        const embeddingProvider = new RemoteEmbeddingProvider({ apiKey: FAKE_REMOTE_KEY, fetch: fetchMock });

        const result = await handleSkillsCommand(input({
          command: "skill-embed-backfill",
          flags: { apply: true },
          argv: ["--apply"],
          runtimeStore,
          embeddingProvider
        })) as { updated: number; failedBatches: number; provider: string; remote: boolean };

        expect(result.updated).toBe(2);
        expect(result.failedBatches).toBe(0);
        expect(result.provider).toBe(skillForgeRemoteEmbeddingProviderName);
        expect(result.remote).toBe(true);
        const stored = runtimeStore.snapshot().skills.find((item) => item.id === "skill_a");
        expect(stored?.embedding).toHaveLength(1536);
        // G23: gateway echoed the prefixed form; persisted identity is the canonical bare model
        // that every live openai-compatible row carries, so backfilled rows stay in one ANN space.
        expect(stored?.embeddingMetadata).toMatchObject({
          provider: skillForgeRemoteEmbeddingProviderName,
          model: "text-embedding-3-small",
          inputVersion: skillForgeRemoteEmbeddingInputVersion,
          dims: 1536
        });
      });

      it("retries a failing remote batch then skips it, leaving records eligible for backfill", async () => {
        vi.stubEnv("SERAI_EMBEDDINGS_BACKFILL_RETRIES", "1");
        vi.stubEnv("SERAI_EMBEDDINGS_BACKFILL_BACKOFF_MS", "0");
        vi.useRealTimers();
        const dataset = createDemoDataset();
        dataset.skills = [skill({ id: "skill_a" })];
        const runtimeStore = new InMemoryHubStore(dataset);
        const fetchMock = vi.fn(async () => new Response("upstream down", { status: 503 }));
        // Provider-internal retries off so the assertion isolates the HANDLER retry loop.
        const embeddingProvider = new RemoteEmbeddingProvider({
          apiKey: FAKE_REMOTE_KEY,
          fetch: fetchMock,
          maxRetries: 0,
          sleep: async () => {}
        });

        const result = await handleSkillsCommand(input({
          command: "skill-embed-backfill",
          flags: { apply: true },
          argv: ["--apply"],
          runtimeStore,
          embeddingProvider
        })) as {
          updated: number; skipped: number; failedBatches: number; remote: boolean;
          error?: string; progress: Array<{ attempts: number; ok: boolean }>;
        };

        expect(result.updated).toBe(0);
        expect(result.skipped).toBe(1);
        expect(result.failedBatches).toBe(1);
        expect(result.remote).toBe(true);
        expect(result.error).toMatch(/failed with 503/);
        expect(result.progress).toEqual([{ batch: 1, scanned: 1, updated: 0, skipped: 1, attempts: 2, ok: false }]);
        expect(fetchMock).toHaveBeenCalledTimes(2); // initial + 1 handler retry
        // Never stamped with lexical vectors — the record stays embedding-free for the next pass.
        const stored = runtimeStore.snapshot().skills.find((item) => item.id === "skill_a");
        expect(stored?.embedding).toBeUndefined();
        expect(stored?.embeddingMetadata).toBeUndefined();
      });
    });
  });
});


describe("gardener-run probe coverage and JSON contract", () => {
  beforeEach(() => {
    vi.useFakeTimers();
    vi.setSystemTime("2026-10-02T06:00:00.000Z");
  });
  afterEach(() => vi.useRealTimers());

  it("keeps the disabled gardener JSON byte-identical to its existing contract", async () => {
    const result = await handleSkillsCommand(input({ command: "gardener-run", flags: { surface: "codex" } }));
    const expected = {
      mode: "dry-run",
      config: {
        enabled: false, intervalHours: 168, minIdleHours: 2, maxRecommendationsPerPass: 25,
        inProgressStaleHours: 48, repairProviderAdapter: DEFAULT_CODEX_FLEET_PROVIDER_ADAPTER,
        dismissalExpiryDays: 90, outcomeConfirmMinRatings: 3, outcomeConfirmMaxFailureShare: 0.25
      },
      recommendations: [], candidateRecommendationCount: 0, reactivatedRecommendationCount: 0,
      confirmedDeferredOutcomeCount: 0, reopenedDeferredOutcomeCount: 0,
      awaitingOutcomeEvidenceCount: 0, awaitingOutcomeEvidence: [],
      reopenedDismissedCount: 0, reopenedResolvedCount: 0, autonomyMode: "off",
      promotedCandidateCount: 0, promotions: [], archivedCandidateCount: 0, hygieneArchives: [],
      crossActorRecommendationCount: 0, forgeClusterInboxUpsertCount: 0, capped: false
    };
    expect(JSON.stringify(result)).toBe(JSON.stringify(expected));
  });

  it("shows an aligned non-owner the unsaved dry-run inbox row with frozen JSON keys", async () => {
    const dataset = createDemoDataset();
    const workspace = dataset.workspaces.find((item) => item.id === WS)!;
    workspace.settings = { ...(workspace.settings ?? {}), gardener: { enabled: true } };
    const codex = dataset.actors.find((actor) => actor.id === ACTOR)!;
    dataset.actors.push({ ...codex, id: "agent_ayse", ownerId: "user_ayse" });
    dataset.skillImprovements = [];
    dataset.skillForgeClusters = [];
    dataset.skillForgeObservations = [ACTOR, "agent_ayse", "agent_ayse"].map((actorId, index) => ({
      ...createSkillForgeObservation({ workspaceId: WS, projectId: PROJECT, actorId,
        sessionId: `session_dry_${actorId}`, surface: "codex", eventName: "Stop",
        task: "shared cross actor deploy verify workflow", toolName: "pnpm.test",
        signalKinds: ["tool-sequence"], sourceReceiptIds: ["receipt_dry_source"] }),
      id: `obs_dry_${index}`, workflowFingerprint: "wf_dry_shared",
      summary: "shared cross actor deploy verify harden pnpm.test", embedding: [1, 0],
      createdAt: "2026-10-02T05:00:00.000Z"
    }));
    const store = new InMemoryHubStore(dataset);
    const run = (actorId: string) => handleSkillsCommand(input({
      command: "gardener-run", flags: { surface: "codex" }, runtimeStore: store, actorId
    })) as Promise<{ forgeClusterInboxUpserts: Array<{ sources: Array<{ evidence?: string }> }> }>;
    const aligned = await run("agent_ayse");
    expect(aligned.forgeClusterInboxUpserts.length).toBeGreaterThan(0);
    expect(aligned.forgeClusterInboxUpserts[0]!.sources[0]!.evidence).not.toMatch(/^opaque:/);
    const outsider = await run("agent_readonly");
    expect(outsider.forgeClusterInboxUpserts[0]!.sources[0]!.evidence).toMatch(/^opaque:/);
    expect(store.snapshot().skillForgeClusters).toEqual([]);
    expect(Object.keys(JSON.parse(JSON.stringify(aligned))).sort()).toEqual([
      "mode", "config", "recommendations", "candidateRecommendationCount", "reactivatedRecommendationCount",
      "confirmedDeferredOutcomeCount", "reopenedDeferredOutcomeCount", "awaitingOutcomeEvidenceCount",
      "awaitingOutcomeEvidence", "reopenedDismissedCount", "reopenedResolvedCount", "autonomyMode",
      "promotedCandidateCount", "promotions", "archivedCandidateCount", "hygieneArchives",
      "crossActorRecommendationCount", "forgeClusterInboxUpsertCount", "forgeClusterInboxUpserts", "capped"
    ].sort());
  });

  it("passes filesystem and command coverage so stopped references clear an open row", async () => {
    const repoRoot = makeTempDir("serai-gardener-coverage-");
    mkdirSync(join(repoRoot, "docs"));
    writeFileSync(join(repoRoot, "docs", "present.md"), "Current procedure.");
    const dataset = createDemoDataset();
    const workspace = dataset.workspaces.find((item) => item.id === WS)!;
    workspace.settings = { ...(workspace.settings ?? {}), gardener: { enabled: true } };
    const skill = createSkillCandidate({
      id: "skill_cli_gardener_coverage", workspaceId: WS, projectId: PROJECT, actorId: ACTOR,
      name: "CLI Gardener Coverage", description: "Reference probe fixture.", triggerReason: "Review references.",
      status: "active", origin: "gardener", draftContent: "# CLI Gardener Coverage\n\nRead `docs/present.md`, then run hub skill-list."
    });
    dataset.skills = [skill];
    dataset.skillUsage = [];
    dataset.tools = [];
    dataset.skillImprovements = [{
      id: "skill_improve_cli_coverage", workspaceId: WS, projectId: PROJECT, skillId: skill.id,
      skillName: skill.name, scope: "project", status: "open", verdict: null,
      createdAt: "2026-09-30T05:00:00.000Z", updatedAt: "2026-09-30T05:00:00.000Z",
      sources: [
        { kind: "staleness", detail: "missing-path: docs/present.md", evidence: "docs/present.md" },
        { kind: "staleness", detail: "dead-command: hub old-command", evidence: "hub old-command" }
      ]
    }];
    const store = new InMemoryHubStore(dataset);
    const output = await handleSkillsCommand(input({
      command: "gardener-run", flags: { surface: "codex", apply: true, repoRoot }, runtimeStore: store
    })) as { recommendations: unknown[]; receipt: { metadata: Record<string, unknown> } };
    expect(store.snapshot().skillImprovements.find((row) => row.id === "skill_improve_cli_coverage")).toMatchObject({
      status: "dismissed", sources: [], resolvedBy: ACTOR, dismissReason: "signals-cleared: dead-command, missing-path"
    });
    expect(output.recommendations).toEqual([]);
    expect(output.receipt.metadata).toMatchObject({ clearedRecommendationIds: ["skill_improve_cli_coverage"], prunedSourceCount: 2 });
  });
});


describe("add-skill embedding authorization and package gates", () => {
  afterEach(() => { vi.unstubAllGlobals(); vi.unstubAllEnvs(); });

  function recordingTransport(): string[] {
    const requests: string[] = [];
    vi.stubGlobal("fetch", vi.fn(async (_url: unknown, init?: { body?: unknown }) => {
      const payload = String(init?.body ?? "");
      requests.push(payload);
      const inputs = (JSON.parse(payload) as { input: string[] }).input;
      return new Response(JSON.stringify({ model: "fixture-embedding-model", data: inputs.map((_text, index) => ({
        index, embedding: [1, ...Array(1535).fill(0)]
      })) }), { status: 200, headers: { "content-type": "application/json" } });
    }));
    for (const name of ["NODE_ENV", "VITEST", "SERAI_RUNTIME_MODE", "SERAI_FORCE_DEMO", "VEGRUN_FORCE_DEMO"]) vi.stubEnv(name, "");
    vi.stubEnv("SERAI_SKILL_FORGE_EMBEDDING_PROVIDER", "remote");
    vi.stubEnv("SERAI_EMBEDDINGS_API_KEY", "FAKE_TEST_EMBEDDINGS_KEY");
    vi.stubEnv("SERAI_EMBEDDINGS_BASE_URL", "https://embeddings.fixture.invalid/v1");
    return requests;
  }

  function seatedStore(): InMemoryHubStore {
    const data = createDemoDataset();
    const codex = data.actors.find(actor => actor.id === ACTOR)!;
    data.actors.push({ ...codex, id: "agent_ayse", ownerId: "user_ayse" });
    data.skills = [];
    return new InMemoryHubStore(data);
  }

  it.each([
    { label: "viewer-seat proposal", actorId: "agent_readonly", description: "Metadata egress canary for a refused viewer proposal.", reason: "Adding skills requires an editor-capable agent identity." },
    { label: "secret-bearing description", actorId: "agent_ayse", description: `Metadata egress canary ${["sk", "FAKE_TEST_TOKEN_xxxxxxxxxxxxxxxxxxxxx"].join("-")}`, reason: /^Skill package validation failed:/ }
  ])("refuses $label with the existing reason and no embedding request", async ({ actorId, description, reason }) => {
    const requests = recordingTransport();
    const store = seatedStore();
    const result = await handleSkillsCommand(input({ command: "add-skill", runtimeStore: store, actorId,
      flags: { surface: "codex", name: "preseat-embedding-proposal", description, triggerReason: "Exercise proposal embedding gates" }
    })) as { decision: string; reason: string; receipt: { status: string } };
    expect(result.decision).toBe("block");
    if (typeof reason === "string") expect(result.reason).toBe(reason);
    else expect(result.reason).toMatch(reason);
    expect(result.receipt.status).toBe("blocked");
    expect(requests).toEqual([]);
    expect(store.snapshot().skills).toEqual([]);
  });

  it("positive control: embeds and creates a valid editor-seat proposal", async () => {
    const requests = recordingTransport();
    const store = seatedStore();
    const result = await handleSkillsCommand(input({ command: "add-skill", runtimeStore: store, actorId: "agent_ayse",
      flags: { surface: "codex", name: "preseat-embedding-proposal", description: "Valid metadata egress canary", triggerReason: "Exercise proposal embedding gates" }
    })) as { decision: string; resource: SkillCandidate };
    expect(result.decision).toBe("allow");
    expect(requests.some(payload => payload.includes("Valid metadata egress canary"))).toBe(true);
    expect(result.resource.embeddingMetadata?.provider).toBe(skillForgeRemoteEmbeddingProviderName);
    expect(store.snapshot().skills).toContainEqual(result.resource);
  });
});
