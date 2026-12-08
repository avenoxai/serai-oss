import { readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";
import {
  FULL_HYDRATION_CLI_COMMANDS,
  hydrationPlanForCliCommand,
  hydrationSectionsForCliCommand,
  hydrationSectionsForHookEvent,
  type HubStoreHydrationFacetName
} from "../src/store.js";

/**
 * W-36-14 — the discriminated hydration plan.
 *
 * Before this the resolver returned `HubStoreHydrationSections`, where `undefined` meant BOTH
 * "no diet declared" and "hydrate every facet". A verb absent from the 344-entry diet map
 * was ambiguous to core callers; the CLI already had a bounded fallback diet. The plan
 * separates the three intents; these cases pin each one, and the snapshot below pins every
 * mapped verb's facet list so the refactor cannot silently re-diet a single command.
 */

const hydrationSource = readFileSync(new URL("../src/store/hydration.ts", import.meta.url), "utf8");

/** Every key of `CLI_COMMAND_SECTIONS`, read from the source (the map itself is module-private). */
function cliCommandSectionKeys(): string[] {
  const start = hydrationSource.indexOf("const CLI_COMMAND_SECTIONS");
  const end = hydrationSource.indexOf("\nexport function hydrationSectionsForHookEvent");
  if (start < 0 || end < 0 || end <= start) {
    throw new Error("could not locate CLI_COMMAND_SECTIONS bounds in src/store/hydration.ts");
  }
  const body = hydrationSource.slice(start, end);
  return [...body.matchAll(/^\s{2}(?:"([^"]+)"|([A-Za-z_][\w]*)):/gm)]
    .map((match) => match[1] ?? match[2])
    .filter((key): key is string => Boolean(key));
}

/**
 * The complete 344-verb diet, pinned literally.
 *
 * This is a CONTRACT, not a convenience fixture: a refactor of the resolver must reproduce every
 * verb's facet list exactly, and adding/removing/re-dieting a verb must be a visible edit here.
 * To update after a deliberate diet change, edit the affected rows — never regenerate the whole
 * table to make a red go away, because that is precisely the silent drift this table exists to
 * catch.
 */
// Context reads include current tuning, custom seat and mode authority. Artifact discovery
// includes its execution-control state; every other command keeps its pinned diet.
const CLI_COMMAND_DIET_SNAPSHOT: Readonly<Record<string, readonly HubStoreHydrationFacetName[]>> = {
  "hub-token": ["kernel"],
  "status": ["kernel", "approvals", "capabilities", "documents", "workspace", "encryption", "host", "receipts", "memory"],
  "whoami": ["kernel"],
  "agent-first": ["kernel", "host"],
  "agents": ["kernel"],
  "identify-agent": ["kernel"],
  "agent-heartbeat": ["kernel", "execution", "handoffs"],
  "versions": ["kernel", "versionLedger", "receipts", "capabilities", "approvals", "skills", "resourceAudience"],
  "version": ["kernel", "versionLedger", "receipts", "capabilities", "approvals"],
  "checkpoint": ["kernel", "versionLedger", "receipts", "capabilities", "approvals"],
  "rollback-plan": ["kernel", "versionLedger", "receipts", "capabilities", "approvals"],
  "context": ["kernel", "documents", "retrieval", "memory", "skills", "goals", "resourceAudience", "tuning", "workspace", "host", "capabilities"],
  "context-stats": ["kernel", "documents", "retrieval", "receipts", "host", "skillUsage"],
  "context-frame": ["kernel", "documents", "retrieval", "memory", "skills", "skillUsage", "worklog", "goals", "handoffs", "approvals", "receipts", "policy", "resourceAudience", "capabilities", "workspace", "execution", "host", "tuning"],
  "start": ["kernel", "documents", "memory", "skills", "skillUsage", "worklog", "goals", "handoffs", "approvals", "receipts", "resourceAudience", "capabilities", "workspace", "execution", "host", "tuning"],
  "session-start": ["kernel", "documents", "memory", "skills", "skillUsage", "worklog", "goals", "handoffs", "approvals", "receipts", "resourceAudience", "capabilities", "workspace", "execution", "host", "tuning"],
  "import": ["kernel", "documents", "retrieval", "memory", "skills", "skillUsage", "worklog", "goals", "handoffs", "approvals", "receipts", "policy", "resourceAudience", "capabilities", "workspace", "execution", "host", "encryption", "versionLedger"],
  "runs": ["kernel", "execution"],
  "run-start": ["kernel", "execution", "receipts"],
  "run-event": ["kernel", "execution", "receipts"],
  "run-timeline": ["kernel", "execution"],
  "health": ["kernel", "retrieval", "skills", "skillUsage", "receipts", "executionControl", "executionEvents"],
  "hub-health": ["kernel", "retrieval", "skills", "skillUsage", "receipts", "executionControl", "executionEvents"],
  "policy-timeline": ["kernel", "executionEvents", "approvals", "receipts", "policy", "host"],
  "diagnostics": ["kernel", "governance", "execution", "versionLedger", "approvals", "receipts", "policy", "host", "capabilities"],
  "run-finish": ["kernel", "execution", "receipts"],
  "run-fail": ["kernel", "execution", "receipts"],
  "run-cancel": ["kernel", "execution", "receipts"],
  "runs:reap": ["kernel", "execution", "receipts"],
  "load": ["kernel", "documents", "handoffs", "receipts", "resourceAudience", "executionControl"],
  "delegate": ["kernel", "executionControl", "approvals", "capabilities", "tuning"],
  "delegate-batch": ["kernel", "executionControl", "approvals", "capabilities", "tuning"],
  "fleet:plan": ["kernel"],
  "fleet:run": ["kernel"],
  "fleet:attend": ["kernel"],
  "fleet:resume": ["kernel"],
  "fleet:halt": ["kernel"],
  "fleet:launch": ["kernel", "executionControl", "approvals", "capabilities", "tuning"],
  "fleet:conductor-daemon": ["kernel", "execution", "receipts", "executionControl", "approvals", "capabilities", "tuning"],
  "fleet:status": ["kernel", "execution"],
  "fleet:doctor": ["kernel", "execution"],
  "fleet:hosts": ["kernel"],
  "fleet:sync": ["kernel"],
  "fleet:onboard": ["kernel"],
  "fleet:remote": ["kernel"],
  "fleet:collect": ["kernel"],
  "lane:diagnostics": ["kernel"],
  "lane:env": ["kernel", "execution"],
  "lane:status": ["kernel", "execution"],
  "lane:note": ["kernel", "execution", "receipts"],
  "lane:artifact": ["kernel", "execution", "receipts"],
  "lane:done": ["kernel", "execution", "receipts"],
  "task-status": ["kernel"],
  "task-claim": ["kernel"],
  "task-complete": ["kernel"],
  "task-cancel": ["kernel", "execution", "receipts"],
  "task:ask": ["kernel"],
  "task:answer": ["kernel"],
  "task:advise": ["kernel"],
  "task:ack": ["kernel"],
  "task:note": ["kernel"],
  "task:messages": ["kernel", "executionControl"],
  "task:brief": ["kernel", "executionControl", "skills"],
  "task:claims-widen": ["kernel", "executionControl", "receipts"],
  "task:watch": ["kernel", "execution"],
  "tasks-list": ["kernel", "execution"],
  "tasks:list": ["kernel", "execution"],
  "schedules": ["kernel", "execution"],
  "schedules-list": ["kernel", "execution"],
  "schedules:list": ["kernel", "execution"],
  "schedules-create": ["kernel", "executionControl", "approvals", "capabilities", "tuning"],
  "schedules:create": ["kernel", "executionControl", "approvals", "capabilities", "tuning"],
  "schedules-pause": ["kernel", "execution", "receipts"],
  "schedules:pause": ["kernel", "execution", "receipts"],
  "schedules-run-now": ["kernel", "executionControl", "approvals", "capabilities", "tuning", "metrics", "host", "skills", "skillUsage", "retrieval", "scratchpad"],
  "schedules:run-now": ["kernel", "executionControl", "approvals", "capabilities", "tuning", "metrics", "host", "skills", "skillUsage", "retrieval", "scratchpad"],
  "schedules-due": ["kernel", "executionControl", "approvals", "capabilities", "tuning", "metrics", "host", "skills", "skillUsage", "retrieval", "scratchpad"],
  "schedules:due": ["kernel", "executionControl", "approvals", "capabilities", "tuning", "metrics", "host", "skills", "skillUsage", "retrieval", "scratchpad"],
  "compaction-artifact": ["kernel", "execution", "receipts"],
  "acp": ["kernel", "capabilities"],
  "acp-descriptor": ["kernel", "capabilities", "receipts", "approvals", "policy", "tuning"],
  "acp-session": ["kernel", "capabilities", "receipts", "approvals", "policy", "tuning"],
  "acp-invoke": ["kernel", "capabilities", "receipts", "approvals", "policy", "tuning"],
  "documents": ["kernel", "documents", "retrieval", "resourceAudience"],
  "document-create": ["kernel", "documents", "receipts", "versionLedger", "resourceAudience", "workspace"],
  "document-update": ["kernel", "documents", "receipts", "versionLedger", "resourceAudience", "workspace"],
  "document-move": ["kernel", "documents", "receipts", "versionLedger", "resourceAudience", "workspace"],
  "document-content": ["kernel", "documents", "retrieval", "resourceAudience"],
  "document-context": ["kernel", "documents", "retrieval", "resourceAudience"],
  "document-search": ["kernel", "documents", "retrieval", "resourceAudience"],
  "document-reindex": ["kernel", "documents"],
  "document-compile": ["kernel", "documents", "receipts", "versionLedger", "resourceAudience", "workspace"],
  "document-lines": ["kernel", "documents", "retrieval", "resourceAudience"],
  "document-edit-lines": ["kernel", "documents", "receipts", "versionLedger", "resourceAudience", "workspace"],
  "document-history": ["kernel", "documents", "retrieval", "resourceAudience"],
  "document-restore": ["kernel", "documents", "receipts", "versionLedger", "resourceAudience", "workspace"],
  "document-archive": ["kernel", "documents", "receipts", "versionLedger", "resourceAudience", "workspace"],
  "document-backlinks": ["kernel", "documents", "retrieval", "resourceAudience"],
  "document-provenance": ["kernel", "documents", "retrieval", "resourceAudience", "receipts"],
  "document-graph": ["kernel", "documents", "retrieval", "resourceAudience"],
  "document-gardener": ["kernel", "documents", "retrieval", "resourceAudience"],
  "datasets": ["kernel", "operations"],
  "dataset": ["kernel", "operations"],
  "dataset:list": ["kernel", "operations"],
  "dataset:describe": ["kernel", "operations"],
  "dataset:query": ["kernel", "operations"],
  "dataset:create": ["kernel", "operations", "receipts", "capabilities", "approvals", "versionLedger"],
  "dataset:update": ["kernel", "operations", "receipts", "capabilities", "approvals", "versionLedger"],
  "dataset:ingest": ["kernel", "operations", "receipts", "capabilities", "approvals", "versionLedger"],
  "dataset:void-ingest": ["kernel", "operations", "receipts", "capabilities", "approvals", "versionLedger"],
  "operations": ["kernel", "operations"],
  "operation": ["kernel", "operations"],
  "operation:brief": ["kernel", "operations"],
  "operation:create": ["kernel", "operations", "receipts", "capabilities", "approvals", "versionLedger"],
  "operation:update": ["kernel", "operations", "receipts", "capabilities", "approvals", "versionLedger"],
  "operation:set-status": ["kernel", "operations", "receipts", "capabilities", "approvals", "versionLedger"],
  "operation:link-dataset": ["kernel", "operations", "receipts", "capabilities", "approvals", "versionLedger"],
  "operation:cycle-open": ["kernel", "operations", "receipts", "capabilities", "approvals", "execution"],
  "operation:cycle-close": ["kernel", "operations", "receipts", "capabilities", "approvals", "execution"],
  "operation:cycle-abandon": ["kernel", "operations", "receipts", "capabilities", "approvals", "execution"],
  "goals": ["kernel", "goals", "receipts"],
  "goal": ["kernel", "goals", "receipts", "versionLedger"],
  "goal-update": ["kernel", "goals", "receipts", "versionLedger"],
  "goal-link": ["kernel", "goals", "receipts", "versionLedger", "documents"],
  "goal-unlink": ["kernel", "goals", "receipts", "versionLedger"],
  "souls": ["kernel", "workspace"],
  "soul": ["kernel", "workspace", "receipts", "capabilities", "approvals"],
  "soul-event": ["kernel", "workspace", "receipts", "capabilities", "approvals"],
  "crew": ["kernel", "workspace", "receipts"],
  "seat-profiles": ["kernel", "workspace"],
  "seat-profile": ["kernel", "workspace", "receipts"],
  "seat-profile-event": ["kernel", "workspace", "receipts"],
  "seat-templates": ["kernel", "workspace"],
  "seat-template": ["kernel", "workspace", "receipts"],
  "seat-onboard": ["kernel", "workspace", "receipts"],
  "mode": ["kernel", "policy", "capabilities", "host"],
  "mode:list": ["kernel", "policy", "capabilities", "host"],
  "mode:set": ["kernel", "policy", "capabilities", "host", "receipts"],
  "mode:show": ["kernel", "policy", "capabilities", "host"],
  "mode:clear": ["kernel", "policy", "capabilities", "host", "receipts"],
  "coach": ["kernel", "goals", "skills", "receipts", "host", "versionLedger"],
  "coach:list": ["kernel", "goals", "skills", "receipts", "host", "versionLedger"],
  "coach:cards": ["kernel"],
  "coach:card": ["kernel"],
  "coach:adoption": ["kernel", "goals", "skills", "receipts", "host"],
  "coach:dismiss": ["kernel", "goals", "skills", "receipts"],
  "coach:off": ["kernel", "goals", "skills", "receipts"],
  "coach:on": ["kernel", "goals", "skills", "receipts"],
  "bind-agent": ["kernel", "workspace", "receipts"],
  "revoke-binding": ["kernel", "workspace", "receipts"],
  "promote-resource": ["kernel", "resourceAudience", "receipts", "approvals", "documents", "memory", "skills", "capabilities"],
  "approve-promotion": ["kernel", "resourceAudience", "receipts", "approvals", "documents", "memory", "skills", "capabilities"],
  "grant-share": ["kernel", "resourceAudience", "receipts", "approvals", "documents", "memory", "skills", "capabilities"],
  "revoke-share": ["kernel", "resourceAudience", "receipts", "approvals", "documents", "memory", "skills", "capabilities"],
  "record-contribution": ["kernel", "resourceAudience", "receipts", "approvals", "documents", "memory", "skills", "capabilities"],
  "create-crew": ["kernel", "resourceAudience", "receipts", "approvals", "documents", "memory", "skills", "capabilities"],
  "add-crew-member": ["kernel", "resourceAudience", "receipts", "approvals", "documents", "memory", "skills", "capabilities"],
  "war-room-emit": ["kernel", "execution", "resourceAudience", "receipts"],
  "war-room-snapshot": ["kernel", "execution", "resourceAudience"],
  "scratchpad": ["kernel", "scratchpad"],
  "scratchpad:write": ["kernel"],
  "scratchpad:list": ["kernel", "scratchpad"],
  "scratchpad:resolve": ["kernel", "scratchpad", "executionControl"],
  "scratchpad:reopen": ["kernel", "scratchpad", "executionControl"],
  "scratchpad:merge": ["kernel", "scratchpad", "executionControl"],
  "scratchpad:archive": ["kernel", "scratchpad", "executionControl"],
  "scratchpad:delete": ["kernel", "scratchpad", "executionControl"],
  "scratchpad:reconcile-audits": ["kernel", "scratchpad", "executionControl"],
  "intake": ["kernel", "scratchpad", "host", "receipts", "skills", "skillUsage"],
  "report-tool-issue": ["kernel"],
  "log": ["kernel", "worklog"],
  "worklog": ["kernel", "worklog"],
  "triggers": ["kernel", "execution"],
  "trigger-register": ["kernel", "execution", "receipts"],
  "inbound-events": ["kernel", "execution"],
  "inbound-event": ["kernel", "execution", "receipts"],
  "agent-event": ["kernel", "execution", "receipts"],
  "harness-report": ["kernel", "host", "receipts", "skills", "skillUsage"],
  "registrations": ["kernel", "workspace"],
  "tools": ["kernel", "capabilities", "resourceAudience"],
  "tool:register": ["kernel", "capabilities", "receipts", "approvals", "policy", "tuning"],
  "recipes": ["kernel", "capabilities", "contextSources", "skills"],
  "recipes-list": ["kernel", "capabilities", "contextSources", "skills"],
  "recipes-show": ["kernel", "capabilities", "contextSources", "skills"],
  "recipes-validate": ["kernel", "capabilities"],
  "recipes-import": ["kernel", "capabilities", "receipts", "approvals", "policy", "tuning"],
  "recipes-export": ["kernel", "capabilities"],
  "recipes-plan-run": ["kernel", "capabilities", "receipts", "approvals", "policy", "tuning"],
  "templates": ["kernel", "capabilities"],
  "templates-list": ["kernel", "capabilities"],
  "templates-show": ["kernel", "capabilities", "documents", "resourceAudience"],
  "templates-validate": ["kernel", "capabilities"],
  "templates-import": ["kernel", "capabilities", "receipts", "versionLedger"],
  "templates-export": ["kernel", "capabilities"],
  "templates-plan-install": ["kernel", "workspace", "capabilities", "documents", "goals", "skills", "operations", "execution", "host", "approvals", "policy", "resourceAudience", "receipts", "versionLedger"],
  "templates-install": ["kernel", "workspace", "capabilities", "documents", "goals", "skills", "operations", "execution", "host", "approvals", "policy", "resourceAudience", "receipts", "versionLedger"],
  "templates-upgrade": ["kernel", "workspace", "capabilities", "documents", "goals", "skills", "operations", "execution", "host", "approvals", "policy", "resourceAudience", "receipts", "versionLedger"],
  "templates-uninstall": ["kernel", "workspace", "capabilities", "documents", "goals", "skills", "operations", "execution", "host", "approvals", "policy", "resourceAudience", "receipts", "versionLedger"],
  "templates-status": ["kernel", "capabilities", "documents", "resourceAudience"],
  "tuning": ["kernel", "governance", "approvals", "receipts", "versionLedger"],
  "tuning:show": ["kernel", "governance", "versionLedger"],
  "tuning:propose": ["kernel", "governance", "approvals", "receipts"],
  "tuning:activate": ["kernel", "governance", "approvals", "receipts", "versionLedger"],
  "tuning:revisions": ["kernel", "governance", "approvals", "receipts", "versionLedger"],
  "bench-stage-candidate": ["kernel", "workspace", "governance", "approvals", "receipts", "versionLedger"],
  "roi": ["kernel", "receipts"],
  "governance-roi": ["kernel", "receipts"],
  "adoption": ["kernel", "host", "receipts"],
  "metrics": ["kernel", "metrics"],
  "metrics:snapshot": ["kernel", "metrics", "host", "receipts", "skills", "skillUsage", "retrieval", "execution"],
  "metrics:trend": ["kernel", "metrics"],
  "invoke-tool": ["kernel", "workspace", "capabilities", "policy", "resourceAudience", "receipts"],
  "enrichment-feedback": ["kernel", "policy", "retrieval", "receipts"],
  "handoffs": ["kernel", "handoffs", "receipts"],
  "handoff-open": ["kernel", "handoffs", "receipts", "resourceAudience"],
  "handoff-load": ["kernel", "handoffs", "receipts", "resourceAudience"],
  "approvals": ["kernel", "approvals", "receipts"],
  "approval": ["kernel", "approvals", "receipts", "capabilities", "policy"],
  "approval:sweep": ["kernel", "approvals", "receipts"],
  "approval:deny-stale": ["kernel", "approvals", "receipts"],
  "approval:decide": ["kernel", "approvals", "receipts"],
  "receipts": ["kernel", "receipts"],
  "receipt": ["kernel", "receipts"],
  "memory": ["kernel", "memory", "receipts", "capabilities", "approvals", "executionControl"],
  "memory:record": ["kernel", "memory", "receipts", "capabilities", "approvals", "executionControl", "resourceAudience"],
  "memory:search": ["kernel", "memory", "retrieval", "resourceAudience"],
  "memory:list": ["kernel", "memory", "resourceAudience"],
  "memory:delete": ["kernel", "memory", "receipts", "capabilities", "approvals", "executionControl", "resourceAudience"],
  "mem0-status": ["kernel", "memory", "contextSources"],
  "mem0-bootstrap": ["kernel", "memory", "receipts", "capabilities", "approvals", "executionControl"],
  "mem0-offload-plan": ["kernel", "memory", "contextSources"],
  "mem0-offload": ["kernel", "memory", "receipts", "capabilities", "approvals", "executionControl"],
  "mem0-search": ["kernel", "memory"],
  "mem0-import": ["kernel", "memory", "receipts", "capabilities", "approvals", "executionControl"],
  "mem0-detect": ["kernel", "memory"],
  "sync-skills": ["kernel", "skills", "skillUsage", "receipts", "encryption"],
  "hermes-pending": ["kernel", "skills", "skillUsage", "receipts"],
  "hermes-pending:apply": ["kernel", "skills", "skillUsage", "receipts"],
  "hermes-pending:drain": ["kernel", "skills", "skillUsage", "receipts"],
  "sync-daemon": ["kernel"],
  "sync-tick": ["kernel", "knowledge", "governance", "execution", "capabilities", "workspace", "agentLifecycle", "host", "documents", "contextSources", "retrieval", "memory", "skills", "skillForgeObservationWindow", "skillForgeObservations", "skillUsage", "worklog", "scratchpad", "metrics", "goals", "operations", "handoffs", "executionControl", "executionEvents", "tuning", "approvals", "receipts", "policy", "resourceAudience", "encryption", "versionLedger"],
  "skills-mode": ["kernel", "host"],
  "skill-activation-mode": ["kernel", "host"],
  "testing-stage": ["kernel", "host"],
  "jev-consent": ["kernel", "host"],
  "skill-closeout-enforcement": ["kernel"],
  "skills-adoption": ["kernel", "host", "skillUsage", "skills", "receipts", "versionLedger"],
  "secret": ["kernel", "receipts", "encryption"],
  "skill": ["kernel", "skills", "skillForgeObservationWindow", "skillUsage", "goals", "memory", "receipts", "resourceAudience", "host"],
  "skill:save": ["kernel", "skills", "skillForgeObservationWindow", "skillUsage", "goals", "memory", "receipts", "host", "resourceAudience"],
  "add-skill": ["kernel", "skills", "skillForgeObservationWindow", "skillUsage", "goals", "memory", "receipts", "host", "resourceAudience"],
  "skill-get": ["kernel", "skillUsage", "resourceAudience"],
  "skill-list": ["kernel", "resourceAudience"],
  "skill-find": ["kernel", "resourceAudience"],
  "skill-use": ["kernel", "skillUsage", "resourceAudience", "host"],
  "skill-apply": ["kernel", "skills", "skillUsage", "resourceAudience", "receipts"],
  "skill:rate": ["kernel", "skills", "skillUsage", "host", "resourceAudience", "receipts"],
  "skill-forge": ["kernel", "skills", "skillForgeObservationWindow", "skillUsage", "goals", "memory", "receipts"],
  "skill-forge-aggregate": ["kernel", "skills", "skillForgeObservations", "skillUsage", "goals", "memory", "receipts"],
  "skill-forge-feedback": ["kernel", "skills", "skillForgeObservationWindow", "skillUsage", "goals", "memory", "receipts"],
  "skill-forge-dismiss": ["kernel", "skills", "skillForgeObservationWindow", "skillUsage", "goals", "memory", "receipts"],
  "skill-curation": ["kernel", "skills", "skillForgeObservationWindow", "skillUsage", "goals", "memory", "receipts"],
  "skill-doctor": ["kernel", "skills", "skillUsage", "host", "receipts", "skillForgeObservationWindow"],
  "skill:doctor": ["kernel", "skills", "skillUsage", "host", "receipts", "skillForgeObservationWindow"],
  "skill-rollback": ["kernel", "skills", "skillUsage", "resourceAudience", "receipts", "approvals", "versionLedger"],
  "skill:rollback": ["kernel", "skills", "skillUsage", "resourceAudience", "receipts", "approvals", "versionLedger"],
  "skill-improvements": ["kernel", "skills", "receipts"],
  "skill-embed-backfill": ["kernel", "skills"],
  "skill-merge": ["kernel", "skills", "skillUsage", "receipts", "versionLedger"],
  "gardener-run": ["kernel", "skills", "skillForgeObservations", "skillUsage", "goals", "memory", "receipts"],
  "skill-validate": ["kernel", "skills"],
  "skill-install": ["kernel", "skills", "receipts"],
  "sources": ["kernel", "documents"],
  "vault": ["kernel", "documents"],
  "vault-connect": ["kernel", "documents", "receipts", "versionLedger", "resourceAudience", "workspace"],
  "vault:connect": ["kernel", "documents", "receipts", "versionLedger", "resourceAudience", "workspace"],
  "vault-sync": ["kernel", "documents", "receipts", "versionLedger", "resourceAudience", "workspace"],
  "vault:sync": ["kernel", "documents", "receipts", "versionLedger", "resourceAudience", "workspace"],
  "vault-status": ["kernel", "documents", "resourceAudience"],
  "vault:status": ["kernel", "documents", "resourceAudience"],
  "vault-export": ["kernel", "documents", "retrieval", "resourceAudience"],
  "vault:export": ["kernel", "documents", "retrieval", "resourceAudience"],
  "integrations": ["kernel", "capabilities"],
  "catalog": ["kernel", "capabilities"],
  "register-mcp": ["kernel", "capabilities"],
  "mcp-tools": ["kernel", "capabilities"],
  "enable-connector": ["kernel", "capabilities", "receipts", "approvals", "policy", "tuning"],
  "extensions": ["kernel", "capabilities"],
  "extensions-catalog": ["kernel", "capabilities"],
  "extensions:catalog": ["kernel", "capabilities"],
  "extensions-install": ["kernel", "capabilities", "receipts", "approvals", "policy", "tuning"],
  "extensions:install": ["kernel", "capabilities", "receipts", "approvals", "policy", "tuning"],
  "extensions-disable": ["kernel", "capabilities", "receipts", "approvals", "policy", "tuning"],
  "extensions:disable": ["kernel", "capabilities", "receipts", "approvals", "policy", "tuning"],
  "extensions-bind": ["kernel", "capabilities", "receipts", "approvals", "policy", "tuning"],
  "extensions:bind": ["kernel", "capabilities", "receipts", "approvals", "policy", "tuning"],
  "extensions-activate": ["kernel", "capabilities", "receipts", "approvals", "policy", "tuning"],
  "extensions:activate": ["kernel", "capabilities", "receipts", "approvals", "policy", "tuning"],
  "extensions-readiness": ["kernel", "capabilities"],
  "extensions:readiness": ["kernel", "capabilities"],
  "members": ["kernel", "workspace", "receipts"],
  "seats": ["kernel", "workspace", "receipts"],
  "invite-member": ["kernel", "workspace", "receipts"],
  "activate-member": ["kernel", "workspace", "receipts"],
  "change-role": ["kernel", "workspace", "receipts"],
  "disable-member": ["kernel", "workspace", "receipts"],
  "projects": ["kernel", "workspace"],
  "elevation": ["kernel", "resourceAudience"],
  "elevation-grant": ["kernel", "resourceAudience", "receipts", "approvals", "documents", "memory", "skills", "capabilities"],
  "elevation-revoke": ["kernel", "resourceAudience", "receipts", "approvals", "documents", "memory", "skills", "capabilities"],
  "create-project": ["kernel", "workspace", "resourceAudience", "receipts"],
  "rename-project": ["kernel", "workspace", "resourceAudience", "receipts"],
  "hooks": ["kernel"],
  "hooks:count": ["kernel"],
  "hook-start": ["kernel", "documents", "memory", "skills", "skillUsage", "worklog", "goals", "handoffs", "approvals", "receipts", "resourceAudience", "capabilities", "workspace", "execution", "host", "tuning"],
  "hook-prompt": ["kernel", "goals", "skills", "skillUsage", "host", "receipts", "execution"],
  "hook-pretool": ["kernel", "capabilities", "approvals", "receipts", "policy", "resourceAudience", "host"],
  "hook-permission-request": ["kernel", "capabilities", "approvals", "receipts", "policy", "resourceAudience", "host"],
  "hook-posttool": ["kernel", "capabilities", "receipts", "skills", "skillUsage", "host"],
  "hook-stop": ["kernel", "skills", "skillUsage", "goals", "memory", "receipts", "host", "worklog", "execution"],
  "hook-precompact": ["kernel", "skills", "skillUsage", "goals", "memory", "receipts", "host", "worklog", "execution"],
  "hook-subagent-start": ["kernel", "receipts", "host"],
  "hook-subagent-stop": ["kernel", "receipts", "host"],
  "hook-postcompact": ["kernel", "documents", "retrieval", "memory", "skills", "skillUsage", "worklog", "goals", "handoffs", "approvals", "receipts", "policy", "resourceAudience", "capabilities", "workspace", "execution", "host", "tuning"],
  "encryption": ["kernel", "encryption"],
  "encrypt": ["kernel", "encryption", "receipts"],
  "decrypt": ["kernel", "encryption", "receipts", "capabilities", "approvals"],
  "join": ["kernel", "agentLifecycle", "workspace", "receipts", "host"],
  "connect": ["kernel", "agentLifecycle", "workspace", "receipts", "contextSources"],
  "disconnect": ["kernel", "agentLifecycle", "workspace", "receipts"],
  "init": ["kernel", "workspace", "receipts"],
  "onboard": ["kernel", "workspace", "agentLifecycle", "receipts"],
  "doctor": ["kernel", "host", "skills", "resourceAudience"],
  "update": ["kernel", "host", "receipts"],
  "harness-version": ["kernel", "host"],
  "bench-l2:frame-report": ["kernel", "governance", "workspace"],
  "bench-l2-frame-report": ["kernel", "governance", "workspace"],
  "bench-l2:knob-sweep": ["kernel", "governance", "workspace", "approvals", "receipts", "versionLedger"],
  "bench-l2-knob-sweep": ["kernel", "governance", "workspace", "approvals", "receipts", "versionLedger"],
  "bench-l2:paired-battery": ["kernel"],
  "bench-l2-paired-battery": ["kernel"],
  "bench-l2:promotion-record": ["kernel"],
  "bench-l2-promotion-record": ["kernel"],
  "janitor": ["kernel", "approvals", "receipts", "executionControl"],
};

describe("hydrationPlanForCliCommand", () => {
  it.each([
    "definitely-not-a-hub-verb",
    "future-command-with-no-diet",
    "some-future-verb",
    "",
    "   ",
    "nope:sub",
    "SKILL-LIST",
    "skill list"
  ])("resolves an unmapped label %j to kind:none — never to a full-workspace refresh", (command) => {
    expect(hydrationPlanForCliCommand(command)).toEqual({ kind: "none" });
  });

  it("resolves a mapped verb to its declared facet list", () => {
    expect(hydrationPlanForCliCommand("document-create")).toEqual({
      kind: "facets",
      facets: hydrationSectionsForCliCommand("document-create")
    });
    expect(hydrationPlanForCliCommand("doctor")).toEqual({ kind: "facets", facets: ["kernel", "host", "skills", "resourceAudience"] });
  });

  it("returns a fresh facet array per call so a caller cannot mutate the shared diet", () => {
    const first = hydrationPlanForCliCommand("doctor");
    const second = hydrationPlanForCliCommand("doctor");
    if (first.kind !== "facets" || second.kind !== "facets") throw new Error("expected facet plans");
    expect(first.facets).not.toBe(second.facets);
    first.facets.push("receipts");
    expect(hydrationPlanForCliCommand("doctor")).toEqual({ kind: "facets", facets: ["kernel", "host", "skills", "resourceAudience"] });
  });

  it("keeps the compact/verbose split for `context`", () => {
    const compact = hydrationPlanForCliCommand("context");
    const verbose = hydrationPlanForCliCommand("context", { verbose: true });
    if (compact.kind !== "facets" || verbose.kind !== "facets") throw new Error("expected facet plans");
    expect(compact.facets).toEqual(hydrationSectionsForCliCommand("context"));
    expect(verbose.facets).toEqual(hydrationSectionsForCliCommand("context", { verbose: true }));
    expect(compact.facets.length).toBeLessThan(verbose.facets.length);
    expect(hydrationPlanForCliCommand("context", { include: "receipts" })).toEqual({
      kind: "facets",
      facets: hydrationSectionsForCliCommand("context", { include: "receipts" })
    });
  });

  it("keeps the taskScoped narrowing exactly as it was", () => {
    expect(hydrationPlanForCliCommand("task:messages", { taskScoped: true })).toEqual({
      kind: "facets",
      facets: ["kernel"]
    });
    expect(hydrationPlanForCliCommand("task:watch", { taskScoped: true })).toEqual({
      kind: "facets",
      facets: ["kernel", "executionEvents"]
    });
    // taskScoped only narrows the two keyed verbs; everything else keeps its mapped diet.
    expect(hydrationPlanForCliCommand("task:brief", { taskScoped: true })).toEqual(
      hydrationPlanForCliCommand("task:brief")
    );
    expect(hydrationPlanForCliCommand("no-such-verb", { taskScoped: true })).toEqual({ kind: "none" });
  });
});

describe("full-hydration allowlist (the only route to an unsectioned CLI refresh)", () => {
  it("contains exactly the declared entries", () => {
    // Pinned so a new full-hydration source cannot be added without this line changing.
    expect(Object.keys(FULL_HYDRATION_CLI_COMMANDS)).toEqual([]);
  });

  it.each(Object.entries(FULL_HYDRATION_CLI_COMMANDS))(
    "allowlisted full-hydration verb %s declares a substantive reason",
    (_command, reason) => {
      expect(typeof reason).toBe("string");
      expect(reason.trim()).not.toBe("");
      // A one-word placeholder is not a reason; the entry has to explain why every facet is needed.
      expect(reason.trim().length).toBeGreaterThan(40);
    }
  );

  it("never shadows a verb that already declares a diet", () => {
    const mapped = new Set(cliCommandSectionKeys());
    for (const command of Object.keys(FULL_HYDRATION_CLI_COMMANDS)) {
      expect(mapped.has(command), `${command} declares both a diet and a full-hydration reason`).toBe(false);
    }
  });

  it("makes kind:full unreachable for every mapped verb", () => {
    for (const command of cliCommandSectionKeys()) {
      expect(hydrationPlanForCliCommand(command).kind, command).toBe("facets");
    }
  });

  it("makes kind:full unreachable for an unmapped, non-hook verb", () => {
    // `hooks` is a mapped verb; `hook` (singular, no dash) is neither mapped nor `hook-`-prefixed.
    expect(hydrationPlanForCliCommand("hooks").kind).toBe("facets");
    expect(hydrationPlanForCliCommand("hook").kind).toBe("none");
    expect(hydrationPlanForCliCommand("hooks-but-not-a-hook-prefix").kind).toBe("none");
  });
});

describe("hook-prefixed events are unaffected", () => {
  const knownEvents = [
    "PreToolUse",
    "PermissionRequest",
    "PostToolUse",
    "SubagentStart",
    "SubagentStop",
    "UserPromptSubmit",
    "Stop",
    "PreCompact",
    "SessionStart",
    "PostCompact"
  ] as const;

  it.each(knownEvents)("hook-* with event %s keeps the hook diet verbatim", (eventName) => {
    const expected = hydrationSectionsForHookEvent(eventName);
    expect(expected).toBeDefined();
    expect(hydrationPlanForCliCommand("hook-any", { eventName })).toEqual({
      kind: "facets",
      facets: expected
    });
    expect(hydrationSectionsForCliCommand("hook-any", { eventName })).toEqual(expected);
  });

  it("keeps the mapped hook verbs on their own map entries, not the event table", () => {
    for (const command of ["hook-stop", "hook-precompact", "hook-prompt", "hook-pretool", "hook-posttool"]) {
      expect(hydrationPlanForCliCommand(command)).toEqual({
        kind: "facets",
        facets: CLI_COMMAND_DIET_SNAPSHOT[command]
      });
    }
  });

  it.each(["AnEventThisBuildHasNeverSeen", undefined])("bounds an unknown hook event %s to context reads", (eventName) => {
    const expected = hydrationSectionsForCliCommand("context-frame");
    expect(hydrationPlanForCliCommand("hook-brand-new", { eventName })).toEqual({ kind: "facets", facets: expected });
    expect(hydrationSectionsForCliCommand("hook-brand-new", { eventName })).toEqual(expected);
  });

  it.each(["toString", "constructor", "__proto__", "hasOwnProperty"])("rejects inherited command key %s", (command) => {
    expect(hydrationPlanForCliCommand(command)).toEqual({ kind: "none" });
    expect(hydrationPlanForCliCommand(command, { taskScoped: true })).toEqual({ kind: "none" });
  });

});

describe("the 344-verb diet snapshot", () => {
  const keys = cliCommandSectionKeys();

  it("still carries exactly 344 mapped verbs", () => {
    expect(keys).toHaveLength(344);
    expect(new Set(keys).size).toBe(344);
    expect(Object.keys(CLI_COMMAND_DIET_SNAPSHOT)).toHaveLength(344);
  });

  it("maps exactly the pinned verb set — no additions, no removals", () => {
    expect([...keys].sort()).toEqual(Object.keys(CLI_COMMAND_DIET_SNAPSHOT).sort());
  });

  it.each(Object.entries(CLI_COMMAND_DIET_SNAPSHOT))(
    "%s still resolves to its pinned facet list",
    (command, facets) => {
      expect(hydrationSectionsForCliCommand(command), command).toEqual([...facets]);
      expect(hydrationPlanForCliCommand(command), command).toEqual({ kind: "facets", facets: [...facets] });
    }
  );

  it("never pins an empty diet (an empty array normalizes back to an unsectioned refresh)", () => {
    for (const [command, facets] of Object.entries(CLI_COMMAND_DIET_SNAPSHOT)) {
      expect(facets.length, command).toBeGreaterThan(0);
    }
  });
});
