import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";

import { createDemoDataset } from "../src/fixtures.js";
import { requireOwnerElevation } from "../src/owner-operations.js";
import { InMemoryHubStore, JsonlHubStore } from "../src/store.js";

const WS = "ws_demo";
const OWNER = "user_avenox";
const ACTOR = "agent_codex";

describe("requireOwnerElevation guard", () => {
  it("throws when no live grant covers the capability", () => {
    const dataset = createDemoDataset();
    expect(() => requireOwnerElevation(dataset, WS, ACTOR, "project.create")).toThrow(
      /requires an active owner-elevation grant \(sudo mode is disabled/
    );
  });

  it("returns the resolved elevation when a grant covers it", () => {
    const store = new InMemoryHubStore(createDemoDataset());
    store.grantOwnerElevation({ workspaceId: WS, actorId: ACTOR, tier: "build", principalId: OWNER });
    const resolved = requireOwnerElevation(store.snapshot(), WS, ACTOR, "project.create");
    expect(resolved.tier).toBe("build");
  });
});

describe("createProjectWithElevation (in-memory)", () => {
  it("hard-blocks without a grant and writes nothing", () => {
    const store = new InMemoryHubStore(createDemoDataset());
    const before = store.snapshot().projects.length;
    expect(() => store.createProjectWithElevation({ workspaceId: WS, actorId: ACTOR, name: "Skunkworks" })).toThrow(
      /sudo mode is disabled/
    );
    expect(store.snapshot().projects).toHaveLength(before);
  });

  it("creates a project under a build-tier grant, owned by the workspace owner, with a receipt", () => {
    const store = new InMemoryHubStore(createDemoDataset());
    store.grantOwnerElevation({ workspaceId: WS, actorId: ACTOR, tier: "build", principalId: OWNER });

    const { project, receipt } = store.createProjectWithElevation({ workspaceId: WS, actorId: ACTOR, name: "Skunk Works" });
    expect(project.slug).toBe("skunk-works");
    expect(project.ownerId).toBe(OWNER);
    expect(project.name).toBe("Skunk Works");
    expect(receipt.toolName).toBe("hub_create_project");
    expect(store.snapshot().projects.some((p) => p.id === project.id)).toBe(true);
    expect(store.snapshot().receipts.some((r) => r.id === receipt.id)).toBe(true);
  });

  it("rejects a duplicate slug in the same workspace", () => {
    const store = new InMemoryHubStore(createDemoDataset());
    store.grantOwnerElevation({ workspaceId: WS, actorId: ACTOR, tier: "build", principalId: OWNER });
    store.createProjectWithElevation({ workspaceId: WS, actorId: ACTOR, name: "Dupe" });
    expect(() => store.createProjectWithElevation({ workspaceId: WS, actorId: ACTOR, name: "Dupe" })).toThrow(
      /already exists in this workspace/
    );
  });

  it("rejects an empty name", () => {
    const store = new InMemoryHubStore(createDemoDataset());
    store.grantOwnerElevation({ workspaceId: WS, actorId: ACTOR, tier: "build", principalId: OWNER });
    expect(() => store.createProjectWithElevation({ workspaceId: WS, actorId: ACTOR, name: "   " })).toThrow(
      /non-empty name/
    );
  });
});

describe("renameProjectWithElevation (in-memory)", () => {
  it("hard-blocks without a grant", () => {
    const store = new InMemoryHubStore(createDemoDataset());
    const project = store.snapshot().projects[0]!;
    expect(() =>
      store.renameProjectWithElevation({ workspaceId: WS, actorId: ACTOR, projectId: project.id, name: "New" })
    ).toThrow(/sudo mode is disabled/);
  });

  it("renames under a grant, keeping id and slug stable", () => {
    const store = new InMemoryHubStore(createDemoDataset());
    store.grantOwnerElevation({ workspaceId: WS, actorId: ACTOR, tier: "build", principalId: OWNER });
    const project = store.snapshot().projects.find((p) => p.workspaceId === WS)!;
    const { project: renamed, receipt } = store.renameProjectWithElevation({
      workspaceId: WS,
      actorId: ACTOR,
      projectId: project.id,
      name: "Renamed Project"
    });
    expect(renamed.id).toBe(project.id);
    expect(renamed.slug).toBe(project.slug);
    expect(renamed.name).toBe("Renamed Project");
    expect(receipt.toolName).toBe("hub_rename_project");
  });
});

describe("JsonlHubStore elevated project ops persist across instances", () => {
  let tempDir: string;
  afterEach(() => {
    if (tempDir) rmSync(tempDir, { recursive: true, force: true });
  });

  it("replays a created project from the ledger", () => {
    tempDir = mkdtempSync(join(tmpdir(), "serai-owner-ops-"));
    const filePath = join(tempDir, "events.jsonl");

    const first = new JsonlHubStore(createDemoDataset(), filePath);
    first.grantOwnerElevation({ workspaceId: WS, actorId: ACTOR, tier: "build", principalId: OWNER });
    const { project } = first.createProjectWithElevation({ workspaceId: WS, actorId: ACTOR, name: "Persisted Lab" });

    const second = new JsonlHubStore(createDemoDataset(), filePath);
    expect(second.snapshot().projects.some((p) => p.id === project.id && p.slug === "persisted-lab")).toBe(true);
  });
});
