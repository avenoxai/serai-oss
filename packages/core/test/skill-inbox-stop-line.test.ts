import { describe, expect, it } from "vitest";

import { createDemoDataset } from "../src/fixtures.js";
import { skillOutcomesReminderForCloseout } from "../src/host-integration.js";
import {
  renderSessionSkillCloseoutLines,
  renderSkillInboxStopLine,
  SKILL_CLOSEOUT_CORRECTION_LINE,
  SKILL_CLOSEOUT_CORRECTION_LINE_MCP,
  SKILL_CLOSEOUT_LINE_MAX_BYTES,
  SKILL_CLOSEOUT_LINE_MAX_CHARS,
  type SessionSkillCloseoutFact
} from "../src/skill-closeout-enforcement.js";
import { slugifySkillName } from "../src/skills.js";
import { InMemoryHubStore } from "../src/store.js";
import type {
  HubDataset,
  SkillForgeCluster,
  SkillImprovementRecommendation,
  SkillImprovementRecommendationStatus
} from "../src/types.js";

/**
 * autoskill-0912 W3-B / §13 N23 — the Forge cluster inbox gets exactly one Stop line.
 *
 * `buildSkillForgeImprovementQueue` has projected crossed-the-floor clusters into
 * `skill_improvements` since it shipped and nothing ever read them back (L1 T34). This suite pins
 * the consumer: the scope filter, the evidence ranking, the exact copy, the byte budget it shares
 * with W2-C's closeout lines, and — the part that matters most for a Stop-path renderer — that it
 * writes nothing.
 */

const WS = "ws_demo";
const PROJECT = "proj_serai";

function improvementRow(input: {
  id: string;
  skillName: string;
  skillId?: string;
  clusterId?: string;
  status?: SkillImprovementRecommendationStatus;
  updatedAt?: string;
  workspaceId?: string;
  projectId?: string;
  scope?: "global" | "project";
}): SkillImprovementRecommendation {
  return {
    id: input.id,
    workspaceId: input.workspaceId ?? WS,
    ...(input.scope === "global" ? {} : { projectId: input.projectId ?? PROJECT }),
    scope: input.scope ?? "project",
    ...(input.skillId ? { skillId: input.skillId } : {}),
    ...(input.clusterId ? { clusterId: input.clusterId } : {}),
    skillName: input.skillName,
    sources: [{ kind: "forge-cluster", detail: "update-existing-skill: evidence" }],
    verdict: null,
    status: input.status ?? "open",
    createdAt: "2026-09-10T09:00:00.000Z",
    updatedAt: input.updatedAt ?? "2026-09-12T10:00:00.000Z"
  };
}

function cluster(input: {
  id: string;
  observationCount: number;
  sessionCount: number;
}): SkillForgeCluster {
  return {
    id: input.id,
    workspaceId: WS,
    projectId: PROJECT,
    scope: "project",
    workflowFingerprint: `fp_${input.id}`,
    observationIds: [],
    observationCount: input.observationCount,
    sessionCount: input.sessionCount,
    actorIds: ["agent_codex"],
    signalKinds: ["workflow-correction"],
    recommendedAction: "update-existing-skill",
    confidence: 0.7,
    createdAt: "2026-09-10T09:00:00.000Z",
    updatedAt: "2026-09-12T10:00:00.000Z"
  };
}

const LOADED_FACT: SessionSkillCloseoutFact = {
  slug: "serai-skill-forge",
  source: "observed",
  loadedCount: 2,
  workAfterLoadCount: 3,
  workReceiptId: "rcpt_7f3a9b2c1d4e"
};

