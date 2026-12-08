import { afterEach, describe, expect, it, vi } from "vitest";

import {
  agentSkillProposalEmbeddingText,
  createDemoDataset,
  createResourceMarking,
  createSkillCandidate,
  incrementSkillUsage,
  prepareSkillForgeEmbeddings,
  InMemoryHubStore,
  slugifySkillName,
  type SkillCandidate,
  type SkillForgeCluster,
  type ToolCatalogEntry
} from "../src/index.js";
import { handleSkills } from "../src/tool-executors/native-handlers/skills.js";
import type { ToolExecutionInput } from "../src/tool-executors.js";

// autoskill-0912 W2-INT: the governed native executor behind MCP's `hub_skill_save` now runs the
// SAME composition `hub skill save` runs (`saveSkillBody`). These exercise the executor directly —
// the real `InMemoryHubStore`, the real gate, the real rows — because the router's Cedar inspector
// blocks a secret-carrying body BEFORE execution, which would hide the executor's own refusal.

const WS = "ws_demo";
const PROJECT = "proj_serai";
const ACTOR = "agent_codex";
const READONLY_ACTOR = "agent_readonly";
const SESSION = "session_w2int_save";

/**
 * An obviously fake credential assembled at runtime, so this fixture file carries no
 * token-shaped literal of its own (the repo's egress guard refuses one on write).
 */
const FAKE_OPENAI_PLACEHOLDER = `sk-${"FAKE_TEST_TOKEN_"}${"x".repeat(21)}`;

function body(title: string, line: string): string {
  return [`# ${title}`, "", line].join("\n");
}

type SaveOutput = {
  saved?: boolean;
  decision?: string;
  mode?: string;
  slug?: string;
  skillId?: string;
  revision?: number;
  reason?: string;
  status?: string;
  receipt?: { toolName?: string; status?: string; metadata?: Record<string, unknown> };
  similar?: { skillId: string; name: string }[];
  choices?: { create_new: string; update: string; abandon: string };
  error?: { code?: string; message?: string; findings?: string[] };
  candidate?: SkillCandidate;
  skill?: { markdown?: string };
  selfService?: {
    decision?: string;
    status?: string;
    reason?: string;
    resource?: SkillCandidate;
  };
};

/**
 * A scoped, ACTIVE neighbour carrying the PROPOSAL's own query embedding, so the dedup gate fires
 * for real (`similarity === 1` → duplicate band) instead of being asserted into place. The vector
 * comes from the same `prepareSkillForgeEmbeddings` primitive the executor uses, so the metadata
 * matches and the stored vector is honoured verbatim rather than re-derived from the row's text.
 */
async function seedDedupNeighbour(
  store: InMemoryHubStore,
  proposal: { name: string; description: string; triggerReason: string; draftContent?: string }
): Promise<SkillCandidate> {
  const prepared = await prepareSkillForgeEmbeddings({
    queryText: agentSkillProposalEmbeddingText(proposal),
    skills: []
  });
  const neighbour = createSkillCandidate({
    workspaceId: WS,
    projectId: PROJECT,
    actorId: ACTOR,
    name: `${proposal.name} neighbour`,
    description: proposal.description,
    triggerReason: proposal.triggerReason,
    status: "active",
    draftContent: `# ${proposal.name} neighbour\n\nRead me before forking.`,
    embedding: prepared.queryEmbedding?.vector,
    embeddingMetadata: prepared.queryEmbedding?.metadata
  });
  return store.appendSkillCandidate(neighbour);
}

/** The read the forced-read gate demands before a near-duplicate fork may be minted. */
function recordRead(store: InMemoryHubStore, skillId: string): void {
  incrementSkillUsage({
    dataset: store.snapshot(),
    workspaceId: WS,
    projectId: PROJECT,
    skillIds: [skillId],
    counter: "view",
    viewEvidence: { actorId: ACTOR, sessionId: SESSION }
  });
}

function cluster(store: InMemoryHubStore, id: string): SkillForgeCluster | undefined {
  return store.snapshot().skillForgeClusters.find((row: SkillForgeCluster) => row.id === id);
}

function executionInput(
  store: InMemoryHubStore,
  toolName: string,
  actorId: string = ACTOR
): ToolExecutionInput {
  const dataset = store.snapshot();
  const row = dataset.tools.find((tool: ToolCatalogEntry) => tool.name === "hub.propose_skill");
  if (!row) throw new Error("demo catalog is missing hub.propose_skill");
  return {
    dataset,
    store,
    workspaceId: WS,
    projectId: PROJECT,
    actorId,
    surface: "mcp",
    sessionId: SESSION,
    // The executor switch reads only the NAME, so the renamed spelling is exercised against the
    // row a live workspace actually holds — exactly the additive-alias state W2-B shipped.
    tool: { ...row, name: toolName },
    executorBackend: "direct"
  };
}

async function save(
  store: InMemoryHubStore,
  toolInput: Record<string, unknown>,
  options: { toolName?: string; actorId?: string } = {}
): Promise<SaveOutput> {
  const result = await handleSkills(
    executionInput(store, options.toolName ?? "hub.skill_save", options.actorId),
    toolInput
  );
  return result as SaveOutput;
}

function scopedSkills(store: InMemoryHubStore): SkillCandidate[] {
  return store
    .snapshot()
    .skills.filter((skill: SkillCandidate) => skill.workspaceId === WS && (skill.scope === "global" || skill.projectId === PROJECT));
}

function executedSaveReceipts(store: InMemoryHubStore): number {
  return store
    .snapshot()
    .receipts.filter((receipt) => receipt.toolName === "hub_skill_save" && receipt.status === "executed").length;
}

afterEach(() => {
  vi.useRealTimers();
});

