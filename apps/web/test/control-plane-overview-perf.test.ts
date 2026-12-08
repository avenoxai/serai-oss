import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";

const source = readFileSync(
  fileURLToPath(new URL("../lib/dao/control-plane-overview.ts", import.meta.url)),
  "utf8"
);
const reads = readFileSync(fileURLToPath(new URL("../lib/dao/control-plane-overview-reads.ts", import.meta.url)), "utf8");

function block(start: string, end: string, text = source): string {
  const startIndex = text.indexOf(start);
  const endIndex = text.indexOf(end, startIndex + start.length);
  expect(startIndex).toBeGreaterThanOrEqual(0);
  expect(endIndex).toBeGreaterThan(startIndex);
  return text.slice(startIndex, endIndex);
}

describe("control-plane overview query fan-out", () => {
  it("folds exact totals into the limited agent and receipt row queries", () => {
    const agentSessions = block("async function fetchAgentSessions", "async function fetchContextBundleTiles");
    const receipts = block("async function fetchReceipts", "export function fetchQueuePanels", reads);

    expect(agentSessions).toContain('{ count: "exact" }');
    expect(agentSessions).not.toContain("agent session count");
    expect(receipts).toContain('{ count: "exact" }');
    expect(receipts).not.toContain("receipt ledger count");
  });

  it("collapses context bundle tiles to one exact summary RPC", () => {
    const contextTiles = block("async function fetchContextBundleTiles", "async function fetchSkillForge");

    expect(contextTiles).toContain('rpc("context_bundle_tile_summary"');
    expect(contextTiles).not.toContain(".from(");
    expect(contextTiles).toContain("p_project_id: projectId ?? null");
  });

  it("collapses integration router rows and exact tool counts to one grouped RPC", () => {
    const integrationRouter = block("async function fetchIntegrationRouter", "export async function getControlPlaneOverview");

    expect(integrationRouter).toContain('rpc("integration_router_summary"');
    expect(integrationRouter).toContain("p_limit: 6");
    expect(integrationRouter).not.toContain('from("integration_connections")');
    expect(integrationRouter).not.toContain('from("tool_catalog_entries")');
    expect(integrationRouter).not.toContain("map(async (row)");
  });

  it("starts the actor index beside the panel loaders", () => {
    const overview = block("export async function getControlPlaneOverview", "export async function getContextDashboard");

    expect(overview).toContain("const actorIndex = buildActorIndex(db.client, scope.workspaceId);");
    expect(overview).toContain("fetchQueuePanels(db.client, scope.workspaceId, scope.projectId, actorIndex)");
    const queues = block("export function fetchQueuePanels", "export async function buildActorIndex", reads);
    expect(queues).toContain("return Promise.all([");
    expect(queues).toContain("fetchApprovalQueue(client, workspaceId, projectId, actorsById)");
    expect(queues).toContain("fetchReceipts(client, workspaceId, projectId, actorsById)");
    expect(overview).not.toContain("const actorsById = await buildActorIndex");
  });
});
