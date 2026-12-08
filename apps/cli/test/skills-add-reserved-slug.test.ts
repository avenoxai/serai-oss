import { afterAll, afterEach, describe, expect, it, vi } from "vitest";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import {
  createDemoDataset,
  InMemoryHubStore,
  reservedSkillVerbNames,
  slugifySkillName,
  type ImportSurface,
  type SkillCandidate,
  type ToolCallReceipt
} from "@serai/core";
import { cliProblemFromPayload } from "../src/cli-problem.js";
import { handleSkillsCommand, type SkillsCommandInput } from "../src/handlers/skills.js";
import { parseJson, runHub } from "./cli-subprocess-helpers.js";

// rev-skill A-5 / w7-skill-save-evidence round 2 ("fourth door"): `hub add-skill` calls
// `addAgentSkill` directly, so it never met the reserved-slug rung the save path, the graph
// mutation and the native executor run. These tests drive the CLI door itself.

const WS = "ws_demo";
const PROJECT = "proj_serai";
const EDITOR = "agent_ayse";
const VIEWER = "agent_readonly";

const tempDirs: string[] = [];
afterAll(() => {
  for (const dir of tempDirs.splice(0)) rmSync(dir, { recursive: true, force: true });
});
afterEach(() => {
  vi.unstubAllGlobals();
  vi.unstubAllEnvs();
});

function seatedStore(): InMemoryHubStore {
  const data = createDemoDataset();
  const codex = data.actors.find((actor) => actor.id === "agent_codex")!;
  data.actors.push({ ...codex, id: EDITOR, ownerId: "user_ayse" });
  data.skills = [];
  return new InMemoryHubStore(data);
}

function input(overrides: Partial<SkillsCommandInput>): SkillsCommandInput {
  const home = mkdtempSync(join(tmpdir(), "serai-add-reserved-home-"));
  tempDirs.push(home);
  const { flags, ...rest } = overrides;
  return {
    command: "add-skill",
    flags: { homeDir: home, surface: "codex", ...(flags ?? {}) },
    runtimeStore: seatedStore(),
    workspaceId: WS,
    projectId: PROJECT,
    actorId: EDITOR,
    argv: [],
    requireActorForCommand: (actorId) => actorId,
    assertImportSurface: (value) => value as ImportSurface,
    persistSkillForgeEvaluation: (result) => result,
    flushRuntimeStore: async () => undefined,
    ...rest
  };
}

/** A remote embedding transport that records every request body it is sent. */
function recordingTransport(): string[] {
  const requests: string[] = [];
  vi.stubGlobal("fetch", vi.fn(async (_url: unknown, init?: { body?: unknown }) => {
    const payload = String(init?.body ?? "");
    requests.push(payload);
    const inputs = (JSON.parse(payload) as { input: string[] }).input;
    return new Response(JSON.stringify({
      model: "fixture-embedding-model",
      data: inputs.map((_text, index) => ({ index, embedding: [1, ...Array(1535).fill(0)] }))
    }), { status: 200, headers: { "content-type": "application/json" } });
  }));
  for (const name of ["NODE_ENV", "VITEST", "SERAI_RUNTIME_MODE", "SERAI_FORCE_DEMO", "VEGRUN_FORCE_DEMO"]) vi.stubEnv(name, "");
  vi.stubEnv("SERAI_SKILL_FORGE_EMBEDDING_PROVIDER", "remote");
  vi.stubEnv("SERAI_EMBEDDINGS_API_KEY", "FAKE_TEST_EMBEDDINGS_KEY");
  vi.stubEnv("SERAI_EMBEDDINGS_BASE_URL", "https://embeddings.fixture.invalid/v1");
  return requests;
}

function reservedSentence(slug: string): string {
  return `"${slug}" is a reserved skill sub-verb (${reservedSkillVerbNames.join(", ")}); a skill cannot claim that slug.`;
}

interface AddSkillAnswer {
  decision: string;
  reason: string;
  error?: { code: string; message: string; hint?: string };
  receipt?: ToolCallReceipt;
  resource?: SkillCandidate;
  candidate?: SkillCandidate;
  skill?: unknown;
}

const PROPOSAL = {
  description: "Quartz ledger rotation runbook for the harbor manifest.",
  triggerReason: "Rotating the quartz ledger took three tries last week."
};

