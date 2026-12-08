import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import {
  createDemoDataset,
  createHubToken,
  InMemoryHubStore,
  resolveActorAccess,
  resolveResourceViewerByOwner,
  type HubDataset,
  type HubTokenClaims
} from "@serai/core";
import { assertActiveHubTokenEnrollment } from "../../cli/src/hub-token-auth.js";
import { resolveEffectiveMcpScope } from "../src/effective-scope.js";

const SECRET = ["sk", "FAKE_TEST_TOKEN_principal_parity"].join("-");
const WORKSPACE = "ws_demo";
const PROJECT = "proj_serai";

function claimsFor(overrides: Partial<HubTokenClaims> = {}): HubTokenClaims {
  return {
    ...createHubToken({ secret: SECRET, userId: "user_ayse", workspaceId: WORKSPACE,
      projectId: PROJECT, actorId: "agent_codex", enrollmentId: "enroll_codex_demo", expiresInSeconds: 300 }).claims,
    ...overrides
  };
}

function datasetFor(): HubDataset {
  const dataset = createDemoDataset();
  dataset.actors.find((actor) => actor.id === "agent_codex")!.ownerId = "user_ayse";
  dataset.agentEnrollments.find((item) => item.id === "enroll_codex_demo")!.claimedBy = "user_ayse";
  return dataset;
}

const surfaces = ["CLI/hooks", "MCP stdio", "MCP HTTP"] as const;
async function admit(surface: typeof surfaces[number], store: InMemoryHubStore, claims: HubTokenClaims, projectId = PROJECT) {
  if (surface === "CLI/hooks") return assertActiveHubTokenEnrollment(store, claims, projectId);
  return resolveEffectiveMcpScope({ store, claims, request: { projectId },
    projectSource: surface === "MCP stdio" ? "repo-binding" : "request", surface: "codex", env: {} });
}

beforeEach(() => { vi.useFakeTimers(); vi.setSystemTime("2026-09-08T00:00:00Z"); });
afterEach(() => { vi.useRealTimers(); });

describe.each(surfaces)("shared current principal on %s", (surface) => {
  it("admits the same active member principal", async () => {
    const result = await admit(surface, new InMemoryHubStore(datasetFor()), claimsFor());
    expect(result).toEqual(surface === "CLI/hooks" ? undefined : expect.objectContaining({
      actorId: "agent_codex", ownerId: "user_ayse", role: "editor", projectId: PROJECT
    }));
  });

  it.each(["invited", "disabled"] as const)("refuses a %s seat despite a valid claimed enrollment", async (status) => {
    const dataset = datasetFor();
    dataset.members.find((member) => member.userId === "user_ayse")!.status = status;
    await expect(admit(surface, new InMemoryHubStore(dataset), claimsFor())).rejects.toThrow(/no active workspace role/i);
    expect(resolveActorAccess(dataset, WORKSPACE, "agent_codex").role).toBeUndefined();
    expect(resolveResourceViewerByOwner(dataset, WORKSPACE, "user_ayse").role).toBeUndefined();
  });

  it("refuses the same still-unexpired claims after durable revocation", async () => {
    const store = new InMemoryHubStore(datasetFor());
    const claims = claimsFor();
    await admit(surface, store, claims);
    await store.revokeAgentEnrollment({ enrollmentId: "enroll_codex_demo", callerId: "user_avenox" });
    await expect(admit(surface, store, claims)).rejects.toThrow(/enrollment.*revoked/i);
  });

  it("refuses a changed owner instead of taking identity from the signed old subject", async () => {
    const dataset = datasetFor();
    dataset.actors.find((actor) => actor.id === "agent_codex")!.ownerId = "user_avenox";
    await expect(admit(surface, new InMemoryHubStore(dataset), claimsFor())).rejects.toThrow(/binding changed/i);
  });

  it("refuses ambiguous enrollment lookup when a legacy token names only the actor", async () => {
    const dataset = datasetFor();
    const existing = dataset.agentEnrollments.find((item) => item.id === "enroll_codex_demo")!;
    dataset.agentEnrollments.push({ ...existing, id: "enrollment_duplicate", tokenHash: "duplicate-test-hash" });
    await expect(admit(surface, new InMemoryHubStore(dataset), claimsFor({ enrollment_id: undefined })))
      .rejects.toThrow(/enrollment.*ambiguous/i);
  });

  it("does not let an unknown scope-contract version grant authority", async () => {
    const claims = { ...claimsFor(), scope_contract: "serai.hub-token.scope.v999" } as unknown as HubTokenClaims;
    await expect(admit(surface, new InMemoryHubStore(datasetFor()), claims)).rejects.toThrow(/not supported/i);
  });

  it("rejects a non-claimed result even when the enrollment list still described a claimed row", async () => {
    class ChangedEnrollmentStore extends InMemoryHubStore {
      async resolveAgentEnrollment(tokenHash: string) {
        // Adversarial current-read result: an older list is not proof that the resolver's
        // newer representation is still claimed. Both calls execute the real store methods.
        this.dataset.agentEnrollments.find((item) => item.id === "enroll_codex_demo")!.status = "expired";
        return super.resolveAgentEnrollment(tokenHash);
      }
    }
    await expect(admit(surface, new ChangedEnrollmentStore(datasetFor()), claimsFor()))
      .rejects.toThrow("Hub token enrollment is no longer active.");
  });

  it("does not infer workspace-global authority from a projectless or capability-bearing token alone", async () => {
    const dataset = datasetFor();
    dataset.actors.find((actor) => actor.id === "agent_codex")!.capabilities.push("workspace-global");
    await expect(admit(surface, new InMemoryHubStore(dataset), claimsFor({ project_id: undefined }), "proj_avenoxos"))
      .rejects.toThrow(/project.*(binding changed|mismatch)/i);
  });

  it("admits another project only with both reviewed capability and v2 global mode", async () => {
    const dataset = datasetFor();
    dataset.actors.find((actor) => actor.id === "agent_codex")!.capabilities.push("workspace-global");
    await admit(surface, new InMemoryHubStore(dataset), claimsFor({ project_id: undefined, scope_mode: "workspace-global" }), "proj_avenoxos");
  });
});

describe("current membership parity for agent and human principals", () => {
  it("keeps workspace ownership authoritative without an active member row", () => {
    const dataset = createDemoDataset();
    dataset.members = dataset.members.filter((member) => member.userId !== "user_avenox");
    expect(resolveActorAccess(dataset, WORKSPACE, "agent_codex").role).toBe("owner");
    expect(resolveResourceViewerByOwner(dataset, WORKSPACE, "user_avenox").role).toBe("owner");
  });

  it("keeps the CLI human-only token path while refusing an enrollment without an actor", async () => {
    const store = new InMemoryHubStore(datasetFor());
    await expect(assertActiveHubTokenEnrollment(store, claimsFor({ actor_id: undefined, enrollment_id: undefined }), PROJECT))
      .resolves.toBeUndefined();
    await expect(assertActiveHubTokenEnrollment(store, claimsFor({ actor_id: undefined }), PROJECT))
      .rejects.toThrow("Hub token enrollment requires an actor binding.");
  });
});
