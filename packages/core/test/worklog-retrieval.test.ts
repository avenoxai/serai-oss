import { describe, expect, it } from "vitest";
import { createDemoDataset } from "../src/fixtures.js";
import { buildSearchableRecords } from "../src/retrieval/records.js";
import { buildWorklogDigest, createWorklogEntry } from "../src/worklog.js";

const NOW = "2026-07-16T12:00:00.000Z";

describe("worklog searchable-record assembly", () => {
  it("indexes title, summary, and refs under the worklog source id without changing the compact boot digest", () => {
    const dataset = createDemoDataset();
    const refs = {
      commits: ["abc1234"],
      docs: ["docs/decisions/retrieval.md"],
      tasks: ["task-retrieval-loop"]
    };
    const { record } = createWorklogEntry({
      dataset,
      workspaceId: "ws_demo",
      projectId: "proj_serai",
      actorId: "agent_codex",
      surface: "codex",
      kind: "decision",
      title: "Reserve one live memory slot",
      summary: "Live mem0 competes by score and receives one bounded reservation.",
      refs,
      recordedAt: NOW,
      now: NOW
    });
    dataset.worklogEntries.push(record);

    const records = buildSearchableRecords(dataset, {
      workspaceId: "ws_demo",
      projectId: "proj_serai",
      actorId: "agent_codex",
      surface: "codex"
    }, new Date(NOW));
    const searchable = records.find((item) => item.metadata?.kind === "worklog-entry" && item.sourceId === record.id);

    expect(searchable).toBeDefined();
    expect(searchable?.sourceKind).toBe("receipts");
    expect(searchable?.title).toContain(record.title);
    expect(searchable?.content).toContain(record.summary);
    for (const values of Object.values(refs)) {
      for (const ref of values) expect(searchable?.content).toContain(ref);
    }
    expect(searchable?.metadata?.refs).toEqual(refs);

    const digest = buildWorklogDigest(dataset, {
      workspaceId: "ws_demo",
      projectId: "proj_serai",
      now: NOW
    });
    expect(digest).toHaveLength(1);
    expect(digest[0]).toContain(record.title);
    expect(digest[0]).not.toContain(record.summary);
    expect(digest[0]).not.toContain(refs.commits[0]);
  });

  it("keeps other-project entries out while preserving workspace-global decisions", () => {
    const dataset = createDemoDataset();
    const create = (projectId: string | undefined, title: string) => createWorklogEntry({
      dataset,
      workspaceId: "ws_demo",
      projectId,
      actorId: "agent_codex",
      surface: "codex" as const,
      kind: "direction" as const,
      title,
      summary: `${title} summary`,
      recordedAt: NOW,
      now: NOW
    }).record;
    const local = create("proj_serai", "Local direction");
    const global = create(undefined, "Workspace direction");
    const foreign = create("proj_other", "Foreign direction");
    dataset.worklogEntries.push(local, global, foreign);

    const records = buildSearchableRecords(dataset, {
      workspaceId: "ws_demo",
      projectId: "proj_serai",
      actorId: "agent_codex",
      surface: "codex"
    }, new Date(NOW));
    const worklogIds = records
      .filter((item) => item.metadata?.kind === "worklog-entry")
      .map((item) => item.sourceId);

    expect(worklogIds).toEqual(expect.arrayContaining([local.id, global.id]));
    expect(worklogIds).not.toContain(foreign.id);
  });
});