describe("hub add-skill — reserved slug (write seat)", () => {
  it.each([...reservedSkillVerbNames])("refuses --name %s: no row, one blocked receipt, no embedding request", async (reserved) => {
    const requests = recordingTransport();
    const store = seatedStore();
    const receiptsBefore = store.snapshot().receipts.length;

    const result = await handleSkillsCommand(input({
      runtimeStore: store,
      flags: { name: reserved, ...PROPOSAL }
    })) as AddSkillAnswer;

    expect(result.decision).toBe("block");
    expect(result.reason).toBe(reservedSentence(reserved));
    expect(result.error).toMatchObject({ code: "reserved_slug", message: reservedSentence(reserved) });
    expect(result.resource).toBeUndefined();
    expect(result.candidate).toBeUndefined();
    expect(result.skill).toBeUndefined();
    expect(requests).toEqual([]);

    const snapshot = store.snapshot();
    expect(snapshot.skills).toEqual([]);
    const written = snapshot.receipts.slice(receiptsBefore);
    expect(written).toHaveLength(1);
    expect(written[0]).toMatchObject({
      toolName: "hub_add_skill",
      status: "blocked",
      metadata: { refusal: "reserved_slug", kinds: ["reserved-slug"] }
    });
    expect(result.receipt?.id).toBe(written[0]!.id);
    // A returned problem is what makes the CLI exit 1 for a refused write.
    expect(cliProblemFromPayload(result)).toMatchObject({ code: "reserved_slug", message: reservedSentence(reserved) });
  });

  it.each([
    ["upper case", "SAVE", "save"],
    ["padded", "  find  ", "find"],
    ["punctuated", "--Sync!!", "sync"],
    ["underscore suffix", "doctor_", "doctor"]
  ])("refuses a %s variant that slugs to a reserved name", async (_label, name, slug) => {
    const store = seatedStore();
    const result = await handleSkillsCommand(input({ runtimeStore: store, flags: { name, ...PROPOSAL } })) as AddSkillAnswer;
    expect(result.decision).toBe("block");
    expect(result.error?.code).toBe("reserved_slug");
    expect(result.reason).toBe(reservedSentence(slug));
    expect(store.snapshot().skills).toEqual([]);
  });

  it("does not advance a recommendation ceremony or mint a forge action for the refusal", async () => {
    const store = seatedStore();
    const eventsBefore = store.snapshot().forgeActionEvents.length;
    await handleSkillsCommand(input({ runtimeStore: store, flags: { name: "save", ...PROPOSAL } }));
    expect(store.snapshot().forgeActionEvents).toHaveLength(eventsBefore);
  });
});

describe("hub add-skill — reserved slug (seat without write)", () => {
  it("gets addAgentSkill's own answer, byte-identical to its answer for an ordinary name", async () => {
    const requests = recordingTransport();
    const reservedStore = seatedStore();
    const ordinaryStore = seatedStore();

    const reserved = await handleSkillsCommand(input({
      runtimeStore: reservedStore, actorId: VIEWER, flags: { name: "save", ...PROPOSAL }
    })) as AddSkillAnswer;
    const ordinary = await handleSkillsCommand(input({
      runtimeStore: ordinaryStore, actorId: VIEWER, flags: { name: "quartz ledger rotation", ...PROPOSAL }
    })) as AddSkillAnswer;

    expect(reserved.decision).toBe("block");
    expect(reserved.reason).toBe("Adding skills requires an editor-capable agent identity.");
    expect(reserved.reason).toBe(ordinary.reason);
    expect(Object.keys(reserved).sort()).toEqual(Object.keys(ordinary).sort());
    expect(reserved.error).toBeUndefined();
    expect(JSON.stringify(reserved)).not.toMatch(/reserved/);
    expect(reserved.receipt).toMatchObject({ toolName: "hub_add_skill", status: "blocked" });
    expect(reserved.receipt?.metadata?.refusal).toBeUndefined();
    expect(reservedStore.snapshot().skills).toEqual([]);
    expect(requests).toEqual([]);
    // Today's exit status for this answer is unchanged: no returned problem.
    expect(cliProblemFromPayload(reserved)).toBeUndefined();
  });
});

describe("hub add-skill — a non-reserved name is unchanged", () => {
  it.each(["quartz ledger rotation", "save-quartz-ledger", "finder notes"])("creates %s with the CLI's own evidence", async (name) => {
    const store = seatedStore();
    const result = await handleSkillsCommand(input({ runtimeStore: store, flags: { name, ...PROPOSAL } })) as AddSkillAnswer;

    expect(result.decision).toBe("allow");
    expect(result.error).toBeUndefined();
    expect(result.resource?.name).toBe(name);
    expect(result.candidate).toEqual(result.resource);
    expect(result.resource?.evidence).toMatchObject({ surface: "codex", generatedBy: "serai-cli", addedByPermissionedAgent: true });
    // Insertion order is part of the stored record: the CLI's two keys lead, as before.
    expect(Object.keys(result.resource?.evidence ?? {}).slice(0, 2)).toEqual(["surface", "generatedBy"]);
    expect(store.snapshot().skills.map((skill) => slugifySkillName(skill.name))).toEqual([slugifySkillName(name)]);
    expect(cliProblemFromPayload(result)).toBeUndefined();
  });
});

