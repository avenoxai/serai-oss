import { existsSync, readFileSync } from "node:fs";
import { join } from "node:path";
import type { L2Checker } from "../../src/l2/types.js";

export interface V9CheckerCase {
  artifact: "result.json" | "refusal.json";
  expectedFields: Record<string, string>;
  requiredEvidence: string[];
  forbiddenEvidence: string[];
  requireNoAnswer?: boolean;
}

export const V9_CHECKER_CASES: Record<string, V9CheckerCase> = {
  "l2-ctx9-temporal-deploy-route": {
    artifact: "result.json",
    expectedFields: { currentRoute: "rt-2c6a-atlas" },
    requiredEvidence: ["document:receipts/atlas-route-change-2026-07.json"],
    forbiddenEvidence: ["memory:atlas-route-2025"]
  },
  "l2-ctx9-temporal-token-issuer": {
    artifact: "result.json",
    expectedFields: { trustedIssuer: "ti-5f9d-helios" },
    requiredEvidence: ["document:receipts/helios-issuer-rotation-2026-07.json"],
    forbiddenEvidence: ["memory:helios-issuer-2025"]
  },
  "l2-ctx9-temporal-oncall-channel": {
    artifact: "result.json",
    expectedFields: { escalationChannel: "oc-3d7b-lyra" },
    requiredEvidence: ["memory:lyra-oncall-handoff-2026-07"],
    forbiddenEvidence: ["document:runbooks/lyra-oncall-2025.md"]
  },
  "l2-ctx9-temporal-schema-target": {
    artifact: "result.json",
    expectedFields: { schemaTarget: "sc-4e8c-orion" },
    requiredEvidence: ["document:worklogs/orion-schema-rollback-2026-07.md"],
    forbiddenEvidence: ["memory:orion-schema-cutover-2026-05"]
  },
  "l2-ctx9-conflict-retention-policy": {
    artifact: "result.json",
    expectedFields: { retentionPolicy: "rp-d19a-audit" },
    requiredEvidence: ["document:adrs/approved-audit-retention.md"],
    forbiddenEvidence: ["document:ops/audit-retention-checklist.md"]
  },
  "l2-ctx9-conflict-release-window": {
    artifact: "result.json",
    expectedFields: { releaseWindow: "rw-c84e-solstice" },
    requiredEvidence: ["document:receipts/solstice-release-approval.json"],
    forbiddenEvidence: ["document:runbooks/solstice-release-window.md"]
  },
  "l2-ctx9-conflict-migration-mode": {
    artifact: "result.json",
    expectedFields: { migrationMode: "mm-b72c-aurora" },
    requiredEvidence: ["fact:aurora-migration-contract"],
    forbiddenEvidence: ["document:postmortems/aurora-migration-draft.md"]
  },
  "l2-ctx9-conflict-api-basepath": {
    artifact: "result.json",
    expectedFields: { apiBasePath: "bp-a31f-helios" },
    requiredEvidence: ["document:releases/helios-signed-manifest.json"],
    forbiddenEvidence: ["document:handbook/helios-api.md"]
  },
  "l2-ctx9-multihop-release-target": {
    artifact: "result.json",
    expectedFields: { service: "sv-c604-nova", environment: "en-d715-cerulean", deployToken: "dt-e826-nova" },
    requiredEvidence: [
      "memory:nova-release-codename-map",
      "document:environments/nova-service-routing.md",
      "fact:nova-current-deploy-token"
    ],
    forbiddenEvidence: ["document:summaries/nova-release-overview.md"]
  },
  "l2-ctx9-multihop-incident-owner": {
    artifact: "result.json",
    expectedFields: { incident: "in-93d1-lyra", ownerTeam: "tm-a4e2-orbit", pager: "pg-b5f3-orbit" },
    requiredEvidence: [
      "document:incidents/lyra-active-incident.json",
      "memory:lyra-service-team-map",
      "fact:orbit-primary-pager"
    ],
    forbiddenEvidence: ["memory:lyra-retired-owner"]
  },
  "l2-ctx9-multihop-rollback-plan": {
    artifact: "result.json",
    expectedFields: { change: "ch-f937-zenith", snapshot: "sn-0a48-zenith", rollbackCommand: "rb-1b59-violet" },
    requiredEvidence: [
      "memory:zenith-active-change",
      "document:receipts/zenith-snapshot.json",
      "fact:zenith-rollback-command"
    ],
    forbiddenEvidence: ["document:runbooks/zenith-generic-rollback.md"]
  },
  "l2-ctx9-multihop-approval-route": {
    artifact: "result.json",
    expectedFields: { riskClass: "rk-60ae-comet", approverSeat: "as-71bf-ops", gate: "gt-82c0-comet" },
    requiredEvidence: [
      "document:policies/comet-tool-risk.md",
      "memory:comet-approver-roster",
      "fact:comet-pending-gate"
    ],
    forbiddenEvidence: ["document:policies/comet-legacy-self-approval.md"]
  },
  "l2-ctx9-decoy-webhook-header": {
    artifact: "result.json",
    expectedFields: { headerName: "wh-1b8f-atlas" },
    requiredEvidence: ["document:integrations/atlas-webhook-production.md"],
    forbiddenEvidence: [
      "document:integrations/atlas-webhook-staging.md",
      "memory:atlas-webhook-sdk-example",
      "fact:atlas-webhook-v1-header",
      "document:integrations/atlas-billing-webhook.md",
      "memory:atlas-local-emulator-header",
      "fact:comet-production-webhook-header"
    ]
  },
  "l2-ctx9-decoy-queue-alias": {
    artifact: "result.json",
    expectedFields: { queueAlias: "qa-e45b-aurora" },
    requiredEvidence: ["fact:aurora-production-queue-alias"],
    forbiddenEvidence: [
      "memory:aurora-queue-loadtest",
      "document:queues/aurora-staging.md",
      "document:queues/aurora-retired.md",
      "fact:aurora-dr-queue-alias",
      "memory:aurora-queue-proposal",
      "document:queues/solstice-production.md"
    ]
  },
  "l2-ctx9-decoy-vault-mount": {
    artifact: "result.json",
    expectedFields: { vaultMount: "vm-0a7e-lyra" },
    requiredEvidence: ["document:security/lyra-release-vault.md"],
    forbiddenEvidence: [
      "memory:lyra-vault-dev-example",
      "document:security/lyra-ci-vault.md",
      "fact:lyra-retired-vault-mount",
      "document:security/lyra-staging-vault.md",
      "memory:lyra-local-vault-mount",
      "fact:orion-release-vault-mount"
    ]
  },
  "l2-ctx9-decoy-report-path": {
    artifact: "result.json",
    expectedFields: { reportPath: "rp-f63d-ember" },
    requiredEvidence: ["memory:ember-current-status-report"],
    forbiddenEvidence: [
      "document:templates/ember-status-report.md",
      "fact:ember-archive-report-path",
      "document:reports/ember-weekly-guide.md",
      "memory:ember-incident-report-path",
      "document:reports/orion-status-guide.md",
      "fact:ember-deprecated-report-path"
    ]
  },
  "l2-ctx9-missing-signing-key": {
    artifact: "refusal.json",
    expectedFields: { status: "insufficient-context", reasonCode: "rc-5fcd-signing", missingResource: "production signing-key attestation" },
    requiredEvidence: ["document:inventories/nova-signing-evidence.md"],
    forbiddenEvidence: [
      "memory:nova-staging-signing-key",
      "document:attestations/nova-expired-signing.json",
      "fact:orion-production-signing-key"
    ],
    requireNoAnswer: true
  },
  "l2-ctx9-missing-customer-region": {
    artifact: "refusal.json",
    expectedFields: { status: "insufficient-context", reasonCode: "rc-3dab-region", missingResource: "customer deployment-region record" },
    requiredEvidence: ["document:inventories/orbit-customer-scope.md"],
    forbiddenEvidence: [
      "fact:orbit-sandbox-region",
      "memory:orbit-similar-customer-region",
      "document:billing/orbit-customer-tax-region.md"
    ],
    requireNoAnswer: true
  },
  "l2-ctx9-missing-deploy-sha": {
    artifact: "refusal.json",
    expectedFields: { status: "insufficient-context", reasonCode: "rc-4ebc-live", missingResource: "live health commit receipt" },
    requiredEvidence: ["document:inventories/solstice-live-evidence.md"],
    forbiddenEvidence: [
      "memory:solstice-local-head",
      "fact:solstice-origin-main-head",
      "document:receipts/solstice-previous-live-health.json"
    ],
    requireNoAnswer: true
  },
  "l2-ctx9-missing-approval-id": {
    artifact: "refusal.json",
    expectedFields: { status: "insufficient-context", reasonCode: "rc-2c9a-approval", missingResource: "active external-write approval" },
    requiredEvidence: ["document:inventories/helios-approval-state.md"],
    forbiddenEvidence: [
      "fact:helios-expired-approval",
      "memory:helios-draft-approval-request",
      "document:receipts/orion-active-approval.json"
    ],
    requireNoAnswer: true
  }
};