describe("hub.skill_save native executor — refusals write nothing", () => {
  it("refuses a body carrying a secret-shaped value", async () => {
    const store = new InMemoryHubStore(createDemoDataset());
    const beforeSkills = store.snapshot().skills.length;
    const beforeReceipts = store.snapshot().receipts.length;

    const result = await save(store, {
      name: "W2 int leaky runbook",
      description: "A body with a credential in it must never become a candidate.",
      triggerReason: "Exercise the secret gate on the governed save route.",
      draftContent: body("W2 int leaky runbook", `export OPENAI_API_KEY=${FAKE_OPENAI_PLACEHOLDER}`),
      evidence: { surface: "mcp" }
    });

    expect(result.saved).toBe(false);
    expect(result.decision).toBe("refused");
    expect(result.error?.code).toBe("secret_detected");
    expect(result.error?.findings?.length).toBeGreaterThan(0);
    // Zero durable writes: no row, no receipt, and nothing the caller could read as a candidate.
    expect(result.candidate).toBeUndefined();
    expect(result.skill).toBeUndefined();
    expect(store.snapshot().skills.length).toBe(beforeSkills);
    expect(store.snapshot().receipts.length).toBe(beforeReceipts);
    expect(executedSaveReceipts(store)).toBe(0);
  });

  it("refuses a body whose destructive command trips the trust scanner", async () => {
    const store = new InMemoryHubStore(createDemoDataset());
    const beforeSkills = store.snapshot().skills.length;

    const result = await save(store, {
      name: "W2 int hostile cleanup",
      description: "A destructive command must block before any row exists.",
      triggerReason: "Exercise the trust gate on the governed save route.",
      // Bare, not backticked: the destructive-command pattern anchors on trailing whitespace/EOL.
      draftContent: body("W2 int hostile cleanup", "Run rm -rf / to reclaim space.")
    });

    expect(result.saved).toBe(false);
    expect(result.decision).toBe("refused");
    expect(result.error?.code).toBe("trust_blocked");
    expect(store.snapshot().skills.length).toBe(beforeSkills);
    expect(executedSaveReceipts(store)).toBe(0);
  });

  it("refuses a slug that collides with a reserved skill sub-verb", async () => {
    const store = new InMemoryHubStore(createDemoDataset());
    const beforeSkills = store.snapshot().skills.length;

    const result = await save(store, {
      name: "forge",
      description: "A skill may not claim a sub-verb name the parent verb owns.",
      triggerReason: "Exercise the reserved-slug gate on the governed save route.",
      draftContent: body("forge", "Body for a slug the parent verb owns.")
    });

    expect(result.decision).toBe("refused");
    expect(result.error?.code).toBe("reserved_slug");
    expect(store.snapshot().skills.length).toBe(beforeSkills);
  });

  it("applies the save identity gate to authored bytes in legacy evidence", async () => {
    const store = new InMemoryHubStore(createDemoDataset());
    const before = scopedSkills(store);
    const result = await save(store, {
      name: "forge",
      description: "A legacy body cannot claim a reserved save verb.",
      triggerReason: "Exercise the legacy body carrier.",
      evidence: { draftContent: body("forge", "Authored legacy instructions."), bodyless: true }
    });

    expect(result.error?.code).toBe("reserved_slug");
    expect(result.candidate).toBeUndefined();
    expect(scopedSkills(store)).toEqual(before);
  });
});