// rev-skill A-9: the store's canonical-key guard used to escape this verb as a raw Error naming
// two candidate ids.
describe("hub add-skill — a slug a live skill already holds", () => {
  const DISSIMILAR = {
    description: "Tidal gauge calibration for the estuary pontoon.",
    triggerReason: "Pontoon gauges drifted after the spring tide."
  };

  async function heldSlugAttempt(name: string) {
    const store = seatedStore();
    const first = await handleSkillsCommand(input({
      runtimeStore: store, flags: { name: "quartz ledger rotation", ...PROPOSAL }
    })) as AddSkillAnswer;
    expect(first.decision).toBe("allow");
    // Copied, not referenced: `snapshot()` may hand back the live dataset.
    const before = structuredClone({
      skills: store.snapshot().skills,
      receipts: store.snapshot().receipts,
      forgeActionEvents: store.snapshot().forgeActionEvents
    });
    const second = await handleSkillsCommand(input({ runtimeStore: store, flags: { name, ...DISSIMILAR } })) as AddSkillAnswer;
    return { store, first, before, second };
  }

  it.each(["quartz ledger rotation", "Quartz Ledger Rotation", " quartz--ledger  rotation! "])(
    "answers a typed slug_taken refusal for %j without naming a candidate id",
    async (name) => {
      const { store, first, before, second } = await heldSlugAttempt(name);

      expect(second.decision).toBe("block");
      expect(second.error).toMatchObject({ code: "slug_taken" });
      expect(second.reason).toBe(
        'add-skill cannot add "quartz-ledger-rotation": that slug is already taken in this scope. Revise the existing skill with `hub skill save`.'
      );
      expect(second.error?.message).toBe(second.reason);
      expect(second.resource).toBeUndefined();
      expect(second.candidate).toBeUndefined();
      const answer = JSON.stringify({ reason: second.reason, error: second.error });
      expect(answer).not.toContain(first.resource!.id);
      expect(answer).not.toMatch(/canonical-key|canonicalKey|live candidate/);
      expect(answer).not.toMatch(/[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}/);

      const after = store.snapshot();
      expect(after.skills).toEqual(before.skills);
      const written = after.receipts.slice(before.receipts.length);
      expect(written).toHaveLength(1);
      expect(written[0]).toMatchObject({
        toolName: "hub_add_skill",
        status: "blocked",
        metadata: { refusal: "slug_taken", kinds: ["slug-taken"] }
      });
      expect(JSON.stringify(written[0])).not.toContain(first.resource!.id);
      expect(after.forgeActionEvents).toEqual(before.forgeActionEvents);
      expect(cliProblemFromPayload(second)).toMatchObject({ code: "slug_taken" });
    }
  );

  it("still rethrows an error that is not the canonical-key guard", async () => {
    const store = seatedStore();
    await expect(handleSkillsCommand(input({
      runtimeStore: store, flags: { name: "quartz ledger rotation", ...PROPOSAL, surface: "not-a-surface" }
    }))).rejects.toThrow();
    expect(store.snapshot().skills).toEqual([]);
  });

  it("keeps the dedup handshake for a look-alike proposal (not a slug_taken refusal)", async () => {
    const store = seatedStore();
    await handleSkillsCommand(input({ runtimeStore: store, flags: { name: "quartz ledger rotation", ...PROPOSAL } }));
    const again = await handleSkillsCommand(input({
      runtimeStore: store, flags: { name: "quartz ledger rotation", ...PROPOSAL }
    })) as AddSkillAnswer;
    expect(again.decision).toBe("must_read_similar");
    expect(again.error).toBeUndefined();
  });
});

// The exit status is decided by the CLI entrypoint, so it is pinned through a real process.
describe("hub add-skill — exit status (subprocess)", () => {
  const proposal = ["--description", "Quartz ledger rotation runbook.", "--reason", "Rotation took three tries."];

  it("exits 1 with a reserved_slug problem for a write seat", async () => {
    const result = await runHub(["add-skill", "--json", "--actor", "agent_codex", "--name", "Save", ...proposal]);
    expect(result.code).toBe(1);
    const parsed = parseJson(result.stdout) as { error: { code: string; message: string; hint?: string } };
    expect(parsed.error.code).toBe("reserved_slug");
    expect(parsed.error.message).toBe(reservedSentence("save"));
    expect(parsed.error.hint).toContain("hub skill get save");
  }, 120_000);

  it("keeps today's answer and exit status for a seat without write", async () => {
    const reserved = await runHub(["add-skill", "--json", "--actor", "agent_readonly", "--name", "save", ...proposal]);
    const ordinary = await runHub(["add-skill", "--json", "--actor", "agent_readonly", "--name", "smoke", ...proposal]);
    expect(reserved.code).toBe(0);
    expect(reserved.code).toBe(ordinary.code);
    const parsed = parseJson(reserved.stdout) as { decision: string; reason: string; error?: unknown };
    expect(parsed.decision).toBe("block");
    expect(parsed.reason).toBe((parseJson(ordinary.stdout) as { reason: string }).reason);
    expect(parsed.error).toBeUndefined();
    expect(reserved.stdout).not.toMatch(/reserved/);
  }, 120_000);
});
