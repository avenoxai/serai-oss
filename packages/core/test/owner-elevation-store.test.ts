import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";

import { createDemoDataset } from "../src/fixtures.js";
import { InMemoryHubStore, JsonlHubStore } from "../src/store.js";

const WS = "ws_demo";
const OWNER = "user_avenox";
const ACTOR = "agent_codex";

describe("InMemoryHubStore owner elevation lifecycle", () => {
  it("grants, resolves, lists, and revokes a persistent grant with receipts", () => {
    const store = new InMemoryHubStore(createDemoDataset());

    const { grant, receipt } = store.grantOwnerElevation({
      workspaceId: WS,
      actorId: ACTOR,
      tier: "admin",
      principalId: OWNER,
      reason: "trusted ops"
    });
    expect(grant.status).toBe("active");
    expect(grant.tier).toBe("admin");
    expect(grant.sourceReceiptIds).toEqual([receipt.id]);
    expect(store.snapshot().receipts.some((r) => r.id === receipt.id)).toBe(true);

    const resolved = store.resolveOwnerElevation(WS, ACTOR);
    expect(resolved.tier).toBe("admin");

    expect(store.listOwnerElevationGrants(WS, { actorId: ACTOR })).toHaveLength(1);
    expect(store.listOwnerElevationGrants(WS, { activeOnly: true })).toHaveLength(1);

    const { grant: revoked } = store.revokeOwnerElevation({ workspaceId: WS, grantId: grant.id, principalId: OWNER });
    expect(revoked.status).toBe("revoked");
    expect(store.resolveOwnerElevation(WS, ACTOR).tier).toBeUndefined();
    expect(store.listOwnerElevationGrants(WS, { activeOnly: true })).toHaveLength(0);
  });

  it("refuses to grant from a non-owner identity (no self-grant)", () => {
    const store = new InMemoryHubStore(createDemoDataset());
    expect(() =>
      store.grantOwnerElevation({ workspaceId: WS, actorId: ACTOR, tier: "root", principalId: "user_intruder" })
    ).toThrow(/workspace owner; an agent cannot self-grant/);
    expect(store.snapshot().ownerElevationGrants).toHaveLength(0);
  });

  it("throws revoking an unknown grant id", () => {
    const store = new InMemoryHubStore(createDemoDataset());
    expect(() =>
      store.revokeOwnerElevation({ workspaceId: WS, grantId: "grant_missing", principalId: OWNER })
    ).toThrow(/Unknown owner elevation grant/);
  });

  it("collapses an upgrade to the strongest active tier", () => {
    const store = new InMemoryHubStore(createDemoDataset());
    store.grantOwnerElevation({ workspaceId: WS, actorId: ACTOR, tier: "build", principalId: OWNER });
    store.grantOwnerElevation({ workspaceId: WS, actorId: ACTOR, tier: "root", principalId: OWNER });
    expect(store.resolveOwnerElevation(WS, ACTOR).tier).toBe("root");
  });
});

describe("JsonlHubStore owner elevation persistence", () => {
  let tempDir: string;
  afterEach(() => {
    if (tempDir) rmSync(tempDir, { recursive: true, force: true });
  });

  it("replays granted and revoked grants across store instances", () => {
    tempDir = mkdtempSync(join(tmpdir(), "serai-owner-elevation-"));
    const filePath = join(tempDir, "events.jsonl");

    const first = new JsonlHubStore(createDemoDataset(), filePath);
    const { grant } = first.grantOwnerElevation({ workspaceId: WS, actorId: ACTOR, tier: "root", principalId: OWNER });
    first.revokeOwnerElevation({ workspaceId: WS, grantId: grant.id, principalId: OWNER });
    const upgraded = first.grantOwnerElevation({ workspaceId: WS, actorId: ACTOR, tier: "admin", principalId: OWNER });

    // Reopen from the ledger: appends replay deterministically.
    const second = new JsonlHubStore(createDemoDataset(), filePath);
    const grants = second.listOwnerElevationGrants(WS, { actorId: ACTOR });
    expect(grants).toHaveLength(2);
    expect(grants.find((g) => g.id === grant.id)?.status).toBe("revoked");
    expect(grants.find((g) => g.id === upgraded.grant.id)?.status).toBe("active");
    expect(second.resolveOwnerElevation(WS, ACTOR).tier).toBe("admin");
  });
});
