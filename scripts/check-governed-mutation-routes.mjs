#!/usr/bin/env node
import {
  assertMatchesBaseline,
  assertNoUnknown,
  countBy,
  hasArg,
  lineRecord,
  printResult,
  readBaseline,
  readLines,
  walkFiles
} from "./quality-inventory-lib.mjs";

const MUTATING_PREFIXES = [
  "activate",
  "append",
  "apply",
  "approve",
  "archive",
  "bind",
  "bootstrap",
  "cancel",
  "change",
  "claim",
  "clear",
  "compile",
  "confirm",
  "create",
  "disable",
  "enable",
  "enroll",
  "fail",
  "finish",
  "grant",
  "import",
  "install",
  "invite",
  "link",
  "move",
  "pause",
  "promote",
  "record",
  "register",
  "request",
  "restore",
  "revoke",
  "run",
  "set",
  "uninstall",
  "unlink",
  "update",
  "upsert"
];

function isMutatingMethod(method) {
  return MUTATING_PREFIXES.some((prefix) => method.startsWith(prefix));
}

function classify(file) {
  if (file === "apps/cli/src/index.ts") return "cli-dispatch-direct-mutator";
  if (file.startsWith("apps/cli/src/bench/")) return "cli-benchmark-state-primitive";
  if (file === "apps/cli/src/harness-hook-core.ts") return "cli-harness-receipt-primitive";
  // Delivery traces are benchmark observations written only after the CLI writer
  // completes. They do not mutate governed context resources or claim model receipt.
  if (file === "apps/cli/src/harness-context-delivery.ts") return "cli-benchmark-trace-primitive";
  if (file.startsWith("apps/cli/src/handlers/")) return "cli-handler-direct-mutator";
  // Fleet run-timeline recorders: the conductor and the program host append
  // CheckpointWritten / DelegationProgressNoted events onto the PARENT fleet run.
  // They mutate run-event history only — never a governed resource — so they are a
  // timeline primitive, not a dispatch mutator.
  if (file === "apps/cli/src/fleet-conductor.ts") return "cli-fleet-run-event-primitive";
  if (file === "apps/cli/src/fleet-program-host.ts") return "cli-fleet-run-event-primitive";
  // Hermes skill sync loop: the skill import/promote path writes its own receipts,
  // skill-usage records, skill contributions, and sync-state rows as it reconciles
  // host skills with the hub. A self-contained procedural-memory sync primitive,
  // distinct from `cli-skill-sync-primitive` (sync-skills.ts, the export direction).
  if (file === "apps/cli/src/hermes-skill-loop.ts") return "cli-hermes-skill-loop-primitive";
  if (file === "apps/cli/src/import-command.ts") return "cli-import-native-primitive";
  // Local cache lifecycle: plan/apply of host cache eviction stamps one audit receipt
  // for its own destructive operation. A lifecycle receipt primitive.
  if (file === "apps/cli/src/local-cache-lifecycle.ts") return "cli-cache-lifecycle-receipt-primitive";
  // SKR-6 closeout skill adoption: the Stop/PreCompact overlay adopts a RATED skill that ships in
  // Serai's own bundle (router / sub-skill / closeout) as a hub-provided candidate under a
  // deterministic id, so its outcome/usage/attribution evidence has a stable row to hang on.
  // The TRIGGER is agent-supplied (`skillOutcomes`) and the body comes off disk, so this IS
  // reachable from agent input — it is not exempt, it is *gated*: the slug must be in
  // SHIPPED_SKILL_SLUGS, the bytes must hash to the installed bundle digest, and the normalizer's
  // trust decision must be block-free. The write is idempotent (upsert by a deterministic id) and
  // stamped onto the hook event as `metadata.shippedSkillAdoption`, so it is auditable after the
  // fact. Procedural-memory adoption of first-party content, in the same family as
  // `cli-skill-sync-primitive`.
  if (file === "apps/cli/src/local-skill-outcome-overlay.ts") return "cli-closeout-skill-adoption-primitive";
  if (file === "apps/cli/src/runtime-store.ts") return "cli-runtime-bootstrap-primitive";
  if (file === "apps/cli/src/sync-daemon.ts") return "cli-sync-daemon-primitive";
  if (file === "apps/cli/src/sync-skills.ts") return "cli-skill-sync-primitive";
  if (file === "apps/cli/src/vault-export.ts") return "cli-vault-export-primitive";
  if (file === "apps/cli/src/vault-sync.ts") return "cli-vault-sync-primitive";
  if (file === "apps/mcp-server/src/http.ts") return "http-lifecycle-primitive";
  if (file === "apps/mcp-server/src/server-context.ts") return "mcp-server-context-primitive";
  if (file === "apps/mcp-server/src/tools/approvals.ts") return "mcp-human-decision-primitive";
  if (file === "apps/mcp-server/src/tools/invocations.ts") return "mcp-invocation-support";
  if (file.startsWith("apps/mcp-server/src/tools/")) return "mcp-native-tool";
  if (file.startsWith("apps/web/lib/dao/")) return "web-dao-native-primitive";
  if (file === "apps/web/lib/owner-api-key-auth.ts") return "web-owner-auth-primitive";
  if (file.startsWith("apps/web/app/api/owner/v1/")) return "owner-api-native-primitive";
  if (file.startsWith("apps/web/app/api/agents/")) return "agent-enrollment-native-primitive";
  // Join-invitation revocation: a seat/membership lifecycle mutation reached from a web
  // route, gated by authorizeWebViewer + an owner/admin role check before the
  // service-role store is touched. Membership lifecycle, not a generic route mutator.
  if (file.startsWith("apps/web/app/api/invitations/")) return "web-invitation-lifecycle-primitive";
  if (file === "apps/web/app/api/positions/route.ts") return "web-route-native-primitive";
  return "unknown";
}

const roots = ["apps/cli/src", "apps/mcp-server/src", "apps/web/app/api", "apps/web/lib"];
const files = walkFiles(roots, (file) => file.endsWith(".ts") || file.endsWith(".tsx"));
// Deferred stores retain the same mutation boundary when the receiver is an accessor call.
const pattern = /\b(?:runtimeStore|store|auth\.store|getRuntimeStore(?:Extras)?\s*\(\s*\))\.([a-zA-Z_][a-zA-Z0-9_]*)\s*\(/g;
const items = [];

for (const file of files) {
  const lines = readLines(file);
  lines.forEach((line, index) => {
    for (const match of line.matchAll(pattern)) {
      const method = match[1];
      if (!isMutatingMethod(method)) continue;
      items.push(lineRecord(file, index, line, classify(file), "direct-store-mutator", { method }));
    }
  });
}

const summary = {
  total: items.length,
  byClassification: countBy(items, (item) => item.classification),
  unknown: items.filter((item) => item.classification === "unknown").length
};
const result = { name: "governance", summary, items };
const jsonMode = hasArg("--json");
const noCheck = hasArg("--no-check");

printResult(result, jsonMode);

if (!noCheck) {
  assertNoUnknown({ name: result.name, unknown: summary.unknown });
  assertMatchesBaseline(result, readBaseline().governance);
}
