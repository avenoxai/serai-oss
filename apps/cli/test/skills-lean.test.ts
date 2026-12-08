import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";

import {
  createDemoDataset,
  CLOSEOUT_ENFORCEMENT_METADATA_KEY,
  CLOSEOUT_ENFORCEMENT_SATISFIED,
  createSkillCandidate,
  InMemoryHubStore,
  listSkills,
  StoreHydrationError,
  summarizeSkillReadRecord,
  type ImportSurface,
  type SkillForgeEvaluation
} from "@serai/core";
import { handleSkillsCommand, type SkillsCommandInput } from "../src/handlers/skills.js";

const WS = "ws_demo";
const PROJECT = "proj_serai";
const ACTOR = "agent_codex";

// Every fixture home this file mints lives under ONE per-file root that afterAll removes,
// so a full suite run cannot strand mkdtemp directories in TMPDIR (a lane once pointed
// TMPDIR at the operator's Desktop and 182 stray fixture dirs landed there).
let fixtureRoot = "";

beforeAll(() => {
  fixtureRoot = mkdtempSync(join(tmpdir(), "serai-skills-lean-"));
});

afterAll(() => {
  rmSync(fixtureRoot, { recursive: true, force: true });
  fixtureRoot = "";
});

// A fresh, empty home per call — same isolation the inline mkdtempSync gave, now tracked.
// An explicit homeDir also keeps the handler off the operator's real ~/.agents/skills.
function fixtureHomeDir(prefix: string): string {
  return mkdtempSync(join(fixtureRoot, prefix));
}

function skill(id: string, name: string, body: string) {
  return createSkillCandidate({
    id,
    workspaceId: WS,
    projectId: PROJECT,
    name,
    description: `${name} description`,
    triggerReason: `${name} trigger`,
    draftContent: body,
    draftManifest: { version: "2.0.0" },
    status: "active"
  });
}

function commandInput(overrides: Partial<SkillsCommandInput>): SkillsCommandInput {
  const { flags, ...rest } = overrides;
  return {
    command: "skill-list",
    flags: { homeDir: fixtureHomeDir("home-"), ...(flags ?? {}) },
    runtimeStore: new InMemoryHubStore(createDemoDataset()),
    workspaceId: WS,
    projectId: PROJECT,
    actorId: ACTOR,
    argv: [],
    requireActorForCommand: (actorId) => actorId,
    assertImportSurface: (value) => value as ImportSurface,
    persistSkillForgeEvaluation: (evaluation: SkillForgeEvaluation) => evaluation,
    flushRuntimeStore: async () => undefined,
    ...rest
  };
}