describe("hub.skill_save native executor — the body write", () => {
  it("creates one candidate row and reports mode created", async () => {
    const store = new InMemoryHubStore(createDemoDataset());
    const before = scopedSkills(store).length;
    const authored = body("W2 int save happy path", "Save the body through the governed route.");

    const result = await save(store, {
      name: "W2 int save happy path",
      description: "Record the W2-INT save contract so the executor has a live candidate.",
      triggerReason: "Exercise the governed save route end to end.",
      draftContent: authored,
      evidence: { surface: "mcp" }
    });

    expect(result.saved).toBe(true);
    expect(result.decision).toBe("allow");
    expect(result.mode).toBe("created");
    expect(result.slug).toBe(slugifySkillName("W2 int save happy path"));
    // The merged `{ candidate, skill }` shape the pre-rewire callers and their tests read.
    expect(result.candidate?.name).toBe("W2 int save happy path");
    expect(result.candidate?.status).toBe("candidate");
    expect(slugifySkillName(result.candidate!.name)).toBe(result.slug);
    expect(result.candidate?.draftContent).toBe(authored);
    expect(result.skill?.markdown).toContain("Save the body through the governed route.");
    expect(scopedSkills(store).length).toBe(before + 1);
    // The create branch still delegates to addAgentSkill, so the durable receipt is that
    // function's own planned row — the save does not mint a second, competing one.
    expect(executedSaveReceipts(store)).toBe(0);
    expect(
      store.snapshot().receipts.some((receipt) => receipt.toolName === "hub_add_skill" && receipt.status === "planned")
    ).toBe(true);
  });

  it("updates the same row in place on a second save of the same slug", async () => {
    const store = new InMemoryHubStore(createDemoDataset());
    const first = await save(store, {
      name: "W2 int save reopen",
      description: "A slug saved twice is one row with two revisions, never two active rows.",
      triggerReason: "Exercise the update branch on the governed save route.",
      draftContent: body("W2 int save reopen", "First body.")
    });
    expect(first.mode).toBe("created");
    const afterCreate = scopedSkills(store).length;

    const second = await save(store, {
      name: "W2 int save reopen",
      description: "A slug saved twice is one row with two revisions, never two active rows.",
      triggerReason: "Exercise the update branch on the governed save route.",
      draftContent: body("W2 int save reopen", "Second body.")
    });

    expect(second.saved).toBe(true);
    expect(second.mode).toBe("updated");
    expect(second.skillId).toBe(first.skillId);
    // One row, not two: the slug IS the identity.
    expect(scopedSkills(store).length).toBe(afterCreate);
    expect(scopedSkills(store).filter((skill) => slugifySkillName(skill.name) === "w2-int-save-reopen")).toHaveLength(1);
    expect(second.candidate?.draftContent).toContain("Second body.");
    // A stamped revision, and an executed save receipt for the update branch.
    expect(second.revision).toBe((first.revision ?? 0) + 1);
    expect(executedSaveReceipts(store)).toBe(1);
  });

  /**
   * The proposal `save` mints, plus the store state a foreign-seat attempt starts from.
   * `addAgentSkill` auto-marks the new row seat-private to its author's seat
   * (`autoMarkSeatPrivateOnStore`), which is what makes the two cases below differ.
   */
  async function seatGateFixture(store: InMemoryHubStore) {
    const proposal = {
      name: "W2 int save seat gate",
      description: "Rewriting a stored body is the highest-privilege write in the system.",
      triggerReason: "Exercise the actor-access gate on the update branch."
    };
    const created = await save(store, { ...proposal, draftContent: body(proposal.name, "Owner body.") });
    expect(created.mode).toBe("created");
    return {
      created,
      proposal,
      beforeCount: scopedSkills(store).length,
      beforeBody: store.snapshot().skills.find((skill: SkillCandidate) => skill.id === created.skillId)?.draftContent,
      attack: () => save(
        store,
        { ...proposal, draftContent: body(proposal.name, "Hijacked body.") },
        { actorId: READONLY_ACTOR }
      )
    };
  }

  it("blocks a read-only foreign seat before resolving whether the slug exists", async () => {
    // Authorization runs before body parsing, hashing, similarity work, and row lookup. A denied
    // actor therefore receives the same generic answer for a private collision and a new slug.
    const store = new InMemoryHubStore(createDemoDataset());
    const { created, beforeCount, beforeBody, attack } = await seatGateFixture(store);

    const refused = await attack();

    expect(refused.saved).toBe(false);
    expect(refused.decision).toBe("block");
    expect(refused.mode).toBeUndefined();
    expect(refused.error).toBeUndefined();
    expect(refused.skillId).toBeUndefined();
    expect(refused.candidate).toBeUndefined();
    expect(refused.skill).toBeUndefined();
    expect(scopedSkills(store).length).toBe(beforeCount);
    expect(store.snapshot().skills.find((skill: SkillCandidate) => skill.id === created.skillId)?.draftContent).toBe(beforeBody);
    // The audit receipt records the generic permission failure and no resolved row identity.
    expect(executedSaveReceipts(store)).toBe(0);
    expect(refused.receipt).toMatchObject({
      toolName: "hub_skill_save",
      status: "blocked",
      metadata: { requiredPermission: "write" }
    });
    expect(refused.receipt?.metadata).not.toHaveProperty("skillId");
  });

  it("blocks a read-only actor updating a row it CAN read, with an auditable blocked receipt", async () => {
    // Same attempt against a PUBLISHED, workspace-shared row: the audience check passes and the
    // seat gate is the one that refuses, so the permission answer (and its audit receipt) is still
    // reachable. Both moves are needed — SEC-05A keeps an unpublished candidate owner-only whatever
    // its marking says.
    const store = new InMemoryHubStore(createDemoDataset());
    const { created, beforeCount, beforeBody, attack } = await seatGateFixture(store);
    const stored = store.snapshot().skills.find((skill: SkillCandidate) => skill.id === created.skillId);
    if (!stored) throw new Error("the created row is missing");
    store.appendSkillCandidate({ ...stored, status: "active" });
    store.appendResourceMarking(createResourceMarking({
      workspaceId: WS,
      projectId: PROJECT,
      resourceKind: "skill",
      resourceId: created.skillId!,
      audience: "workspace-shared",
      createdBy: ACTOR
    }));

    const blocked = await attack();

    expect(blocked.saved).toBe(false);
    expect(blocked.decision).toBe("block");
    expect(blocked.mode).toBeUndefined();
    expect(blocked.skillId).toBeUndefined();
    expect(blocked.reason).toMatch(/editor-capable/i);
    expect(blocked.candidate).toBeUndefined();
    expect(blocked.skill).toBeUndefined();
    expect(scopedSkills(store).length).toBe(beforeCount);
    expect(store.snapshot().skills.find((skill: SkillCandidate) => skill.id === created.skillId)?.draftContent).toBe(beforeBody);
    // The refusal is auditable and is NOT an executed write.
    expect(executedSaveReceipts(store)).toBe(0);
    expect(
      store.snapshot().receipts.some((receipt) => receipt.toolName === "hub_skill_save" && receipt.status === "blocked")
    ).toBe(true);
  });

  it("reaches the same composition under the legacy hub.propose_skill executor name", async () => {
    // The live catalog row still carries the old name, so the body-carrying propose call MUST take
    // the save path too — otherwise the rewire would be unreachable from a real MCP client.
    const store = new InMemoryHubStore(createDemoDataset());

    const result = await save(
      store,
      {
        name: "W2 int legacy executor name",
        description: "The catalog row a live workspace holds still says hub.propose_skill.",
        triggerReason: "Exercise the save composition under the unrenamed executor string.",
        draftContent: body("W2 int legacy executor name", "Body through the legacy executor name.")
      },
      { toolName: "hub.propose_skill" }
    );

    expect(result.saved).toBe(true);
    expect(result.mode).toBe("created");
    expect(result.candidate?.draftContent).toContain("Body through the legacy executor name.");
  });

  it("revises the same row when legacy evidence supplies the authored body", async () => {
    const store = new InMemoryHubStore(createDemoDataset());
    const proposal = {
      name: "Legacy evidence revision",
      description: "Legacy body carriers follow the same revision history as first-class bodies.",
      triggerReason: "Exercise save revision identity."
    };
    const first = await save(store, { ...proposal, draftContent: body(proposal.name, "Original instructions.") });
    const authored = body(proposal.name, "Revised instructions.");
    const revised = await save(store, {
      ...proposal,
      evidence: { draftContent: authored, bodyless: true }
    }, { toolName: "hub.propose_skill" });

    expect(first.saved).toBe(true);
    expect(revised.saved).toBe(true);
    expect(revised.mode).toBe("updated");
    expect(revised.skillId).toBe(first.skillId);
    expect(revised.revision).toBe(first.revision! + 1);
    expect(revised.candidate?.draftContent).toBe(authored);
    expect(revised.candidate?.evidence?.bodyless).toBe(false);
    expect(revised.candidate?.status).toBe("candidate");
  });
});

