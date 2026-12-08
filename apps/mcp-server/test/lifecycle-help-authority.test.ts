import { describe, expect, it } from "vitest";
import {
  createDemoDataset,
  createLifecycleHold,
  InMemoryHubStore,
  releaseLifecycleHold
} from "@serai/core";
import { toolLoader } from "../src/server-context.js";
import { registerLifecycleTools } from "../src/tools/lifecycle.js";

// B-C3-LIFECYCLE-AUTHORITY-HELP. The lifecycle tool descriptions are what an agent reads before it
// calls a tool; they now state the seat the source requires. This file pins the text next to the
// real seat gate, and pins that documenting the rule changed neither the tool set nor a schema.

registerLifecycleTools();

const WRITING_SEAT = "Requires a write-privileged seat (owner, admin, or editor).";
const LIFECYCLE_TOOLS = [
  "hub_lifecycle_inspect",
  "hub_lifecycle_plan",
  "hub_lifecycle_apply",
  "hub_lifecycle_status",
  "hub_lifecycle_seal",
  "hub_lifecycle_restore",
  "hub_lifecycle_drop_hot_partition",
  "hub_lifecycle_hold_create",
  "hub_lifecycle_hold_release"
] as const;

function description(name: (typeof LIFECYCLE_TOOLS)[number]): string {
  const entry = toolLoader.getEntry(name);
  if (!entry) throw new Error(`lifecycle tool ${name} is not registered`);
  return entry.description;
}

describe("lifecycle tool descriptions state the seat the source enforces", () => {
  it.each(["hub_lifecycle_seal", "hub_lifecycle_restore", "hub_lifecycle_hold_create"] as const)(
    "%s names the writing-seat floor",
    (name) => {
      expect(description(name)).toContain(WRITING_SEAT);
    }
  );

  it("hub_lifecycle_hold_release names the writing-seat floor and the owner/admin rule for another member's hold", () => {
    const text = description("hub_lifecycle_hold_release");
    expect(text).toContain("a write-privileged seat (owner, admin, or editor)");
    expect(text).toContain("A hold created by another member can be released only by an owner or admin.");
    expect(text).toContain("Requires an explicit reason");
  });

  it.each(["hub_lifecycle_inspect", "hub_lifecycle_status"] as const)(
    "%s stays described as a read with no seat claim",
    (name) => {
      expect(description(name)).not.toMatch(/write-privileged|owner or admin/);
    }
  );

  it("keeps the registered lifecycle tool names unchanged", () => {
    for (const name of LIFECYCLE_TOOLS) expect(toolLoader.getEntry(name), name).toBeDefined();
  });

  it("agrees with the hold seat gate in core", () => {
    const dataset = createDemoDataset();
    const editorMember = dataset.members.find((item) => item.workspaceId === "ws_demo" && item.role === "editor" && item.status === "active");
    const template = dataset.actors.find((actor) => actor.id === "agent_codex");
    if (!editorMember?.userId || !template) throw new Error("fixture needs an active editor member and agent_codex");
    dataset.actors.push({ ...structuredClone(template), id: "agent_help_editor", ownerId: editorMember.userId, label: "agent_help_editor", displayName: "agent_help_editor" });
    const store = new InMemoryHubStore(dataset);
    const scope = { workspaceId: "ws_demo", projectId: "proj_serai" };

    // "Requires a write-privileged seat": a viewer is refused.
    expect(() => createLifecycleHold(store, { ...scope, createdBy: "agent_readonly", registryId: "table:tool_call_receipts", reason: "viewer attempt" }))
      .toThrow(/requires a write-privileged seat \(owner, admin, or editor\); got viewer/);
    // "...another member can be released only by an owner or admin": an editor is refused.
    const ownersHold = createLifecycleHold(store, { ...scope, createdBy: "agent_codex", registryId: "table:tool_call_receipts", reason: "owner preservation" }).hold;
    expect(() => releaseLifecycleHold(store, { ...scope, actorId: "agent_help_editor", holdId: ownersHold.id, reason: "editor attempt" }))
      .toThrow(/only an owner or admin may release it \(got editor\)/);
    // An editor creates and releases its own hold.
    const editorsHold = createLifecycleHold(store, { ...scope, createdBy: "agent_help_editor", registryId: "table:tool_call_receipts", reason: "editor preservation" }).hold;
    expect(releaseLifecycleHold(store, { ...scope, actorId: "agent_help_editor", holdId: editorsHold.id, reason: "own hold" }).status).toBe("executed");
  });
});
