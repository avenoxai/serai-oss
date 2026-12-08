import { describe, expect, it } from "vitest";
import { createApprovalPlan } from "../src/approvals.js";
import { createDemoDataset } from "../src/fixtures.js";
import { InMemoryHubStore } from "../src/store.js";
import { invokeToolThroughHub } from "../src/tool-router.js";
import { SKILL_NATIVE_EXECUTOR_ALIASES } from "../src/tool-executors/native-handlers/skills.js";
import type { HubDataset, ToolCatalogEntry } from "../src/types.js";

// autoskill-0912 W2 renamed the public MCP skill verbs. The native executor strings
// follow ADDITIVELY: a live workspace's governed catalog row still carries the old
// name (`tools.name = "hub.propose_skill"`), so the surface keeps routing through the
// existing row while the executor already answers to the new spelling. These exercise
// the REAL router end to end on a demo dataset whose catalog row carries the new name,
// which is exactly the state a future catalog rename produces.

const base = {
  workspaceId: "ws_demo",
  projectId: "proj_serai",
  actorId: "agent_codex",
  surface: "codex" as const,
  sessionId: "session_native_alias"
};

/** Clone a demo catalog row under a new tool name (the future renamed row). */
function cloneCatalogRow(dataset: HubDataset, from: string, to: string, extraSchema: Record<string, string> = {}): void {
  const row = dataset.tools.find((tool) => tool.name === from);
  if (!row) throw new Error(`demo catalog is missing ${from}`);
  const clone: ToolCatalogEntry = {
    ...row,
    id: `${row.id}_alias`,
    name: to,
    inputSchema: { ...(row.inputSchema as Record<string, unknown>), ...extraSchema }
  };
  dataset.tools.push(clone);
}

async function invokeApproved(
  store: InMemoryHubStore,
  toolName: string,
  toolInput: Record<string, unknown>
) {
  const plan = createApprovalPlan({
    ...base,
    toolName,
    reason: `exercise ${toolName}`,
    riskLevel: "write",
    input: toolInput
  });
  plan.approval.status = "approved";
  store.appendApproval(plan.approval);
  return invokeToolThroughHub({ store, ...base, toolName, toolInput, approvalId: plan.approval.id });
}

describe("SKILL_NATIVE_EXECUTOR_ALIASES", () => {
  it("maps each new executor string to exactly one existing executor string", () => {
    expect(SKILL_NATIVE_EXECUTOR_ALIASES).toEqual({
      "hub.skill_save": "hub.propose_skill",
      "hub.skill_sync": "hub.apply_skill_sync",
      "hub.skill_forge": "hub.evaluate_skill_forge"
    });
  });

  it("keeps every alias target resolvable in the demo native catalog", () => {
    const names = new Set(createDemoDataset().tools.map((tool) => tool.name));
    for (const target of Object.values(SKILL_NATIVE_EXECUTOR_ALIASES)) {
      expect(names.has(target), `${target} is not a native catalog tool`).toBe(true);
    }
  });
});