describe("skills lean CLI handler", () => {
  it("keeps list discovery summary-only even with --full and honors --limit stably", async () => {
    const dataset = createDemoDataset();
    dataset.skills = [
      skill("skill_bravo", "Bravo", "# Bravo body"),
      skill("skill_alpha", "Alpha", "# Alpha body")
    ];
    dataset.skillUsage = [];
    const runtimeStore = new InMemoryHubStore(dataset);

    const compact = await handleSkillsCommand(commandInput({
      runtimeStore,
      flags: { limit: 1 },
      argv: ["skill-list", "--limit", "1"]
    })) as { skills: Array<Record<string, unknown>> };
    const full = await handleSkillsCommand(commandInput({
      runtimeStore,
      flags: { full: true, limit: 1 },
      argv: ["skill-list", "--full", "--limit=1"]
    })) as { skills: Array<Record<string, unknown>> };

    expect(compact.skills).toHaveLength(1);
    expect(compact.skills[0]).toMatchObject({ name: "Alpha", slug: "alpha", version: "2.0.0" });
    expect(compact.skills[0]).not.toHaveProperty("body");
    expect(full.skills).toHaveLength(1);
    expect(full.skills[0]).toMatchObject({ name: "Alpha", slug: "alpha", version: "2.0.0" });
    expect(full.skills[0]).not.toHaveProperty("body");
  });

  it("rejects invalid list limits with a command-specific message", async () => {
    await expect(handleSkillsCommand(commandInput({
      flags: { limit: 0 },
      argv: ["skill-list", "--limit=0"]
    }))).rejects.toThrow(/skill-list --limit must be an integer between 1 and 200/i);
  });

  it("accepts positional skill-get slugs", async () => {
    const dataset = createDemoDataset();
    dataset.skills = [skill("skill_target", "serai-codex-fleet", "# Fleet body")];

    const result = await handleSkillsCommand(commandInput({
      command: "skill-get",
      runtimeStore: new InMemoryHubStore(dataset),
      argv: ["skill-get", "serai-codex-fleet"]
    })) as { skill: { name: string; body: string } };

    expect(result.skill).toMatchObject({ name: "serai-codex-fleet", body: "# Fleet body" });
  });

  it("returns three nearest slug suggestions on a miss", async () => {
    const dataset = createDemoDataset();
    dataset.skills = [
      skill("skill_codex", "serai-codex-fleet", "# Fleet"),
      skill("skill_delegation", "serai-delegation", "# Delegation"),
      skill("skill_documents", "serai-documents", "# Documents"),
      skill("skill_memory", "serai-memory", "# Memory")
    ];

    const result = await handleSkillsCommand(commandInput({
      command: "skill-get",
      runtimeStore: new InMemoryHubStore(dataset),
      argv: ["skill-get", "serai-codex-fleat"]
    })) as { error: { code: string; message: string; suggestions: string[] } };

    expect(result.error.code).toBe("skill_not_found");
    expect(result.error.message).toMatch(/No skill matched "serai-codex-fleat"/i);
    expect(result.error.suggestions).toHaveLength(3);
    expect(result.error.suggestions[0]).toBe("serai-codex-fleet");
  });

  it("finds natural-language installed skills and keeps discovery compact", async () => {
    const dataset = createDemoDataset();
    dataset.skills = [
      createSkillCandidate({
        ...skill("skill_codex", "serai-codex-fleet", "Use when delegating work to Codex."),
        description: "Operate Codex delegate fleets."
      }),
      createSkillCandidate({
        ...skill("skill_vault", "serai-encryption-vault", "Use vault references when handling secrets in a doc."),
        description: "Protect sensitive document values."
      })
    ];
    dataset.skillUsage = [];

    const result = await handleSkillsCommand(commandInput({
      command: "skill-find",
      flags: { query: "handling secrets in a doc", limit: 3 },
      argv: ["skill-find", "handling secrets in a doc", "--limit=3"],
      runtimeStore: new InMemoryHubStore(dataset)
    })) as { skills: Array<Record<string, unknown>> };

    expect(result.skills[0]).toMatchObject({ slug: "serai-encryption-vault" });
    expect(result.skills[0]).not.toHaveProperty("body");
  });

  it("does not load equal-size bodies or claim drift through --full list discovery", async () => {
    const homeDir = fixtureHomeDir("equal-size-");
    const localBody = [
      "---",
      "name: Equal Size",
      "description: Equal Size description",
      "---",
      "",
      "# Equal Size",
      "",
      "LOCAL"
    ].join("\n");
    const hubBody = localBody.replace("LOCAL", "HUB__");
    expect(Buffer.byteLength(hubBody)).toBe(Buffer.byteLength(localBody));
    const skillDir = join(homeDir, ".agents", "skills", "equal-size");
    mkdirSync(skillDir, { recursive: true });
    writeFileSync(join(skillDir, "SKILL.md"), localBody, "utf8");

    const dataset = createDemoDataset();
    dataset.skills = [skill("skill_equal_size", "Equal Size", hubBody)];
    dataset.skillUsage = [];
    const runtimeStore = new InMemoryHubStore(dataset) as InMemoryHubStore & {
      listSkillSummariesTargeted: () => Promise<ReturnType<typeof summarizeSkillReadRecord>[]>;
    };
    runtimeStore.listSkillSummariesTargeted = async () => [
      summarizeSkillReadRecord(listSkills({
        dataset: runtimeStore.snapshot(),
        workspaceId: WS,
        projectId: PROJECT,
        actorId: "agent_codex"
      })[0]!)
    ];

    const compact = await handleSkillsCommand(commandInput({
      runtimeStore,
      flags: { homeDir },
      argv: ["skill-list"]
    })) as { skills: Array<{ drift?: boolean }> };
    const full = await handleSkillsCommand(commandInput({
      runtimeStore,
      flags: { homeDir, full: true },
      argv: ["skill-list", "--full"]
    })) as { skills: Array<{ drift?: boolean }> };

    expect(compact.skills[0]).not.toHaveProperty("drift");
    expect(full.skills).toEqual(compact.skills);
    expect(full.skills[0]).not.toHaveProperty("body");
    expect(full.skills[0]).not.toHaveProperty("drift");
  });

  it("retries degraded forge hydration with backoff and returns an honest retryable failure", async () => {
    vi.useFakeTimers();
    try {
      const runtimeStore = new InMemoryHubStore(createDemoDataset()) as InMemoryHubStore & {
        lastHydrationDegrade?: { facets: string[]; at: string; reason?: string };
        refresh?: ReturnType<typeof vi.fn>;
      };
      runtimeStore.lastHydrationDegrade = {
        facets: ["skills"],
        at: "2026-07-10T00:00:00.000Z",
        reason: "refresh_degraded"
      };
      runtimeStore.refresh = vi.fn(async () => {
        throw new StoreHydrationError({
          facet: "skills",
          table: "skill_candidates",
          message: "TimeoutError: transient saturation"
        });
      });

      const pending = handleSkillsCommand(commandInput({
        command: "skill-forge",
        runtimeStore,
        flags: { surface: "codex", task: "forge resilience" }
      })) as Promise<{ error: { code: string; facet: string; table: string; retry: string; retryable?: boolean; message: string } }>;
      // 2 bounded retries with real backoff (≤500+500 jitter, then ≤1000+500): 5s covers both.
      await vi.advanceTimersByTimeAsync(5_000);
      const result = await pending;

      expect(runtimeStore.refresh).toHaveBeenCalledTimes(3);
      expect(result.error).toMatchObject({
        code: "skill_forge_hydration_failed",
        facet: "skills",
        table: "skill_candidates",
        retryable: true
      });
      expect(result.error.message).toMatch(/^store temporarily unavailable \(hydration timeout\)/);
      expect(result.error.message).not.toMatch(/not found/i);
      expect(result.error.retry).toMatch(/retry hub skill-forge/i);
    } finally {
      vi.useRealTimers();
    }
  });

  it("records an explicit no-skill closeout without rehydrating degraded forge facets", async () => {
    const runtimeStore = new InMemoryHubStore(createDemoDataset()) as InMemoryHubStore & {
      lastHydrationDegrade?: { facets: string[]; at: string; reason?: string };
      refresh?: (...args: unknown[]) => Promise<void>;
    };
    runtimeStore.lastHydrationDegrade = {
      facets: ["skills"],
      at: "2026-07-22T00:00:00.000Z",
      reason: "refresh_degraded"
    };
    const refresh = vi.fn(async (..._args: unknown[]) => {
      throw new Error("must not hydrate an explicit closeout");
    });
    runtimeStore.refresh = refresh;

    const result = await handleSkillsCommand(commandInput({
      command: "skill-forge",
      runtimeStore,
      flags: {
        surface: "codex",
        task: "explicit closeout",
        noSkillReason: "No reusable procedure emerged."
      }
    })) as { decision: { action: string; noSkillReason?: string } };

    expect(refresh).not.toHaveBeenCalled();
    expect(result.decision).toMatchObject({
      action: "record-no-skill",
      noSkillReason: "No reusable procedure emerged."
    });
  });

  it("reuses a satisfied session closeout without broad forge hydration (73cf1482)", async () => {
    const dataset = createDemoDataset();
    dataset.hookEvents.push({
      id: "hook_evt_satisfied_stop",
      workspaceId: WS,
      projectId: PROJECT,
      scope: "project",
      actorId: ACTOR,
      surface: "codex",
      sessionId: "sess-satisfied-stop",
      eventName: "Stop",
      decision: "record",
      reason: "closeout persisted",
      metadata: {
        [CLOSEOUT_ENFORCEMENT_METADATA_KEY]: CLOSEOUT_ENFORCEMENT_SATISFIED
      },
      createdAt: "2026-07-22T00:00:00.000Z"
    });
    const runtimeStore = new InMemoryHubStore(dataset) as InMemoryHubStore & {
      lastHydrationDegrade?: { facets: string[]; at: string; reason?: string };
      refresh?: (...args: unknown[]) => Promise<void>;
    };
    runtimeStore.lastHydrationDegrade = {
      facets: ["skills", "skillForgeObservationWindow"],
      at: "2026-07-22T00:01:00.000Z",
      reason: "refresh_degraded"
    };
    const refresh = vi.fn(async (..._args: unknown[]) => {
      throw new Error("must not hydrate a satisfied closeout");
    });
    runtimeStore.refresh = refresh;

    const result = await handleSkillsCommand(commandInput({
      command: "skill-forge",
      runtimeStore,
      flags: {
        surface: "codex",
        session: "sess-satisfied-stop",
        task: "standalone forge after Stop"
      }
    })) as { decision: { action: string; noSkillReason?: string } };

    expect(refresh).not.toHaveBeenCalled();
    expect(result.decision.action).toBe("record-no-skill");
    expect(result.decision.noSkillReason).toMatch(/already satisfied by a prior Stop or PreCompact/);
  });

  it("rescues a degraded recent Forge observation facet before the closeout (2a0026cc)", async () => {
    const runtimeStore = new InMemoryHubStore(createDemoDataset()) as InMemoryHubStore & {
      lastHydrationDegrade?: { facets: string[]; at: string; reason?: string };
      refresh?: ReturnType<typeof vi.fn>;
    };
    runtimeStore.lastHydrationDegrade = {
      facets: ["skillForgeObservationWindow"],
      at: "2026-07-18T00:00:00.000Z",
      reason: "refresh_degraded"
    };
    runtimeStore.refresh = vi.fn(async () => undefined);

    const result = await handleSkillsCommand(commandInput({
      command: "skill-forge",
      runtimeStore,
      flags: { surface: "codex", task: "closeout after observation blip" }
    })) as Record<string, unknown>;

    // The previously-invisible facet now triggers the rescue, REQUIRED so a repeat blip throws
    // into the bounded retry instead of silently degrading the closeout again.
    expect(runtimeStore.refresh).toHaveBeenCalledTimes(1);
    expect(runtimeStore.refresh).toHaveBeenCalledWith(
      { workspaceId: WS, projectId: PROJECT },
      expect.objectContaining({
        degradeOnError: false,
        requiredSections: ["skillForgeObservationWindow"],
        sections: expect.arrayContaining(["skills", "skillForgeObservationWindow", "skillUsage"])
      })
    );
    expect(result).not.toHaveProperty("error");
  });
});