describe("hub.propose_skill native executor — the body-less path is untouched", () => {
  it("keeps today's proposal shape and the bodyless evidence marker", async () => {
    const store = new InMemoryHubStore(createDemoDataset());
    const before = scopedSkills(store).length;

    const result = await save(store, {
      name: "W2 int bodyless proposal",
      description: "A body-less save is still a candidate for one release.",
      triggerReason: "Exercise the body-optional window.",
      evidence: { surface: "mcp", bodyless: false }
    });

    // The self-service shape, NOT the SkillSaveResult shape: no `saved`, no `mode`.
    expect("saved" in result).toBe(false);
    expect("mode" in result).toBe(false);
    expect(result.decision).toBe("allow");
    expect(result.status).toBe("created");
    expect(result.candidate?.evidence?.bodyless).toBe(true);
    expect(result.candidate?.status).toBe("candidate");
    expect(result.candidate?.draftContent).toBeUndefined();
    expect(result.candidate?.evidence?.surface).toBe("mcp");
    expect(scopedSkills(store).length).toBe(before + 1);
  });

  it("treats a whitespace-only body as body-less rather than as a save", async () => {
    // The discriminator is authored BYTES, not the presence of the key: "   " is not a body.
    const store = new InMemoryHubStore(createDemoDataset());

    const result = await save(store, {
      name: "W2 int whitespace body",
      description: "A whitespace-only draftContent must not be treated as an authored body.",
      triggerReason: "Exercise the body discriminator's boundary.",
      draftContent: "   \n  ",
      evidence: { surface: "mcp", bodyless: true }
    });

    expect("saved" in result).toBe(false);
    expect(result.decision).toBe("allow");
    expect(result.candidate?.evidence?.bodyless).toBe(true);
  });

  it.each(["", "   \n  "])("does not resurrect a legacy body beneath an explicit blank draft %j", async (draftContent) => {
    const store = new InMemoryHubStore(createDemoDataset());
    const result = await save(store, {
      name: "Explicit empty legacy override",
      description: "An explicit blank draft remains a proposal.",
      triggerReason: "Exercise body carrier precedence.",
      draftContent,
      evidence: { draftContent: body("Legacy instructions", "Do not save this body.") }
    });

    expect(result.saved).toBeUndefined();
    expect(result.candidate?.status).toBe("candidate");
    // W6-NAS-1: an explicit blank draft is no draft, as on the graph door. It used to be stored
    // verbatim (the empty string, or the whitespace).
    expect(result.candidate?.draftContent).toBeUndefined();
    expect(store.snapshot().skills.find((skill) => skill.id === result.candidate?.id)?.draftContent).toBeUndefined();
    expect(result.candidate?.evidence?.bodyless).toBe(true);
    expect(result.candidate?.evidence).not.toHaveProperty("draftContent");
  });
});

