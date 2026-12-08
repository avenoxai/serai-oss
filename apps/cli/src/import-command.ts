import type { FlowlyPathOptions } from "./skill-roots.js";
import { planMcpImport, planSkillImport, type ImportedMcpServer, type ImportedSkillCandidate, type ImportSurface } from "@serai/core";
import { scanImportableMcpServers, scanImportableSkills } from "./import-scan.js";
import { runtimeStore } from "./runtime-store.js";

/**
 * `hub import` — onboard a user's EXISTING on-disk Claude Code / Codex skills and
 * MCP servers into the hub. Dry-run by default (--apply commits). Reuses the
 * governed self-service sinks so every applied mutation emits the hash-chained
 * receipt envelope automatically.
 *
 * Imported skills use the same activation policy as live agent-authored skills:
 * staged by default, bounded-auto only when the owner enables private-lane evidence gates. MCP
 * secrets never enter the hub — only keys + pending vault refs surface in the
 * `toVault` TODO; same-slug/different-body conflicts are reported, never
 * overwritten; re-runs are idempotent.
 */

export interface RunImportInput extends FlowlyPathOptions {
  workspaceId: string;
  projectId?: string;
  actorId: string;
  homeDir: string;
  surface?: ImportSurface;
  skills: boolean;
  mcp: boolean;
  apply: boolean;
}

function summarizeSkill(candidate: ImportedSkillCandidate) {
  return { surface: candidate.surface, name: candidate.name, slug: candidate.slug, description: candidate.description };
}

function summarizeMcp(server: ImportedMcpServer) {
  return {
    surface: server.surface,
    name: server.name,
    slug: server.slug,
    transport: server.transport,
    envKeys: server.envKeys,
    headerKeys: server.headerKeys
  };
}

export function runImportCommand(input: RunImportInput) {
  const dataset = runtimeStore.snapshot();
  const skillScan = input.skills ? scanImportableSkills(input.homeDir, input.surface, input) : [];
  const mcpScan = input.mcp ? scanImportableMcpServers(input.homeDir, input.surface) : [];
  const skillPlan = planSkillImport({ dataset, workspaceId: input.workspaceId, scanned: skillScan });
  const mcpPlan = planMcpImport({ dataset, workspaceId: input.workspaceId, scanned: mcpScan });
  const surface = input.surface ?? "all";

  if (!input.apply) {
    return {
      mode: "plan" as const,
      surface,
      skills: input.skills
        ? {
            toImport: skillPlan.toImport.map(summarizeSkill),
            alreadyImported: skillPlan.alreadyImported,
            conflicts: skillPlan.conflicts,
            blocked: skillPlan.blocked.map((entry) => ({
              slug: entry.slug,
              name: entry.name,
              reason: entry.reason,
              scanVerdict: entry.trustDecision.scanVerdict,
              catalogVersion: entry.trustDecision.catalogVersion,
              findings: entry.trustDecision.findings
            })),
            skipped: skillPlan.skipped
          }
        : undefined,
      mcpServers: input.mcp
        ? {
            toImport: mcpPlan.toImport.map(summarizeMcp),
            alreadyImported: mcpPlan.alreadyImported,
            warnings: mcpPlan.warnings
          }
        : undefined,
      toVault: input.mcp ? mcpPlan.todos : [],
      note:
        "Dry run — nothing was written. Re-run with --apply to import. Imported skills stay staged unless bounded private-lane promotion evidence passes or an owner approves them. MCP secrets are never stored; vault the listed pending refs to make a connection executable."
    };
  }

  const appliedSkills = input.skills
    ? skillPlan.toImport.map((candidate) => {
        const result = runtimeStore.addAgentSkill({
          dataset: runtimeStore.snapshot(),
          workspaceId: input.workspaceId,
          projectId: input.projectId,
          actorId: input.actorId,
          surface: candidate.surface,
          name: candidate.name,
          description: candidate.description,
          triggerReason: candidate.triggerReason,
          draftContent: candidate.rawBody,
          origin: "imported",
          evidence: {
            ...candidate.metadata,
            importedBy: "hub import",
            surface: candidate.surface,
            sourcePath: candidate.realpath,
            bodySha: candidate.bodySha,
            trust: {
              catalogVersion: candidate.trustDecision.catalogVersion,
              sourceTier: candidate.trustDecision.sourceTier,
              mutationSite: candidate.trustDecision.mutationSite,
              scanVerdict: candidate.trustDecision.scanVerdict,
              action: candidate.trustDecision.action,
              findings: candidate.trustDecision.findings
            }
          }
        });
        return {
          decision: result.decision,
          reason: result.reason,
          candidate: result.resource
            ? { id: result.resource.id, name: result.resource.name, slug: candidate.slug, origin: result.resource.origin, status: result.resource.status }
            : undefined,
          receipt: result.receipt
        };
      })
    : [];

  const appliedMcp = input.mcp
    ? mcpPlan.toImport.map((server) => {
        const result = runtimeStore.registerMcpConnection({
          dataset: runtimeStore.snapshot(),
          workspaceId: input.workspaceId,
          projectId: input.projectId,
          actorId: input.actorId,
          name: server.name,
          transport: server.transport,
          endpoint: server.endpoint
          // credentialRef omitted -> registerMcpConnection auto-mints vault://pending/mcp/<slug>
        });
        return {
          decision: result.decision,
          reason: result.reason,
          connection: result.resource
            ? { id: result.resource.id, name: result.resource.name, transport: result.resource.transport, credentialRef: result.resource.credentialRef }
            : undefined,
          receipt: result.receipt
        };
      })
    : [];

  return {
    mode: "apply" as const,
    surface,
    applied: { skills: appliedSkills, mcpServers: appliedMcp },
    skills: input.skills
      ? {
          conflicts: skillPlan.conflicts,
          alreadyImported: skillPlan.alreadyImported,
          blocked: skillPlan.blocked.map((entry) => ({
            slug: entry.slug,
            name: entry.name,
            reason: entry.reason,
            scanVerdict: entry.trustDecision.scanVerdict,
            catalogVersion: entry.trustDecision.catalogVersion,
            findings: entry.trustDecision.findings
          })),
          skipped: skillPlan.skipped
        }
      : undefined,
    mcpServers: input.mcp ? { alreadyImported: mcpPlan.alreadyImported, warnings: mcpPlan.warnings } : undefined,
    toVault: input.mcp ? mcpPlan.todos : [],
    note:
      "Imported skills stay staged unless bounded private-lane promotion evidence passes or an owner approves them (origin: imported). MCP servers registered with pending vault refs; vault the listed refs to make them executable. Blocked entries (e.g. MCP requires an admin actor) are reported with their reason."
  };
}