describe("handleSkills alias resolution through the real router", () => {
  // The evidence-ownership suites drive the executor directly; this is the same rule reached the
  // way a caller reaches it, through policy, approval and the router, under both tool names.
  it.each(["hub.propose_skill", "hub.skill_save"])("%s strips every hub-computed evidence key through the governed router", async (toolName) => {
    const dataset = createDemoDataset();
    dataset.skills = [];
    cloneCatalogRow(dataset, "hub.propose_skill", "hub.skill_save");
    const store = new InMemoryHubStore(dataset);
    const forgedMarker = "router-forged-evidence";

    const result = await invokeApproved(store, toolName, {
      name: "Router evidence ownership",
      description: "Prove the governed router cannot carry caller-owned hub evidence into storage.",
      triggerReason: "Exercise evidence ownership through routing rather than the executor directly.",
      draftContent: "# Router evidence ownership\n\nInspect the stored candidate.\n",
      evidence: {
        draftContent: forgedMarker,
        generatedBy: forgedMarker,
        contentSha: forgedMarker,
        bodyless: true,
        trust: forgedMarker,
        latestAgentSave: forgedMarker,
        note: "ordinary caller evidence"
      }
    });

    expect(result.decision).toBe("executed");
    const candidate = (result.output as { candidate?: { evidence?: Record<string, unknown> } }).candidate;
    expect(candidate?.evidence).toMatchObject({ generatedBy: "hub skill save", bodyless: false, note: "ordinary caller evidence" });
    expect(candidate?.evidence).not.toHaveProperty("draftContent");
    expect(candidate?.evidence).not.toHaveProperty("latestAgentSave");
    const stored = store.snapshot().skills;
    expect(stored).toHaveLength(1);
    expect(stored[0]?.evidence).toMatchObject({ generatedBy: "hub skill save", bodyless: false, note: "ordinary caller evidence" });
    expect(stored[0]?.evidence).not.toHaveProperty("draftContent");
    expect(stored[0]?.evidence).not.toHaveProperty("latestAgentSave");
    expect(JSON.stringify([result.output, stored])).not.toContain(forgedMarker);
  });

  it("hub.skill_save stages a candidate exactly like hub.propose_skill", async () => {
    const dataset = createDemoDataset();
    cloneCatalogRow(dataset, "hub.propose_skill", "hub.skill_save");
    const store = new InMemoryHubStore(dataset);
    const before = store.snapshot().skills.length;

    const result = await invokeApproved(store, "hub.skill_save", {
      name: "W2 native alias candidate",
      description: "Prove the renamed executor string reaches the add-skill mutation.",
      triggerReason: "Exercise hub.skill_save through the governed router.",
      draftContent: "# W2 native alias candidate\n\nRun the gate, then record the receipt.\n"
    });

    expect(result.decision).toBe("executed");
    const output = result.output as { status?: string; candidate?: { name: string; status: string } };
    expect(output.candidate?.name).toBe("W2 native alias candidate");
    expect(output.candidate?.status).toBe("candidate");
    expect(store.snapshot().skills.length).toBe(before + 1);
  });

  it("hub.skill_sync returns today's plan/apply pair", async () => {
    const dataset = createDemoDataset();
    cloneCatalogRow(dataset, "hub.apply_skill_sync", "hub.skill_sync");
    const store = new InMemoryHubStore(dataset);

    const result = await invokeApproved(store, "hub.skill_sync", {
      scannedSkills: [{
        surface: "claude-code",
        name: "w2 native alias sync",
        slug: "w2-native-alias-sync",
        description: "A scanned skill for the collapsed sync verb.",
        triggerReason: "Exercise hub.skill_sync.",
        rawBody: "# w2 native alias sync\n\nScanned body.",
        realpath: "/tmp/w2-native-alias-sync/SKILL.md",
        sourcePath: "~/.claude/skills/w2-native-alias-sync/SKILL.md",
        bodySha: "sha-body",
        contentSha: "sha-content",
        dedupeKey: "w2-native-alias-sync",
        metadata: {},
        findings: []
      }]
    });

    expect(result.decision).toBe("executed");
    const output = result.output as { plan?: unknown; applied?: unknown };
    expect(output.plan).toBeDefined();
    expect(output.applied).toBeDefined();
  });

  it("hub.skill_forge evaluates and records the caller's declared no-skill verdict", async () => {
    const dataset = createDemoDataset();
    // The renamed row also advertises the SKR-30 closeout carriers (the live rows are
    // widened by supabase/migrations/20260912010000_skill_forge_closeout_input_fields.sql).
    cloneCatalogRow(dataset, "hub.evaluate_skill_forge", "hub.skill_forge", {
      noSkillReason: "string?",
      skillCloseoutUnavailable: "string?"
    });
    const store = new InMemoryHubStore(dataset);
    const reason = "Re-read two receipts and corrected one stale path; nothing here repeats across sessions.";

    const result = await invokeApproved(store, "hub.skill_forge", {
      surface: "codex",
      sessionId: base.sessionId,
      task: "declare a no-skill closeout through the renamed executor string",
      noSkillReason: reason
    });

    expect(result.decision).toBe("executed");
    const output = result.output as { decision?: { action?: string; noSkillReason?: string } };
    expect(output.decision?.action).toBe("record-no-skill");
    expect(output.decision?.noSkillReason).toBe(reason);
    // Durable trail: the forge action event carries the caller's own words verbatim.
    const action = store.snapshot().forgeActionEvents.at(-1);
    expect(action).toMatchObject({ actionKind: "no-skill", reason });
  });

  it("does not invent an alias for an unknown hub.skill_* name", async () => {
    const dataset = createDemoDataset();
    cloneCatalogRow(dataset, "hub.propose_skill", "hub.skill_not_a_verb");
    const store = new InMemoryHubStore(dataset);

    const result = await invokeApproved(store, "hub.skill_not_a_verb", {
      name: "W2 unknown native verb",
      description: "Nothing should handle this name.",
      triggerReason: "Exercise the unaliased path."
    });

    // The skills handler returns undefined for a name it does not know, so the router
    // reports a failure instead of silently executing the nearest similar verb.
    expect(result.decision).not.toBe("executed");
    expect(store.snapshot().skills.some((skill) => skill.name === "W2 unknown native verb")).toBe(false);
  });
});