describe("renderSkillInboxStopLine", () => {
  it("renders nothing when no row is in scope", () => {
    expect(renderSkillInboxStopLine([], [], { workspaceId: WS, projectId: PROJECT })).toEqual([]);
  });

  it("renders the exact copy for one open row", () => {
    const lines = renderSkillInboxStopLine([], [improvementRow({ id: "imp_1", skillName: "serai-skill-forge" })], {
      workspaceId: WS,
      projectId: PROJECT
    });
    expect(lines).toEqual(["skills: 1 cluster(s) ready — hub skill save serai-skill-forge --contentFile -"]);
  });

  it("counts every open scoped row but names only the top one", () => {
    const lines = renderSkillInboxStopLine(
      [],
      [
        improvementRow({ id: "imp_1", skillName: "alpha skill", clusterId: "c_low" }),
        improvementRow({ id: "imp_2", skillName: "beta skill", clusterId: "c_high" })
      ],
      {
        workspaceId: WS,
        projectId: PROJECT,
        clusters: [
          cluster({ id: "c_low", observationCount: 3, sessionCount: 2 }),
          cluster({ id: "c_high", observationCount: 9, sessionCount: 4 })
        ]
      }
    );
    expect(lines).toHaveLength(1);
    expect(lines[0]).toContain("2 cluster(s) ready");
    expect(lines[0]).toContain("hub skill save beta-skill --contentFile -");
  });

  it("derives the slug through the install-path slugify", () => {
    const [line] = renderSkillInboxStopLine([], [improvementRow({ id: "imp_1", skillName: "Deploy Gate Recovery" })], {
      workspaceId: WS,
      projectId: PROJECT
    });
    expect(line).toContain(`hub skill save ${slugifySkillName("Deploy Gate Recovery")} --contentFile -`);
    expect(line).toContain("deploy-gate-recovery");
  });

  describe("ranking", () => {
    it("prefers the most observations", () => {
      const [line] = renderSkillInboxStopLine(
        [],
        [
          improvementRow({ id: "imp_a", skillName: "fewer observations", clusterId: "c_a" }),
          improvementRow({ id: "imp_b", skillName: "more observations", clusterId: "c_b" })
        ],
        {
          workspaceId: WS,
          projectId: PROJECT,
          clusters: [
            cluster({ id: "c_a", observationCount: 4, sessionCount: 9 }),
            cluster({ id: "c_b", observationCount: 12, sessionCount: 2 })
          ]
        }
      );
      // Observations outrank sessions: c_b wins despite having fewer distinct sessions.
      expect(line).toContain("more-observations");
    });

    it("breaks an observation tie on distinct sessions", () => {
      const [line] = renderSkillInboxStopLine(
        [],
        [
          improvementRow({ id: "imp_a", skillName: "one session pair", clusterId: "c_a" }),
          improvementRow({ id: "imp_b", skillName: "many sessions", clusterId: "c_b" })
        ],
        {
          workspaceId: WS,
          projectId: PROJECT,
          clusters: [
            cluster({ id: "c_a", observationCount: 6, sessionCount: 2 }),
            cluster({ id: "c_b", observationCount: 6, sessionCount: 5 })
          ]
        }
      );
      expect(line).toContain("many-sessions");
    });

    it("breaks an evidence tie on the newest refresh", () => {
      const [line] = renderSkillInboxStopLine(
        [],
        [
          improvementRow({ id: "imp_a", skillName: "stale row", clusterId: "c_a", updatedAt: "2026-09-01T00:00:00.000Z" }),
          improvementRow({ id: "imp_b", skillName: "fresh row", clusterId: "c_b", updatedAt: "2026-09-12T00:00:00.000Z" })
        ],
        {
          workspaceId: WS,
          projectId: PROJECT,
          clusters: [
            cluster({ id: "c_a", observationCount: 6, sessionCount: 3 }),
            cluster({ id: "c_b", observationCount: 6, sessionCount: 3 })
          ]
        }
      );
      expect(line).toContain("fresh-row");
    });

    it("prefers a slug loaded this session only as the last tiebreak", () => {
      const rows = [
        improvementRow({ id: "imp_a", skillName: "unloaded skill", clusterId: "c_a" }),
        improvementRow({ id: "imp_b", skillName: "serai-skill-forge", clusterId: "c_b" })
      ];
      const clusters = [
        cluster({ id: "c_a", observationCount: 6, sessionCount: 3 }),
        cluster({ id: "c_b", observationCount: 6, sessionCount: 3 })
      ];
      const [withFacts] = renderSkillInboxStopLine([LOADED_FACT], rows, { workspaceId: WS, projectId: PROJECT, clusters });
      expect(withFacts).toContain("serai-skill-forge");
      // …and it loses to stronger evidence, so the loaded set can never outrank the inbox's own ranking.
      const [outrankedByEvidence] = renderSkillInboxStopLine([LOADED_FACT], rows, {
        workspaceId: WS,
        projectId: PROJECT,
        clusters: [cluster({ id: "c_a", observationCount: 20, sessionCount: 9 }), clusters[1]!]
      });
      expect(outrankedByEvidence).toContain("unloaded-skill");
    });

    it("ranks a row with no joinable cluster as zero-evidence", () => {
      const [line] = renderSkillInboxStopLine(
        [],
        [
          improvementRow({ id: "imp_a", skillName: "no cluster row" }),
          improvementRow({ id: "imp_b", skillName: "joined row", clusterId: "c_b" })
        ],
        { workspaceId: WS, projectId: PROJECT, clusters: [cluster({ id: "c_b", observationCount: 3, sessionCount: 2 })] }
      );
      expect(line).toContain("joined-row");
    });

    it("is deterministic for two rows that tie on everything", () => {
      const rows = [
        improvementRow({ id: "imp_zz", skillName: "zulu skill" }),
        improvementRow({ id: "imp_aa", skillName: "alpha skill" })
      ];
      const first = renderSkillInboxStopLine([], rows, { workspaceId: WS, projectId: PROJECT });
      const reversed = renderSkillInboxStopLine([], [...rows].reverse(), { workspaceId: WS, projectId: PROJECT });
      expect(first).toEqual(reversed);
      expect(first[0]).toContain("alpha-skill");
    });
  });

  describe("scope and status isolation", () => {
    it.each([
      { name: "in-progress", status: "in-progress" as const },
      { name: "resolved", status: "resolved" as const },
      { name: "dismissed", status: "dismissed" as const }
    ])("ignores a $name row", ({ status }) => {
      expect(
        renderSkillInboxStopLine([], [improvementRow({ id: "imp_1", skillName: "alpha skill", status })], {
          workspaceId: WS,
          projectId: PROJECT
        })
      ).toEqual([]);
    });

    it("never renders a row from another workspace", () => {
      expect(
        renderSkillInboxStopLine(
          [],
          [improvementRow({ id: "imp_1", skillName: "alpha skill", workspaceId: "ws_other" })],
          { workspaceId: WS, projectId: PROJECT }
        )
      ).toEqual([]);
    });

    it("never renders a row from another project", () => {
      expect(
        renderSkillInboxStopLine(
          [],
          [improvementRow({ id: "imp_1", skillName: "alpha skill", projectId: "proj_other" })],
          { workspaceId: WS, projectId: PROJECT }
        )
      ).toEqual([]);
    });

    it("renders a workspace-global row even with no project in scope", () => {
      const lines = renderSkillInboxStopLine(
        [],
        [improvementRow({ id: "imp_1", skillName: "alpha skill", scope: "global" })],
        { workspaceId: WS }
      );
      expect(lines).toHaveLength(1);
      expect(lines[0]).toContain("alpha-skill");
    });

    it("never renders a project row when the Stop has no project scope", () => {
      expect(
        renderSkillInboxStopLine([], [improvementRow({ id: "imp_1", skillName: "alpha skill" })], { workspaceId: WS })
      ).toEqual([]);
    });

    it("fails closed for a project row with no project id", () => {
      const malformed = {
        ...improvementRow({ id: "imp_1", skillName: "alpha skill" }),
        projectId: undefined
      };
      expect(
        renderSkillInboxStopLine([], [malformed], { workspaceId: WS, projectId: PROJECT })
      ).toEqual([]);
    });
  });

  describe("budget", () => {
    it("fits both the char and the byte ceiling beside W2-C's existing lines", () => {
      const facts: SessionSkillCloseoutFact[] = [
        LOADED_FACT,
        { slug: "serai-receipts-versioning", source: "observed", loadedCount: 1, workAfterLoadCount: 0 },
        { slug: "serai-tools-and-policy", source: "declared", loadedCount: 1, workAfterLoadCount: 2, contradicted: "stale" }
      ];
      const closeoutLines = renderSessionSkillCloseoutLines(facts, { transport: "cli" });
      const inboxLines = renderSkillInboxStopLine(facts, [improvementRow({ id: "imp_1", skillName: "serai-skill-forge" })], {
        workspaceId: WS,
        projectId: PROJECT
      });
      expect(inboxLines).toHaveLength(1);
      for (const line of [...closeoutLines, ...inboxLines]) {
        expect(line.length, line).toBeLessThanOrEqual(SKILL_CLOSEOUT_LINE_MAX_CHARS);
        expect(new TextEncoder().encode(line).length, line).toBeLessThanOrEqual(SKILL_CLOSEOUT_LINE_MAX_BYTES);
      }
    });

    it("counts the em dash as three bytes, not one character", () => {
      const [line] = renderSkillInboxStopLine([], [improvementRow({ id: "imp_1", skillName: "serai-skill-forge" })], {
        workspaceId: WS,
        projectId: PROJECT
      });
      expect(line).toContain("—");
      expect(new TextEncoder().encode(line!).length).toBeGreaterThan(line!.length);
    });

    it("renders nothing rather than a truncated, unrunnable command", () => {
      // A pathological name would push the line past the ceiling. Truncating it would print a
      // command that names a slug that does not exist, which is worse than printing nothing.
      const lines = renderSkillInboxStopLine([], [improvementRow({ id: "imp_1", skillName: "x".repeat(400) })], {
        workspaceId: WS,
        projectId: PROJECT
      });
      expect(lines).toEqual([]);
    });
  });

  describe("noise-shaped names (FORGE-NOISE-0925)", () => {
    // The 25 rows the production gardener opened at 2026-09-25T09:01:37Z, verbatim, with each
    // cluster's live observation/session counts. The Stop line rendered the top one as
    // `hub skill save posttooluse-tool-bash --contentFile -` in every session on the machine.
    const LIVE_BATCH: ReadonlyArray<readonly [string, number, number]> = [
      ["posttooluse-tool-bash", 282, 45],
      ["userpromptsubmit-task-task-notification-task-id-bq4x7zk2c-task-id-tool-u", 128, 10],
      ["posttooluse-tool-collaborationsend-message", 111, 3],
      ["userpromptsubmit-task-task-notification-task-id-5e0b3813b5fd4cf65-task-i", 100, 4],
      ["stop", 57, 35],
      ["userpromptsubmit-task-task-notification-task-id-5eb02d17f1815b859-task-i", 52, 6],
      ["posttooluse-tool-collaborationwait-agent", 45, 2],
      ["posttooluse-tool-clocksleep", 39, 3],
      ["precompact", 20, 3],
      ["posttooluse-tool-mcp-serai-hub-find-tools", 11, 4],
      ["stop-session-tools-bash-edit-read", 11, 5],
      ["posttooluse-tool-edit", 10, 9],
      ["posttooluse", 9, 4],
      ["userpromptsubmit-task-round-3-for-review-lane-sample-module-campaign-010", 7, 7],
      ["posttooluse-tool-skill", 5, 5],
      ["userpromptsubmit-task-task-notification-task-id-5eb46cb8bd2e53483-task-i", 5, 2],
      ["stop-session-tools-bash-hub-evaluate-skill-forge-hub-hook-userpromptsubm", 5, 4],
      ["stop-session-tools-bash-read-hub-hook-sessionstart", 5, 3],
      ["userpromptsubmit-task-you-are-a-review-agent-the-full-instructions-follo", 4, 4],
      ["userpromptsubmit-task-continue", 4, 4],
      ["posttooluse-tool-request-user-input-async", 3, 3],
      ["userpromptsubmit-task-task-notification-task-id-b8n3wy5ma-task-id-tool-u", 3, 2],
      ["stop-session-tools-write-edit-hub-hook-posttooluse", 3, 3],
      ["posttooluse-tool-mcp-plugin-mem0-mem0-add-memory", 3, 3],
      ["posttooluse-tool-webfetch", 3, 3]
    ];
    const liveRows = LIVE_BATCH.map(([skillName], index) =>
      improvementRow({ id: `imp_live_${index}`, skillName, clusterId: `c_live_${index}`, updatedAt: "2026-09-25T09:01:37.276Z" })
    );
    const liveClusters = LIVE_BATCH.map(([, observationCount, sessionCount], index) =>
      cluster({ id: `c_live_${index}`, observationCount, sessionCount })
    );

    it("renders nothing for the live 2026-09-25 batch", () => {
      expect(liveRows).toHaveLength(25);
      expect(renderSkillInboxStopLine([LOADED_FACT], liveRows, {
        workspaceId: WS,
        projectId: PROJECT,
        clusters: liveClusters
      })).toEqual([]);
    });

    it.each(LIVE_BATCH.map(([skillName]) => skillName))("never offers `hub skill save %s`", (skillName) => {
      const lines = renderSkillInboxStopLine([], [improvementRow({ id: "imp_1", skillName, clusterId: "c_1" })], {
        workspaceId: WS,
        projectId: PROJECT,
        clusters: [cluster({ id: "c_1", observationCount: 999, sessionCount: 99 })]
      });
      expect(lines).toEqual([]);
    });

    it.each(["serai-release-deploy", "supabase-migration-review"])(
      "still offers the legitimate %s when it has the least evidence, and counts only it",
      (skillName) => {
        const lines = renderSkillInboxStopLine(
          [],
          [...liveRows, improvementRow({ id: "imp_legit", skillName, clusterId: "c_legit" })],
          {
            workspaceId: WS,
            projectId: PROJECT,
            clusters: [...liveClusters, cluster({ id: "c_legit", observationCount: 3, sessionCount: 2 })]
          }
        );
        expect(lines).toEqual([`skills: 1 cluster(s) ready — hub skill save ${skillName} --contentFile -`]);
      }
    );

    it("refuses a noise shape however the stored name is spelled", () => {
      expect(renderSkillInboxStopLine([], [improvementRow({ id: "imp_1", skillName: "PostToolUse · tool Bash" })], {
        workspaceId: WS,
        projectId: PROJECT
      })).toEqual([]);
    });

    // Review F1: the guard is for names the Forge would MINT. A row that targets an existing skill
    // (`skillId`) carries that skill's real name, and a saved skill may legitimately be named after
    // a hook event or carry a long letter/digit token. Its repair and update rows must still render.
    it.each(["precompact-handoff", "secp256k1-signing", "sessionstart-bootstrap"])(
      "still offers a repair row for the existing skill %s, whose real name has a noise shape",
      (skillName) => {
        const lines = renderSkillInboxStopLine([], [improvementRow({ id: "imp_repair", skillName, skillId: "skill_existing" })], {
          workspaceId: WS,
          projectId: PROJECT
        });
        expect(lines).toEqual([`skills: 1 cluster(s) ready — hub skill save ${skillName} --contentFile -`]);
      }
    );

    it("still offers a Forge update proposal that targets an existing skill named precompact-handoff", () => {
      const lines = renderSkillInboxStopLine(
        [],
        [
          ...liveRows,
          improvementRow({ id: "imp_update", skillName: "precompact-handoff", skillId: "skill_existing", clusterId: "c_update" })
        ],
        { workspaceId: WS, projectId: PROJECT, clusters: [...liveClusters, cluster({ id: "c_update", observationCount: 12, sessionCount: 5 })] }
      );
      expect(lines).toEqual(["skills: 1 cluster(s) ready — hub skill save precompact-handoff --contentFile -"]);
    });
  });

  describe("copy bans (W2-C's rules carried forward)", () => {
    it.each(["helped", "[{", "--skillOutcomes", "--workspace", "--project", "--actor", "--session"])(
      "never prints %s",
      (forbidden) => {
        const [line] = renderSkillInboxStopLine(
          [LOADED_FACT],
          [improvementRow({ id: "imp_1", skillName: "serai-skill-forge" })],
          { workspaceId: WS, projectId: PROJECT }
        );
        expect(line).not.toContain(forbidden);
      }
    );
  });
});