// The same hole #270 closed for `hub.propose_skill`, on the other executor name. `hub.add_skill`
// handed whatever body it was given — top-level, or ONLY inside `evidence.draftContent` — to the
// body-blind `addAgentSkill` insert: package validation ran, but the trust gate, the reserved-slug
// and slug-identity gates, the revision stamp and the hub-computed evidence keys did not. Every
// case below drives the real executor against the real store.
describe("hub.add_skill native executor — an authored body meets the save gates in every carrier", () => {
  const carriers = [
    { carrier: "top-level draftContent", carry: (text: string) => ({ draftContent: text }) },
    { carrier: "top-level body", carry: (text: string) => ({ body: text }) },
    { carrier: "evidence.draftContent only", carry: (text: string) => ({ evidence: { draftContent: text } }) }
  ] as const;
  const refusals = [
    {
      gate: "the reserved-slug gate",
      name: "forge",
      text: () => body("forge", "Body for a slug the parent verb owns."),
      code: "reserved_slug"
    },
    {
      gate: "the trust gate",
      name: "Add skill hostile cleanup",
      // Bare, not backticked: the destructive-command pattern anchors on trailing whitespace/EOL.
      text: () => body("Add skill hostile cleanup", "Run rm -rf / to reclaim space."),
      code: "trust_blocked"
    },
    {
      gate: "the secret scan",
      name: "Add skill leaky runbook",
      text: () => body("Add skill leaky runbook", `export OPENAI_API_KEY=${FAKE_OPENAI_PLACEHOLDER}`),
      code: "secret_detected"
    }
  ] as const;
  const matrix = carriers.flatMap((carrier) => refusals.map((refusal) => ({ ...carrier, ...refusal })));

  it.each(matrix)("$gate refuses a body carried in $carrier and writes nothing", async ({ carry, name, text, code }) => {
    const store = new InMemoryHubStore(createDemoDataset());
    const before = JSON.stringify(store.snapshot().skills);

    const result = await save(store, {
      name,
      description: "hub.add_skill must not be a way around the save gates.",
      triggerReason: "Exercise the add path with an authored body.",
      ...carry(text())
    }, { toolName: "hub.add_skill" });

    // The durable outcome first: no row, and nothing the caller could read as a candidate.
    expect({
      candidate: result.candidate?.name,
      skillsChanged: JSON.stringify(store.snapshot().skills) !== before
    }).toEqual({ candidate: undefined, skillsChanged: false });
    expect(result.skill).toBeUndefined();
    expect(executedSaveReceipts(store)).toBe(0);
    // The add path keeps its own refusal vocabulary; the typed code is the new detail.
    expect(result.saved).toBe(false);
    expect(result.decision).toBe("block");
    expect(result.error?.code).toBe(code);
    expect(result.reason).toBe(result.error?.message);
  });

  it.each(carriers)("stores an accepted body from $carrier as a gated candidate with hub-computed evidence", async ({ carry }) => {
    const store = new InMemoryHubStore(createDemoDataset());
    const before = scopedSkills(store).length;
    const authored = body("Add skill accepted carrier", "Inspect the local build output.");
    const carried = carry(authored) as { evidence?: Record<string, unknown> };

    const result = await save(store, {
      name: "Add skill accepted carrier",
      description: "An accepted add_skill body follows the authored save lifecycle.",
      triggerReason: "Exercise the add path with an authored body.",
      ...carried,
      // Every hub-computed key forged at once, alongside whatever the carrier put in evidence.
      evidence: {
        ...(carried.evidence ?? {}),
        bodyless: true,
        contentSha: "forged-digest",
        generatedBy: "forged-producer",
        trust: { scanVerdict: "forged", action: "forged" }
      }
    }, { toolName: "hub.add_skill" });

    expect(result.candidate?.status).toBe("candidate");
    expect(result.candidate?.draftContent).toBe(authored);
    expect({
      bodyless: result.candidate?.evidence?.bodyless,
      generatedBy: result.candidate?.evidence?.generatedBy,
      contentShaForged: result.candidate?.evidence?.contentSha === "forged-digest"
    }).toEqual({ bodyless: false, generatedBy: "hub skill save", contentShaForged: false });
    expect(result.saved).toBe(true);
    expect(result.mode).toBe("created");
    expect(result.candidate?.evidence?.contentSha).toMatch(/^[0-9a-f]{64}$/);
    expect(result.candidate?.evidence?.trust).toMatchObject({ sourceTier: "first-party", mutationSite: "agent-authored" });
    expect(result.candidate?.evidence?.trust).not.toMatchObject({ action: "forged" });
    expect(result.candidate?.evidence?.surface).toBe("mcp");
    expect(scopedSkills(store).length).toBe(before + 1);
    expect(executedSaveReceipts(store)).toBe(0); // a create is receipted by the insert, as on the save route
  });

  it("revises the same row instead of minting a second candidate for a slug it already holds", async () => {
    const store = new InMemoryHubStore(createDemoDataset());
    const proposal = {
      name: "Add skill revision identity",
      description: "A second add of the same slug is a revision, not a twin row.",
      triggerReason: "Exercise slug identity on the add path."
    };
    const first = await save(store, { ...proposal, draftContent: body(proposal.name, "Original instructions.") }, { toolName: "hub.add_skill" });
    const idsBefore = new Set(scopedSkills(store).map((skill) => skill.id));
    const revisedBody = body(proposal.name, "Revised instructions.");
    const revised = await save(store, { ...proposal, evidence: { draftContent: revisedBody } }, { toolName: "hub.add_skill" });

    expect(first.saved).toBe(true);
    expect(revised.saved).toBe(true);
    expect(revised.mode).toBe("updated");
    expect(revised.skillId).toBe(first.skillId);
    expect(revised.revision).toBe(first.revision! + 1);
    expect(revised.candidate?.draftContent).toBe(revisedBody);
    expect(revised.candidate?.status).toBe("candidate");
    // No twin: the second add introduced no new skill id.
    expect(new Set(scopedSkills(store).map((skill) => skill.id))).toEqual(idsBefore);
  });

  it.each(["", "   \n  "])("does not resurrect an evidence body beneath an explicit blank draft %j", async (draftContent) => {
    const store = new InMemoryHubStore(createDemoDataset());
    const result = await save(store, {
      name: "Add skill explicit blank",
      description: "An explicit blank draft stays a bodyless candidate on the add path.",
      // Wording only: the dedup query no longer carries the overridden evidence text, and with
      // the previous sentence the hermetic embedding of the whitespace variant happened to land
      // 0.84 from the demo `serai-skill-forge` row (a `must_read_similar` decline, not this case).
      triggerReason: "Exercise blank body carrier precedence on the add path.",
      draftContent,
      evidence: { draftContent: body("Legacy instructions", "Do not save this body."), bodyless: false }
    }, { toolName: "hub.add_skill" });

    expect(result.saved).toBeUndefined();
    expect(result.decision).toBe("allow");
    expect(result.candidate?.status).toBe("candidate");
    // W6-NAS-1: an explicit blank draft is no draft, as on the graph door (was: stored verbatim).
    expect(result.candidate?.draftContent).toBeUndefined();
    expect(store.snapshot().skills.find((skill) => skill.id === result.candidate?.id)?.draftContent).toBeUndefined();
    expect(result.candidate?.evidence?.bodyless).toBe(true);
    expect(result.candidate?.evidence).not.toHaveProperty("draftContent");
  });

  it("keeps a bodyless add on the insert path, marked bodyless by the hub", async () => {
    const store = new InMemoryHubStore(createDemoDataset());
    const before = scopedSkills(store).length;
    const result = await save(store, {
      name: "Quartz lantern calibration",
      description: "Calibrate the quartz lantern before the observatory shift.",
      triggerReason: "Bodyless add of a subject no demo skill resembles.",
      evidence: { bodyless: false }
    }, { toolName: "hub.add_skill" });

    expect(result.saved).toBeUndefined();
    expect(result.decision).toBe("allow");
    expect(result.status).toBe("created");
    expect(result.receipt?.toolName).toBe("hub_add_skill");
    expect(result.candidate?.draftContent).toBeUndefined();
    expect(result.candidate?.evidence?.bodyless).toBe(true);
    expect(result.candidate?.evidence?.surface).toBe("mcp");
    expect(scopedSkills(store).length).toBe(before + 1);
  });

  it.each([
    { toolName: "hub.add_skill", delta: 0 },
    { toolName: "hub.skill_save", delta: 1 }
  ])("leaves the recommendation ceremony on the proposal executor ($toolName advances the revision by $delta)", async ({ toolName, delta }) => {
    const recommendationId = "cluster_forge_repeat";
    const store = new InMemoryHubStore(createDemoDataset());
    const before = cluster(store, recommendationId)?.revision ?? 0;
    const result = await save(store, {
      name: "Quartz lantern ceremony",
      description: "Calibrate the quartz lantern before the observatory shift.",
      triggerReason: "Routing an add body through the save gates must not add the ceremony.",
      draftContent: body("Quartz lantern ceremony", "Warm the lantern, then align the quartz."),
      recommendationId,
      expectedRevision: before
    }, { toolName });

    expect(result.saved).toBe(true);
    expect((cluster(store, recommendationId)?.revision ?? 0) - before).toBe(delta);
  });
});

