import { createElement, type ReactNode } from "react";
import { describe, expect, it, vi } from "vitest";
import type { SetupStepKey } from "@serai/core";
import { CommandCenterPageClient } from "../app/app/command-center/page-client";
import { navAreas } from "../lib/nav";
import type {
  WorkspaceSetupProgressDashboard,
  WorkspaceSetupStepView
} from "../lib/dao/workspace-setup-progress";
import { createTestQueryClient, renderWithHubProviders, seedDashboard } from "./helpers/render-with-hub-providers";

vi.mock("next/link", () => ({
  default: ({ href, children, ...rest }: { href: string; children?: ReactNode }) =>
    createElement("a", { href, ...(rest as Record<string, unknown>) }, children)
}));

const commandCenterArea = navAreas.find((area) => area.id === "command-center");
if (!commandCenterArea) throw new Error("command-center nav area missing");

const claimedAgent = {
  enrollmentId: "enr_1",
  agentId: "agent_1",
  status: "claimed",
  tokenPreview: "sat_...abcd",
  claimedAt: "2026-06-01T00:00:00Z",
  lastUsedAt: null,
  agent: { displayName: "Codex", surface: "codex" }
};

const STEP_KEYS: SetupStepKey[] = [
  "create_project",
  "connect_agent",
  "claim_seat",
  "install_tool",
  "first_invoke",
  "first_approval",
  "view_receipt"
];

function buildSteps(statuses: Partial<Record<SetupStepKey, WorkspaceSetupStepView["status"]>> = {}): WorkspaceSetupStepView[] {
  return STEP_KEYS.map((stepKey, index) => ({
    stepKey,
    position: index + 1,
    required: index < 4,
    status: statuses[stepKey] ?? "pending",
    provenance: "pending"
  }));
}

function setupDashboard(overrides: Partial<WorkspaceSetupProgressDashboard> = {}): WorkspaceSetupProgressDashboard {
  const steps = overrides.steps ?? buildSteps();
  const requiredSteps = steps.filter((step) => step.required);
  const remainingRequired = requiredSteps.filter((step) => step.status !== "complete").map((step) => step.stepKey);
  return {
    source: "supabase",
    actorId: "agent_codex",
    workspaceId: "ws-test",
    projectId: "proj-test",
    steps,
    requiredTotal: requiredSteps.length,
    requiredComplete: requiredSteps.length - remainingRequired.length,
    completedCount: steps.filter((step) => step.status === "complete").length,
    remainingRequired,
    activationComplete: remainingRequired.length === 0,
    plannedSurfaces: ["cursor", "chatgpt-desktop", "claude-desktop", "openclaw"],
    signals: { projects: 1, agents: 0, installs: 0, decidedApprovals: 0 },
    ...overrides
  };
}

function renderCommandCenter(input: { agents: unknown; setup: WorkspaceSetupProgressDashboard }): string {
  const client = createTestQueryClient();
  seedDashboard(client, "command-center", { agents: input.agents, setup: input.setup });
  seedDashboard(client, "health", {
    source: "demo",
    computedAt: "2026-07-02T12:00:00.000Z",
    scope: { workspaceId: "ws-test", projectId: "proj-test" },
    missingSignals: [{ axis: "retrieval", signal: "retrieval_receipts", reason: "no retrieval receipts in scope" }],
    axes: {
      retrieval: {
        score: null,
        status: "insufficient-data",
        strongestEvidence: "no retrieval receipts",
        evidence: {},
        missingSignals: [{ axis: "retrieval", signal: "retrieval_receipts", reason: "no retrieval receipts in scope" }]
      },
      skills: { score: 0.75, status: "scored", strongestEvidence: "4 outcomes", evidence: {}, missingSignals: [] },
      governance: { score: 0.9, status: "scored", strongestEvidence: "0/4 failed", evidence: {}, missingSignals: [] },
      reliability: { score: 0.5, status: "scored", strongestEvidence: "1/2 terminal runs failed/blocked", evidence: {}, missingSignals: [] }
    }
  });
  return renderWithHubProviders(createElement(CommandCenterPageClient), { client });
}

describe("command-center first-run gate (E3 wizard routing)", () => {
  it("routes into the setup wizard while activation is incomplete on a live workspace", () => {
    const html = renderCommandCenter({
      agents: { source: "supabase", workspaceId: "ws-test", agents: [] },
      setup: setupDashboard() // all pending → activation incomplete
    });

    expect(html).toContain("Finish setting up your workspace");
    expect(html).toContain("Install a safe starter tool");
    expect(html).toContain("Completes automatically when workspace evidence is available.");
    expect(html).not.toContain("Mark done");
    // Planned (not-yet-installable) surfaces render as non-actionable copy (E3.A6).
    expect(html).toContain("cursor");
    expect(html).not.toContain(commandCenterArea.tagline);
  });

  it("steps aside for the area grid once every required step is complete (E3.A5)", () => {
    const html = renderCommandCenter({
      agents: { source: "supabase", workspaceId: "ws-test", agents: [claimedAgent] },
      setup: setupDashboard({
        steps: buildSteps({
          create_project: "complete",
          connect_agent: "complete",
          claim_seat: "complete",
          install_tool: "complete"
        })
      })
    });

    expect(html).toContain(commandCenterArea.label);
    expect(html).toContain(commandCenterArea.tagline);
    expect(html).toContain("Hub health");
    expect(html).toContain("insufficient-data");
    expect(html).toContain("retrieval_receipts");
    expect(html).not.toContain("Finish setting up your workspace");
  });

  it("links the decision receipt on the view_receipt step when one was surfaced (E3.A4)", () => {
    // A decided approval upstream marks first_approval complete and threads its decision receiptId
    // onto view_receipt; the wizard renders that as the single resulting receipt, deep-linked.
    const steps = buildSteps({ first_approval: "complete" });
    const viewReceipt = steps.find((step) => step.stepKey === "view_receipt")!;
    viewReceipt.receiptId = "receipt_decision_xyz";

    const html = renderCommandCenter({
      agents: { source: "supabase", workspaceId: "ws-test", agents: [claimedAgent] },
      setup: setupDashboard({ steps }) // required steps still pending → wizard stays mounted
    });

    expect(html).toContain("Finish setting up your workspace");
    expect(html).toContain("Resulting receipt:");
    expect(html).toContain("receipt_decision_xyz");
    expect(html).toContain("Confirm receipt reviewed");
    expect(html).not.toContain("Mark done");
  });

  it("bypasses the wizard in demo mode even when steps are incomplete", () => {
    const html = renderCommandCenter({
      agents: { source: "demo", workspaceId: "ws_demo", agents: [] },
      setup: setupDashboard({ source: "demo", activationComplete: false })
    });

    expect(html).toContain(commandCenterArea.tagline);
    expect(html).not.toContain("Finish setting up your workspace");
  });

  it("falls back to the connect-first-agent panel when the setup read degrades but agents are zero", () => {
    // Setup read unavailable (demo source bypasses the wizard); the prior first-run gate still
    // guides a zero-agent live workspace to connect.
    const html = renderCommandCenter({
      agents: { source: "supabase", workspaceId: "ws-test", agents: [] },
      setup: setupDashboard({ source: "demo" })
    });

    expect(html).toContain("receipt ledger");
    expect(html).not.toContain("Finish setting up your workspace");
  });
});