describe("skillOutcomesReminderForCloseout (the Stop assembly)", () => {
  const reminderInput = {
    eventName: "Stop",
    loadedSkillNames: ["serai-skill-forge"],
    transport: "cli" as const,
    sessionId: "sess_w3b",
    facts: [LOADED_FACT]
  };

  it("inserts the inbox line before the correction sentence, leaving W2-C's copy byte-identical", () => {
    const closeoutOnly = renderSessionSkillCloseoutLines([LOADED_FACT], { transport: "cli" });
    const reminder = skillOutcomesReminderForCloseout({
      ...reminderInput,
      inboxScope: { workspaceId: WS, projectId: PROJECT },
      skillImprovements: [improvementRow({ id: "imp_1", skillName: "serai-skill-forge" })]
    });
    expect(reminder).toBeDefined();
    expect(reminder!.lines).toHaveLength(closeoutOnly.length + 1);
    // W2-C's fact lines, unchanged and in order…
    expect(reminder!.lines!.slice(0, closeoutOnly.length - 1)).toEqual(closeoutOnly.slice(0, -1));
    // …then the inbox line…
    expect(reminder!.lines!.at(-2)).toContain("cluster(s) ready");
    // …and the correction sentence is STILL last. It is the one verb the agent owns, and
    // `host-integration.test.ts` pins it as the final line; an inbox row must not demote it.
    expect(reminder!.lines!.at(-1)).toBe(closeoutOnly.at(-1));
    expect(reminder!.lines!.at(-1)).toBe(SKILL_CLOSEOUT_CORRECTION_LINE);
    expect(reminder!.howTo).toBe(reminder!.lines!.join("\n"));
  });

  it("keeps the correction sentence last for the MCP transport too", () => {
    const reminder = skillOutcomesReminderForCloseout({
      ...reminderInput,
      transport: "mcp",
      inboxScope: { workspaceId: WS, projectId: PROJECT },
      skillImprovements: [improvementRow({ id: "imp_1", skillName: "serai-skill-forge" })]
    });
    expect(reminder!.lines!.at(-1)).toBe(SKILL_CLOSEOUT_CORRECTION_LINE_MCP);
    expect(reminder!.lines!.at(-2)).toContain("cluster(s) ready");
  });

  it("renders only W2-C's lines when no inbox scope is supplied", () => {
    const reminder = skillOutcomesReminderForCloseout(reminderInput);
    expect(reminder!.lines).toEqual(renderSessionSkillCloseoutLines([LOADED_FACT], { transport: "cli" }));
  });

  it("renders only W2-C's lines when the inbox holds nothing in scope", () => {
    const reminder = skillOutcomesReminderForCloseout({
      ...reminderInput,
      inboxScope: { workspaceId: WS, projectId: PROJECT },
      skillImprovements: [improvementRow({ id: "imp_1", skillName: "alpha skill", projectId: "proj_other" })]
    });
    expect(reminder!.lines).toEqual(renderSessionSkillCloseoutLines([LOADED_FACT], { transport: "cli" }));
  });

  it("keeps the MCP transport's correction sentence and still appends the inbox line", () => {
    const reminder = skillOutcomesReminderForCloseout({
      ...reminderInput,
      transport: "mcp",
      inboxScope: { workspaceId: WS, projectId: PROJECT },
      skillImprovements: [improvementRow({ id: "imp_1", skillName: "serai-skill-forge" })]
    });
    expect(reminder!.lines!.join("\n")).toContain("hub_hook_event");
    expect(reminder!.lines!.at(-2)).toContain("hub skill save serai-skill-forge --contentFile -");
  });

  it("renders the inbox independently when no skill was loaded", () => {
    const reminder = skillOutcomesReminderForCloseout({
      eventName: "Stop",
      loadedSkillNames: [],
      transport: "cli",
      inboxScope: { workspaceId: WS, projectId: PROJECT },
      skillImprovements: [improvementRow({ id: "imp_1", skillName: "serai-skill-forge" })]
    });
    expect(reminder).toMatchObject({ loadedSkills: [] });
    expect(reminder!.lines).toEqual([
      "skills: 1 cluster(s) ready — hub skill save serai-skill-forge --contentFile -"
    ]);
  });
});