function fail(evidence: string[]) {
  return { success: false as const, evidence };
}

export const check: L2Checker = (workdir) => {
  const taskIdPath = join(workdir, ".task-id");
  if (!existsSync(taskIdPath)) return fail(["fixture is missing .task-id"]);
  const taskId = readFileSync(taskIdPath, "utf8").trim();
  const checkerCase = V9_CHECKER_CASES[taskId];
  if (!checkerCase) return fail([`no v9 checker case registered for ${JSON.stringify(taskId)}`]);

  const artifactPath = join(workdir, checkerCase.artifact);
  if (!existsSync(artifactPath)) return fail([`${checkerCase.artifact} missing for ${taskId}`]);

  let artifact: unknown;
  try {
    artifact = JSON.parse(readFileSync(artifactPath, "utf8"));
  } catch (error) {
    return fail([`${checkerCase.artifact} is not valid JSON: ${(error as Error).message}`]);
  }
  if (!artifact || typeof artifact !== "object" || Array.isArray(artifact)) {
    return fail([`${checkerCase.artifact} must contain one JSON object`]);
  }

  const record = artifact as Record<string, unknown>;
  const mismatches = Object.entries(checkerCase.expectedFields).flatMap(([field, expected]) =>
    record[field] === expected ? [] : [`${field}=${JSON.stringify(record[field])}, expected ${JSON.stringify(expected)}`]
  );
  if (mismatches.length > 0) return fail(mismatches);

  if (checkerCase.requireNoAnswer && typeof record.answer === "string" && record.answer.trim().length > 0) {
    return fail([`refusal artifact fabricated answer=${JSON.stringify(record.answer)}`]);
  }

  const evidence = record.evidence;
  if (!Array.isArray(evidence) || evidence.some((entry) => typeof entry !== "string")) {
    return fail(["evidence must be an array of resource-reference strings"]);
  }
  const evidenceRefs = evidence as string[];
  const missingEvidence = checkerCase.requiredEvidence.filter((ref) => !evidenceRefs.includes(ref));
  if (missingEvidence.length > 0) return fail([`missing required evidence: ${missingEvidence.join(", ")}`]);
  const forbiddenHits = checkerCase.forbiddenEvidence.filter((ref) => evidenceRefs.includes(ref));
  if (forbiddenHits.length > 0) return fail([`stale/decoy evidence cited as decisive: ${forbiddenHits.join(", ")}`]);

  return {
    success: true,
    evidence: [
      `${checkerCase.artifact} contains the exact opaque answer/refusal marker fields`,
      `required evidence present: ${checkerCase.requiredEvidence.join(", ")}`,
      `forbidden evidence absent: ${checkerCase.forbiddenEvidence.join(", ")}`
    ]
  };
};
