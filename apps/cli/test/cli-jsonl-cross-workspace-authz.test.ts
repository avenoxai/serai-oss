import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { createDemoDataset, JsonlHubStore, type HubActor, type Workspace } from "@serai/core";
import { parseJson, runHub } from "./cli-subprocess-helpers.js";

const OTHER_WORKSPACE = "ws_cli_jsonl_foreign";
const FOREIGN_ACTOR = "agent_cli_jsonl_foreign";
const FOREIGN_MEMBER = "member_cli_jsonl_foreign";
const FOREIGN_USER = "user_cli_jsonl_foreign";

describe("spawned CLI JSONL cross-workspace authorization", () => {
  it("refuses a foreign seat-profile event and handoff target without persisting either write", async () => {
    const dir = mkdtempSync(join(tmpdir(), "serai-cli-jsonl-authz-"));
    const path = join(dir, "store.jsonl");
    try {
      const dataset = createDemoDataset();
      const store = new JsonlHubStore(dataset, path);
      const workspace = dataset.workspaces[0]!;
      const actor = dataset.actors[0]!;
      const member = dataset.members[0]!;
      store.appendWorkspace({ ...workspace, id: OTHER_WORKSPACE, slug: "cli-jsonl-foreign" } as Workspace);
      store.appendWorkspaceMember({ ...member, id: FOREIGN_MEMBER, workspaceId: OTHER_WORKSPACE, userId: FOREIGN_USER });
      store.appendActor({
        ...actor,
        id: FOREIGN_ACTOR,
        workspaceId: OTHER_WORKSPACE,
        projectId: undefined,
        ownerId: FOREIGN_USER
      } as HubActor);
      const created = store.createSeatProfile({
        dataset: store.snapshot(),
        workspaceId: OTHER_WORKSPACE,
        actorId: FOREIGN_ACTOR,
        memberId: FOREIGN_MEMBER,
        preferredName: "Foreign profile",
        status: "active",
        visibility: "workspace",
        injectionMode: "session-start"
      });
      expect(created.profile.id).toBeTruthy();

      const env = { SERAI_STORE_PATH: path };
      const event = await runHub([
        "seat-profile-event", "--json", "--resourceId", created.profile.id, "--subject", "foreign profile probe"
      ], env);
      expect(event.code).not.toBe(0);
      expect(`${event.stdout}\n${event.stderr}`).toMatch(/Seat profile is not available in this workspace and project scope\./);

      const handoff = await runHub([
        "handoff-open", "--json", "--targetActor", FOREIGN_ACTOR, "--task", "foreign actor probe"
      ], env);
      expect(handoff.code).not.toBe(0);
      expect(`${handoff.stdout}\n${handoff.stderr}`).toMatch(/Handoff target is not an agent identity of this workspace\./);

      const persisted = new JsonlHubStore(createDemoDataset(), path).snapshot();
      expect(persisted.seatProfileEvents.some((row) => row.profileId === created.profile.id)).toBe(false);
      expect(persisted.handoffs.some((row) => row.targetActorId === FOREIGN_ACTOR)).toBe(false);
      expect(parseJson(event.stdout)).toMatchObject({ error: { message: expect.any(String) } });
      expect(parseJson(handoff.stdout)).toMatchObject({ error: { message: expect.any(String) } });
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
  it("still admits a same-workspace seat-profile event to its approval gate and writes a same-workspace handoff", async () => {
    const dir = mkdtempSync(join(tmpdir(), "serai-cli-jsonl-authz-ok-"));
    const path = join(dir, "store.jsonl");
    try {
      const env = { SERAI_STORE_PATH: path };

      const event = await runHub([
        "seat-profile-event", "--json", "--resourceId", "seat_avenox", "--subject", "same workspace probe"
      ], env);
      // The governed verb passes the reference check and stops at its approval gate.
      expect(`${event.stdout}\n${event.stderr}`).not.toMatch(/Seat profile is not available/);
      expect(parseJson(event.stdout)).toMatchObject({ decision: "needs_approval" });

      const handoff = await runHub([
        "handoff-open", "--json", "--targetActor", "agent_claude_code", "--task", "same workspace target"
      ], env);
      expect(handoff.code).toBe(0);
      expect(parseJson(handoff.stdout)).toMatchObject({ handoff: { targetActorId: "agent_claude_code", status: "open" } });

      const persisted = new JsonlHubStore(createDemoDataset(), path).snapshot();
      expect(persisted.handoffs.some((row) => row.targetActorId === "agent_claude_code" && row.task === "same workspace target"))
        .toBe(true);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
});