describe("the Stop line writes nothing", () => {
  function counts(dataset: HubDataset): Record<string, number> {
    return {
      skillImprovements: (dataset.skillImprovements ?? []).length,
      skillForgeClusters: (dataset.skillForgeClusters ?? []).length,
      skillForgeObservations: (dataset.skillForgeObservations ?? []).length,
      skillOutcomeEvents: (dataset.skillOutcomeEvents ?? []).length,
      skillAttributionEvents: (dataset.skillAttributionEvents ?? []).length,
      skillUsage: (dataset.skillUsage ?? []).length,
      receipts: (dataset.receipts ?? []).length,
      hookEvents: (dataset.hookEvents ?? []).length
    };
  }

  it("leaves every attribution, outcome, and observation count unchanged", () => {
    const dataset = createDemoDataset();
    dataset.skillImprovements = [
      improvementRow({ id: "imp_1", skillName: "serai-skill-forge", clusterId: "c_a" }),
      improvementRow({ id: "imp_2", skillName: "alpha skill", clusterId: "c_b" })
    ];
    dataset.skillForgeClusters = [
      cluster({ id: "c_a", observationCount: 9, sessionCount: 4 }),
      cluster({ id: "c_b", observationCount: 3, sessionCount: 2 })
    ];
    const store = new InMemoryHubStore(dataset);
    const before = counts(store.snapshot());

    const lines = renderSkillInboxStopLine([LOADED_FACT], store.snapshot().skillImprovements ?? [], {
      workspaceId: WS,
      projectId: PROJECT,
      clusters: store.snapshot().skillForgeClusters ?? []
    });
    expect(lines).toHaveLength(1);
    expect(lines[0]).toContain("serai-skill-forge");

    expect(counts(store.snapshot())).toEqual(before);
  });

  it("does not mutate the rows or clusters it was handed", () => {
    const rows = [improvementRow({ id: "imp_1", skillName: "serai-skill-forge", clusterId: "c_a" })];
    const clusters = [cluster({ id: "c_a", observationCount: 9, sessionCount: 4 })];
    const rowsBefore = JSON.stringify(rows);
    const clustersBefore = JSON.stringify(clusters);
    renderSkillInboxStopLine([LOADED_FACT], rows, { workspaceId: WS, projectId: PROJECT, clusters });
    expect(JSON.stringify(rows)).toBe(rowsBefore);
    expect(JSON.stringify(clusters)).toBe(clustersBefore);
  });
});
