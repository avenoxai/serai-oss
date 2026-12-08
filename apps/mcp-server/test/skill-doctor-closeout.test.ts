import { beforeAll, describe, expect, it } from "vitest";
import {
  createDemoDataset,
  createSkillCandidate,
  hydrationSectionsForMcpTool,
  InMemoryHubStore,
  renderSkillCloseoutFactsReport,
  resolveSessionCloseoutEligibility,
  slugifySkillName,
  type HookEventRecord,
  type HubDataset,
  type ToolCallReceipt
} from "@serai/core";
import { toolLoader } from "../src/server-context.js";
import { registerSkillsTools } from "../src/tools/skills.js";

// SKR-41 / B-C3-MCP-DOCTOR-CLOSEOUT. `hub skill doctor` (CLI) can explain "loaded but never
// followed by work" and "a named tool failed after the load"; the MCP doctor could not. It now
// returns the same read-time closeout facts for ONE session the caller proves is its own, says how
// much of the session the answer covers, and never infers a rating.

const WS = "ws_demo";
const PROJECT = "proj_serai";
const ACTOR = "agent_codex";
const OTHER_ACTOR = "agent_readonly";
const SESSION = "session_doctor_closeout";
const SLUG = "serai-agent-bootstrap";
const SCOPE = { workspaceId: WS, projectId: PROJECT, actorId: ACTOR, surface: "mcp" as const };
const REFUSAL = /^hub_skill_doctor sessionId must name a session of the authenticated actor in this workspace\/project scope\.$/;

beforeAll(() => {
  registerSkillsTools();
});

function loadEvent(overrides: Partial<HookEventRecord> = {}): HookEventRecord {
  return {
    id: "hook_doctor_load",
    workspaceId: WS,
    projectId: PROJECT,
    scope: "project",
    actorId: ACTOR,
    surface: "codex",
    sessionId: SESSION,
    eventName: "SessionStart",
    decision: "record",
    reason: "fixture",
    createdAt: "2026-09-12T03:00:00.000Z",
    metadata: { loadedSkillNames: [SLUG] },
    ...overrides
  } as HookEventRecord;
}

function workReceipt(overrides: Partial<ToolCallReceipt> = {}): ToolCallReceipt {
  return {
    id: "00000000-0000-4000-8000-0000000000d1",
    workspaceId: WS,
    projectId: PROJECT,
    actorId: ACTOR,
    sessionId: SESSION,
    toolName: "github.push_branch",
    riskLevel: "write",
    status: "executed",
    startedAt: "2026-09-12T03:05:00.000Z",
    completedAt: "2026-09-12T03:05:00.000Z",
    inputHash: "hash_in",
    outputHash: "hash_out",
    requestHash: "hash_req",
    receiptHash: "hash_receipt",
    ...overrides
  } as ToolCallReceipt;
}

function storeWith(mutate: (dataset: HubDataset) => void = () => undefined): InMemoryHubStore {
  const dataset = createDemoDataset();
  mutate(dataset);
  return new InMemoryHubStore(dataset);
}

type Closeout = {
  sessionId: string;
  facts: Array<{ slug: string; loadedCount: number; workAfterLoadCount?: number; linkedFailure?: { toolName: string } }>;
  lines: string[];
  coverage: { complete: boolean; basis: string; note?: string };
  withheld: number;
};
type DoctorPayload = {
  skills: unknown[];
  findings: unknown[];
  advisories: unknown[];
  closeout?: Closeout;
  probes: Record<string, boolean>;
  receipt: { id: string; toolName: string; outputHash: string };
};

async function doctor(store: unknown, input: Record<string, unknown> = {}): Promise<DoctorPayload> {
  const entry = toolLoader.getEntry("hub_skill_doctor");
  if (!entry) throw new Error("hub_skill_doctor is not registered");
  const scoped = { ...SCOPE, ...input };
  const response = await entry.handler(scoped, {
    dataset: (store as InMemoryHubStore).snapshot(),
    store: store as InMemoryHubStore,
    scopedInput: scoped
  });
  return JSON.parse((response as { content: Array<{ text: string }> }).content[0]!.text) as DoctorPayload;
}