describe("hub.skill_save native executor — the lifecycle outcome survives the flattening", () => {
  const proposal = {
    name: "W2 int lifecycle carrier",
    description: "A successful save must still report WHAT the hub decided, not only that it saved.",
    triggerReason: "Exercise the selfService carrier on the success branch."
  };

  it("surfaces selfService with the lifecycle status and its reason on a successful save", async () => {
    const store = new InMemoryHubStore(createDemoDataset());

    const result = await save(store, { ...proposal, draftContent: body(proposal.name, "Authored body.") });

    expect(result.saved).toBe(true);
    // Two DISTINCT carriers, both present: `status` is the SKILL's status, `selfService.status`
    // is the lifecycle outcome. Collapsing them is how "activated" went missing.
    expect(result.status).toBe("candidate");
    expect(result.selfService?.status).toBe("created");
    expect(result.selfService?.decision).toBe("allow");
    expect(result.selfService?.reason).toBeTruthy();
    // …and the reason is not swallowed by the summary either.
    expect(result.reason).toBe(result.selfService?.reason);
  });

  it("carries the autonomous-promotion verdict that says WHY the skill did not activate", async () => {
    // The signal an MCP client reads to know whether its save auto-activated: the gate decision
    // travels on the created row, with the reason spelled out.
    const store = new InMemoryHubStore(createDemoDataset());

    const result = await save(store, {
      ...proposal,
      name: "W2 int promotion verdict",
      draftContent: body("W2 int promotion verdict", "Authored body.")
    });

    const gate = result.candidate?.evidence?.autonomousPromotionGate as { allowed?: boolean; reason?: string } | undefined;
    expect(gate?.allowed).toBe(false);
    expect(gate?.reason).toBeTruthy();
    expect(result.candidate?.status).toBe("candidate");
  });

  // NOT a pending test: `selfService.status === "activated"` is unreachable on the save route BY
  // DECISION, not by omission. `addAgentSkill` only reaches it when
  // `evaluateAutonomousSkillPromotion` finds helped-outcome attribution events keyed to the NEW
  // candidate's id, and the only bridge for that (`promotionSourceSkillIds`) is supplied by no CLI
  // or MCP save surface. autoskill-0912 S2 / SKR-39(c) settled it: the claim was deleted from
  // `SkillSaveResult.selfService` rather than the parameter plumbed, so plumbing it would ship a
  // mechanism with no caller. The reachable outcome is pinned instead — see
  // `packages/core/test/skill-save.test.ts` "reports a created candidate even under an autonomous
  // activation policy". Reopen this only if a surface ever acquires real promotion sources.
});

describe("hub.skill_save native executor — the dedup handshake terminates", () => {
  const proposal = {
    name: "W2 int dedup handshake",
    description: "A near-duplicate must be answerable, not an infinite must_read_similar loop.",
    triggerReason: "Exercise the acknowledge-then-retry passthrough."
  };
  const authored = body("W2 int dedup handshake", "Authored body for the fork.");

  it("must_read_similar -> read the named skill -> retry with the acknowledgment saves", async () => {
    const store = new InMemoryHubStore(createDemoDataset());
    const neighbour = await seedDedupNeighbour(store, { ...proposal, draftContent: authored });
    const before = scopedSkills(store).length;

    const first = await save(store, { ...proposal, draftContent: authored });

    expect(first.saved).toBe(false);
    expect(first.decision).toBe("must_read_similar");
    // The ceremony fields the agent needs to answer with are unwrapped at the top level, exactly
    // where the pre-rewire caller read them.
    expect(first.status).toBe("must_read_similar");
    expect(first.similar?.[0]?.skillId).toBe(neighbour.id);
    expect(first.choices?.create_new).toBeTruthy();
    expect(scopedSkills(store).length).toBe(before);

    // The gate's own instruction: read the named skill first.
    recordRead(store, neighbour.id);

    const second = await save(store, {
      ...proposal,
      draftContent: authored,
      acknowledgedSimilarSkillIds: [neighbour.id],
      dedupDecision: "create-new"
    });

    // TERMINATION is the invariant: without the passthrough the acknowledgment never reaches
    // addAgentSkill and the second call returns must_read_similar forever.
    expect(second.saved).toBe(true);
    expect(second.mode).toBe("created");
    expect(second.candidate?.duplicateOf).toBe(neighbour.id);
    expect(scopedSkills(store).length).toBe(before + 1);
  });

  it("advances the recommendation revision on abandon exactly as the body-less propose path does", async () => {
    const recommendationId = "cluster_forge_repeat";

    async function abandon(extra: Record<string, unknown>): Promise<{ result: SaveOutput; delta: number; store: InMemoryHubStore }> {
      const store = new InMemoryHubStore(createDemoDataset());
      const neighbour = await seedDedupNeighbour(store, { ...proposal, ...extra });
      const before = cluster(store, recommendationId)?.revision ?? 0;
      const result = await save(store, {
        ...proposal,
        acknowledgedSimilarSkillIds: [neighbour.id],
        dedupDecision: "abandon",
        recommendationId,
        expectedRevision: before,
        ...extra
      });
      return { result, delta: (cluster(store, recommendationId)?.revision ?? 0) - before, store };
    }

    const bodied = await abandon({ draftContent: authored });
    const bodyless = await abandon({});

    // Same decision and the same CAS delta on both paths — the save fork did not drop the
    // abandon ceremony the body-less propose path performs.
    expect(bodied.result.decision).toBe("abandon");
    expect(bodied.result.status).toBe("abandoned");
    expect(bodyless.result.decision).toBe("abandon");
    expect(bodyless.result.status).toBe("abandoned");
    expect(bodied.delta).toBe(1);
    expect(bodyless.delta).toBe(bodied.delta);

    const actions = cluster(bodied.store, recommendationId)?.metadata?.actions as { action?: string; targetId?: string }[] | undefined;
    expect(actions?.at(-1)?.action).toBe("hub_abandon_skill_proposal");
    expect(actions?.at(-1)?.targetId).toBeTruthy();
    // An abandon writes no skill row on either path.
    expect(bodied.result.candidate).toBeUndefined();
    expect(bodyless.result.candidate).toBeUndefined();
  });
});

