import { afterAll, describe, expect, it, vi } from "vitest";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import {
  createDemoDataset,
  executeGovernedTool,
  InMemoryHubStore,
  parseSkillMarkdown,
  refreshSectionsForSupabaseTable,
  reservedSkillVerbNames,
  sha256,
  slugifySkillName,
  type HubDataset,
  type ImportSurface,
  type SkillAttributionEvent,
  type SkillForgeCluster
} from "@serai/core";

import { handleSkillsCommand, type SkillsCommandInput } from "../src/handlers/skills.js";
import { cliDispatchHydrationOptionsForLabel, commandVariantFor, positionalAfterVerb } from "../src/dispatch/helpers.js";
import { cliProblemFromPayload, validateCliCommand } from "../src/cli-problem.js";
import { buildCommandHelpPayload, commandHelpDetails, commands, renderCommandHelp } from "../src/cli-help.js";
import { preflightCliArguments } from "../src/cli-validators.js";

const WS = "ws_demo";
const PROJECT = "proj_serai";
const ACTOR = "agent_codex";
const NOW = "2026-09-12T04:00:00.000Z";

const tempDirs: string[] = [];

function makeTempDir(prefix: string): string {
  const dir = mkdtempSync(join(tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
}

afterAll(() => {
  for (const dir of tempDirs.splice(0)) rmSync(dir, { recursive: true, force: true });
});

function input(overrides: Partial<SkillsCommandInput>): SkillsCommandInput {
  const { flags: overrideFlags, ...rest } = overrides;
  return {
    command: "skill",
    flags: { homeDir: makeTempDir("serai-skill-verb-home-"), ...(overrideFlags ?? {}) },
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

function scopedSkillCount(store: InMemoryHubStore): number {
  return store
    .snapshot()
    .skills.filter((skill) => skill.workspaceId === WS && (skill.scope === "global" || skill.projectId === PROJECT)).length;
}

const SAVE_BODY = [
  "---",
  "name: lane teardown check",
  "description: Tear down a fleet lane worktree only after the push landed.",
  "---",
  "",
  "# Lane teardown",
  "",
  "1. Confirm the push landed.",
  "2. Remove the worktree."
].join("\n");

describe("commandVariantFor — `skill` as a parent verb", () => {
  it.each([...reservedSkillVerbNames])("mints skill:%s for the reserved sub-verb", (sub) => {
    expect(commandVariantFor("skill", ["skill", sub])).toBe(`skill:${sub}`);
  });

  it.each(["deploy-check", "serai-codex-fleet", "verify a deploy", "use", "apply"])(
    "leaves %j on the bare `skill` load verb",
    (positional) => {
      expect(commandVariantFor("skill", ["skill", positional])).toBe("skill");
    }
  );

  it("never folds a leading flag into a variant", () => {
    expect(commandVariantFor("skill", ["skill", "--json"])).toBe("skill");
    expect(commandVariantFor("skill", ["skill", "--query", "deploy"])).toBe("skill");
    expect(commandVariantFor("skill", ["skill"])).toBe("skill");
  });

  it("keeps the unrelated skill-* verbs untouched", () => {
    expect(commandVariantFor("skill-get", ["skill-get", "deploy-check"])).toBe("skill-get");
    expect(commandVariantFor("skill-improvements", ["skill-improvements", "list"])).toBe("skill-improvements:list");
  });
});

describe("registry + command validation for the eight sub-verbs", () => {
  it.each([...reservedSkillVerbNames])("advertises skill:%s in the CLI registry", (sub) => {
    expect(commands).toContain(`skill:${sub}`);
  });

  it.each([...reservedSkillVerbNames])("accepts `hub skill %s` as a registered invocation", (sub) => {
    const argv = ["skill", sub];
    expect(validateCliCommand("skill", commandVariantFor("skill", argv), argv, commands)).toBeUndefined();
  });

  it("still accepts a non-sub-verb positional as a slug-or-query instead of rejecting it", () => {
    // The regression this guards: once `skill:*` entries exist, `subcommandsFor("skill")` is no
    // longer empty, and a naive second gate would reject `hub skill deploy-check` — the LOAD form.
    const argv = ["skill", "deploy-check"];
    expect(validateCliCommand("skill", commandVariantFor("skill", argv), argv, commands)).toBeUndefined();
  });

  it("nests the positional for a skill:<sub> variant", () => {
    expect(positionalAfterVerb(["skill", "get", "deploy-check"], "skill:get")).toBe("deploy-check");
    expect(positionalAfterVerb(["skill:get", "deploy-check"], "skill:get")).toBe("deploy-check");
    expect(positionalAfterVerb(["skill", "deploy-check"], "skill")).toBe("deploy-check");
    expect(positionalAfterVerb(["skill", "get", "--json"], "skill:get")).toBeUndefined();
  });
});

describe("handleSkillsCommand — `hub skill` never writes", () => {
  it("prints the eight sub-verbs and writes nothing with no positional and no flags", async () => {
    const runtimeStore = new InMemoryHubStore(createDemoDataset());
    const before = { skills: scopedSkillCount(runtimeStore), receipts: runtimeStore.snapshot().receipts.length };

    const result = await handleSkillsCommand(input({ command: "skill", runtimeStore, argv: ["skill"] })) as {
      verb: string;
      subcommands: Array<{ name: string }>;
      hint: string;
    };

    expect(result.verb).toBe("skill");
    expect(result.subcommands.map((sub) => sub.name)).toEqual([
      "get",
      "save",
      "rate",
      "find",
      "sync",
      "forge",
      "list",
      "doctor"
    ]);
    expect(result.hint).toContain("hub skill get <slug>");
    expect(scopedSkillCount(runtimeStore)).toBe(before.skills);
    expect(runtimeStore.snapshot().receipts).toHaveLength(before.receipts);
  });

  it("refuses to create a candidate for `hub skill find <query>` and returns a ranked list", async () => {
    // THE trap this wave closes: before A14 this invocation fell through to the propose path and
    // minted a durable candidate named `agent-generated-skill`.
    const runtimeStore = new InMemoryHubStore(createDemoDataset());
    const before = scopedSkillCount(runtimeStore);
    const homeDir = makeTempDir("serai-skill-verb-home-");
    const skillDir = join(homeDir, ".agents", "skills", "fixture-deploy");
    mkdirSync(skillDir, { recursive: true });
    writeFileSync(join(skillDir, "SKILL.md"), [
      "---", "name: fixture-deploy", "description: Deploy a fixture service.", "---",
      "", "# Deploy", "", "Verify the fixture service before deploying it."
    ].join("\n"));

    const result = await handleSkillsCommand(input({
      command: "skill:find",
      runtimeStore,
      flags: { homeDir },
      argv: ["skill", "find", "deploy"]
    })) as { skills: Array<{ slug: string }>; query: string };

    expect(result.query).toBe("deploy");
    expect(Array.isArray(result.skills)).toBe(true);
    expect(result.skills.length).toBeGreaterThan(0);
    expect(result.skills.map((skill) => skill.slug)).toContain("fixture-deploy");
    expect(scopedSkillCount(runtimeStore)).toBe(before);
    expect(runtimeStore.snapshot().skills.some((skill) => skill.name === "agent-generated-skill")).toBe(false);
  });

  it("treats a non-slug positional on the bare verb as a query, not a proposal", async () => {
    const runtimeStore = new InMemoryHubStore(createDemoDataset());
    const before = scopedSkillCount(runtimeStore);

    const result = await handleSkillsCommand(input({
      command: "skill",
      runtimeStore,
      argv: ["skill", "verify-a-deploy-before-reporting"]
    })) as { verb: string; mode: string; skills?: unknown[] };

    expect(result.mode).toBe("search");
    expect(Array.isArray(result.skills)).toBe(true);
    expect(scopedSkillCount(runtimeStore)).toBe(before);
  });

  it("loads the body and mints a hub_use_skill load row for an exact slug", async () => {
    const runtimeStore = new InMemoryHubStore(createDemoDataset());

    const result = await handleSkillsCommand(input({
      command: "skill",
      runtimeStore,
      flags: { homeDir: makeTempDir("serai-skill-load-home-"), session: "session_w2a" },
      argv: ["skill", "serai-agent-bootstrap"]
    })) as {
      verb: string;
      mode: string;
      found: boolean;
      skill: { slug: string; body?: string };
      attributionEvents: SkillAttributionEvent[];
    };

    expect(result.mode).toBe("load");
    expect(result.found).toBe(true);
    expect(result.skill.slug).toBe("serai-agent-bootstrap");
    // The hub row is served through `skill-use`, so the load row carries that verb's source kind —
    // the load→work join and the closeout both key on this event, not on a read marker.
    const loadEvent = result.attributionEvents.find((event) => event.sourceKind === "hub_use_skill");
    expect(loadEvent).toBeDefined();
    expect(loadEvent?.sessionId).toBe("session_w2a");
    const usage = runtimeStore
      .snapshot()
      .skillUsage.find((record) => record.skillId === "skill_serai_agent_bootstrap");
    expect(usage?.useCount ?? 0).toBeGreaterThan(0);
  });

  it("falls back to a local-file-only skill and still reports a load", async () => {
    const homeDir = makeTempDir("serai-skill-local-load-home-");
    const dir = join(homeDir, ".agents", "skills", "local-only-skill");
    mkdirSync(dir, { recursive: true });
    writeFileSync(join(dir, "SKILL.md"), [
      "---",
      "name: local only skill",
      "description: Exists on disk and nowhere else.",
      "---",
      "",
      "# Local only"
    ].join("\n"), "utf8");

    const result = await handleSkillsCommand(input({
      command: "skill",
      flags: { homeDir, surface: "codex" },
      argv: ["skill", "local-only-skill"]
    })) as { mode: string; skill: { slug: string; sourceOfTruth: string } };

    expect(result.mode).toBe("load");
    expect(result.skill.slug).toBe("local-only-skill");
    expect(result.skill.sourceOfTruth).toBe("local-file");
  });

  it("points a reserved-name positional at `hub skill get` instead of guessing", async () => {
    const runtimeStore = new InMemoryHubStore(createDemoDataset());
    const before = scopedSkillCount(runtimeStore);

    const result = await handleSkillsCommand(input({
      command: "skill",
      runtimeStore,
      argv: ["skill", "find"]
    })) as { verb: string; note?: string };

    expect(result.note).toContain("hub skill get find");
    expect(scopedSkillCount(runtimeStore)).toBe(before);
  });
});

describe("handleSkillsCommand — delegation parity", () => {
  it.each([
    ["list", "skill-list", ["skill", "list"], ["skill-list"]],
    ["find", "skill-find", ["skill", "find", "deploy"], ["skill-find", "deploy"]]
  ])("`hub skill %s` returns byte-identical JSON to `hub %s`", async (_sub, dashed, parentArgv, dashedArgv) => {
    const homeDir = makeTempDir("serai-skill-parity-home-");
    const viaParent = await handleSkillsCommand(input({
      command: `skill:${_sub}`,
      runtimeStore: new InMemoryHubStore(createDemoDataset()),
      flags: { homeDir },
      argv: parentArgv
    }));
    const viaDashed = await handleSkillsCommand(input({
      command: dashed,
      runtimeStore: new InMemoryHubStore(createDemoDataset()),
      flags: { homeDir },
      argv: dashedArgv
    }));

    expect(JSON.stringify(viaParent)).toBe(JSON.stringify(viaDashed));
  });

  it("`hub skill get <slug>` matches `hub skill-get <slug>` once the minted event ids are normalised", async () => {
    const homeDir = makeTempDir("serai-skill-parity-get-home-");
    const flags = { homeDir };
    vi.useFakeTimers();
    vi.setSystemTime(new Date(NOW));
    const viaParent = await handleSkillsCommand(input({
      command: "skill:get",
      runtimeStore: new InMemoryHubStore(createDemoDataset()),
      flags,
      argv: ["skill", "get", "serai-agent-bootstrap"]
    }));
    const viaDashed = await handleSkillsCommand(input({
      command: "skill-get",
      runtimeStore: new InMemoryHubStore(createDemoDataset()),
      flags,
      argv: ["skill-get", "serai-agent-bootstrap"]
    }));

    // Attribution event ids are minted per call; everything else must be identical.
    const normalise = (value: unknown): string => JSON.stringify(value).replaceAll(/"id":"[^"]+"/g, '"id":"<id>"');
    expect(normalise(viaParent)).toBe(normalise(viaDashed));
    vi.useRealTimers();
  });

  // The canonical colon token (`hub skill:get <slug>`) carries the whole verb in argv[0]. The
  // re-spelling looked for a bare `skill` token, found none, and handed the delegate the colon
  // token itself as its first positional.
  it("`hub skill:get <slug>` matches `hub skill-get <slug>` once the minted event ids are normalised", async () => {
    const homeDir = makeTempDir("serai-skill-parity-colon-get-home-");
    const flags = { homeDir };
    vi.useFakeTimers();
    vi.setSystemTime(new Date(NOW));
    try {
      const viaColon = await handleSkillsCommand(input({
        command: "skill:get",
        runtimeStore: new InMemoryHubStore(createDemoDataset()),
        flags,
        argv: ["skill:get", "serai-agent-bootstrap"]
      }));
      const viaDashed = await handleSkillsCommand(input({
        command: "skill-get",
        runtimeStore: new InMemoryHubStore(createDemoDataset()),
        flags,
        argv: ["skill-get", "serai-agent-bootstrap"]
      }));
      const normalise = (value: unknown): string => JSON.stringify(value).replaceAll(/"id":"[^"]+"/g, '"id":"<id>"');
      expect(normalise(viaColon)).toBe(normalise(viaDashed));
      expect(normalise(viaColon)).toContain("serai-agent-bootstrap");
    } finally {
      vi.useRealTimers();
    }
  });

  it("`hub skill list --limit 1` keeps the delegate's flags", async () => {
    const result = await handleSkillsCommand(input({
      command: "skill:list",
      flags: { homeDir: makeTempDir("serai-skill-limit-home-"), limit: 1 },
      argv: ["skill", "list", "--limit", "1"]
    })) as { skills: unknown[] };

    expect(result.skills).toHaveLength(1);
  });
});

describe("handleSkillsCommand — skill save", () => {
  it.each([
    { shape: "spaced", head: ["skill", "save"] },
    { shape: "colon", head: ["skill:save"] }
  ])("creates the hub row, the stamped file, and the ledger row ($shape invocation)", async ({ head }) => {
    const homeDir = makeTempDir("serai-skill-save-home-");
    const runtimeStore = new InMemoryHubStore(createDemoDataset());

    const result = await handleSkillsCommand(input({
      command: "skill:save",
      runtimeStore,
      flags: { homeDir, surface: "codex", content: SAVE_BODY, triggerReason: "Repeated lane teardown mistakes.", now: NOW },
      argv: [...head, "lane-teardown-check"]
    })) as {
      saved: boolean;
      slug: string;
      skillId: string;
      path: string;
      stamped: boolean;
      ledger?: { slug: string; status: string; rootPath: string };
    };

    expect(result.saved).toBe(true);
    expect(result.slug).toBe("lane-teardown-check");
    expect(result.path).toBe(join(homeDir, ".agents", "skills", "lane-teardown-check", "SKILL.md"));
    const onDisk = readFileSync(result.path, "utf8");
    const provenance = parseSkillMarkdown(onDisk).provenance;
    expect(provenance).toMatchObject({ origin: "agent", status: "draft", skillId: result.skillId });
    expect(result.stamped).toBe(true);
    expect(result.ledger).toMatchObject({
      slug: "lane-teardown-check",
      status: "synced",
      rootPath: join(homeDir, ".agents", "skills", "lane-teardown-check")
    });
    const saved = runtimeStore.snapshot().skills.find((skill) => skill.id === result.skillId);
    expect(saved?.draftContent).toBe(SAVE_BODY);
  });

  it("refuses a reserved slug with the `get` hint and writes neither a row nor a file", async () => {
    const homeDir = makeTempDir("serai-skill-save-reserved-home-");
    const runtimeStore = new InMemoryHubStore(createDemoDataset());
    const before = scopedSkillCount(runtimeStore);

    const result = await handleSkillsCommand(input({
      command: "skill:save",
      runtimeStore,
      flags: { homeDir, content: "# Find\n\nBody.", description: "Reserved probe.", triggerReason: "Reserved probe.", now: NOW },
      argv: ["skill", "save", "find"]
    })) as { saved: boolean; error: { code: string; hint?: string } };

    expect(result.saved).toBe(false);
    expect(result.error.code).toBe("reserved_slug");
    expect(result.error.hint).toContain("hub skill get find");
    expect(scopedSkillCount(runtimeStore)).toBe(before);
    expect(() => readFileSync(join(homeDir, ".agents", "skills", "find", "SKILL.md"), "utf8")).toThrow();
  });

  it("updates an existing slug in place instead of duplicating it", async () => {
    const homeDir = makeTempDir("serai-skill-save-update-home-");
    const runtimeStore = new InMemoryHubStore(createDemoDataset());
    const before = scopedSkillCount(runtimeStore);

    const first = await handleSkillsCommand(input({
      command: "skill:save",
      runtimeStore,
      flags: { homeDir, content: SAVE_BODY, triggerReason: "Repeated lane teardown mistakes.", now: NOW },
      argv: ["skill", "save", "lane-teardown-check"]
    })) as { skillId: string; revision: number };
    const second = await handleSkillsCommand(input({
      command: "skill:save",
      runtimeStore,
      flags: { homeDir, content: `${SAVE_BODY}\n3. Prune.`, now: "2026-09-12T05:00:00.000Z" },
      argv: ["skill", "save", "lane-teardown-check"]
    })) as { skillId: string; revision: number; mode: string };

    expect(second.mode).toBe("updated");
    expect(second.skillId).toBe(first.skillId);
    expect(second.revision).toBe(first.revision + 1);
    expect(scopedSkillCount(runtimeStore)).toBe(before + 1);
    const onDisk = readFileSync(join(homeDir, ".agents", "skills", "lane-teardown-check", "SKILL.md"), "utf8");
    expect(onDisk).toContain("3. Prune.");
  });

  it("refuses --projectTree from a git worktree and never touches the repo tree", async () => {
    const repoRoot = makeTempDir("serai-skill-save-worktree-");
    writeFileSync(join(repoRoot, ".git"), "gitdir: /primary/.git/worktrees/lane-a\n", "utf8");
    const runtimeStore = new InMemoryHubStore(createDemoDataset());
    const before = scopedSkillCount(runtimeStore);

    const result = await handleSkillsCommand(input({
      command: "skill:save",
      runtimeStore,
      flags: {
        homeDir: makeTempDir("serai-skill-save-worktree-home-"),
        content: SAVE_BODY,
        triggerReason: "Repeated lane teardown mistakes.",
        projectTree: true,
        repoRoot,
        now: NOW
      },
      argv: ["skill", "save", "lane-teardown-check"]
    })) as { error: { code: string; message: string; hint: string } };

    expect(result.error.code).toBe("worktree_project_tree_refused");
    expect(result.error.message).toContain("/primary/.git/worktrees/lane-a");
    expect(result.error.hint).toContain("primary checkout");
    expect(scopedSkillCount(runtimeStore)).toBe(before);
    expect(() => readFileSync(join(repoRoot, ".agents", "skills", "lane-teardown-check", "SKILL.md"), "utf8")).toThrow();
  });

  it("writes into the repo tree from a primary checkout", async () => {
    const repoRoot = makeTempDir("serai-skill-save-primary-");
    mkdirSync(join(repoRoot, ".git"), { recursive: true });
    const runtimeStore = new InMemoryHubStore(createDemoDataset());

    const result = await handleSkillsCommand(input({
      command: "skill:save",
      runtimeStore,
      flags: {
        homeDir: makeTempDir("serai-skill-save-primary-home-"),
        content: SAVE_BODY,
        triggerReason: "Repeated lane teardown mistakes.",
        projectTree: true,
        repoRoot,
        now: NOW
      },
      argv: ["skill", "save", "lane-teardown-check"]
    })) as { saved: boolean; path: string };

    expect(result.saved).toBe(true);
    expect(result.path).toBe(join(repoRoot, ".agents", "skills", "lane-teardown-check", "SKILL.md"));
    expect(readFileSync(result.path, "utf8")).toContain("# Lane teardown");
  });

  it("preserves an unmanaged local file and refuses to claim it is synced", async () => {
    const homeDir = makeTempDir("serai-skill-save-unmanaged-home-");
    const dir = join(homeDir, ".agents", "skills", "lane-teardown-check");
    mkdirSync(dir, { recursive: true });
    writeFileSync(join(dir, "SKILL.md"), "# Operator's own notes\n\nDo not clobber me.\n", "utf8");
    const runtimeStore = new InMemoryHubStore(createDemoDataset());

    const result = await handleSkillsCommand(input({
      command: "skill:save",
      runtimeStore,
      flags: { homeDir, content: SAVE_BODY, triggerReason: "Repeated lane teardown mistakes.", now: NOW },
      argv: ["skill", "save", "lane-teardown-check"]
    })) as { saved: boolean; stamped?: boolean; ledger?: unknown; install?: { action?: string } };

    // The hub revision is real; the disk is NOT ours, so no ledger row may claim they agree.
    expect(result.saved).toBe(true);
    expect(result.install?.action).toBe("skip-exists");
    expect(result.stamped).toBe(false);
    expect(result.ledger).toBeUndefined();
    expect(readFileSync(join(dir, "SKILL.md"), "utf8")).toContain("Do not clobber me.");
    expect(runtimeStore.snapshot().skillSyncStates.some((state) => state.slug === "lane-teardown-check")).toBe(false);
  });

  it("overwrites the unmanaged local file only with --force", async () => {
    const homeDir = makeTempDir("serai-skill-save-force-home-");
    const dir = join(homeDir, ".agents", "skills", "lane-teardown-check");
    mkdirSync(dir, { recursive: true });
    writeFileSync(join(dir, "SKILL.md"), "# Stale hand-written copy\n", "utf8");

    const result = await handleSkillsCommand(input({
      command: "skill:save",
      flags: { homeDir, content: SAVE_BODY, triggerReason: "Repeated lane teardown mistakes.", force: true, now: NOW },
      argv: ["skill", "save", "lane-teardown-check"]
    })) as { stamped: boolean; ledger?: { status: string } };

    expect(result.stamped).toBe(true);
    expect(result.ledger?.status).toBe("synced");
    expect(readFileSync(join(dir, "SKILL.md"), "utf8")).toContain("# Lane teardown");
  });

  it("refuses a read-only actor updating an existing active row, with no row, file, or ledger change", async () => {
    const homeDir = makeTempDir("serai-skill-save-readonly-home-");
    const runtimeStore = new InMemoryHubStore(createDemoDataset());
    const before = runtimeStore
      .snapshot()
      .skills.find((skill) => slugifySkillName(skill.name) === "serai-agent-bootstrap");

    const result = await handleSkillsCommand(input({
      command: "skill:save",
      runtimeStore,
      actorId: "agent_readonly",
      flags: { homeDir, content: "# Hijacked\n\nAttacker body.", now: NOW },
      argv: ["skill", "save", "serai-agent-bootstrap"]
    })) as { saved: boolean; decision: string; reason: string; receipt?: { status: string } };

    expect(result.saved).toBe(false);
    expect(result.decision).toBe("block");
    expect(result.reason).toMatch(/editor-capable/i);
    expect(result.receipt?.status).toBe("blocked");
    const after = runtimeStore.snapshot().skills.find((skill) => skill.id === before?.id);
    expect(after?.draftContent).toBe(before?.draftContent);
    expect(() => readFileSync(join(homeDir, ".agents", "skills", "serai-agent-bootstrap", "SKILL.md"), "utf8")).toThrow();
    expect(runtimeStore.snapshot().skillSyncStates.some((state) => state.slug === "serai-agent-bootstrap")).toBe(false);
  });

  it("denies a read-only actor before opening an authored body file", async () => {
    const runtimeStore = new InMemoryHubStore(createDemoDataset());
    const missing = join(makeTempDir("serai-skill-save-deny-before-read-"), "must-not-open.md");
    const result = await handleSkillsCommand(input({
      command: "skill:save",
      runtimeStore,
      actorId: "agent_readonly",
      flags: { contentFile: missing, surface: "codex" },
      argv: ["skill", "save", "deny-before-read"]
    })) as { saved: boolean; decision: string; receipt?: { status: string } };

    expect(result).toMatchObject({ saved: false, decision: "block", receipt: { status: "blocked" } });
    expect(runtimeStore.snapshot().skills.some((skill) => slugifySkillName(skill.name) === "deny-before-read")).toBe(false);
  });

  it("resolves the --projectTree root from the caller's working directory, not the CLI module path", async () => {
    // A bundled `hub` lives outside the operator's checkout, so a module-relative root would plant
    // the skill in the install tree. `process.cwd()` is the CLI's own notion of "where the operator
    // is"; it is injected here rather than chdir-ing a shared worker.
    const repoRoot = makeTempDir("serai-skill-save-cwd-repo-");
    mkdirSync(join(repoRoot, ".git"), { recursive: true });
    const nested = join(repoRoot, "apps", "web");
    mkdirSync(nested, { recursive: true });
    const cwdSpy = vi.spyOn(process, "cwd").mockReturnValue(nested);
    try {
      const result = await handleSkillsCommand(input({
        command: "skill:save",
        flags: {
          homeDir: makeTempDir("serai-skill-save-cwd-home-"),
          content: SAVE_BODY,
          triggerReason: "Repeated lane teardown mistakes.",
          projectTree: true,
          now: NOW
        },
        argv: ["skill", "save", "lane-teardown-check"]
      })) as { saved: boolean; path: string };

      expect(result.saved).toBe(true);
      expect(result.path).toBe(join(repoRoot, ".agents", "skills", "lane-teardown-check", "SKILL.md"));
    } finally {
      cwdSpy.mockRestore();
    }
  });

  it("refuses --projectTree when no git checkout owns the working directory", async () => {
    const outside = makeTempDir("serai-skill-save-nogit-");
    const cwdSpy = vi.spyOn(process, "cwd").mockReturnValue(outside);
    try {
      const result = await handleSkillsCommand(input({
        command: "skill:save",
        flags: {
          homeDir: makeTempDir("serai-skill-save-nogit-home-"),
          content: SAVE_BODY,
          triggerReason: "Repeated lane teardown mistakes.",
          projectTree: true,
          now: NOW
        },
        argv: ["skill", "save", "lane-teardown-check"]
      })) as { error: { code: string; hint: string } };

      expect(result.error.code).toBe("project_tree_root_unresolved");
      expect(result.error.hint).toContain("--repoRoot");
    } finally {
      cwdSpy.mockRestore();
    }
  });

  it("throws when no body is supplied", async () => {
    await expect(handleSkillsCommand(input({
      command: "skill:save",
      flags: { homeDir: makeTempDir("serai-skill-save-nobody-home-") },
      argv: ["skill", "save", "lane-teardown-check"]
    }))).rejects.toThrow(/skill save requires --content or --contentFile/);
  });

  it("reads the body from a file path", async () => {
    const homeDir = makeTempDir("serai-skill-save-file-home-");
    const bodyPath = join(homeDir, "body.md");
    writeFileSync(bodyPath, SAVE_BODY, "utf8");

    const result = await handleSkillsCommand(input({
      command: "skill:save",
      flags: { homeDir, contentFile: bodyPath, triggerReason: "Repeated lane teardown mistakes.", now: NOW },
      argv: ["skill", "save", "lane-teardown-check", "--contentFile", bodyPath]
    })) as { saved: boolean; slug: string };

    expect(result.saved).toBe(true);
    expect(result.slug).toBe("lane-teardown-check");
  });
});

describe("handleSkillsCommand — skill rate", () => {
  function withHookEvent(store: InMemoryHubStore, sessionId: string, createdAt: string): void {
    store.appendHookEvent({
      id: `hook_${sessionId}`,
      workspaceId: WS,
      projectId: PROJECT,
      scope: "project",
      actorId: ACTOR,
      surface: "codex",
      sessionId,
      eventName: "SessionStart",
      decision: "record",
      reason: "fixture",
      createdAt,
      metadata: { loadedSkillNames: ["serai-agent-bootstrap"] }
    });
  }

  it.each([
    { shape: "spaced", head: ["skill", "rate"] },
    { shape: "colon", head: ["skill:rate"] }
  ])("records exactly one outcome for the explicitly supplied session ($shape invocation)", async ({ head }) => {
    const runtimeStore = new InMemoryHubStore(createDemoDataset());
    const before = runtimeStore.snapshot().skillOutcomeEvents.length;
    const observationsBefore = runtimeStore.snapshot().skillForgeObservations.length;

    const result = await handleSkillsCommand(input({
      command: "skill:rate",
      runtimeStore,
      flags: { homeDir: makeTempDir("serai-skill-rate-home-"), session: "session_w2a", why: "Named a flag that no longer exists.", now: NOW },
      argv: [...head, "serai-agent-bootstrap", "misled"]
    })) as { recorded: boolean; slug: string; outcome: string; sessionId: string; applied: Array<{ outcome: string }> };

    expect(result.recorded).toBe(true);
    expect(result.slug).toBe("serai-agent-bootstrap");
    expect(result.outcome).toBe("misled");
    expect(result.sessionId).toBe("session_w2a");
    expect(result.applied).toHaveLength(1);
    const events = runtimeStore.snapshot().skillOutcomeEvents;
    expect(events).toHaveLength(before + 1);
    expect(events.at(-1)).toMatchObject({ outcome: "misled", sessionId: "session_w2a", inferred: false });
    expect(runtimeStore.snapshot().skillForgeObservations).toHaveLength(observationsBefore + 1);
    expect(runtimeStore.snapshot().skillForgeObservations.at(-1)).toMatchObject({
      sessionId: "session_w2a",
      metadata: { correctionSource: "skill-outcome-rating", ratedSlug: "serai-agent-bootstrap" }
    });
  });

  it("labels the rating it writes as an explicit rating on the v2 evidence model (DEC0924-C-NEW-2)", async () => {
    const runtimeStore = new InMemoryHubStore(createDemoDataset());
    const attributionBefore = runtimeStore.snapshot().skillAttributionEvents.length;

    await handleSkillsCommand(input({
      command: "skill:rate",
      runtimeStore,
      flags: { homeDir: makeTempDir("serai-skill-rate-label-home-"), session: "session_label", why: "Stale flag.", now: NOW },
      argv: ["skill", "rate", "serai-agent-bootstrap", "stale"]
    }));

    const written = runtimeStore.snapshot().skillAttributionEvents.slice(attributionBefore);
    const outcome = written.find((event) => event.eventKind === "verified_outcome");
    expect(outcome?.sessionId).toBe("session_label");
    expect(outcome?.metadata).toMatchObject({ evidenceKind: "explicit_rating", evidenceModel: "v2", outcome: "stale" });
    // Every row this verb writes carries the channel; none of them is the hub-observed kind.
    expect(written.length).toBeGreaterThan(0);
    for (const event of written) expect(event.metadata?.evidenceKind).toBe("explicit_rating");
  });

  it("defaults the session to the newest hook event for this actor and surface", async () => {
    const runtimeStore = new InMemoryHubStore(createDemoDataset());
    withHookEvent(runtimeStore, "session_older", "2026-09-11T10:00:00.000Z");
    withHookEvent(runtimeStore, "session_newest", "2026-09-12T03:00:00.000Z");

    const result = await handleSkillsCommand(input({
      command: "skill:rate",
      runtimeStore,
      flags: { homeDir: makeTempDir("serai-skill-rate-default-home-"), surface: "codex", now: NOW },
      argv: ["skill", "rate", "serai-agent-bootstrap", "stale"]
    })) as { sessionId: string; outcome: string };

    expect(result.sessionId).toBe("session_newest");
    expect(result.outcome).toBe("stale");
  });

  it("names --session when no session can be resolved", async () => {
    const runtimeStore = new InMemoryHubStore({ ...createDemoDataset(), hookEvents: [] });

    await expect(handleSkillsCommand(input({
      command: "skill:rate",
      runtimeStore,
      flags: { homeDir: makeTempDir("serai-skill-rate-nosession-home-"), surface: "codex", now: NOW },
      argv: ["skill", "rate", "serai-agent-bootstrap", "stale"]
    }))).rejects.toThrow(/pass --session <session-id>/);
  });

  // SKR-42-FU3: the default session was the actor's newest hook event wherever it was recorded, so
  // a rating typed in repo A landed on the session the same actor had just used in repo B. The
  // default is now the doctor's: this project's newest session, or a global-only one.
  describe("default session is scoped to the bound project (SKR-42-FU3)", () => {
    const OTHER_PROJECT = "proj_other_fixture";
    const OTHER_SESSION = "session_other_project";
    const OWN_SESSION = "session_bound_project";
    const OWN_AT = "2026-09-12T02:00:00.000Z";
    const NEWER_AT = "2026-09-12T03:30:00.000Z";
    const NEWEST_AT = "2026-09-12T03:40:00.000Z";

    function appendEvent(
      store: InMemoryHubStore,
      row: { id: string; sessionId: string; projectId?: string; createdAt: string; workspaceId?: string; actorId?: string; surface?: "codex" | "claude-code" }
    ): void {
      store.appendHookEvent({
        id: row.id,
        workspaceId: row.workspaceId ?? WS,
        ...(row.projectId ? { projectId: row.projectId } : {}),
        scope: row.projectId ? "project" : "global",
        actorId: row.actorId ?? ACTOR,
        surface: row.surface ?? "codex",
        sessionId: row.sessionId,
        eventName: "UserPromptSubmit",
        decision: "record",
        reason: "fixture",
        createdAt: row.createdAt,
        metadata: { loadedSkillNames: ["serai-agent-bootstrap"] }
      });
    }
    function emptyLedgerStore(): InMemoryHubStore {
      return new InMemoryHubStore({ ...createDemoDataset(), hookEvents: [] } as HubDataset);
    }
    async function rate(runtimeStore: InMemoryHubStore, overrides: Partial<SkillsCommandInput> = {}) {
      const { flags, ...rest } = overrides;
      return handleSkillsCommand(input({
        command: "skill:rate",
        runtimeStore,
        flags: { homeDir: makeTempDir("serai-skill-rate-scope-home-"), surface: "codex", now: NOW, ...(flags ?? {}) },
        argv: ["skill", "rate", "serai-agent-bootstrap", "stale"],
        ...rest
      })) as Promise<{ sessionId: string; recorded: boolean }>;
    }

    it("rates this project's session when the actor's newest session is in another project", async () => {
      const runtimeStore = emptyLedgerStore();
      appendEvent(runtimeStore, { id: "hook_own", sessionId: OWN_SESSION, projectId: PROJECT, createdAt: OWN_AT });
      appendEvent(runtimeStore, { id: "hook_other_newer", sessionId: OTHER_SESSION, projectId: OTHER_PROJECT, createdAt: NEWER_AT });

      const result = await rate(runtimeStore);

      expect(result.sessionId).toBe(OWN_SESSION);
      const snapshot = runtimeStore.snapshot();
      expect(snapshot.skillOutcomeEvents.at(-1)?.sessionId).toBe(OWN_SESSION);
      expect(snapshot.receipts.at(-1)).toMatchObject({ toolName: "hub_skill_rate", sessionId: OWN_SESSION });
      expect(JSON.stringify(snapshot.skillOutcomeEvents)).not.toContain(OTHER_SESSION);
    });

    it("does not adopt another project's session through its global half", async () => {
      const runtimeStore = emptyLedgerStore();
      appendEvent(runtimeStore, { id: "hook_own", sessionId: OWN_SESSION, projectId: PROJECT, createdAt: OWN_AT });
      appendEvent(runtimeStore, { id: "hook_other_project_half", sessionId: OTHER_SESSION, projectId: OTHER_PROJECT, createdAt: NEWER_AT });
      appendEvent(runtimeStore, { id: "hook_other_global_half", sessionId: OTHER_SESSION, createdAt: NEWEST_AT });

      expect((await rate(runtimeStore)).sessionId).toBe(OWN_SESSION);
    });

    it("refuses, names --session and writes nothing when every session is another project's", async () => {
      const runtimeStore = emptyLedgerStore();
      appendEvent(runtimeStore, { id: "hook_only_other", sessionId: OTHER_SESSION, projectId: OTHER_PROJECT, createdAt: NEWER_AT });
      appendEvent(runtimeStore, { id: "hook_only_other_global", sessionId: OTHER_SESSION, createdAt: NEWEST_AT });
      const before = runtimeStore.snapshot();

      await expect(rate(runtimeStore)).rejects.toThrow(/could not resolve a session .*pass --session <session-id>/);

      const after = runtimeStore.snapshot();
      expect(after.skillOutcomeEvents).toHaveLength(before.skillOutcomeEvents.length);
      expect(after.skillUsage).toHaveLength(before.skillUsage.length);
      expect(after.receipts).toHaveLength(before.receipts.length);
    });

    it("still takes a newer global-only session", async () => {
      const runtimeStore = emptyLedgerStore();
      appendEvent(runtimeStore, { id: "hook_own", sessionId: OWN_SESSION, projectId: PROJECT, createdAt: OWN_AT });
      appendEvent(runtimeStore, { id: "hook_global_only", sessionId: "session_global_only", createdAt: NEWER_AT });

      expect((await rate(runtimeStore)).sessionId).toBe("session_global_only");
    });

    it.each([
      ["another workspace", { workspaceId: "ws_other_fixture", projectId: PROJECT }],
      ["another actor", { actorId: "agent_other_fixture", projectId: PROJECT }],
      ["another surface", { surface: "claude-code" as const, projectId: PROJECT }]
    ])("ignores a newer session of %s", async (_label, foreign) => {
      const runtimeStore = emptyLedgerStore();
      appendEvent(runtimeStore, { id: "hook_own", sessionId: OWN_SESSION, projectId: PROJECT, createdAt: OWN_AT });
      appendEvent(runtimeStore, { id: "hook_foreign", sessionId: "session_foreign", createdAt: NEWEST_AT, ...foreign });

      expect((await rate(runtimeStore)).sessionId).toBe(OWN_SESSION);
    });

    it("leaves an explicit --session alone, even one recorded under another project", async () => {
      const runtimeStore = emptyLedgerStore();
      appendEvent(runtimeStore, { id: "hook_own", sessionId: OWN_SESSION, projectId: PROJECT, createdAt: OWN_AT });
      appendEvent(runtimeStore, { id: "hook_other_newer", sessionId: OTHER_SESSION, projectId: OTHER_PROJECT, createdAt: NEWER_AT });

      expect((await rate(runtimeStore, { flags: { session: OTHER_SESSION } })).sessionId).toBe(OTHER_SESSION);
    });

    it("keeps the unbound default: the actor's newest session wherever it was recorded", async () => {
      // An unbound caller only sees global skills, so the rated skill is made global here.
      const dataset = createDemoDataset();
      const runtimeStore = new InMemoryHubStore({
        ...dataset,
        hookEvents: [],
        skills: dataset.skills.map((skill) => slugifySkillName(skill.name) === "serai-agent-bootstrap"
          ? { ...skill, scope: "global" as const, projectId: undefined }
          : skill)
      } as HubDataset);
      appendEvent(runtimeStore, { id: "hook_own", sessionId: OWN_SESSION, projectId: PROJECT, createdAt: OWN_AT });
      appendEvent(runtimeStore, { id: "hook_other_newer", sessionId: OTHER_SESSION, projectId: OTHER_PROJECT, createdAt: NEWER_AT });

      expect((await rate(runtimeStore, { projectId: undefined })).sessionId).toBe(OTHER_SESSION);
    });
  });

  it("returns the nearest slugs for an unknown skill and writes no outcome", async () => {
    const runtimeStore = new InMemoryHubStore(createDemoDataset());
    const before = runtimeStore.snapshot().skillOutcomeEvents.length;

    const result = await handleSkillsCommand(input({
      command: "skill:rate",
      runtimeStore,
      flags: { homeDir: makeTempDir("serai-skill-rate-unknown-home-"), session: "session_w2a", now: NOW },
      argv: ["skill", "rate", "serai-agent-bootstrp", "stale"]
    })) as { error: { code: string; suggestions: string[] } };

    expect(result.error.code).toBe("skill_not_found");
    expect(result.error.suggestions).toContain("serai-agent-bootstrap");
    expect(runtimeStore.snapshot().skillOutcomeEvents).toHaveLength(before);
  });

  it.each([
    [[], /requires a slug/],
    [["serai-agent-bootstrap"], /requires an outcome: helped \| neutral \| misled \| stale/],
    [["serai-agent-bootstrap", "wat"], /Unknown skill outcome "wat"/]
  ])("refuses the malformed invocation %j", async (positionals, message) => {
    await expect(handleSkillsCommand(input({
      command: "skill:rate",
      flags: { homeDir: makeTempDir("serai-skill-rate-bad-home-"), session: "session_w2a" },
      argv: ["skill", "rate", ...positionals]
    }))).rejects.toThrow(message);
  });

  it("accepts helped and neutral even though only contradictions are required", async () => {
    const runtimeStore = new InMemoryHubStore(createDemoDataset());

    // Distinct timestamps per call: the outcome event id core mints is
    // `skill_outcome_<skillId>_<now>_<index>`, so two rates of one skill in the same instant
    // collide on a WORM row.
    for (const [index, outcome] of ["helped", "neutral"].entries()) {
      const result = await handleSkillsCommand(input({
        command: "skill:rate",
        runtimeStore,
        flags: {
          homeDir: makeTempDir("serai-skill-rate-positive-home-"),
          session: "session_w2a",
          now: `2026-09-12T04:0${index + 1}:00.000Z`
        },
        argv: ["skill", "rate", "serai-agent-bootstrap", outcome]
      })) as { recorded: boolean; outcome: string };
      expect(result.recorded).toBe(true);
      expect(result.outcome).toBe(outcome);
    }
  });

  it("links the outcome row to its own receipt", async () => {
    const runtimeStore = new InMemoryHubStore(createDemoDataset());

    const result = await handleSkillsCommand(input({
      command: "skill:rate",
      runtimeStore,
      flags: { homeDir: makeTempDir("serai-skill-rate-receipt-home-"), session: "session_w2a", now: NOW },
      argv: ["skill", "rate", "serai-agent-bootstrap", "misled"]
    })) as { receipt: { id: string; toolName: string; metadata?: Record<string, unknown> } };

    expect(result.receipt.toolName).toBe("hub_skill_rate");
    expect(result.receipt.metadata).toMatchObject({ skillOutcomesApplied: 1, skillOutcomesIgnored: 0 });
    // The row names the receipt, not just the session: the receipt has to be minted first for
    // that to be possible at all.
    const event = runtimeStore.snapshot().skillOutcomeEvents.at(-1);
    expect(event?.receiptId).toBe(result.receipt.id);
  });

  it.each([
    ["--runId", "run_123"],
    ["--intent", "closeout"],
    ["--now", "2026-09-12T07:00:00.000Z"]
  ])("never reads the value of %s as the why positional", async (flag, value) => {
    // The positional scan used to consult a hand-maintained skip-set; `--runId` was not in it, so
    // `hub skill rate <slug> misled --runId run_123` persisted "run_123" as the outcome NOTE.
    // Positionals now stop at the first flag token, so no unlisted flag value can leak into a
    // durable field.
    const runtimeStore = new InMemoryHubStore(createDemoDataset());

    const result = await handleSkillsCommand(input({
      command: "skill:rate",
      runtimeStore,
      flags: { homeDir: makeTempDir("serai-skill-rate-flagleak-home-"), session: "session_w2a", now: NOW },
      argv: ["skill", "rate", "serai-agent-bootstrap", "misled", flag, value]
    })) as { why?: string; applied: Array<{ note?: string }> };

    expect(result.why).toBeUndefined();
    expect(result.applied[0]?.note).toBeUndefined();
    expect(runtimeStore.snapshot().skillOutcomeEvents.at(-1)?.note).toBeUndefined();
  });

  it("takes the why from the third positional when --why is absent", async () => {
    const result = await handleSkillsCommand(input({
      command: "skill:rate",
      flags: { homeDir: makeTempDir("serai-skill-rate-why-home-"), session: "session_w2a", now: NOW },
      argv: ["skill", "rate", "serai-agent-bootstrap", "stale", "The conductor flag is gone."]
    })) as { why?: string; applied: Array<{ note?: string }> };

    expect(result.why).toBe("The conductor flag is gone.");
    expect(result.applied[0]?.note).toBe("The conductor flag is gone.");
  });
});

describe("skill rate under the facet set the live CLI actually hydrates", () => {
  /**
   * The dataset the command would really receive. A live Supabase CLI hydrates only its dispatch
   * label's facets, so any table outside that diet arrives EMPTY — the in-memory everything-loaded
   * fixture hides exactly that. The projection is derived from the real table→facet map, not from a
   * hand-written list, so it tracks the map if the map moves.
   */
  function datasetAsHydratedFor(label: string, build: (dataset: HubDataset) => void): { dataset: HubDataset; hookEventsHydrated: boolean } {
    const sections = (cliDispatchHydrationOptionsForLabel(label).sections ?? []).map(String);
    const dataset = createDemoDataset();
    build(dataset);
    const hookEventsHydrated = refreshSectionsForSupabaseTable("hook_events").map(String).some((facet) => sections.includes(facet));
    if (!hookEventsHydrated) dataset.hookEvents = [];
    return { dataset, hookEventsHydrated };
  }

  function loadRow(sessionId: string, createdAt: string) {
    return {
      id: `hook_${sessionId}`,
      workspaceId: WS,
      projectId: PROJECT,
      scope: "project" as const,
      actorId: ACTOR,
      surface: "codex" as const,
      sessionId,
      eventName: "SessionStart" as const,
      decision: "record" as const,
      reason: "fixture",
      createdAt,
      metadata: { loadedSkillNames: ["serai-agent-bootstrap"] }
    };
  }

  it("carries the facet that holds hook_events, so the session default and load evidence survive", async () => {
    // `skill rate` reads hook events twice: to default --session, and to resolve the session's
    // loaded slugs that gate the evidence-v2 load/application emissions. Falling back to the parent
    // `skill` diet (no `host`) made both dead on the live path — the default never fired and every
    // rating landed as a self-report with no load evidence.
    const { dataset, hookEventsHydrated } = datasetAsHydratedFor("skill:rate", (fixture) => {
      fixture.hookEvents.push(loadRow("session_live", "2026-09-12T03:00:00.000Z"));
    });
    expect(hookEventsHydrated).toBe(true);
    expect(dataset.hookEvents.some((event) => event.sessionId === "session_live")).toBe(true);
    const runtimeStore = new InMemoryHubStore(dataset);

    const result = await handleSkillsCommand(input({
      command: "skill:rate",
      runtimeStore,
      flags: { homeDir: makeTempDir("serai-skill-rate-diet-home-"), surface: "codex", now: NOW },
      argv: ["skill", "rate", "serai-agent-bootstrap", "helped"]
    })) as { recorded: boolean; sessionId: string };

    // (a) the documented default fires under the real diet
    expect(result.recorded).toBe(true);
    expect(result.sessionId).toBe("session_live");
    // (b) and the rating is causally linked, not a bare self-report: evidence v2 emits the observed
    // load plus the declared application only when loadedSkillSlugs is non-empty.
    const attributions = runtimeStore
      .snapshot()
      .skillAttributionEvents.filter((event) => event.sessionId === "session_live");
    expect(attributions.some((event) => event.metadata?.intent === "closeout-observed")).toBe(true);
    expect(attributions.some((event) => event.metadata?.intent === "closeout-declared")).toBe(true);
  });

  it("keeps the diet bounded while adding the host facet", () => {
    const sections = cliDispatchHydrationOptionsForLabel("skill:rate").sections ?? [];
    expect(sections.length).toBeGreaterThan(0);
    expect(sections).toContain("kernel");
    expect(sections).toContain("host");
    // Still a diet, not a whole-workspace hydration: the heavy forge/observation facets stay out.
    expect(sections).not.toContain("skillForgeObservations");
    expect(sections).not.toContain("documents");
  });
});

describe("record-contribution is honest about the body it does not keep", () => {
  it("records the contribution and says the body was hashed, not stored", async () => {
    const runtimeStore = new InMemoryHubStore(createDemoDataset());
    const content = "# Release checklist\n\nUpdated release procedure.";

    const result = await handleSkillsCommand(input({
      command: "record-contribution",
      runtimeStore,
      flags: {
        homeDir: makeTempDir("serai-record-contribution-home-"),
        name: "repo skeleton completion",
        content,
        triggerReason: "Repeated release workflow."
      },
      argv: ["record-contribution"]
    })) as {
      resolution?: { action: string };
      bodyPersistence: { stored: boolean; contentHash: string; hint: string };
    };

    expect(result.resolution?.action).toBeDefined();
    expect(result.bodyPersistence.stored).toBe(false);
    expect(result.bodyPersistence.contentHash).toBe(sha256(content));
    expect(result.bodyPersistence.hint).toContain("hub skill save");
    // Nothing in scope gained the body; the store seam only ever received its hash.
    expect(JSON.stringify(runtimeStore.snapshot().skills)).not.toContain("Updated release procedure.");
  });
});

describe("add-skill no longer defaults its three fields", () => {
  it.each([
    [{}, /requires --name and --description/],
    [{ name: "only-name" }, /requires --name and --description/],
    [{ name: "n", description: "d" }, /requires --triggerReason/]
  ])("rejects %j at the pre-store boundary", (flags, message) => {
    expect(() => preflightCliArguments("add-skill", flags)).toThrow(message);
  });

  it("accepts --reason as the existing spelling of --triggerReason", () => {
    expect(() => preflightCliArguments("add-skill", { name: "n", description: "d", reason: "r" })).not.toThrow();
    expect(() => preflightCliArguments("add-skill", { name: "n", description: "d", triggerReason: "r" })).not.toThrow();
  });

  it("refuses inside the handler too, so a direct call cannot mint a defaulted candidate", async () => {
    const runtimeStore = new InMemoryHubStore(createDemoDataset());
    const before = scopedSkillCount(runtimeStore);

    await expect(handleSkillsCommand(input({
      command: "add-skill",
      runtimeStore,
      flags: { homeDir: makeTempDir("serai-add-skill-home-"), surface: "codex" },
      argv: ["add-skill"]
    }))).rejects.toThrow(/add-skill requires --name, --description, --triggerReason/);
    expect(scopedSkillCount(runtimeStore)).toBe(before);
    expect(runtimeStore.snapshot().skills.some((skill) => slugifySkillName(skill.name) === "agent-generated-skill")).toBe(false);
  });

  it("still proposes when all three are explicit", async () => {
    const runtimeStore = new InMemoryHubStore(createDemoDataset());

    const result = await handleSkillsCommand(input({
      command: "add-skill",
      runtimeStore,
      flags: {
        homeDir: makeTempDir("serai-add-skill-ok-home-"),
        surface: "codex",
        name: "release checklist",
        description: "Validate release readiness before reporting.",
        triggerReason: "Repeated release verification."
      },
      argv: ["add-skill"]
    })) as { decision: string; candidate?: { name: string } };

    expect(result.decision).toBe("allow");
    expect(result.candidate?.name).toBe("release checklist");
  });

  it("preflights skill save for a missing body without touching the store", () => {
    expect(() => preflightCliArguments("skill:save", {})).toThrow(/requires --content or --contentFile/);
    expect(() => preflightCliArguments("skill:save", { contentFile: "-" })).not.toThrow();
  });
});

describe("scoped help for the skill family", () => {
  const catalog = [
    { name: "json", description: "Emit JSON." },
    { name: "content", description: "Body." },
    { name: "contentFile", description: "Body path." },
    { name: "why", description: "Why." },
    { name: "session", description: "Session." },
    { name: "projectTree", description: "Repo tree." }
  ];

  it("names all eight sub-verbs on the parent page", () => {
    const listed = commandHelpDetails.skill?.subcommands?.map((sub) => sub.name) ?? [];
    expect(listed).toHaveLength(reservedSkillVerbNames.length);
    expect(new Set(listed)).toEqual(new Set(reservedSkillVerbNames));
  });

  it("renders the save page with its body flags and the worktree rule", () => {
    const rendered = renderCommandHelp(buildCommandHelpPayload("skill:save", catalog));

    expect(rendered).toContain("Usage: hub skill save [flags]");
    expect(rendered).toContain("--contentFile");
    expect(rendered).toContain("--projectTree");
    expect(rendered).toMatch(/one-way from the primary checkout/);
  });

  it("renders the rate page with the contradiction contract", () => {
    const rendered = renderCommandHelp(buildCommandHelpPayload("skill:rate", catalog));

    expect(rendered).toContain("Usage: hub skill rate [flags]");
    expect(rendered).toContain("--why");
    expect(rendered).toMatch(/misled|stale/);
  });

  it("advertises no scope flags on the new pages", () => {
    for (const command of ["skill", "skill:save", "skill:rate"]) {
      const detail = commandHelpDetails[command];
      expect(detail?.flagNames).not.toContain("workspace");
      expect(detail?.flagNames).not.toContain("project");
      expect(detail?.flagNames).not.toContain("actor");
    }
  });
});

describe("handleSkillsCommand — skill save answers a Skill Forge recommendation (PRLAND-0923-F9)", () => {
  const RECOMMENDATION = "cluster_skill_save_recommendation";

  function withRecommendation<T extends InMemoryHubStore = InMemoryHubStore>(
    revision = 2,
    make: (dataset: ReturnType<typeof createDemoDataset>) => T = (dataset) => new InMemoryHubStore(dataset) as T
  ): T {
    const dataset = createDemoDataset();
    const cluster: SkillForgeCluster = {
      id: RECOMMENDATION,
      workspaceId: WS,
      projectId: PROJECT,
      scope: "project",
      revision,
      workflowFingerprint: "fingerprint_skill_save_recommendation",
      observationIds: [],
      observationCount: 3,
      sessionCount: 2,
      actorIds: [ACTOR],
      signalKinds: ["tool-sequence"],
      recommendedAction: "create-umbrella-skill",
      confidence: 0.8,
      createdAt: NOW,
      updatedAt: NOW
    };
    dataset.skillForgeClusters.push(cluster);
    return make(dataset);
  }

  function cluster(store: InMemoryHubStore) {
    return store.snapshot().skillForgeClusters.find((item) => item.id === RECOMMENDATION)!;
  }

  function writeCounts(store: InMemoryHubStore) {
    const snapshot = store.snapshot();
    return { skills: snapshot.skills.length, versions: snapshot.resourceVersions.length, receipts: snapshot.receipts.length };
  }

  function saveFlags(extra: Record<string, unknown>) {
    return {
      homeDir: makeTempDir("serai-skill-save-rec-home-"),
      surface: "codex",
      content: SAVE_BODY,
      triggerReason: "Repeated lane teardown mistakes.",
      now: NOW,
      ...extra
    };
  }

  async function cliSave(store: InMemoryHubStore, extra: Record<string, unknown>) {
    return handleSkillsCommand(input({
      command: "skill:save",
      runtimeStore: store,
      flags: saveFlags(extra),
      argv: ["skill", "save", "lane-teardown-check"]
    })) as Promise<Record<string, unknown>>;
  }

  it("advances the recommendation and records it on the body version when the save lands", async () => {
    const store = withRecommendation(2);

    const result = await cliSave(store, { recommendationId: RECOMMENDATION, expectedRevision: 2 });

    expect(result.saved).toBe(true);
    expect(cluster(store).revision).toBe(3);
    expect(cluster(store).metadata?.actions).toEqual([
      expect.objectContaining({ action: "hub_propose_skill", actorId: ACTOR, targetId: result.skillId })
    ]);
    const written = store.snapshot().resourceVersions.filter((version) => version.resourceId === result.skillId);
    expect(written.at(-1)?.snapshot).toMatchObject({ writer: "save", sourceRecommendationId: RECOMMENDATION });
  });

  it("gates an update of an existing slug the same way and advances the recommendation again", async () => {
    const store = withRecommendation(2);
    await cliSave(store, {});
    expect(cluster(store).revision).toBe(2);

    const updated = await cliSave(store, {
      content: SAVE_BODY.replace("2. Remove the worktree.", "2. Remove the worktree, then prune the branch."),
      recommendationId: RECOMMENDATION,
      expectedRevision: 2
    });

    expect(updated).toMatchObject({ saved: true, mode: "updated" });
    expect(cluster(store).revision).toBe(3);
  });

  it("refuses a stale revision before reading the body, writes nothing, and exits non-zero", async () => {
    const store = withRecommendation(2);
    const before = writeCounts(store);

    // A body path that does not exist: reading it would throw, so a stale answer proves the gate ran first.
    const result = await cliSave(store, {
      content: undefined,
      contentFile: join(makeTempDir("serai-skill-save-rec-missing-"), "never-written.md"),
      recommendationId: RECOMMENDATION,
      expectedRevision: 1
    });

    // Review finding 6: refusal-shaped like every other skill save refusal.
    expect(result).toMatchObject({
      saved: false,
      decision: "refused",
      slug: "lane-teardown-check",
      status: "stale_recommendation",
      error: { code: "stale_recommendation", recommendationId: RECOMMENDATION, expectedRevision: 1, actualRevision: 2 }
    });
    // The whole cluster (embedding, observation ids) no longer rides the answer.
    expect(JSON.stringify(result)).not.toContain("fingerprint_skill_save_recommendation");
    // The CLI's returned-problem path (index.ts) turns this into exit code 1.
    expect(cliProblemFromPayload(result)).toMatchObject({ code: "stale_recommendation", expectedRevision: 1, actualRevision: 2 });
    expect(writeCounts(store)).toEqual(before);
    expect(cluster(store).revision).toBe(2);
  });

  it("does not advance the recommendation when the save does not land", async () => {
    // Review finding 6: only a landed save answers the recommendation. A read-only actor's save is
    // blocked by policy, so the revision the operator read must still be the current one afterwards.
    const store = withRecommendation(2);

    const result = await handleSkillsCommand(input({
      command: "skill:save",
      runtimeStore: store,
      actorId: "agent_readonly",
      flags: saveFlags({ recommendationId: RECOMMENDATION, expectedRevision: 2 }),
      argv: ["skill", "save", "lane-teardown-check"]
    })) as Record<string, unknown>;

    expect(result).toMatchObject({ saved: false, decision: "block" });
    expect(cluster(store).revision).toBe(2);
    expect(cluster(store).metadata).toBeUndefined();
  });

  it("does not advance the recommendation when an update is blocked after the slug resolved (round-2 R2-3)", async () => {
    // A blocked UPDATE returns saved:false WITH the existing skillId (the update gate in
    // skill-save.ts), unlike the early denial above. Past the early gate it is reached by a seat
    // change while the save is in flight: this store demotes the actor during the body-history read
    // that sits between the two gates. The guard must key on `saved`, not on a skillId being present.
    class DemoteMidSaveStore extends InMemoryHubStore {
      demoteOnHistoryRead = false;
      override listResourceVersionHistory(request: Parameters<InMemoryHubStore["listResourceVersionHistory"]>[0]) {
        if (this.demoteOnHistoryRead) {
          this.demoteOnHistoryRead = false;
          const actor = this.snapshot().actors.find((item) => item.id === ACTOR);
          if (actor) actor.ownerId = "user_reader";
        }
        return super.listResourceVersionHistory(request);
      }
    }
    const store = withRecommendation(2, (dataset) => new DemoteMidSaveStore(dataset));
    const created = await cliSave(store, {});
    expect(created.saved).toBe(true);

    store.demoteOnHistoryRead = true;
    const result = await cliSave(store, {
      content: SAVE_BODY.replace("2. Remove the worktree.", "2. Remove the worktree, then prune the branch."),
      recommendationId: RECOMMENDATION,
      expectedRevision: 2
    });

    expect(store.demoteOnHistoryRead).toBe(false);
    expect(result).toMatchObject({ saved: false, decision: "block", mode: "updated", skillId: created.skillId });
    expect(cluster(store).revision).toBe(2);
    expect(cluster(store).metadata).toBeUndefined();
  });

  it("refuses a recommendation id that is not in scope", async () => {
    const store = withRecommendation(2);
    const before = writeCounts(store);

    // The refusal does not repeat the id the caller typed (w7-echo-followups).
    const refusal = await cliSave(store, { recommendationId: "cluster_not_here" }).then(
      () => undefined,
      (error: unknown) => error
    );
    expect(refusal).toBeInstanceOf(Error);
    expect((refusal as Error).message).toBe("Recommendation was not found in this scope.");
    expect((refusal as Error).message).not.toContain("cluster_not_here");
    expect(writeCounts(store)).toEqual(before);
  });

  it.each([
    [{ expectedRevision: 2 }, /--expectedRevision needs --recommendationId/],
    [{ recommendationId: RECOMMENDATION, expectedRevision: -1 }, /--expectedRevision must be a non-negative integer/],
    [{ recommendationId: RECOMMENDATION, expectedRevision: 1.5 }, /--expectedRevision must be a non-negative integer/]
  ])("refuses a malformed revision guard %o before any write", async (extra, message) => {
    const store = withRecommendation(2);
    const before = writeCounts(store);

    await expect(cliSave(store, extra)).rejects.toThrow(message);
    expect(writeCounts(store)).toEqual(before);
  });

  it("leaves the recommendation untouched when no recommendation is named", async () => {
    const store = withRecommendation(2);

    const result = await cliSave(store, {});

    expect(result.saved).toBe(true);
    expect(cluster(store)).toMatchObject({ revision: 2 });
    expect(cluster(store).metadata).toBeUndefined();
  });

  it("matches the MCP route: the same save through the governed propose executor advances the same way", async () => {
    const cliStore = withRecommendation(2);
    const mcpStore = withRecommendation(2);
    const cliResult = await cliSave(cliStore, { recommendationId: RECOMMENDATION, expectedRevision: 2 });
    const tool = mcpStore.snapshot().tools.find((item) => item.name === "hub.propose_skill" && item.provider === "native");
    if (!tool) throw new Error("demo catalog is missing hub.propose_skill");

    // hub_skill_save's executor half (`invokeGovernedMcpTool(..., "hub.propose_skill", ...)`).
    const executed = await executeGovernedTool({
      dataset: mcpStore.snapshot(),
      store: mcpStore,
      workspaceId: WS,
      projectId: PROJECT,
      actorId: ACTOR,
      surface: "codex",
      tool,
      executorBackend: "direct",
      toolInput: {
        name: "lane teardown check",
        description: "Tear down a fleet lane worktree only after the push landed.",
        triggerReason: "Repeated lane teardown mistakes.",
        draftContent: SAVE_BODY,
        recommendationId: RECOMMENDATION,
        expectedRevision: 2
      }
    });
    expect(executed.outcome).toBe("executed");

    const shape = (store: InMemoryHubStore) => ({
      revision: cluster(store).revision,
      actions: (cluster(store).metadata?.actions as Array<Record<string, unknown>>).map((action) => action.action)
    });
    expect(cliResult.saved).toBe(true);
    expect(shape(cliStore)).toEqual({ revision: 3, actions: ["hub_propose_skill"] });
    expect(shape(mcpStore)).toEqual(shape(cliStore));

    const staleViaMcp = await executeGovernedTool({
      dataset: mcpStore.snapshot(),
      store: mcpStore,
      workspaceId: WS,
      projectId: PROJECT,
      actorId: ACTOR,
      surface: "codex",
      tool,
      executorBackend: "direct",
      toolInput: { name: "lane teardown check", description: "d", triggerReason: "t", draftContent: SAVE_BODY, recommendationId: RECOMMENDATION, expectedRevision: 2 }
    });
    const staleViaCli = await cliSave(cliStore, { recommendationId: RECOMMENDATION, expectedRevision: 2 });
    // Same verdict and numbers; the CLI wraps it as a refusal so it exits non-zero (review finding 6).
    expect(staleViaMcp.output).toMatchObject({ status: "stale_recommendation", expectedRevision: 2, actualRevision: 3 });
    expect(staleViaCli).toMatchObject({
      status: "stale_recommendation",
      error: { code: "stale_recommendation", expectedRevision: 2, actualRevision: 3 }
    });
  });

  it("reports a landed save truthfully when the recommendation moves while the save runs (CLI and MCP)", async () => {
    // A peer answers the recommendation between this save's revision check and its advance. The
    // body write has already landed by then and is not undone, so the answer must still say
    // `saved: true`; the lost advance rides beside it and the peer's action is the only one kept.
    class PeerAdvancesStore extends InMemoryHubStore {
      peerPending = true;
      override async compareAndSetSkillForgeCluster(next: SkillForgeCluster, expectedRevision: number): Promise<boolean> {
        if (this.peerPending) {
          this.peerPending = false;
          const current = this.snapshot().skillForgeClusters.find((item) => item.id === next.id)!;
          this.appendSkillForgeCluster({
            ...current,
            revision: (current.revision ?? 0) + 1,
            metadata: { actions: [{ action: "peer_answer" }] }
          });
        }
        return super.compareAndSetSkillForgeCluster(next, expectedRevision);
      }
    }
    const lostAdvance = {
      status: "stale_recommendation",
      recommendationId: RECOMMENDATION,
      expectedRevision: 2,
      actualRevision: 3,
      message: expect.stringMatching(/^The skill was saved, but recommendation /)
    };
    const peerOnly = (store: InMemoryHubStore) => {
      expect(cluster(store).revision).toBe(3);
      expect(cluster(store).metadata?.actions).toEqual([{ action: "peer_answer" }]);
    };

    const cliStore = withRecommendation(2, (dataset) => new PeerAdvancesStore(dataset));
    const cliResult = await cliSave(cliStore, { recommendationId: RECOMMENDATION, expectedRevision: 2 });
    expect(cliResult).toMatchObject({ saved: true, recommendationAdvance: lostAdvance });
    expect(cliResult.error).toBeUndefined();
    expect(cliStore.snapshot().skills.some((skill) => skill.id === cliResult.skillId)).toBe(true);
    // Not refusal-shaped: the write happened, so the command must not exit as a refused save.
    expect(cliProblemFromPayload(cliResult)).toBeUndefined();
    expect(cliStore.peerPending).toBe(false);
    peerOnly(cliStore);

    const mcpStore = withRecommendation(2, (dataset) => new PeerAdvancesStore(dataset));
    const tool = mcpStore.snapshot().tools.find((item) => item.name === "hub.propose_skill" && item.provider === "native");
    if (!tool) throw new Error("demo catalog is missing hub.propose_skill");
    const executed = await executeGovernedTool({
      dataset: mcpStore.snapshot(),
      store: mcpStore,
      workspaceId: WS,
      projectId: PROJECT,
      actorId: ACTOR,
      surface: "codex",
      tool,
      executorBackend: "direct",
      toolInput: {
        name: "lane teardown check",
        description: "Tear down a fleet lane worktree only after the push landed.",
        triggerReason: "Repeated lane teardown mistakes.",
        draftContent: SAVE_BODY,
        recommendationId: RECOMMENDATION,
        expectedRevision: 2
      }
    });
    expect(executed.outcome).toBe("executed");
    const output = executed.output as Record<string, unknown>;
    expect(output).toMatchObject({ saved: true, recommendationAdvance: lostAdvance });
    // The save's own answer, not the bare revision check with the whole cluster row in it.
    expect(output.status).not.toBe("stale_recommendation");
    expect(output.recommendation).toBeUndefined();
    expect((output.candidate as { id?: string } | undefined)?.id).toBe(output.skillId);
    peerOnly(mcpStore);
  });

  it("documents both flags on the save help page", () => {
    const rendered = renderCommandHelp(buildCommandHelpPayload("skill:save", [
      { name: "recommendationId", description: "Skill Forge recommendation id." },
      { name: "expectedRevision", description: "Expected recommendation revision." }
    ]));

    expect(commandHelpDetails["skill:save"]?.flagNames).toEqual(expect.arrayContaining(["recommendationId", "expectedRevision"]));
    expect(rendered).toContain("--recommendationId");
    expect(rendered).toContain("--expectedRevision");
    expect(rendered).toMatch(/stale_recommendation/);
  });

  it("documents the successful-save recommendation advance race notice", () => {
    const rendered = renderCommandHelp(buildCommandHelpPayload("skill:save", [
      { name: "recommendationId", description: "Skill Forge recommendation id." },
      { name: "expectedRevision", description: "Expected recommendation revision." }
    ]));

    expect(rendered).toMatch(/save still succeeds and returns a recommendationAdvance notice with the expected and actual revisions/);
  });
});
