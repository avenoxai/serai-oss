import { createElement, type ReactNode } from "react";
import { beforeEach, describe, expect, it, vi } from "vitest";
import { AutomationsPageClient } from "../app/app/automations/page-client";
import { renderWithHubProviders, seedDashboard, createTestQueryClient } from "./helpers/render-with-hub-providers";

const navigation = vi.hoisted(() => ({
  search: ""
}));

vi.mock("next/navigation", () => ({
  useSearchParams: () => new URLSearchParams(navigation.search)
}));

vi.mock("next/link", () => ({
  default: ({ href, children, ...rest }: { href: string; children?: ReactNode }) =>
    createElement("a", { href, ...(rest as Record<string, unknown>) }, children)
}));

function trigger(kind: string, displayName: string) {
  return {
    id: `trg-${displayName}`,
    displayName,
    sourceProvider: "github",
    sourceEvent: "push",
    status: "active",
    kind,
    managedBy: "hub",
    surface: "codex",
    updatedAt: "2026-06-01T10:00:00.000Z"
  };
}

const triggers = {
  triggers: [
    trigger("webhook", "Webhook Initiator Alpha"),
    trigger("manual", "Manual Initiator Beta"),
    trigger("schedule", "Cron Trigger Gamma")
  ],
  inboundEvents: [
    {
      id: "evt-1",
      sourceProvider: "github",
      sourceEvent: "push",
      externalEventId: "ext-123",
      idempotencyKey: "idem-1",
      status: "received",
      orphaned: false,
      surface: "codex",
      receivedAt: "2026-06-01T10:05:00.000Z",
      payloadHash: "abcdef0123456789abcdef"
    }
  ],
  source: "supabase"
};

const workflows = {
  source: "supabase",
  stats: { schedules: 1, activeSchedules: 1, openTasks: 1, waitingApproval: 0, compactionArtifacts: 0 },
  schedules: [
    {
      id: "sch-1",
      name: "Nightly Digest Schedule",
      status: "active",
      targetKind: "recipe",
      targetRecipeSlug: "nightly-digest",
      nextRunAt: "2026-06-11T01:00:00.000Z",
      intervalMinutes: 1440
    }
  ],
  tasks: [
    {
      id: "task-1",
      title: "Queued Task Delta",
      kind: "scheduled-run",
      status: "waiting_agent",
      sourceReceiptIds: []
    }
  ],
  artifacts: []
};

function renderAutomations(params = "") {
  navigation.search = params;
  const client = createTestQueryClient();
  seedDashboard(client, "automations", { triggers, workflows });
  return renderWithHubProviders(createElement(AutomationsPageClient), { client });
}

describe("AutomationsPage initiator filter", () => {
  beforeEach(() => {
    navigation.search = "";
  });

  it("shows trigger registrations AND workflow schedules together by default", () => {
    const html = renderAutomations();

    for (const name of ["Webhook Initiator Alpha", "Manual Initiator Beta", "Cron Trigger Gamma", "Nightly Digest Schedule"]) {
      expect(html, `missing initiator ${name}`).toContain(name);
    }
    expect(html).toContain("ext-123");
    expect(html).toContain("bounded to 24 workflow schedules, 24 latest tasks, and 12 latest compaction artifacts");
    expect(html).toContain("shown · cap 24");
    expect(/<a[^>]*href="\/automations"[^>]*aria-current="page"/.test(html)).toBe(true);
  });

  it("?kind=webhook filters to webhook registrations only", () => {
    const html = renderAutomations("kind=webhook");

    expect(html).toContain("Webhook Initiator Alpha");
    expect(html).not.toContain("Manual Initiator Beta");
    expect(html).not.toContain("Nightly Digest Schedule");
    expect(/<a[^>]*href="\/automations\?kind=webhook"[^>]*aria-current="page"/.test(html)).toBe(true);
  });

  it("?kind=schedule shows workflow schedules AND schedule-kind triggers", () => {
    const html = renderAutomations("kind=schedule");

    expect(html).toContain("Nightly Digest Schedule");
    expect(html).toContain("Cron Trigger Gamma");
    expect(html).not.toContain("Webhook Initiator Alpha");
    expect(html).not.toContain("Manual Initiator Beta");
  });

  it("keeps the queue and artifacts visible regardless of the initiator filter", () => {
    const html = renderAutomations("kind=webhook");

    expect(html).toContain("Queue");
    expect(html).toContain("Queued Task Delta");
    expect(html).toContain("Compaction Artifacts");
  });

  it("shows an unresolved outcome when a stored dispatched row lacks materialization evidence", () => {
    const client = createTestQueryClient();
    seedDashboard(client, "automations", {
      triggers: { ...triggers, inboundEvents: [{ ...triggers.inboundEvents[0], status: "dispatched" }],
        outcomeTrail: { outcomes: [{ eventId: "evt-1", state: "unresolved", reason: "dispatch-evidence-unavailable" }] } },
      workflows
    });
    const html = renderWithHubProviders(createElement(AutomationsPageClient), { client });
    expect(html).toContain("unresolved");
    expect(html).toContain("dispatch evidence unavailable");
    expect(html).toContain("recorded state:");
    expect(html).toContain("Outcomes cover the loaded events. Missing evidence stays unresolved.");
  });

  it("treats an unknown kind as the unfiltered view", () => {
    const html = renderAutomations("kind=nonsense");

    expect(html).toContain("Webhook Initiator Alpha");
    expect(html).toContain("Nightly Digest Schedule");
  });

  it("gives an empty automation surface honest CLI creation paths", () => {
    const client = createTestQueryClient();
    seedDashboard(client, "automations", {
      triggers: { source: "supabase", triggers: [], inboundEvents: [] },
      workflows: {
        source: "supabase",
        stats: { schedules: 0, activeSchedules: 0, openTasks: 0, waitingApproval: 0, compactionArtifacts: 0 },
        schedules: [],
        tasks: [],
        artifacts: []
      }
    });

    const html = renderWithHubProviders(createElement(AutomationsPageClient), { client });

    expect(html).toContain("Creation is currently CLI-only");
    expect(html).toContain("hub trigger-register --help");
    expect(html).toContain("hub schedules create --help");
  });
});