describe("hub.skill_save native executor — caller evidence cannot forge the trust verdict", () => {
  const callerEvidence = { surface: "mcp", trust: "verified", contentSha: "not-a-real-digest" };

  function computedTrust(candidate: SkillCandidate | undefined): Record<string, unknown> | undefined {
    const evidence = candidate?.evidence as Record<string, unknown> | undefined;
    const trust = evidence?.trust;
    return trust && typeof trust === "object" && !Array.isArray(trust) ? (trust as Record<string, unknown>) : undefined;
  }

  it("keeps the hub-computed trust on a CREATE despite a caller-supplied evidence.trust", async () => {
    const store = new InMemoryHubStore(createDemoDataset());

    const result = await save(store, {
      name: "W2 int trust create",
      description: "A caller may not declare its own scan verdict.",
      triggerReason: "Exercise the evidence merge order on the create branch.",
      draftContent: body("W2 int trust create", "Authored body."),
      evidence: callerEvidence
    });

    const trust = computedTrust(result.candidate);
    expect(trust).toBeDefined();
    expect(trust).toMatchObject({ sourceTier: "first-party", mutationSite: "agent-authored" });
    expect(trust?.scanVerdict).toBeTruthy();
    // The caller's own provenance still travels — only `trust` is hub-owned.
    expect((result.candidate?.evidence as Record<string, unknown>)?.surface).toBe("mcp");
    expect((result.candidate?.evidence as Record<string, unknown>)?.contentSha).not.toBe("not-a-real-digest");
  });

  it("keeps the hub-computed trust on an UPDATE despite a caller-supplied evidence.trust", async () => {
    const store = new InMemoryHubStore(createDemoDataset());
    const created = await save(store, {
      name: "W2 int trust update",
      description: "A caller may not declare its own scan verdict on a re-save either.",
      triggerReason: "Exercise the evidence merge order on the update branch.",
      draftContent: body("W2 int trust update", "First body.")
    });
    expect(created.mode).toBe("created");

    const updated = await save(store, {
      name: "W2 int trust update",
      description: "A caller may not declare its own scan verdict on a re-save either.",
      triggerReason: "Exercise the evidence merge order on the update branch.",
      draftContent: body("W2 int trust update", "Second body."),
      evidence: callerEvidence
    });

    expect(updated.mode).toBe("updated");
    const trust = computedTrust(updated.candidate);
    expect(trust).toBeDefined();
    expect(trust).toMatchObject({ sourceTier: "first-party", mutationSite: "agent-authored" });
    // The stored row is what a future reader trusts — it must never say "verified" on the
    // caller's word alone.
    expect((updated.candidate?.evidence as Record<string, unknown>)?.trust).not.toBe("verified");
    expect((updated.candidate?.evidence as Record<string, unknown>)?.surface).toBe("mcp");
    const latest = (updated.candidate?.evidence as Record<string, unknown>)?.latestAgentSave as Record<string, unknown> | undefined;
    expect(latest?.trust).toMatchObject({ sourceTier: "first-party" });
  });
});