/** Every ledger a rating, an outcome or an attribution could be written to. */
function inferenceLedgers(store: InMemoryHubStore) {
  const snapshot = store.snapshot();
  return {
    outcomes: snapshot.skillOutcomeEvents.length,
    attributions: snapshot.skillAttributionEvents.length,
    usage: JSON.stringify(snapshot.skillUsage),
    hookEvents: snapshot.hookEvents.length
  };
}

describe("hub_skill_doctor session closeout facts", () => {
  it("exposes the same facts and lines as the core report for a load followed by governed work", async () => {
    const store = storeWith((dataset) => {
      dataset.hookEvents.push(loadEvent());
      dataset.receipts.push(workReceipt());
    });
    const expected = resolveSessionCloseoutEligibility({
      dataset: store.snapshot(),
      scope: { workspaceId: WS, projectId: PROJECT, sessionId: SESSION, actorId: ACTOR, surface: "codex" },
      genuineSessionEnd: false
    }).facts;
    expect(expected).toHaveLength(1);
    const ledgers = inferenceLedgers(store);

    const payload = await doctor(store, { sessionId: SESSION });

    expect(payload.closeout?.sessionId).toBe(SESSION);
    expect(payload.closeout?.facts).toEqual(JSON.parse(JSON.stringify(expected)));
    expect(payload.closeout?.facts[0]).toMatchObject({ slug: SLUG, loadedCount: 1, workAfterLoadCount: 1 });
    expect(payload.closeout?.lines).toEqual(renderSkillCloseoutFactsReport(expected));
    expect(payload.closeout?.lines).toEqual([`${SLUG}: loaded 1× · governed work followed 1× · contradicted 0×`]);
    expect(payload.closeout?.coverage).toEqual({ complete: true, basis: "full-snapshot" });
    expect(payload.closeout?.withheld).toBe(0);
    // A read: one doctor receipt, and no rating, outcome, attribution or usage row inferred.
    expect(inferenceLedgers(store)).toEqual(ledgers);
    expect(payload.receipt.toolName).toBe("hub_skill_doctor");
  });

  it("reports a load with no later work as zero work when the store holds the whole session", async () => {
    const store = storeWith((dataset) => {
      dataset.hookEvents.push(loadEvent());
    });

    const payload = await doctor(store, { sessionId: SESSION });

    expect(payload.closeout?.facts[0]).toMatchObject({ slug: SLUG, workAfterLoadCount: 0 });
    expect(payload.closeout?.lines).toEqual([`${SLUG}: loaded 1× · governed work followed 0× · contradicted 0×`]);
    expect(payload.closeout?.coverage.complete).toBe(true);
  });

  it("names a failed tool the loaded skill itself references", async () => {
    const store = storeWith((dataset) => {
      const skill = dataset.skills.find((item) => slugifySkillName(item.name) === SLUG);
      if (!skill) throw new Error(`fixture needs the ${SLUG} skill`);
      skill.draftContent = `${skill.draftContent ?? ""}\n\nPush with github.push_branch once the gate is green.`;
      dataset.hookEvents.push(loadEvent());
      dataset.receipts.push(workReceipt({ status: "failed" }));
    });
    const expected = resolveSessionCloseoutEligibility({
      dataset: store.snapshot(),
      scope: { workspaceId: WS, projectId: PROJECT, sessionId: SESSION, actorId: ACTOR, surface: "codex" },
      genuineSessionEnd: false
    }).facts;

    const payload = await doctor(store, { sessionId: SESSION });

    expect(payload.closeout?.facts).toEqual(JSON.parse(JSON.stringify(expected)));
    expect(payload.closeout?.facts[0]?.linkedFailure?.toolName).toBe("github.push_branch");
    expect(payload.closeout?.lines[0]).toContain("github.push_branch failed after the load");
  });

  it("does not count its own read receipts as the work that followed a load", async () => {
    const store = storeWith((dataset) => {
      dataset.hookEvents.push(loadEvent());
    });

    await doctor(store, { sessionId: SESSION });
    const second = await doctor(store, { sessionId: SESSION });

    expect(second.closeout?.facts[0]).toMatchObject({ slug: SLUG, workAfterLoadCount: 0 });
  });

  describe("on a store that answers from a bounded snapshot", () => {
    /** A store with the bounded closeout point read: its snapshot is a window, not the world. */
    function boundedStore(mutate: (dataset: HubDataset) => void) {
      const store = storeWith(mutate);
      return Object.assign(Object.create(store) as InMemoryHubStore, {
        readSessionCloseoutSignals: async () => ({
          authoritative: false,
          blockedMarkerPresent: false,
          satisfiedMarkerPresent: false,
          ratedOutcomesPresent: false
        })
      });
    }

    it("says the coverage is incomplete and reports missing work as unknown, never as zero", async () => {
      const store = boundedStore((dataset) => {
        dataset.hookEvents.push(loadEvent());
      });

      const payload = await doctor(store, { sessionId: SESSION });

      expect(payload.closeout?.coverage).toMatchObject({ complete: false, basis: "bounded-snapshot" });
      expect(payload.closeout?.coverage.note).toMatch(/unknown, not absent/);
      expect(payload.closeout?.facts[0]).toMatchObject({ slug: SLUG, loadedCount: 1 });
      expect(payload.closeout?.facts[0]).not.toHaveProperty("workAfterLoadCount");
      expect(payload.closeout?.lines).toEqual([`${SLUG}: loaded 1× · governed work unknown · contradicted 0×`]);
    });

    it("keeps positive evidence the bounded slice does carry", async () => {
      const store = boundedStore((dataset) => {
        dataset.hookEvents.push(loadEvent());
        dataset.receipts.push(workReceipt());
      });

      const payload = await doctor(store, { sessionId: SESSION });

      expect(payload.closeout?.coverage.complete).toBe(false);
      expect(payload.closeout?.facts[0]).toMatchObject({ slug: SLUG, workAfterLoadCount: 1 });
    });

    it("never says 'none loaded' when the slice shows no load", async () => {
      const store = boundedStore((dataset) => {
        dataset.hookEvents.push(loadEvent({ metadata: {} }));
      });

      const payload = await doctor(store, { sessionId: SESSION });

      expect(payload.closeout?.facts).toEqual([]);
      expect(payload.closeout?.lines).toEqual(["skills: loads unknown for this session (bounded snapshot)"]);
      expect(payload.closeout?.lines.join("\n")).not.toContain("none loaded");
    });
  });

  it("says 'none loaded' only when the store holds the whole session", async () => {
    const store = storeWith((dataset) => {
      dataset.hookEvents.push(loadEvent({ metadata: {} }));
    });

    const payload = await doctor(store, { sessionId: SESSION });

    expect(payload.closeout?.lines).toEqual(["skills: none loaded in this session"]);
    expect(payload.closeout?.coverage.complete).toBe(true);
  });

  describe("without a session", () => {
    it("returns no closeout section and hashes exactly what it hashed before", async () => {
      const withSessionEvidence = storeWith((dataset) => {
        dataset.hookEvents.push(loadEvent());
        dataset.receipts.push(workReceipt());
      });
      const plain = storeWith();

      const first = await doctor(withSessionEvidence);
      const second = await doctor(plain);

      expect(first).not.toHaveProperty("closeout");
      expect(Object.keys(first).sort()).toEqual(["advisories", "findings", "probes", "ratingDrought", "receipt", "skills"]);
      // Session evidence in the store does not leak into a no-session answer.
      expect(first.receipt.outputHash).toBe(second.receipt.outputHash);
    });

    it.each([undefined, "", "   "])("treats sessionId %j as no session", async (sessionId) => {
      const store = storeWith((dataset) => {
        dataset.hookEvents.push(loadEvent());
      });
      const payload = await doctor(store, sessionId === undefined ? {} : { sessionId });
      expect(payload).not.toHaveProperty("closeout");
    });

    it("keeps the bounded diet, and widens it only for a session-scoped call", () => {
      const plain = hydrationSectionsForMcpTool("hub_skill_doctor", {});
      const scoped = hydrationSectionsForMcpTool("hub_skill_doctor", { sessionId: SESSION });
      expect(plain).toEqual(["kernel", "skills", "skillUsage", "resourceAudience", "receipts", "capabilities"]);
      expect(hydrationSectionsForMcpTool("hub_skill_doctor", { sessionId: "  " })).toEqual(plain);
      expect(scoped).toEqual([...(plain as string[]), "host", "skillForgeObservationWindow"]);
    });
  });

  describe("refuses a session the caller does not provably own, and records nothing", () => {
    const cases: Array<[string, (dataset: HubDataset) => void, Record<string, unknown>]> = [
      ["a session nobody has recorded", () => undefined, {}],
      ["a session recorded only by another actor", (dataset) => {
        dataset.hookEvents.push(loadEvent({ actorId: OTHER_ACTOR }));
      }, {}],
      ["a session another actor also wrote to", (dataset) => {
        dataset.hookEvents.push(loadEvent(), loadEvent({ id: "hook_doctor_foreign", actorId: OTHER_ACTOR }));
      }, {}],
      ["a session recorded under another project", (dataset) => {
        dataset.hookEvents.push(loadEvent({ projectId: "proj_avenoxos" }));
      }, {}],
      ["a session recorded in another workspace", (dataset) => {
        dataset.hookEvents.push(loadEvent({ workspaceId: "ws_other" }));
      }, {}],
      ["a project session asked for without the project", (dataset) => {
        dataset.hookEvents.push(loadEvent());
      }, { projectId: undefined }],
      ["a durable session row owned by another actor", (dataset) => {
        const own = dataset.sessions.find((item) => item.id === "session_skeleton");
        if (!own) throw new Error("fixture needs session_skeleton");
        dataset.sessions.push({ ...structuredClone(own), id: SESSION, actorId: OTHER_ACTOR });
        dataset.hookEvents.push(loadEvent());
      }, {}],
      ["a durable session row in another project", (dataset) => {
        const own = dataset.sessions.find((item) => item.id === "session_skeleton");
        if (!own) throw new Error("fixture needs session_skeleton");
        dataset.sessions.push({ ...structuredClone(own), id: SESSION, projectId: "proj_avenoxos" });
      }, {}]
    ];

    it.each(cases)("%s", async (_label, mutate, input) => {
      const store = storeWith(mutate);
      const receipts = store.snapshot().receipts.length;
      const ledgers = inferenceLedgers(store);

      await expect(doctor(store, { sessionId: SESSION, ...input })).rejects.toThrow(REFUSAL);

      expect(store.snapshot().receipts).toHaveLength(receipts);
      expect(inferenceLedgers(store)).toEqual(ledgers);
    });
  });

  it("accepts a durable session row bound to the caller even before any hook event exists", async () => {
    const store = storeWith();
    expect(store.snapshot().sessions.find((item) => item.id === "session_skeleton"))
      .toMatchObject({ workspaceId: WS, actorId: ACTOR });

    const payload = await doctor(store, { sessionId: "session_skeleton" });

    expect(payload.closeout?.sessionId).toBe("session_skeleton");
    expect(payload.closeout?.coverage.complete).toBe(true);
  });

  it("withholds a loaded skill the caller may not read, by count and never by name", async () => {
    const PRIVATE_SLUG = "private-finance-runbook";
    const store = storeWith((dataset) => {
      dataset.skills.push(createSkillCandidate({
        id: "skill_doctor_private",
        workspaceId: WS,
        projectId: "proj_avenoxos",
        name: "Private finance runbook",
        description: "A runbook owned by another project.",
        triggerReason: "Fixture for the doctor audience projection.",
        draftContent: "# Private finance runbook\n\nInternal steps.",
        status: "active"
      }));
      dataset.hookEvents.push(loadEvent({ metadata: { loadedSkillNames: [SLUG, PRIVATE_SLUG] } }));
    });
    expect(store.snapshot().skills.some((skill) => slugifySkillName(skill.name) === PRIVATE_SLUG)).toBe(true);

    const payload = await doctor(store, { sessionId: SESSION });

    expect(payload.closeout?.facts.map((fact) => fact.slug)).toEqual([SLUG]);
    expect(payload.closeout?.withheld).toBe(1);
    expect(JSON.stringify(payload)).not.toContain(PRIVATE_SLUG);
  });
});