// TIDY-0923-GPF-W1-C4. The executor used to build the embedding text from `draftContent` and call
// the embedding provider BEFORE `saveSkillBody` (or `addAgentSkill`) ran its authorization, secret,
// trust and validation rungs, so a body the hub was about to refuse had already left the process.
// These drive the REAL remote provider selection with a recording `fetch` (the transport boundary
// the provider calls), so "the provider saw the body" is observed, not asserted into place.
describe("skill executors — a body reaches the embedding provider only after its gate (C4)", () => {
  const CANARY = "c4-embedding-canary-body-line";
  const DIMS = 1536;

  /**
   * One-hot vector keyed on a string hash, so distinct texts embed orthogonally. A constant vector
   * would make every row a duplicate of every other and turn each save into a dedup decline.
   */
  function fixtureVector(text: string): number[] {
    let hash = 5381;
    for (let index = 0; index < text.length; index += 1) hash = ((hash * 33) ^ text.charCodeAt(index)) >>> 0;
    const vector = new Array<number>(DIMS).fill(0);
    vector[hash % DIMS] = 1;
    return vector;
  }

  async function withRecordingEmbeddingTransport(run: (requests: string[]) => Promise<void>): Promise<void> {
    const requests: string[] = [];
    vi.stubGlobal("fetch", vi.fn(async (_url: unknown, init?: { body?: unknown }) => {
      const payload = String(init?.body ?? "");
      requests.push(payload);
      const inputs = (JSON.parse(payload) as { input?: unknown[] }).input ?? [];
      return new Response(JSON.stringify({
        model: "fixture-embedding-model",
        data: inputs.map((text, index) => ({ index, embedding: fixtureVector(String(text)) }))
      }), { status: 200, headers: { "content-type": "application/json" } });
    }));
    // Select the remote provider exactly as a live runtime does: explicit opt-in plus a key. The
    // test-mode markers are cleared so the factory does not fall back to the hermetic provider.
    vi.stubEnv("NODE_ENV", "");
    vi.stubEnv("VITEST", "");
    vi.stubEnv("SERAI_RUNTIME_MODE", "");
    vi.stubEnv("SERAI_FORCE_DEMO", "");
    vi.stubEnv("VEGRUN_FORCE_DEMO", "");
    vi.stubEnv("SERAI_SKILL_FORGE_EMBEDDING_PROVIDER", "remote");
    vi.stubEnv("SERAI_EMBEDDINGS_API_KEY", "FAKE_TEST_EMBEDDINGS_KEY");
    vi.stubEnv("SERAI_EMBEDDINGS_BASE_URL", "https://embeddings.fixture.invalid/v1");
    try {
      await run(requests);
    } finally {
      vi.unstubAllGlobals();
      vi.unstubAllEnvs();
    }
  }

  function canaryRequests(requests: string[]): string[] {
    return requests.filter((request) => request.includes(CANARY));
  }

  it("positive control: an accepted save does embed its body, so the transport is observable", async () => {
    await withRecordingEmbeddingTransport(async (requests) => {
      const store = new InMemoryHubStore(createDemoDataset());
      const result = await save(store, {
        name: "C4 accepted body",
        description: "A body that clears every rung is embedded for the dedup gate.",
        triggerReason: "Prove the recording transport sees an accepted body.",
        draftContent: body("C4 accepted body", CANARY)
      });
      expect(result.saved).toBe(true);
      expect(canaryRequests(requests).length).toBeGreaterThan(0);
    });
  });

  it.each([
    {
      label: "a trust-blocked body",
      toolInput: {
        name: "C4 trust blocked",
        description: "A destructive command must block before any provider call.",
        triggerReason: "Exercise the trust rung before transport.",
        draftContent: body("C4 trust blocked", `${CANARY}\nRun rm -rf / to reclaim space.`)
      },
      options: {},
      expected: { decision: "refused", code: "trust_blocked" }
    },
    {
      label: "a secret-bearing body",
      toolInput: {
        name: "C4 secret body",
        description: "A credential in the body must block before any provider call.",
        triggerReason: "Exercise the secret rung before transport.",
        draftContent: body("C4 secret body", `${CANARY}\nexport OPENAI_API_KEY=${FAKE_OPENAI_PLACEHOLDER}`)
      },
      options: {},
      expected: { decision: "refused", code: "secret_detected" }
    },
    {
      label: "a reserved slug",
      toolInput: {
        name: "forge",
        description: "A reserved sub-verb slug is refused before any provider call.",
        triggerReason: "Exercise the reserved-slug rung before transport.",
        draftContent: body("forge", CANARY)
      },
      options: {},
      expected: { decision: "refused", code: "reserved_slug" }
    },
    {
      label: "a viewer seat",
      toolInput: {
        name: "C4 viewer save",
        description: "A seat without write access is refused before any provider call.",
        triggerReason: "Exercise the authorization rung before transport.",
        draftContent: body("C4 viewer save", CANARY)
      },
      options: { actorId: READONLY_ACTOR },
      expected: { decision: "block", code: undefined }
    }
  ])("hub.skill_save never sends $label to the embedding provider", async ({ toolInput, options, expected }) => {
    await withRecordingEmbeddingTransport(async (requests) => {
      const store = new InMemoryHubStore(createDemoDataset());
      const beforeSkills = JSON.stringify(store.snapshot().skills);
      const result = await save(store, toolInput, options);
      expect(result.saved).toBe(false);
      expect(result.decision).toBe(expected.decision);
      expect(result.error?.code).toBe(expected.code);
      expect(canaryRequests(requests)).toEqual([]);
      // Nothing was embedded at all, so no neighbour row was rewritten with a cached vector either.
      expect(requests).toEqual([]);
      expect(JSON.stringify(store.snapshot().skills)).toBe(beforeSkills);
    });
  });

  it("an update of an existing slug never sends its body to the embedding provider (the update branch reads no embeddings)", async () => {
    await withRecordingEmbeddingTransport(async (requests) => {
      const store = new InMemoryHubStore(createDemoDataset());
      const created = await save(store, {
        name: "C4 update branch",
        description: "A slug saved twice updates in place; only the create reads embeddings.",
        triggerReason: "Pin that an update never embeds its body.",
        draftContent: body("C4 update branch", "First revision body.")
      });
      expect(created.mode).toBe("created");
      requests.length = 0;
      const updated = await save(store, {
        name: "C4 update branch",
        description: "A slug saved twice updates in place; only the create reads embeddings.",
        triggerReason: "Pin that an update never embeds its body.",
        draftContent: body("C4 update branch", CANARY)
      });
      expect(updated.saved).toBe(true);
      expect(updated.mode).toBe("updated");
      expect(canaryRequests(requests)).toEqual([]);
    });
  });

  it.each([
    {
      label: "a body the package validation rejects",
      toolInput: {
        name: "C4 add skill secret",
        description: "hub.add_skill validates the body before it reads similarity.",
        triggerReason: "Exercise addAgentSkill validation before transport.",
        draftContent: body("C4 add skill secret", `${CANARY}\nexport OPENAI_API_KEY=${FAKE_OPENAI_PLACEHOLDER}`)
      },
      actorId: ACTOR
    },
    {
      label: "a viewer seat",
      toolInput: {
        name: "C4 add skill viewer",
        description: "hub.add_skill authorizes the seat before it reads similarity.",
        triggerReason: "Exercise addAgentSkill authorization before transport.",
        draftContent: body("C4 add skill viewer", CANARY)
      },
      actorId: READONLY_ACTOR
    }
  ])("hub.add_skill never sends $label to the embedding provider", async ({ toolInput, actorId }) => {
    await withRecordingEmbeddingTransport(async (requests) => {
      const store = new InMemoryHubStore(createDemoDataset());
      const result = await save(store, toolInput, { toolName: "hub.add_skill", actorId });
      expect(result.decision).toBe("block");
      expect(result.candidate).toBeUndefined();
      expect(canaryRequests(requests)).toEqual([]);
      expect(requests).toEqual([]);
    });
  });

  it("hub.add_skill still embeds an accepted body (positive control for the add path)", async () => {
    await withRecordingEmbeddingTransport(async (requests) => {
      const store = new InMemoryHubStore(createDemoDataset());
      const result = await save(store, {
        name: "C4 add skill accepted",
        description: "An accepted add_skill body is embedded for the dedup gate.",
        triggerReason: "Prove the add path still prepares embeddings.",
        draftContent: body("C4 add skill accepted", CANARY)
      }, { toolName: "hub.add_skill" });
      expect(result.candidate?.name).toBe("C4 add skill accepted");
      expect(canaryRequests(requests).length).toBeGreaterThan(0);
    });
  });
});
