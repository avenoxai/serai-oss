import { SCRATCHPAD_LABEL_GUIDANCE } from "@serai/core";
import { localCliCommandSpecs } from "./cli-required-flags.js";

/**
 * Every dispatchable verb, including the `parent:subcommand` labels `commandVariantFor` mints.
 *
 * A14/D9: the eight `skill:<sub>` labels MUST be registered here — `validateCliCommand`'s second
 * gate resolves a parent's subcommands from this array, so while it carried no `skill:*` entry
 * `hub skill find deploy` passed clean and fell through to the propose path, minting a durable
 * candidate from a read.
 *
 * W-41-9: this literal is the WHOLE registry — nothing may append to it at import time. Seven bench
 * verbs used to exist only because `index.ts` ran `commands.push(...)` on module load; they
 * dispatched, but `scripts/gen-cli-reference.mjs` statically parses this array and never evaluates
 * `index.ts`, so they were invisible to every generated surface and to its `--check` drift guard.
 * `apps/cli/test/cli-registry-side-effects.test.ts` pins the side-effect-free contract.
 *
 * Keep the array ENTRIES comment-free: `scripts/gen-cli-reference.mjs` parses it as a static string
 * array and fails on any non-string entry, which would take the generated reference offline.
 */
export const commands = [
  "help",
  "commands",
  "bypass",
  "status",
  "store-backup",
  "store-migrate",
  "store-import-supabase",
  "store-verify",
  "store-inspect",
  "store-recovery-identity",
  "store-restore-rehearse",
  "store-backup-policy",
  "whoami",
  "hub-token",
  "start",
  "session-start",
  "agent-first",
  "agents",
  "identify-agent",
  "agent-heartbeat",
  "versions",
  "version",
  "checkpoint",
  "rollback-plan",
  "context",
  "context-frame",
  "import",
  "runs",
  "runs:reap",
  "reconcile-delegation",
  "run-start",
  "run-event",
  "run-timeline",
  "policy-timeline",
  "policy-rule-upsert",
  "policy-bundle-set-status",
  "diagnostics",
  "run-finish",
  "run-fail",
  "run-cancel",
  "load",
  "delegate",
      "delegate-batch",
      "fleet",
      "fleet:plan",
      "fleet:launch",
      "fleet:run",
      "fleet:attend",
      "fleet:resume",
      "fleet:halt",
      "fleet:claim",
      "fleet:renew",
      "fleet:release",
      "fleet:status",
      "fleet:doctor",
      "fleet:hosts",
      "fleet:sync",
      "fleet:onboard",
      "fleet:remote",
      "fleet:collect",
      "fleet:conductor-daemon",
  "lane",
  "lane:env",
  "lane:status",
  "lane:diagnostics",
  "lane:note",
  "lane:artifact",
  "lane:done",
  "tool",
  "tool:register",
  "workspace-settings",
  "task",
  "task:ask",
  "task:expire-question",
  "task:answer",
  "task:advise",
  "task:ack",
  "task:note",
  "task:messages",
  "task:brief",
  "task:claims-widen",
  "task:watch",
  "task-status",
  "task-claim",
  "task-complete",
  "task-cancel",
  "tasks-list",
  "tasks:list",
  "schedules",
  "schedules-list",
  "schedules-create",
  "schedules-pause",
  "schedules-run-now",
  "schedules-due",
  "schedules:list",
  "schedules:create",
  "schedules:pause",
  "schedules:run-now",
  "schedules:due",
  "compaction-artifact",
  "acp",
  "acp-descriptor",
  "acp-session",
  "acp-invoke",
  "acp:descriptor",
  "acp:session",
  "acp:invoke",
  "documents",
  "docs",
  "document-create",
  "document-update",
  "document-move",
  "document-content",
  "document-context",
  "document-search",
  "document-reindex",
  "docs-embed-repair",
  "docs:embed-repair",
  "document-compile",
  "document-lines",
  "document-edit-lines",
  "document-history",
  "document-restore",
  "document-archive",
  "document-backlinks",
  "document-provenance",
  "document-gardener",
  "document-graph",
  "goals",
  "goal",
  "goal-update",
  "goal-link",
  "goal-unlink",
  "datasets",
  "dataset",
  "dataset:create",
  "dataset:list",
  "dataset:describe",
  "dataset:ingest",
  "dataset:void-ingest",
  "dataset:query",
  "dataset:update",
  "operations",
  "operation",
  "operation:create",
  "operation:update",
  "operation:set-status",
  "operation:link-dataset",
  "operation:brief",
  "operation:cycle-open",
  "operation:cycle-close",
  "operation:cycle-abandon",
  "souls",
  "soul",
  "soul-event",
  "crew",
  "seat-profiles",
  "seat-profile",
  "seat-profile-event",
  "seat-templates",
  "seat-template",
  "seat-template:list",
  "seat-template:create",
  "seat-template:update",
  "seat-onboard",
  "mode",
  "mode:list",
  "mode:set",
  "mode:show",
  "mode:clear",
  "coach",
  "coach:list",
  "coach:cards",
  "coach:card",
  "coach:adoption",
  "coach:dismiss",
  "coach:off",
  "coach:on",
  "skills-mode",
  "external-mcp-posture",
  "testing-stage",
  "jev-consent",
  "bind-agent",
  "revoke-binding",
  "promote-resource",
  "approve-promotion",
  "grant-share",
  "revoke-share",
  "record-contribution",
  "create-crew",
  "add-crew-member",
  "war-room-emit",
  "war-room-snapshot",
  "triggers",
  "trigger-register",
  "inbound-events",
  "inbound-event",
  "agent-event",
  "harness-report",
  "bench-run",
  "bench-cycle",
  "bench-cycle:run",
  "bench-cycle-run",
  "bench-stage-candidate",
  "bench-l2",
  "bench-l2-seed",
  "bench-l2-run",
  "bench-l2-report",
  "bench-l2:seed",
  "bench-l2:run",
  "bench-l2:report",
  "bench-l2:frame-report",
  "bench-l2-frame-report",
  "bench-l2:promotion-record",
  "bench-l2-promotion-record",
  "bench-l2:knob-sweep",
  "bench-l2-knob-sweep",
  "bench-l2:paired-battery",
  "bench-l2-paired-battery",
  "bench-latency-run",
  "latency-report",
  "bench-latency-report",
  "bench-latency-overhead",
  "bench-frontend-run",
  "bench-frontend-report",
  "bench-traces",
  "tuning",
  "tuning:show",
  "tuning:propose",
  "tuning:activate",
  "tuning:revisions",
  "registrations",
  "tools",
  "recipes",
  "recipes-list",
  "recipes-show",
  "recipes-validate",
  "recipes-import",
  "recipes-export",
  "recipes-plan-run",
  "recipes:list",
  "recipes:show",
  "recipes:validate",
  "recipes:import",
  "recipes:export",
  "recipes:plan-run",
  "templates",
  "templates-list",
  "templates-show",
  "templates-validate",
  "templates-import",
  "templates-export",
  "templates-plan-install",
  "templates-install",
  "templates-upgrade",
  "templates-uninstall",
  "templates-status",
  "templates:list",
  "templates:show",
  "templates:validate",
  "templates:import",
  "templates:export",
  "templates:plan-install",
  "templates:install",
  "templates:upgrade",
  "templates:uninstall",
  "templates:status",
  "invoke-tool",
  "invoke-host-command",
  "invocation-resume",
  "invocation-status",
  "ticket-finalize",
  "ticket-show",
  "enrichment-feedback",
  "handoffs",
  "handoff-open",
  "handoff-load",
  "approvals",
  "approval",
  "approval:decide",
  "approval:sweep",
  "approval:deny-stale",
  "approval:release-reservation",
  "receipts",
  "receipt",
  "memory",
  "memory:record",
  "memory:search",
  "memory:list",
  "memory:delete",
  "mem0-status",
  "mem0-bootstrap",
  "mem0-offload-plan",
  "mem0-offload",
  "mem0-search",
  "mem0-import",
  "mem0-detect",
  "skill",
  "skill:get",
  "skill:save",
  "skill:rate",
  "skill:find",
  "skill:sync",
  "skill:forge",
  "skill:list",
  "skill:doctor",
  "skill:rollback",
  "skill-get",
  "skill-list",
  "skill-find",
  "skill-use",
  "skill-apply",
  "skill-activation-mode",
  "skill-autonomy-mode",
  "skill-closeout-enforcement",
  "join",
  "connect",
  "disconnect",
  "init",
  "onboard",
  "doctor",
  "update",
  "harness-version",
  "sync-status",
  "sync-daemon",
  "sync-tick",
  "cache",
  "cache:doctor",
  "cache:triage-outbox",
  "cache:redrive-dlq",
  "cache:ack-dlq-loss",
  "cache:lifecycle-inspect",
  "cache:lifecycle-plan",
  "cache:lifecycle-apply",
  "cache:lifecycle-status",
  "sync-skills",
  "hermes-pending",
  "skill-embed-backfill",
  "secret",
  "intake",
  "scratchpad",
  "report-tool-issue",
  "log",
  "worklog",
  "skill-forge",
  "skill-forge-aggregate",
  "skill-forge-feedback",
  "skill-forge-dismiss",
  "skill-curation",
  "skill-doctor",
  "skill-rollback",
  "skill-improvements",
  "skill-improvements:list",
  "skill-improvements:resolve",
  "gardener-run",
  "skill-validate",
  "skill-merge",
  "skill-install",
  "sources",
  "vault",
  "vault:connect",
  "vault:sync",
  "vault:status",
  "vault:export",
  "vault-connect",
  "vault-sync",
  "vault-status",
  "vault-export",
  "integrations",
  "catalog",
  "mcp:serve",
  "register-mcp",
  "mcp-tools",
  "mcp-tool-pin",
  "mcp-tool-unpin",
  "enable-connector",
  "extensions",
  "extensions:catalog",
  "extensions:install",
  "extensions:disable",
  "extensions:bind",
  "extensions:activate",
  "extensions:readiness",
  "extensions-catalog",
  "extensions-install",
  "extensions-disable",
  "extensions-bind",
  "extensions-activate",
  "extensions-readiness",
  "add-skill",
  "members",
  "invite-member",
  "activate-member",
  "change-role",
  "disable-member",
  "seats",
  "projects",
  "elevation",
  "elevation-grant",
  "elevation-revoke",
  "create-project",
  "rename-project",
  "hooks",
  "hooks:count",
  "hook-start",
  "hook-prompt",
  "hook-pretool",
  "hook-permission-request",
  "hook-posttool",
  "hook-stop",
  "hook-session-end",
  "hook-precompact",
  "hook-subagent-start",
  "hook-subagent-stop",
  "hook-postcompact",
  "encryption",
  "encrypt",
  "decrypt",
  "context-stats",
  "roi",
  "health",
  "adoption",
  "metrics:snapshot",
  "metrics:trend",
  "metrics:guard",
  "janitor",
  "skills-adoption"
];

export interface CliFlagSummary {
  name: string;
  char?: string;
  aliases?: string[];
  description?: string;
  default?: unknown;
}

/**
 * Per-command help detail for handler-routed verbs that have their own subcommands/syntax (no
 * oclif command class, so `hub <verb> --help` otherwise fell through to the full global flag dump —
 * dogfood: an agent recovering from the SessionStart scratchpad instruction got ~350 flags instead
 * of the scratchpad syntax). Keyed by the top-level command; the renderer shows the synopsis +
 * subcommands + examples and points at `hub --help` for the shared flag set instead of dumping it.
 * Extend this map as other multi-subverb commands need real help.
 */
const VAULT_STATUS_HEALTH_NOTE =
  "--health adds counts and fixed skip-reason codes for the last synced snapshot; it reads no local file and writes nothing. " +
  "Only active notes the calling actor may read are counted, so a link to a note that actor cannot read counts as unresolved.";

export interface CommandHelpDetail {
  synopsis: string;
  subcommands?: Array<{ name: string; description: string }>;
  examples?: string[];
  notes?: string[];
  /** Exact global-catalog flag names that belong in this verb's scoped help. */
  flagNames?: string[];
}

function localValidationHelp(command: keyof typeof localCliCommandSpecs): CommandHelpDetail {
  const spec = localCliCommandSpecs[command];
  if (!spec) throw new Error(`Missing local CLI command spec for ${command}.`);
  return {
    synopsis: spec.synopsis,
    examples: [...spec.examples],
    ...(spec.notes ? { notes: [...spec.notes] } : {}),
    flagNames: [...spec.helpFlags]
  };
}

const benchCycleHelpDetail: CommandHelpDetail = {
  synopsis:
    "Run or resume one deterministic W0 self-improvement cycle. The runner selects one static candidate, executes L0/L1/frame/L2 gates under hard caps, and parks only when verified evidence creates one pending incumbent approval.",
  subcommands: [
    { name: "run", description: "Run or hash-resume a cycle. Lock contention exits 5 without starting bench work." }
  ],
  examples: [
    "hub bench-cycle run --cycleId w0-2026-08-23 --json",
    "hub bench-cycle run --cycleId w0-2026-08-23 --maxCellStarts 400 --maxTotalTokens 4000000 --wallClockSeconds 14400 --json"
  ],
  notes: [
    "Candidate manifests default to fleets/self-improve-tuning/candidates; cycle ledgers and fixed evidence artifacts default to fleets/self-improve-tuning/cycles.",
    "The 240-cell default covers the current v10 discovery run. A v10 pass conditionally starts battery-v1 confirmation and needs a larger explicit --maxCellStarts cap.",
    "The command runs live L2 cells. A failed cheap gate stops before agent spend; a pending incumbent approval is never auto-decided."
  ],
  flagNames: [
    "cycleId", "cyclesRoot", "candidates", "codeVersion", "nextCycleNotes",
    "corpus", "battery", "reps", "seed", "concurrency", "adapter", "model",
    "maxCellStarts", "maxTotalTokens", "wallClockSeconds",
    "workspace", "project", "actor", "surface", "json"
  ]
};

/**
 * W-41-9 / ruling D-5: the seven folded bench verbs need REAL descriptions, and
 * `scripts/gen-cli-reference.mjs` only ever sees a synopsis that is a string literal inside an
 * object literal — an entry whose value is an identifier (`benchCycleHelpDetail`) renders as a
 * blank row. So the reusable parts live in a `synopsis`-less body that each alias spells with
 * `{ ...body, synopsis: "…" }`, and `cli-registry-side-effects.test.ts` pins the two spellings of
 * every alias pair to identical help so they cannot drift apart.
 */
const benchStageCandidateHelpBody: Omit<CommandHelpDetail, "synopsis"> = {
  examples: [
    "hub bench-stage-candidate --cycleId w0-2026-08-23 --manifest fleets/self-improve-tuning/candidates/ctx-v5.json --json"
  ],
  notes: [
    "The target scope is fixed to l2BenchWorkspaceId(\"hub-candidate\"); there is no --candidateWorkspace/--targetWorkspace option and naming one is refused by name rather than silently ignored.",
    "Re-staging the same cycle id and manifest hash returns the existing override instead of minting a second one; a different manifest for the same cycle supersedes the previous revision.",
    "Requires an actor with write permission in the bound workspace, and writes a hub_bench_stage_candidate receipt plus a resource version."
  ],
  flagNames: ["cycleId", "manifest", "workspace", "project", "actor", "surface", "json"]
};

const benchL2FrameReportHelpBody: Omit<CommandHelpDetail, "synopsis"> = {
  examples: [
    "hub bench-l2 frame-report --arm hub-incumbent --json",
    "hub bench-l2 frame-report --arm hub-candidate --battery packages/bench/battery/v10 --out .bench/frame-candidate.json --json"
  ],
  notes: [
    "--arm names exactly one hubful arm (hub-incumbent or hub-candidate); the battery defaults to packages/bench/battery/v10.",
    "--file supplies per-arm tuning overrides and is refused unless it names the arm actually being run.",
    "--out writes the report JSON that `hub bench-l2 promotion-record` and `hub bench-cycle run` consume."
  ],
  flagNames: ["arm", "battery", "file", "out", "workspace", "project", "actor", "surface", "json"]
};

const benchL2PromotionRecordHelpBody: Omit<CommandHelpDetail, "synopsis"> = {
  examples: [
    "hub bench-l2 promotion-record --file .bench/joined-evidence.json --json",
    "hub bench-l2 promotion-record --file .bench/joined-evidence.json --reportPath .bench/promotion-record.json --json"
  ],
  notes: [
    "--file is required and must be an object carrying an `l2Report` object; anything else is refused before a record is built.",
    "--reportPath writes the record to disk (creating parent directories); without it the record is returned only.",
    "Promotion stays a human decision: this verb never approves, activates, or supersedes a tuning override."
  ],
  flagNames: ["file", "reportPath", "workspace", "project", "actor", "surface", "json"]
};

export const commandHelpDetails: Record<string, CommandHelpDetail> = {
  "trigger-register": {
    synopsis: "Register a scoped trigger for a provider event, with optional target tool and safe configuration.",
    examples: ["hub trigger-register --sourceProvider <provider> --sourceEvent <event-name> --targetToolName <tool-name> --json"],
    notes: [
      "One governed hub.register_trigger call: the first run returns needs_approval and exits 1 with nothing written; after approval, re-run with --approvalId <approvalId> (or `hub invocation-resume --handle <resumeHandle>`). Exit 0 only when the trigger was registered. The owner is the acting actor's workspace member: --ownerId is only a confirmation, and any other value is refused before an approval is requested."
    ],
    flagNames: ["sourceProvider", "sourceEvent", "ownerId", "surface", "triggerKind", "triggerManagedBy", "triggerStatus", "name", "title", "description", "codePath", "codeSymbol", "codeVersion", "targetToolName", "tool", "input", "approvalId", "json"]
  },
  "schedules-create": {
    synopsis: "Create a workflow schedule for a tool, workflow, recipe, operation, or janitor; nextRunAt is required.",
    examples: ["hub schedules-create --name <schedule-name> --targetKind tool --targetToolName <tool-name> --nextRunAt 2026-10-10T00:00:00Z --intervalMinutes 60 --json"],
    notes: ["Janitor schedules require explicit --scope workspace from a bound project approval context and use governed creation. Workspace scope is reserved for janitor schedules; other targets use the resolved project scope."],
    flagNames: ["title", "name", "description", "targetKind", "targetRecipe", "resourceId", "slug", "targetToolName", "tool", "targetWorkflow", "targetOperation", "input", "config", "intervalMinutes", "timezone", "nextRunAt", "idempotencyKey", "metadata", "surface", "scope", "json"]
  },
  "schedules:create": {
    synopsis: "Create a workflow schedule for a tool, workflow, recipe, operation, or janitor; nextRunAt is required.",
    examples: ["hub schedules create --name <schedule-name> --targetKind tool --targetToolName <tool-name> --nextRunAt 2026-10-10T00:00:00Z --intervalMinutes 60 --json"],
    notes: ["Janitor schedules require explicit --scope workspace from a bound project approval context and use governed creation. Workspace scope is reserved for janitor schedules; other targets use the resolved project scope."],
    flagNames: ["title", "name", "description", "targetKind", "targetRecipe", "resourceId", "slug", "targetToolName", "tool", "targetWorkflow", "targetOperation", "input", "config", "intervalMinutes", "timezone", "nextRunAt", "idempotencyKey", "metadata", "surface", "scope", "json"]
  },
  "acp": {
    synopsis: "Create a scoped ACP capability descriptor for an agent surface.",
    examples: ["hub acp --json"],
    flagNames: ["surface", "session", "runId", "idempotencyKey", "metadata", "json"]
  },
  "acp-descriptor": {
    synopsis: "Create a scoped ACP capability descriptor for an agent surface.",
    examples: ["hub acp-descriptor --json"],
    flagNames: ["surface", "session", "runId", "idempotencyKey", "metadata", "json"]
  },
  "acp:descriptor": {
    synopsis: "Create a scoped ACP capability descriptor for an agent surface.",
    examples: ["hub acp descriptor --json"],
    flagNames: ["surface", "session", "runId", "idempotencyKey", "metadata", "json"]
  },
  "acp-invoke": {
    synopsis: "Invoke a tool through a scoped ACP session and governed execution.",
    examples: ["hub acp-invoke --acpSessionId <session-id> --targetToolName <tool-name> --json"],
    flagNames: ["acpSessionId", "resourceId", "targetToolName", "tool", "name", "surface", "input", "approvalId", "idempotencyKey", "json"]
  },
  "acp:invoke": {
    synopsis: "Invoke a tool through a scoped ACP session and governed execution.",
    examples: ["hub acp invoke --acpSessionId <session-id> --targetToolName <tool-name> --json"],
    flagNames: ["acpSessionId", "resourceId", "targetToolName", "tool", "name", "surface", "input", "approvalId", "idempotencyKey", "json"]
  },
  "acp-session": {
    synopsis: "Create an ACP session with provider adapter, claims, and MCP descriptors.",
    examples: ["hub acp-session --json"],
    flagNames: ["providerMcpServers", "surface", "session", "runId", "providerAdapter", "providerClaims", "idempotencyKey", "metadata", "json"]
  },
  "acp:session": {
    synopsis: "Create an ACP session with provider adapter, claims, and MCP descriptors.",
    examples: ["hub acp session --json"],
    flagNames: ["providerMcpServers", "surface", "session", "runId", "providerAdapter", "providerClaims", "idempotencyKey", "metadata", "json"]
  },
  "bench-frontend-report": {
    synopsis: "Summarize frontend latency spans for a session or run.",
    examples: ["hub bench-frontend-report --runId <run-id> --json"],
    flagNames: ["session", "runId", "since", "limit", "json"]
  },
  "bench-frontend-run": {
    synopsis: "Measure frontend routes and optional API probes; dry run returns the probe plan.",
    examples: ["hub bench-frontend-run --dryRun --json"],
    flagNames: ["surface", "reps", "routeFilter", "routeLimit", "profiles", "viewport", "noApiProbes", "apiProbeLimit", "dryRun", "cacheMode", "startWeb", "baseUrl", "webMode", "runId", "marketingUrl", "browserPath", "headful", "port", "reportPath", "json"]
  },
  "bench-l2": {
    synopsis: "Show L2 battery commands and their dry-run defaults.",
    examples: ["hub bench-l2 --json"],
    flagNames: ["json"]
  },
  "bench-l2-knob-sweep": {
    synopsis: "Plan or run a declared L2 tuning knob grid against a battery.",
    examples: ["hub bench-l2-knob-sweep --file <grid-file> --json"],
    flagNames: ["battery", "file", "seed", "live", "surface", "out", "concurrency", "json"]
  },
  "bench-l2:knob-sweep": {
    synopsis: "Plan or run a declared L2 tuning knob grid against a battery.",
    examples: ["hub bench-l2 knob-sweep --file <grid-file> --json"],
    flagNames: ["battery", "file", "seed", "live", "surface", "out", "concurrency", "json"]
  },
  "bench-l2-paired-battery": {
    synopsis: "Compare baseline and frame reports as a paired L2 battery.",
    examples: ["hub bench-l2-paired-battery --baselineReport <file> --frameReport <file> --json"],
    flagNames: ["baselineReport", "frameReport", "battery", "out", "json"]
  },
  "bench-l2:paired-battery": {
    synopsis: "Compare baseline and frame reports as a paired L2 battery.",
    examples: ["hub bench-l2 paired-battery --baselineReport <file> --frameReport <file> --json"],
    flagNames: ["baselineReport", "frameReport", "battery", "out", "json"]
  },
  "bench-l2-report": {
    synopsis: "Build an L2 experiment report from recorded run events.",
    examples: ["hub bench-l2-report --runId <run-id> --json"],
    flagNames: ["runId", "battery", "seed", "proposePromotion", "reportPath", "json"]
  },
  "bench-l2:report": {
    synopsis: "Build an L2 experiment report from recorded run events.",
    examples: ["hub bench-l2 report --runId <run-id> --json"],
    flagNames: ["runId", "battery", "seed", "proposePromotion", "reportPath", "json"]
  },
  "bench-l2-run": {
    synopsis: "Plan L2 battery cells; live execution runs the configured agent adapter.",
    examples: ["hub bench-l2-run --json"],
    flagNames: ["battery", "arms", "file", "reps", "seed", "concurrency", "adapter", "model", "runId", "live", "surface", "proposePromotion", "reportPath", "json"]
  },
  "bench-l2:run": {
    synopsis: "Plan L2 battery cells; live execution runs the configured agent adapter.",
    examples: ["hub bench-l2 run --json"],
    flagNames: ["battery", "arms", "file", "reps", "seed", "concurrency", "adapter", "model", "runId", "live", "surface", "proposePromotion", "reportPath", "json"]
  },
  "bench-l2-seed": {
    synopsis: "Seed an L2 battery and optional candidate tuning overrides.",
    examples: ["hub bench-l2-seed --json"],
    flagNames: ["battery", "candidateOverride", "surface", "arms", "reps", "seed", "nextRunAt", "json"]
  },
  "bench-l2:seed": {
    synopsis: "Seed an L2 battery and optional candidate tuning overrides.",
    examples: ["hub bench-l2 seed --json"],
    flagNames: ["battery", "candidateOverride", "surface", "arms", "reps", "seed", "nextRunAt", "json"]
  },
  "bench-latency-overhead": {
    synopsis: "Report latency overhead grouped by recorded span category.",
    examples: ["hub bench-latency-overhead --json"],
    flagNames: ["limit", "json"]
  },
  "bench-latency-report": {
    synopsis: "Report recorded latency spans by trace, session, and time window.",
    examples: ["hub bench-latency-report --json"],
    flagNames: ["trace", "session", "since", "limit", "json"]
  },
  "bench-latency-run": {
    synopsis: "Run latency scenarios and record their spans and readout.",
    examples: ["hub bench-latency-run --json"],
    flagNames: ["surface", "suite", "reps", "runId", "baseUrl", "marketingUrl", "browserPath", "headful", "startWeb", "port", "routeLimit", "routeFilter", "cacheMode", "viewport", "profiles", "noApiProbes", "apiProbeLimit", "webMode", "reportPath", "json"]
  },
  "bench-run": {
    synopsis: "Run the offline golden corpus. Exit codes: 0 pass, 1 fail, 4 insufficient coverage; candidate pair mode uses 0/3/4.",
    examples: ["hub bench-run --json"],
    flagNames: ["corpus", "candidateOverride", "cycleId", "out", "session", "json"]
  },
  "catalog": {
    synopsis: "Inspect connector marketplace posture, connected apps, and imported tools.",
    examples: ["hub catalog --json"],
    flagNames: ["json"]
  },
  "enable-connector": {
    synopsis: "Enable a connector after scoped preflight, optionally creating a provider authorization link.",
    examples: ["hub enable-connector --name <app-slug> --json"],
    flagNames: ["provider", "name", "toolSlug", "risk", "toolManifest", "description", "providerConnectionId", "credentialRef", "authConfigId", "query", "maxItems", "callbackUrl", "json"]
  },
  "extensions-activate": {
    synopsis: "Activate an extension binding for the current project and session.",
    examples: ["hub extensions-activate --bindingId <binding-id> --json"],
    flagNames: ["bindingId", "surface", "session", "metadata", "json"]
  },
  "extensions:activate": {
    synopsis: "Activate an extension binding for the current project and session.",
    examples: ["hub extensions activate --bindingId <binding-id> --json"],
    flagNames: ["bindingId", "surface", "session", "metadata", "json"]
  },
  "extensions-bind": {
    synopsis: "Bind an installed extension tool to the current project.",
    examples: ["hub extensions-bind --installId <install-id> --toolSlug <tool-slug> --json"],
    flagNames: ["installId", "toolSlug", "allowedSurfaces", "metadata", "json"]
  },
  "extensions:bind": {
    synopsis: "Bind an installed extension tool to the current project.",
    examples: ["hub extensions bind --installId <install-id> --toolSlug <tool-slug> --json"],
    flagNames: ["installId", "toolSlug", "allowedSurfaces", "metadata", "json"]
  },
  "extensions-catalog": {
    synopsis: "List extension catalog entries, installs, project bindings, and activations.",
    examples: ["hub extensions-catalog --json"],
    flagNames: ["json"]
  },
  "extensions:catalog": {
    synopsis: "List extension catalog entries, installs, project bindings, and activations.",
    examples: ["hub extensions catalog --json"],
    flagNames: ["json"]
  },
  "extensions-disable": {
    synopsis: "Disable an installed workspace extension.",
    examples: ["hub extensions-disable --installId <install-id> --json"],
    flagNames: ["installId", "json"]
  },
  "extensions:disable": {
    synopsis: "Disable an installed workspace extension.",
    examples: ["hub extensions disable --installId <install-id> --json"],
    flagNames: ["installId", "json"]
  },
  "extensions-install": {
    synopsis: "Install a catalog extension with credential references and configuration.",
    examples: ["hub extensions-install --catalogEntryId <catalog-id> --json"],
    flagNames: ["catalogEntryId", "credentialRefs", "config", "metadata", "json"]
  },
  "extensions:install": {
    synopsis: "Install a catalog extension with credential references and configuration.",
    examples: ["hub extensions install --catalogEntryId <catalog-id> --json"],
    flagNames: ["catalogEntryId", "credentialRefs", "config", "metadata", "json"]
  },
  "extensions-readiness": {
    synopsis: "Inspect extension readiness for the resolved scope.",
    examples: ["hub extensions-readiness --json"],
    flagNames: ["json"]
  },
  "extensions:readiness": {
    synopsis: "Inspect extension readiness for the resolved scope.",
    examples: ["hub extensions readiness --json"],
    flagNames: ["json"]
  },
  "external-mcp-posture": {
    synopsis: "Operator: set direct external MCP posture to ask or deny-rewrite.",
    examples: ["hub external-mcp-posture ask --json"],
    flagNames: ["json"]
  },
  "inbound-event": {
    synopsis: "Record an inbound provider event; dispatch optionally creates a claimable target task.",
    examples: ["hub inbound-event --sourceProvider <provider> --sourceEvent <event-name> --json"],
    flagNames: ["sourceProvider", "surface", "sourceEvent", "content", "input", "triggerId", "externalEventId", "idempotencyKey", "inboundStatus", "dispatch", "json"]
  },
  "inbound-events": {
    synopsis: "List inbound events by provider, trigger, status, or orphaned state.",
    examples: ["hub inbound-events --json"],
    flagNames: ["triggerId", "sourceProvider", "sourceEvent", "inboundStatus", "orphaned", "limit", "json"]
  },
  "integrations": {
    synopsis: "List scoped connector integrations and their imported tools.",
    examples: ["hub integrations --json"],
    flagNames: ["json"]
  },
  "mcp-tools": {
    synopsis: "Inspect a registered MCP connection or import its exposed tools.",
    examples: ["hub mcp-tools --connection <connection-id> --json"],
    flagNames: ["connection", "import", "json"]
  },
  "mcp:serve": {
    synopsis: "Start the hub MCP server on stdio.",
    examples: ["hub mcp serve --json"],
    flagNames: ["json"]
  },
  "metrics:guard": {
    synopsis: "Detect metric regressions and record attributed scratchpad evidence.",
    examples: ["hub metrics guard --json"],
    flagNames: ["benchDrop", "healthDrop", "threshold", "surface", "json"]
  },
  "metrics:snapshot": {
    synopsis: "Freeze computed metric projections; dry run reports the proposed snapshot batch.",
    examples: ["hub metrics snapshot --dryRun --json"],
    flagNames: ["source", "now", "days", "codeVersion", "runId", "dryRun", "json"]
  },
  "metrics:trend": {
    synopsis: "Read a metric trend over a bounded window.",
    examples: ["hub metrics trend --metric <metric-key> --json"],
    flagNames: ["metric", "dim", "window", "limit", "json"]
  },
  "operation:brief": {
    synopsis: "Compile the current operation brief, including its linked evidence and open cycle.",
    examples: ["hub operation brief --operation <operation-ref> --json"],
    flagNames: ["operation", "resourceId", "limit", "json"]
  },
  "operation:create": {
    synopsis: "Create a governed operation with objectives, KPIs, and linked resources.",
    examples: ["hub operation create --name <name> --json"],
    flagNames: ["name", "slug", "objective", "status", "kpis", "goal", "recipe", "playbookSkill", "documentId", "scheduleId", "sourceReceipt", "metadata", "json"]
  },
  "operation:cycle-abandon": {
    synopsis: "Abandon an operation cycle with an optional recorded reason.",
    examples: ["hub operation cycle-abandon --cycleId <cycle-id> --json"],
    flagNames: ["cycleId", "resourceId", "reason", "json"]
  },
  "operation:cycle-close": {
    synopsis: "Close an operation cycle with outcome summary and optional reported KPIs.",
    examples: ["hub operation cycle-close --cycleId <cycle-id> --summary <summary> --json"],
    flagNames: ["cycleId", "resourceId", "summary", "nextCycleNotes", "reportedKpis", "json"]
  },
  "operation:cycle-open": {
    synopsis: "Open a governed operation cycle with optional actor and time-window assignment.",
    examples: ["hub operation cycle-open --operation <operation-ref> --json"],
    flagNames: ["operation", "resourceId", "targetActor", "scheduleId", "intervalMinutes", "windowStart", "windowEnd", "idempotencyKey", "json"]
  },
  "operation:link-dataset": {
    synopsis: "Link a structured dataset to a governed operation.",
    examples: ["hub operation link-dataset --operation <operation-ref> --dataset <dataset-ref> --json"],
    flagNames: ["operation", "resourceId", "dataset", "role", "json"]
  },
  "operation:set-status": {
    synopsis: "Set a governed operation's lifecycle status.",
    examples: ["hub operation set-status --operation <operation-ref> --status active --json"],
    flagNames: ["operation", "resourceId", "status", "json"]
  },
  "operation:update": {
    synopsis: "Update a governed operation's objectives, KPIs, and resource links.",
    examples: ["hub operation update --operation <operation-ref> --name <name> --json"],
    flagNames: ["operation", "resourceId", "name", "objective", "kpis", "goal", "recipe", "playbookSkill", "documentId", "scheduleId", "metadata", "json"]
  },
  "operations": {
    synopsis: "List scoped operations and their open cycles.",
    examples: ["hub operations --json"],
    flagNames: ["limit", "json"]
  },
  "recipes": {
    synopsis: "List scoped recipes, current versions, and readiness summaries.",
    examples: ["hub recipes --json"],
    flagNames: ["surface", "json"]
  },
  "recipes-list": {
    synopsis: "List scoped recipes, current versions, and readiness summaries.",
    examples: ["hub recipes-list --json"],
    flagNames: ["surface", "json"]
  },
  "recipes:list": {
    synopsis: "List scoped recipes, current versions, and readiness summaries.",
    examples: ["hub recipes list --json"],
    flagNames: ["surface", "json"]
  },
  "recipes-export": {
    synopsis: "Export a recipe version as a portable JSON or YAML manifest.",
    examples: ["hub recipes-export --slug <recipe-slug> --json"],
    flagNames: ["resourceId", "slug", "name", "parentVersion", "format", "json"]
  },
  "recipes:export": {
    synopsis: "Export a recipe version as a portable JSON or YAML manifest.",
    examples: ["hub recipes export --slug <recipe-slug> --json"],
    flagNames: ["resourceId", "slug", "name", "parentVersion", "format", "json"]
  },
  "recipes-import": {
    synopsis: "Import a recipe manifest, optionally publishing its version.",
    examples: ["hub recipes-import --path <manifest-file> --json"],
    flagNames: ["path", "input", "content", "format", "resourceId", "publish", "json"]
  },
  "recipes:import": {
    synopsis: "Import a recipe manifest, optionally publishing its version.",
    examples: ["hub recipes import --path <manifest-file> --json"],
    flagNames: ["path", "input", "content", "format", "resourceId", "publish", "json"]
  },
  "recipes-plan-run": {
    synopsis: "Plan a recipe run with scoped readiness and parameter checks.",
    examples: ["hub recipes-plan-run --slug <recipe-slug> --json"],
    flagNames: ["surface", "session", "resourceId", "slug", "name", "parentVersion", "input", "idempotencyKey", "json"]
  },
  "recipes:plan-run": {
    synopsis: "Plan a recipe run with scoped readiness and parameter checks.",
    examples: ["hub recipes plan-run --slug <recipe-slug> --json"],
    flagNames: ["surface", "session", "resourceId", "slug", "name", "parentVersion", "input", "idempotencyKey", "json"]
  },
  "recipes-show": {
    synopsis: "Read a scoped recipe version and its readiness.",
    examples: ["hub recipes-show --slug <recipe-slug> --json"],
    flagNames: ["resourceId", "slug", "name", "parentVersion", "surface", "json"]
  },
  "recipes:show": {
    synopsis: "Read a scoped recipe version and its readiness.",
    examples: ["hub recipes show --slug <recipe-slug> --json"],
    flagNames: ["resourceId", "slug", "name", "parentVersion", "surface", "json"]
  },
  "recipes-validate": {
    synopsis: "Validate a recipe manifest from a file or inline content.",
    examples: ["hub recipes-validate --path <manifest-file> --json"],
    flagNames: ["path", "input", "content", "format", "json"]
  },
  "recipes:validate": {
    synopsis: "Validate a recipe manifest from a file or inline content.",
    examples: ["hub recipes validate --path <manifest-file> --json"],
    flagNames: ["path", "input", "content", "format", "json"]
  },
  "register-mcp": {
    synopsis: "Register an MCP connection and optionally import its tools.",
    examples: ["hub register-mcp --name <name> --endpoint <endpoint> --json"],
    flagNames: ["name", "transport", "endpoint", "credentialRef", "importTools", "json"]
  },
  "schedules": {
    synopsis: "List scoped workflow schedules and recent tasks.",
    subcommands: [
      { name: "list", description: "List scoped schedules and recent tasks." },
      { name: "create", description: "Create a workflow schedule." },
      { name: "pause", description: "Pause a schedule." },
      { name: "run-now", description: "Materialize a schedule immediately." },
      { name: "due", description: "Materialize due schedules." }
    ],
    examples: ["hub schedules --json"],
    flagNames: ["status", "limit", "json"]
  },
  "schedules-list": {
    synopsis: "List scoped workflow schedules and recent tasks.",
    examples: ["hub schedules-list --json"],
    flagNames: ["status", "limit", "json"]
  },
  "schedules:list": {
    synopsis: "List scoped workflow schedules and recent tasks.",
    examples: ["hub schedules list --json"],
    flagNames: ["status", "limit", "json"]
  },
  "schedules-due": {
    synopsis: "Materialize due workflow schedules as tasks for the selected surface.",
    examples: ["hub schedules-due --json"],
    flagNames: ["surface", "nextRunAt", "json"]
  },
  "schedules:due": {
    synopsis: "Materialize due workflow schedules as tasks for the selected surface.",
    examples: ["hub schedules due --json"],
    flagNames: ["surface", "nextRunAt", "json"]
  },
  "schedules-pause": {
    synopsis: "Pause a workflow schedule, or resume it with --status active (supported: active, paused).",
    examples: ["hub schedules-pause --scheduleId <schedule-id> --json"],
    flagNames: ["scheduleId", "resourceId", "status", "json"]
  },
  "schedules:pause": {
    synopsis: "Pause a workflow schedule, or resume it with --status active (supported: active, paused).",
    examples: ["hub schedules pause --scheduleId <schedule-id> --json"],
    flagNames: ["scheduleId", "resourceId", "status", "json"]
  },
  "schedules-run-now": {
    synopsis: "Materialize a workflow schedule immediately with idempotency evidence.",
    examples: ["hub schedules-run-now --scheduleId <schedule-id> --json"],
    flagNames: ["scheduleId", "resourceId", "surface", "nextRunAt", "idempotencyKey", "json"]
  },
  "schedules:run-now": {
    synopsis: "Materialize a workflow schedule immediately with idempotency evidence.",
    examples: ["hub schedules run-now --scheduleId <schedule-id> --json"],
    flagNames: ["scheduleId", "resourceId", "surface", "nextRunAt", "idempotencyKey", "json"]
  },
  "templates": {
    synopsis: "List scoped agent templates and their current versions.",
    examples: ["hub templates --json"],
    flagNames: ["json"]
  },
  "templates-list": {
    synopsis: "List scoped agent templates and their current versions.",
    examples: ["hub templates-list --json"],
    flagNames: ["json"]
  },
  "templates:list": {
    synopsis: "List scoped agent templates and their current versions.",
    examples: ["hub templates list --json"],
    flagNames: ["json"]
  },
  "templates-export": {
    synopsis: "Export an agent template version as a portable JSON or YAML manifest.",
    examples: ["hub templates-export --slug <template-slug> --json"],
    flagNames: ["resourceId", "slug", "name", "parentVersion", "format", "json"]
  },
  "templates:export": {
    synopsis: "Export an agent template version as a portable JSON or YAML manifest.",
    examples: ["hub templates export --slug <template-slug> --json"],
    flagNames: ["resourceId", "slug", "name", "parentVersion", "format", "json"]
  },
  "templates-import": {
    synopsis: "Import an agent template manifest, optionally publishing its version.",
    examples: ["hub templates-import --path <manifest-file> --json"],
    flagNames: ["path", "input", "content", "format", "resourceId", "publish", "json"]
  },
  "templates:import": {
    synopsis: "Import an agent template manifest, optionally publishing its version.",
    examples: ["hub templates import --path <manifest-file> --json"],
    flagNames: ["path", "input", "content", "format", "resourceId", "publish", "json"]
  },
  "templates-install": {
    synopsis: "Install an agent template into the current project with supplied credential references.",
    examples: ["hub templates-install --slug <template-slug> --json"],
    flagNames: ["surface", "resourceId", "slug", "name", "parentVersion", "credentials", "email", "json"]
  },
  "templates:install": {
    synopsis: "Install an agent template into the current project with supplied credential references.",
    examples: ["hub templates install --slug <template-slug> --json"],
    flagNames: ["surface", "resourceId", "slug", "name", "parentVersion", "credentials", "email", "json"]
  },
  "templates-plan-install": {
    synopsis: "Plan an agent template installation without applying it.",
    examples: ["hub templates-plan-install --slug <template-slug> --json"],
    flagNames: ["surface", "resourceId", "slug", "name", "parentVersion", "credentials", "json"]
  },
  "templates:plan-install": {
    synopsis: "Plan an agent template installation without applying it.",
    examples: ["hub templates plan-install --slug <template-slug> --json"],
    flagNames: ["surface", "resourceId", "slug", "name", "parentVersion", "credentials", "json"]
  },
  "templates-show": {
    synopsis: "Read an agent template version and the acting seat's installation projection.",
    examples: ["hub templates-show --slug <template-slug> --json"],
    flagNames: ["resourceId", "slug", "name", "parentVersion", "json"]
  },
  "templates:show": {
    synopsis: "Read an agent template version and the acting seat's installation projection.",
    examples: ["hub templates show --slug <template-slug> --json"],
    flagNames: ["resourceId", "slug", "name", "parentVersion", "json"]
  },
  "templates-status": {
    synopsis: "Inspect the scoped installation status of an agent template.",
    examples: ["hub templates-status --slug <template-slug> --json"],
    flagNames: ["resourceId", "slug", "name", "json"]
  },
  "templates:status": {
    synopsis: "Inspect the scoped installation status of an agent template.",
    examples: ["hub templates status --slug <template-slug> --json"],
    flagNames: ["resourceId", "slug", "name", "json"]
  },
  "templates-uninstall": {
    synopsis: "Uninstall an agent template from the current project.",
    examples: ["hub templates-uninstall --slug <template-slug> --json"],
    flagNames: ["surface", "resourceId", "slug", "name", "json"]
  },
  "templates:uninstall": {
    synopsis: "Uninstall an agent template from the current project.",
    examples: ["hub templates uninstall --slug <template-slug> --json"],
    flagNames: ["surface", "resourceId", "slug", "name", "json"]
  },
  "templates-upgrade": {
    synopsis: "Install a newer agent template version into the current project.",
    examples: ["hub templates-upgrade --slug <template-slug> --json"],
    flagNames: ["surface", "resourceId", "slug", "name", "parentVersion", "credentials", "email", "json"]
  },
  "templates:upgrade": {
    synopsis: "Install a newer agent template version into the current project.",
    examples: ["hub templates upgrade --slug <template-slug> --json"],
    flagNames: ["surface", "resourceId", "slug", "name", "parentVersion", "credentials", "email", "json"]
  },
  "templates-validate": {
    synopsis: "Validate an agent template manifest from a file or inline content.",
    examples: ["hub templates-validate --path <manifest-file> --json"],
    flagNames: ["path", "input", "content", "format", "json"]
  },
  "templates:validate": {
    synopsis: "Validate an agent template manifest from a file or inline content.",
    examples: ["hub templates validate --path <manifest-file> --json"],
    flagNames: ["path", "input", "content", "format", "json"]
  },
  "tool": {
    synopsis: "Tool registration family; manual/local executable registration is refused.",
    examples: ["hub tool register --help --json"],
    flagNames: ["json"]
  },
  "tool:register": {
    synopsis: "Refuse manual/local executable tool registration; connect a provider or use a wired native handler instead.",
    examples: ["hub tool register --name <tool-name> --description <description> --json"],
    flagNames: ["name", "tool", "description", "json"]
  },
  "triggers": {
    synopsis: "List trigger registrations by source, kind, status, or manager.",
    examples: ["hub triggers --json"],
    flagNames: ["sourceProvider", "sourceEvent", "triggerStatus", "triggerManagedBy", "triggerKind", "limit", "json"]
  },
  "cache:doctor": {
    synopsis: "Inspect local cache health; repairs require fix and are suppressed by dry run.",
    examples: ["hub cache doctor --json"],
    flagNames: ["homeDir", "projectRoot", "fix", "dryRun", "json"]
  },
  "cache:lifecycle-inspect": {
    synopsis: "Inspect local cache lifecycle state and budget without applying changes.",
    examples: ["hub cache lifecycle-inspect --json"],
    flagNames: ["cacheDir", "projectRoot", "cacheBudgetBytes", "json"]
  },
  "cache:lifecycle-status": {
    synopsis: "Inspect local cache lifecycle state and budget without applying changes.",
    examples: ["hub cache lifecycle-status --json"],
    flagNames: ["cacheDir", "projectRoot", "cacheBudgetBytes", "json"]
  },
  "cache:lifecycle-plan": {
    synopsis: "Write a hash-bound local cache lifecycle plan with an expiry.",
    examples: ["hub cache lifecycle-plan --json"],
    flagNames: ["cacheDir", "projectRoot", "cacheBudgetBytes", "expiresInMinutes", "file", "json"]
  },
  "cache:lifecycle-apply": {
    synopsis: "Apply a validated local cache lifecycle plan using its file and hash.",
    examples: ["hub cache lifecycle-apply --file <plan-file> --planHash <hash> --apply --json"],
    flagNames: ["cacheDir", "projectRoot", "file", "planHash", "apply", "json"]
  },
  "commands": {
    synopsis: "List registered CLI verbs and the shared flag catalog.",
    examples: ["hub commands --json"],
    flagNames: ["json"]
  },
  "diagnostics": {
    synopsis: "Create a support-safe diagnostics bundle, optionally writing it to a local path.",
    examples: ["hub diagnostics --json"],
    flagNames: ["redaction", "homeDir", "surfaces", "surface", "runId", "session", "limit", "bundle", "path", "json"]
  },
  "disconnect": {
    synopsis: "Remove Serai wiring for selected surfaces or the current repository.",
    examples: ["hub disconnect --json"],
    flagNames: ["homeDir", "projectRoot", "surfaces", "surface", "global", "json"]
  },
  "store-backup": {
    synopsis: "Create an online backup of a local SQLite hub store without stopping its writer.",
    examples: ["hub store-backup --source <live.sqlite> --destination <backup.sqlite> --json"],
    flagNames: ["source", "destination", "json"]
  },
  "store-import-supabase": {
    synopsis: "Read a Supabase source into a verified, idempotent SQLite hub file (strict frozen-source checks by default).",
    examples: ["hub store-import-supabase --destination <hub.sqlite> --source-manifest <manifest.json> --json", "hub store-import-supabase --destination <hub.sqlite> --json", "hub store-import-supabase --destination <hub.sqlite> --live-source --accept-operational-churn --json"],
    flagNames: ["destination", "sourceManifest", "liveSource", "acceptOperationalChurn", "liveReadAttempts", "integrityQuarantine", "json"],
    notes: ["Uses explicit SERAI_IMPORT_SUPABASE_URL and SERAI_IMPORT_SUPABASE_READ_KEY. Only GET requests; never changes Supabase or switches the runtime. --source-manifest adds independent complete-source count/hash/exhaustion evidence to frozen imports; repeat the original file when resuming. It cannot accompany --live-source. See docs/SQLITE_SOURCE_MANIFEST.md. --live-source verifies relation cuts separately; --live-read-attempts bounds reads to 2..10 (default 4). --accept-operational-churn additionally accepts only enrollment last_used_at and heartbeat observed_at drift. --integrity-quarantine requires a reviewed source-bound JSON attestation; raw history stays archived and contaminated lineages/checkpoints are withheld. See docs/SQLITE_PRIMARY_STORE.md."]
  },
  "store-verify": {
    synopsis: "Verify an imported SQLite hub's domain counts, archive hashes and receipt chains offline; report any attested integrity quarantine.",
    examples: ["hub store-verify --source <hub.sqlite> --json"],
    flagNames: ["source", "json"],
    notes: ["The imported-store proof reopens the normal runtime and may refresh projections or schema. Use an isolated copy. Use store-inspect for bounded read-only source inspection.", "Incomplete import staging is refused: stop writers or use a restored frozen copy, then resume store-import-supabase with the original destination. This offline check cannot establish parity with a moving source; see docs/SQLITE_PRIMARY_STORE.md."]
  },
  "store-inspect": {
    synopsis: "Inspect an explicit local SQLite file with bounded reads and no source repair or runtime open.",
    examples: ["hub store-inspect --source <hub.sqlite> --json"],
    flagNames: ["source", "databaseByteBudget", "walByteBudget", "scanByteBudget", "inspectionTimeoutMs", "json"],
    notes: ["Reports missing files, lock evidence, schema support, engine checks and database/WAL growth separately. Active WAL can require an online snapshot before deeper checks. Never switches the backend."]
  },
  "store-recovery-identity": {
    synopsis: "Capture expected recovery identity from a trusted source through isolated verification.",
    examples: ["hub store-recovery-identity --source <hub.sqlite> --destination <identity.json> --recovery-seed empty --json"],
    flagNames: ["source", "destination", "recoverySeed", "seedFile", "snapshotSha256", "snapshotBytes", "json"],
    notes: ["Capture from the independently trusted original store before failure. Requires --recovery-seed empty or --seed-file with the exact historical seed. The new identity file is private and never replaces an existing name."]
  },
  "store-restore-rehearse": {
    synopsis: "Prove application recovery on isolated copies and publish a clean new restore candidate.",
    examples: ["hub store-restore-rehearse --source <backup.sqlite> --destination <candidate.sqlite> --identity-file <identity.json> --recovery-seed empty --json"],
    flagNames: ["source", "destination", "identityFile", "recoverySeed", "seedFile", "custodyFile", "snapshotSha256", "snapshotBytes", "json"],
    notes: ["Requires independently captured identity and the exact seed. Reuses imported-store verification where applicable. Drill writes stay in a disposable copy; the candidate is never selected as the runtime. Custody declarations are not cryptographic proof."]
  },
  "store-backup-policy": {
    synopsis: "Run an explicit backup policy or inspect freshness, usable generations and disk budget.",
    examples: [
      "hub store-backup-policy --action run --policy-file <policy.json> --identity-file <identity.json> --source <hub.sqlite> --recovery-seed empty --runtime-version <commit-sha> --json",
      "hub store-backup-policy --action status --policy-file <policy.json> --identity-file <identity.json> --json"
    ],
    flagNames: ["action", "policyFile", "identityFile", "source", "recoverySeed", "seedFile", "custodyFile", "runtimeVersion", "backupMaxEntries", "backupMaxHashBytes", "json"],
    notes: ["Run creates and proves a new online snapshot before retaining owned generations. Status only reads and rehashes evidence; it does not run a fresh recovery drill or delete files. No schedule is installed. See docs/SQLITE_LOCAL_RECOVERY.md for policy fields and evidence limits."]
  },
  "store-migrate": {
    synopsis: "Migrate a JSONL store declared to use the empty seed into a new SQLite target.",
    examples: [
      "hub store-migrate --source <store.jsonl> --destination <store.sqlite> --migration-seed empty --json",
      "hub store-migrate --source <store.jsonl> --destination <store.sqlite> --migration-seed empty --dryRun --json"
    ],
    flagNames: ["source", "destination", "migrationSeed", "dryRun", "force", "json"],
    notes: [
      "--dryRun validates and counts the source, writes nothing, and reports targetExists: true means a real run would need --force.",
      "A destination that already exists is refused. --force moves that store file and its WAL into a quarantine directory beside it and then publishes the migrated store; nothing is deleted. Only a regular file is replaced: a symbolic link or a directory at the destination is refused, and so is a store that still has a writer."
    ]
  },
  "fleet:attend": {
    synopsis: "Wait for conductor attention items until a bounded TTL, optionally suppressing seen items.",
    examples: ["hub fleet attend --manifest <manifest-file> --json"],
    flagNames: ["manifest", "ttlMinutes", "seen", "json"]
  },
  "fleet:collect": {
    synopsis: "Collect remote lane commits and fetch their refs; unsettled lanes are excluded by default.",
    examples: ["hub fleet collect --host <host-name> --manifest <manifest-file> --json"],
    flagNames: ["host", "manifest", "includeUnsettled", "projectRoot", "json"]
  },
  "fleet:conductor-daemon": {
    synopsis: "internal: run the fleet conductor daemon spawned by fleet run or resume; do not invoke by hand.",
    examples: ["hub fleet conductor-daemon --help --json"],
    flagNames: ["manifest", "policy", "resume", "program", "json"]
  },
  "fleet:doctor": {
    synopsis: "Inspect fleet resource capacity for the requested or manifested lanes; local only, so it still answers when the hub is unreachable.",
    examples: ["hub fleet doctor --json"],
    flagNames: ["manifest", "limit", "input", "profile", "maxConcurrent", "json"]
  },
  "fleet:halt": {
    synopsis: "Set or clear a conductor halt marker; setting it requires a reason.",
    examples: ["hub fleet halt --manifest <manifest-file> --reason <reason> --json"],
    flagNames: ["manifest", "clear", "reason", "json"]
  },
  "fleet:hosts": {
    synopsis: "List registered remote fleet hosts, optionally checking their reachability.",
    examples: ["hub fleet hosts --json"],
    flagNames: ["projectRoot", "check", "json"]
  },
  "fleet:onboard": {
    synopsis: "Operator: synchronize a remote fleet host, enroll its identity, and verify harness wiring.",
    examples: ["hub fleet onboard --host <host-name> --user <owner-id> --json"],
    flagNames: ["host", "user", "actor", "expiresSeconds", "require", "skipPushCheck", "syncSkills", "projectRoot", "json"]
  },
  "fleet:plan": {
    synopsis: "Plan resource-bounded lanes from a JSON file and write their manifest.",
    examples: ["hub fleet plan --file <lanes-file> --json"],
    flagNames: ["file", "laneRole", "fleetCategory", "input", "baseCommit", "profile", "maxConcurrent", "spawnTemplate", "staggerMs", "model", "reasoning", "tier", "consumer", "styleContract", "session", "surface", "json"]
  },
  "fleet:remote": {
    synopsis: "Forward a fleet command to a registered remote host.",
    examples: ["hub fleet remote --host <host-name> --json -- status"],
    flagNames: ["host", "projectRoot", "json"]
  },
  "fleet:resume": {
    synopsis: "Resume an existing conductor journal using its authoritative lane manifest.",
    examples: ["hub fleet resume --manifest <manifest-file> --json"],
    flagNames: ["manifest", "policy", "cleanup", "foreground", "allowLocalStore", "surface", "json"]
  },
  "fleet:run": {
    synopsis: "Start the fleet conductor from a manifest or an authored program.",
    examples: ["hub fleet run --manifest <manifest-file> --json"],
    flagNames: ["manifest", "program", "projectRoot", "input", "profile", "maxConcurrent", "baseCommit", "surface", "session", "args", "model", "reasoning", "fleetDir", "spawnTemplate", "category", "assignedActor", "policy", "cleanup", "foreground", "allowLocalStore", "json"]
  },
  "fleet:claim": {
    synopsis: "Claim a fleet for a session with an explicit 1–60 minute TTL and declared worktree/base/head metadata.",
    examples: ["hub fleet claim --manifest <manifest-file> --session <session-id> --ttlMinutes 15 --input '{\"worktrees\":[{\"worktreePath\":\"/absolute/worktree\",\"baseCommit\":\"<full-sha>\",\"headCommit\":\"<full-sha>\"}]}' --json"],
    flagNames: ["manifest", "session", "ttlMinutes", "input", "claimGeneration", "json"]
  },
  "fleet:renew": {
    synopsis: "Explicitly renew the matching session owner and generation; no daemon renews claims automatically.",
    examples: ["hub fleet renew --manifest <manifest-file> --session <session-id> --claimGeneration <uuid> --json"],
    flagNames: ["manifest", "session", "claimGeneration", "json"]
  },
  "fleet:release": {
    synopsis: "Release the matching session owner and generation.",
    examples: ["hub fleet release --manifest <manifest-file> --session <session-id> --claimGeneration <uuid> --json"],
    flagNames: ["manifest", "session", "claimGeneration", "json"]
  },
  "fleet:status": {
    synopsis: "Show manifested lane and conductor status, including stale or zombie evidence.",
    examples: ["hub fleet status --json"],
    flagNames: ["manifest", "zombieMinutes", "verbose", "json"]
  },
  "fleet:sync": {
    synopsis: "Operator: synchronize a registered remote fleet host to a verified main commit.",
    examples: ["hub fleet sync --host <host-name> --json"],
    flagNames: ["host", "require", "skipPushCheck", "projectRoot", "json"]
  },
  "goal": {
    synopsis: "Create a goal profile with context weighting and source evidence.",
    examples: ["hub goal --name <goal-name> --json"],
    flagNames: ["global", "name", "description", "content", "anchor", "sourceWeights", "toolBoosts", "skillBoosts", "goalStatus", "sourceReceipt", "json"]
  },
  "goal-link": {
    synopsis: "Link a scoped resource to a goal with an optional relevance boost.",
    examples: ["hub goal-link --goal <goal-id> --resourceKind memory --resourceId <resource-id> --json"],
    flagNames: ["global", "goal", "resourceKind", "resourceId", "boost", "sourceReceipt", "input", "json"]
  },
  "goal-unlink": {
    synopsis: "Unlink a resource from a scoped goal.",
    examples: ["hub goal-unlink --goal <goal-id> --resourceKind memory --resourceId <resource-id> --json"],
    flagNames: ["global", "goal", "resourceKind", "resourceId", "json"]
  },
  "goal-update": {
    synopsis: "Update a goal profile and its context weighting.",
    examples: ["hub goal-update --goal <goal-id> --name <goal-name> --json"],
    flagNames: ["global", "goal", "resourceId", "name", "description", "content", "anchor", "sourceWeights", "toolBoosts", "skillBoosts", "goalStatus", "input", "json"]
  },
  "goals": {
    synopsis: "List scoped goals and optionally read resource links for a selected goal.",
    examples: ["hub goals --json"],
    flagNames: ["goalStatus", "limit", "resourceId", "json"]
  },
  "handoff-load": {
    synopsis: "Load a handoff and record its retrieval evidence for the acting agent.",
    examples: ["hub handoff-load --resourceId <handoff-id> --json"],
    flagNames: ["resourceId", "subject", "session", "surface", "json"]
  },
  "handoff-open": {
    synopsis: "Open a context handoff to an agent or surface; TTL is available only through MCP.",
    examples: ["hub handoff-open --task <task-summary> --json"],
    flagNames: ["content", "session", "targetActor", "targetSurface", "task", "summary", "subject", "description", "sourceReceipt", "fileRef", "blockers", "json"]
  },
  "handoffs": {
    synopsis: "List handoffs in the resolved workspace and project.",
    examples: ["hub handoffs --json"],
    flagNames: ["json"]
  },
  "harness-report": {
    synopsis: "Record an external harness report with optional skill and receipt evidence.",
    examples: ["hub harness-report --reportPath <file> --json"],
    flagNames: ["reportPath", "input", "content", "idempotencyKey", "risk", "loadedSkill", "json"]
  },
  "harness-version": {
    synopsis: "Show the canonical harness version for the repository and installed skill layout.",
    examples: ["hub harness-version --json"],
    flagNames: ["repoRoot", "homeDir", "json"]
  },
  "help": {
    synopsis: "Render global help or scoped help for a command.",
    examples: ["hub help fleet status --json"],
    flagNames: ["json"]
  },
  "hook-permission-request": {
    synopsis: "internal: render a harness permission decision; installed by hub connect, not called by hand.",
    examples: ["hub hook-permission-request --help --json"],
    flagNames: ["harness", "surface", "session", "runId", "taskId", "projectRoot", "tool", "toolInput", "subject", "json"]
  },
  "hook-postcompact": {
    synopsis: "internal: record PostCompact harness context and evidence; installed by hub connect, not called by hand.",
    examples: ["hub hook-postcompact --help --json"],
    flagNames: ["harness", "surface", "session", "runId", "taskId", "projectRoot", "tool", "toolInput", "toolOutput", "content", "subject", "loadedSkill", "skillOutcomes", "task", "taskHint", "goal", "intent", "approvalId", "fanOutGroupId", "subagentSessionId", "json"]
  },
  "hook-posttool": {
    synopsis: "internal: record PostToolUse harness evidence; installed by hub connect, not called by hand.",
    examples: ["hub hook-posttool --help --json"],
    flagNames: ["harness", "surface", "session", "runId", "taskId", "projectRoot", "tool", "toolInput", "toolOutput", "content", "subject", "json"]
  },
  "hook-precompact": {
    synopsis: "internal: capture PreCompact harness context; installed by hub connect, not called by hand.",
    examples: ["hub hook-precompact --help --json"],
    flagNames: ["harness", "surface", "session", "runId", "taskId", "projectRoot", "task", "taskHint", "goal", "intent", "json"]
  },
  "hook-pretool": {
    synopsis: "internal: evaluate PreToolUse harness policy; installed by hub connect, not called by hand.",
    examples: ["hub hook-pretool --help --json"],
    flagNames: ["harness", "surface", "session", "runId", "taskId", "projectRoot", "tool", "toolInput", "subject", "json"]
  },
  "hook-prompt": {
    synopsis: "internal: evaluate UserPromptSubmit harness context; installed by hub connect, not called by hand.",
    examples: ["hub hook-prompt --help --json"],
    flagNames: ["harness", "surface", "session", "runId", "taskId", "projectRoot", "task", "taskHint", "goal", "intent", "json"]
  },
  "hook-start": {
    synopsis: "internal: evaluate SessionStart harness context; installed by hub connect, not called by hand.",
    examples: ["hub hook-start --help --json"],
    flagNames: ["harness", "surface", "session", "runId", "taskId", "projectRoot", "task", "taskHint", "goal", "intent", "json"]
  },
  "hook-subagent-start": {
    synopsis: "internal: record SubagentStart harness context; installed by hub connect, not called by hand.",
    examples: ["hub hook-subagent-start --help --json"],
    flagNames: ["harness", "surface", "session", "runId", "taskId", "projectRoot", "subagentSessionId", "fanOutGroupId", "json"]
  },
  "hook-subagent-stop": {
    synopsis: "internal: record SubagentStop harness context; installed by hub connect, not called by hand.",
    examples: ["hub hook-subagent-stop --help --json"],
    flagNames: ["harness", "surface", "session", "runId", "taskId", "projectRoot", "subagentSessionId", "fanOutGroupId", "json"]
  },
  "import": {
    synopsis: "Plan or apply import of local Claude Code or Codex skills and MCP configuration.",
    examples: ["hub import --surface codex --json"],
    flagNames: ["homeDir", "surface", "skills", "mcp", "apply", "json"]
  },
  "init": {
    synopsis: "Initialize the current repository's Serai project binding and wiring.",
    examples: ["hub init --json"],
    flagNames: ["projectRoot", "homeDir", "force", "global", "project", "name", "json"]
  },
  "lane:artifact": {
    synopsis: "Record a lane artifact summary as delegation progress.",
    examples: ["hub lane artifact --taskId <task-id> --summary <summary> --json"],
    flagNames: ["taskId", "kind", "summary", "content", "surface", "idempotencyKey", "json"]
  },
  "lane:diagnostics": {
    synopsis: "Build scoped completion diagnostics from the trusted lane diff, optionally running the selected checks.",
    examples: ["hub lane diagnostics --json"],
    flagNames: ["projectRoot", "baseCommit", "scope", "json"]
  },
  "lane:done": {
    synopsis: "Complete the bound lane task with its claim and completion evidence.",
    examples: ["hub lane done --taskId <task-id> --summary <summary> --json"],
    flagNames: ["taskId", "input", "summary", "claimToken", "runStatus", "reason", "json"]
  },
  "lane:env": {
    synopsis: "Show lane task, run, fan-out, role, and claim environment assignments.",
    examples: ["hub lane env --json"],
    flagNames: ["taskId", "surface", "runId", "fanOutGroupId", "laneRole", "laneClaims", "json"]
  },
  "lane:note": {
    synopsis: "Record a progress note for the bound lane task.",
    examples: ["hub lane note --taskId <task-id> --note <note> --json"],
    flagNames: ["taskId", "note", "content", "summary", "surface", "idempotencyKey", "json"]
  },
  "lane:status": {
    synopsis: "Read the bound lane task and its delegation record.",
    examples: ["hub lane status --json"],
    flagNames: ["taskId", "noRetry", "json"]
  },
  "latency-report": {
    synopsis: "Report recorded latency spans filtered by trace, session, or time window.",
    examples: ["hub latency-report --json"],
    flagNames: ["trace", "session", "since", "limit", "json"]
  },
  "onboard": {
    synopsis: "Plan or apply installation of Serai harness wiring for a supported surface.",
    examples: ["hub onboard --surface codex --json"],
    flagNames: ["surface", "homeDir", "repoRoot", "force", "apply", "json"]
  },
  "run-cancel": {
    synopsis: "Cancel a durable workflow run with terminal event evidence.",
    examples: ["hub run-cancel --runId <run-id> --json"],
    flagNames: ["runId", "surface", "session", "summary", "content", "input", "receiptId", "approvalId", "contextSnapshotId", "contractHash", "stateHash", "idempotencyKey", "metadata", "json"]
  },
  "run-event": {
    synopsis: "Append an attributed workflow run event.",
    examples: ["hub run-event --runId <run-id> --runEvent <event-type> --json"],
    flagNames: ["runId", "runEvent", "surface", "session", "runStatus", "title", "summary", "input", "payloadRef", "risk", "sensitivity", "tool", "receiptId", "approvalId", "policyDecisionEventId", "hookEventId", "warRoomEventId", "contextSnapshotId", "contractHash", "stateHash", "idempotencyKey", "metadata", "json"]
  },
  "run-fail": {
    synopsis: "Mark a durable workflow run failed with terminal event evidence.",
    examples: ["hub run-fail --runId <run-id> --json"],
    flagNames: ["runId", "surface", "session", "summary", "content", "input", "receiptId", "approvalId", "contextSnapshotId", "contractHash", "stateHash", "idempotencyKey", "metadata", "json"]
  },
  "run-finish": {
    synopsis: "Finish a durable workflow run with terminal event evidence.",
    examples: ["hub run-finish --runId <run-id> --json"],
    flagNames: ["runId", "surface", "session", "summary", "content", "input", "receiptId", "approvalId", "contextSnapshotId", "contractHash", "stateHash", "idempotencyKey", "metadata", "json"]
  },
  "run-timeline": {
    synopsis: "Read a workflow run timeline with optional cursor and scope filters.",
    examples: ["hub run-timeline --json"],
    flagNames: ["runId", "actor", "session", "surface", "sinceSequence", "afterEvent", "limit", "json"]
  },
  "runs": {
    synopsis: "List durable workflow runs by session, surface, or status.",
    examples: ["hub runs --json"],
    flagNames: ["session", "surface", "runStatus", "limit", "json"]
  },
  "runs:reap": {
    synopsis: "Reap orphaned workflow runs; applies unless dryRun is set, and stalled abandonment needs an age bound.",
    examples: ["hub runs reap --dryRun --json"],
    flagNames: ["olderThanHours", "abandonStalled", "surface", "dryRun", "json"]
  },
  "start": {
    synopsis: "Alias of session-start: compile the scoped agent context and contract.",
    examples: ["hub start --json"],
    flagNames: ["surface", "harness", "harnessPreview", "session", "purpose", "goal", "task", "taskHint", "query", "intent", "forceRefresh", "limit", "collectionLimits", "knownStateHash", "noExternalMemory", "memoryMode", "include", "maxFrameTokens", "knownContractHash", "knownAgentFirstHash", "knownFacetHashes", "verbose", "syncSkills", "homeDir", "model", "projectRoot", "json"]
  },
  "sync-daemon": {
    synopsis: "With --ensure: register the current repository and make sure one detached sync daemon is running, then return. Without it: the daemon's own foreground loop, which hub connect and --ensure start for you.",
    examples: ["hub sync-daemon --ensure --json"],
    flagNames: ["ensure", "homeDir", "projectRoot", "surface", "json"]
  },
  "sync-status": {
    synopsis: "Inspect mirror freshness, outbox state, redacted failure-search dead-letter/quarantine counts, and the recorded synchronization verdict.",
    examples: ["hub sync-status --json"],
    flagNames: ["homeDir", "json"]
  },
  "sync-tick": {
    synopsis: "internal: perform one locked outbox drain and mirror refresh for the current repository.",
    examples: ["hub sync-tick --json"],
    flagNames: ["json"]
  },
  "task-claim": {
    synopsis: "Claim a workflow task with a bounded lease.",
    examples: ["hub task-claim --taskId <task-id> --json"],
    flagNames: ["taskId", "resourceId", "surface", "leaseSeconds", "json"]
  },
  "task:ack": {
    synopsis: "Acknowledge a delegation guidance message.",
    examples: ["hub task ack --messageId <message-id> --json"],
    flagNames: ["note", "messageId", "surface", "json"]
  },
  "task:advise": {
    synopsis: "Issue guidance to a delegated task.",
    examples: ["hub task advise --taskId <task-id> --guidance <guidance> --json"],
    flagNames: ["taskId", "guidance", "content", "idempotencyKey", "surface", "metadata", "json"]
  },
  "task:answer": {
    synopsis: "Answer a delegation question by message id.",
    examples: ["hub task answer --messageId <message-id> --answer <answer> --json"],
    flagNames: ["messageId", "answer", "content", "surface", "ownerOverride", "reason", "json"]
  },
  "task:ask": {
    synopsis: "Ask a delegation question; a positive TTL requires a proposed default answer.",
    examples: ["hub task ask --taskId <task-id> --question <question> --json"],
    flagNames: ["taskId", "question", "content", "options", "defaultAnswer", "blocking", "ttlMinutes", "idempotencyKey", "surface", "metadata", "noRetry", "wait", "pollSeconds", "json"]
  },
  "task:brief": {
    synopsis: "Render a bounded delegation brief for a task.",
    examples: ["hub task brief --taskId <task-id> --json"],
    flagNames: ["taskId", "briefTimeoutMs", "ttlMinutes", "json"]
  },
  "task:messages": {
    synopsis: "List delegation questions and guidance in the selected task or run.",
    examples: ["hub task messages --json"],
    flagNames: ["status", "messageKind", "taskId", "limit", "runId", "noRetry", "json"]
  },
  "tasks-list": {
    synopsis: "List workflow tasks assigned to the acting agent, a selected actor, or all actors.",
    examples: ["hub tasks-list --json"],
    flagNames: ["allActors", "assignedActor", "status", "limit", "json"]
  },
  "tasks:list": {
    synopsis: "List workflow tasks assigned to the acting agent, a selected actor, or all actors.",
    examples: ["hub tasks list --json"],
    flagNames: ["allActors", "assignedActor", "status", "limit", "json"]
  },
  "war-room-emit": {
    synopsis: "Emit a project-scoped war-room event with idempotency and evidence references.",
    examples: ["hub war-room-emit --warEventType <event-type> --title <title> --json"],
    flagNames: ["warEventType", "title", "subject", "liveItemKind", "liveItemStatus", "resourceId", "idempotencyKey", "session", "surface", "input", "risk", "receiptId", "payloadRef", "json"]
  },
  "war-room-snapshot": {
    synopsis: "Read a project-scoped, audience-filtered war-room snapshot with an optional delta cursor.",
    examples: ["hub war-room-snapshot --json"],
    flagNames: ["sinceSequence", "maxEvents", "json"]
  },
  "coach": {
    synopsis: "List capability suggestions for the acting seat based on scoped activity.",
    examples: ["hub coach --json"],
    flagNames: ["json"]
  },
  "coach:list": {
    synopsis: "List capability suggestions for the acting seat based on scoped activity.",
    examples: ["hub coach list --json"],
    flagNames: ["json"]
  },
  "coach:adoption": {
    synopsis: "Report teaching adoption and Coach settings for the selected surface.",
    examples: ["hub coach adoption --json"],
    flagNames: ["surface", "json"]
  },
  "coach:dismiss": {
    synopsis: "Dismiss or temporarily snooze a capability suggestion.",
    examples: ["hub coach dismiss --suggestionId <suggestion-key> --json"],
    flagNames: ["suggestionId", "snoozeMinutes", "reason", "json"]
  },
  "coach:off": {
    synopsis: "Disable Coach teaching in the scoped harness profiles.",
    examples: ["hub coach off --json"],
    flagNames: ["targetSurface", "json"]
  },
  "coach:on": {
    synopsis: "Enable Coach teaching in the scoped harness profiles.",
    examples: ["hub coach on --json"],
    flagNames: ["targetSurface", "json"]
  },
  "compaction-artifact": {
    synopsis: "Create a compaction artifact backed by source receipt evidence.",
    examples: ["hub compaction-artifact --sourceReceipt <receipt-id> --json"],
    flagNames: ["sourceReceipt", "surface", "artifactKind", "title", "name", "summary", "subject", "session", "runId", "sourceRunId", "sourceEventIds", "input", "content", "idempotencyKey", "metadata", "json"]
  },
  "context-stats": {
    synopsis: "Report context usage and coverage; optionally record document-injection feedback.",
    examples: ["hub context-stats --json"],
    flagNames: ["sinceHours", "surface", "session", "actor", "recordFeedback", "json"]
  },
  "crew": {
    synopsis: "Show operator seat context, profiles, registrations, and the compiled context stack.",
    examples: ["hub crew --json"],
    flagNames: ["session", "surface", "lifecycle", "limit", "json"]
  },
  "dataset:create": {
    synopsis: "Create a governed structured dataset with a JSON row schema.",
    examples: ["hub dataset create --name <name> --rowSchema <json-schema> --json"],
    flagNames: ["rowSchema", "name", "slug", "description", "dims", "sourceReceipt", "metadata", "json"]
  },
  "dataset:describe": {
    synopsis: "Describe a dataset by id or slug.",
    examples: ["hub dataset describe --dataset <dataset-ref> --json"],
    flagNames: ["dataset", "resourceId", "json"]
  },
  "dataset:ingest": {
    synopsis: "Ingest a governed batch of dataset rows with receipt evidence and idempotency.",
    examples: ["hub dataset ingest --dataset <dataset-ref> --input <json-array> --json"],
    flagNames: ["dataset", "resourceId", "input", "file", "idempotencyKey", "sourceReceipt", "metadata", "json"]
  },
  "dataset:list": {
    synopsis: "List scoped datasets with their schemas and summaries.",
    examples: ["hub dataset list --json"],
    flagNames: ["limit", "json"]
  },
  "datasets": {
    synopsis: "List scoped datasets with their schemas and summaries.",
    examples: ["hub datasets --json"],
    flagNames: ["limit", "json"]
  },
  "dataset:query": {
    synopsis: "Query a dataset using the deterministic structured query DSL.",
    examples: ["hub dataset query --dataset <dataset-ref> --json"],
    flagNames: ["dataset", "resourceId", "input", "query", "file", "json"]
  },
  "dataset:update": {
    synopsis: "Update a governed dataset's name, description, status, or metadata.",
    examples: ["hub dataset update --dataset <dataset-ref> --name <name> --json"],
    flagNames: ["dataset", "resourceId", "name", "description", "status", "metadata", "json"]
  },
  "dataset:void-ingest": {
    synopsis: "Void a dataset ingest batch with an optional reason.",
    examples: ["hub dataset void-ingest --ingestId <ingest-id> --json"],
    flagNames: ["ingestId", "resourceId", "reason", "json"]
  },
  "docs": {
    synopsis: "Document maintenance family: use embed-repair; document CRUD uses documents and document-* verbs.",
    examples: ["hub docs --help --json"],
    flagNames: ["json"]
  },
  "docs-embed-repair": {
    synopsis: "Repair document chunk structure and rebuild missing embeddings.",
    examples: ["hub docs-embed-repair --json"],
    flagNames: ["documentId", "maxDocuments", "batchSize", "maxTokens", "contextSource", "json"]
  },
  "docs:embed-repair": {
    synopsis: "Repair document chunk structure and rebuild missing embeddings.",
    examples: ["hub docs embed-repair --json"],
    flagNames: ["documentId", "maxDocuments", "batchSize", "maxTokens", "contextSource", "json"]
  },
  "document-archive": {
    synopsis: "Archive a revision-tracked document by id.",
    examples: ["hub document-archive --documentId <document-id> --json"],
    flagNames: ["documentId", "resourceId", "parentRevision", "idempotencyKey", "json"]
  },
  "document-backlinks": {
    synopsis: "Read a document's backlinks in the acting seat's scope.",
    examples: ["hub document-backlinks --documentId <document-id> --json"],
    flagNames: ["documentId", "resourceId", "surface", "json"]
  },
  "document-compile": {
    synopsis: "Compile content from a context source into a revision-tracked document.",
    examples: ["hub document-compile --contextSource <source-id> --title <title> --content <body> --json"],
    flagNames: ["contextSource", "name", "title", "content", "contentBase64", "path", "mimeType", "metadata", "rawContentRef", "fileRef", "acceptSecretRisk", "sourceRevision", "sourceChunk", "idempotencyKey", "json"]
  },
  "document-content": {
    synopsis: "Read a document's content, optionally at a parent revision.",
    examples: ["hub document-content --documentId <document-id> --json"],
    flagNames: ["documentId", "resourceId", "surface", "parentRevision", "includeRawRef", "json"]
  },
  "document-context": {
    synopsis: "Retrieve query-relevant chunks from a document.",
    examples: ["hub document-context --documentId <document-id> --query <query> --json"],
    flagNames: ["documentId", "resourceId", "surface", "parentRevision", "query", "task", "maxChunks", "json"]
  },
  "document-create": {
    synopsis: "Create a revision-tracked document with authored content.",
    examples: ["hub document-create --title <title> --content <body> --json"],
    flagNames: ["title", "name", "path", "content", "contentBase64", "fileRef", "rawContentRef", "mimeType", "metadata", "acceptSecretRisk", "contextSource", "documentId", "originPath", "idempotencyKey", "json"]
  },
  "document-edit-lines": {
    synopsis: "Patch an inclusive line range in a revision-tracked document.",
    examples: ["hub document-edit-lines --documentId <document-id> --startLine 1 --endLine 1 --replacementContent <text> --json"],
    flagNames: ["documentId", "resourceId", "startLine", "endLine", "parentRevision", "replacementContent", "replacementContentBase64", "content", "contentBase64", "metadata", "idempotencyKey", "json"]
  },
  "document-gardener": {
    synopsis: "Plan maintenance for stale or archived documents without applying it.",
    examples: ["hub document-gardener --json"],
    flagNames: ["surface", "contextSource", "includeArchived", "staleAfterDays", "json"]
  },
  "document-graph": {
    synopsis: "Build the visible document link graph with an optional node bound.",
    examples: ["hub document-graph --json"],
    flagNames: ["surface", "maxNodes", "json"]
  },
  "document-history": {
    synopsis: "Read a document's revision history and bounded diffs.",
    examples: ["hub document-history --documentId <document-id> --json"],
    flagNames: ["documentId", "resourceId", "surface", "windowDays", "maxChanges", "maxDiffLines", "json"]
  },
  "document-lines": {
    synopsis: "Read an inclusive document line range, clamping an overshooting end line.",
    examples: ["hub document-lines --documentId <document-id> --startLine 1 --json"],
    flagNames: ["documentId", "resourceId", "startLine", "endLine", "surface", "parentRevision", "includeRawRef", "json"]
  },
  "document-move": {
    synopsis: "Move or rename a revision-tracked document by path.",
    examples: ["hub document-move --documentId <document-id> --path <path> --json"],
    flagNames: ["documentId", "resourceId", "path", "title", "name", "metadata", "parentRevision", "idempotencyKey", "json"]
  },
  "document-provenance": {
    synopsis: "Inspect document provenance and stale-source signals.",
    examples: ["hub document-provenance --json"],
    flagNames: ["surface", "documentId", "includeArchived", "staleAfterDays", "json"]
  },
  "document-reindex": {
    synopsis: "Rebuild embeddings, or add a bounded batch of existing vectors to an optional local SQLite document index.",
    examples: ["hub document-reindex --json", "hub document-reindex --localIndex <index.sqlite> --batchSize 256 --json", "hub document-reindex --localIndex <index.sqlite> --embeddingFile <vectors.json> --json", "hub document-reindex --localIndex <index.sqlite> --pruneIndex --batchSize 256 --json"],
    notes: ["With --localIndex, reads existing archived vectors or --embeddingFile without calling any provider. Pass the returned source/scope-bound JSON cursor as --indexCursor for the next archive page; repeat safely after interruption.", "--pruneIndex removes a bounded batch of obsolete vectors readable in the current scope. Continue with the returned cursor until reachedEnd; restart from the beginning for a later maintenance pass. Maintenance cursors expose file-level progress; result counters cover readable documents."],
    flagNames: ["documentId", "maxTokens", "localIndex", "embeddingFile", "indexCursor", "indexTable", "batchSize", "pruneIndex", "json"]
  },
  "document-restore": {
    synopsis: "Restore a document from a target revision, recording a new revision.",
    examples: ["hub document-restore --documentId <document-id> --targetRevision <revision-id> --json"],
    flagNames: ["documentId", "resourceId", "targetRevision", "parentRevision", "metadata", "idempotencyKey", "json"]
  },
  "document-update": {
    synopsis: "Update authored content in a revision-tracked document.",
    examples: ["hub document-update --documentId <document-id> --content <body> --json"],
    flagNames: ["documentId", "resourceId", "parentRevision", "title", "name", "path", "content", "contentBase64", "fileRef", "rawContentRef", "mimeType", "metadata", "acceptSecretRisk", "contextSource", "originPath", "idempotencyKey", "json"]
  },
  "documents": {
    synopsis: "List visible documents, optionally filtered by context source or including archives.",
    examples: ["hub documents --json"],
    flagNames: ["surface", "contextSource", "includeArchived", "json"]
  },
  "enrichment-feedback": {
    synopsis: "Record feedback on a retrieval trace and optionally mark used retrieval items.",
    examples: ["hub enrichment-feedback --trace <trace-id> --verdict useful --json"],
    flagNames: ["trace", "verdict", "component", "usedItems", "session", "comment", "goal", "retrievalReceipt", "contextSnapshotId", "sourceReceipt", "json"]
  },
  "gardener-run": {
    synopsis: "Plan Skill Gardener maintenance; applying records governed maintenance outcomes.",
    examples: ["hub gardener-run --json"],
    flagNames: ["repoRoot", "surface", "apply", "idempotencyKey", "json"]
  },
  "load": {
    synopsis: "Load scoped context sources or a selected resource.",
    examples: ["hub load --json"],
    flagNames: ["source", "resourceId", "resourceKind", "limit", "json"]
  },
  "memory": {
    synopsis: "Submit an evidence-backed memory mutation; defaults to ADD and requires idempotency and source receipts.",
    examples: ["hub memory --subject <subject> --content <body> --sourceReceipt <receipt-id> --idempotencyKey <key> --json"],
    flagNames: ["operation", "namespace", "subject", "content", "idempotencyKey", "sourceReceipt", "memoryPriors", "confidence", "audience", "crewId", "maxAudience", "name", "aliases", "stableEntityRef", "validAt", "validUntil", "rationale", "reason", "surface", "session", "runId", "approvalId", "json"]
  },
  "memory:delete": {
    synopsis: "Submit governed memory deletion with prior revision and receipt evidence.",
    examples: ["hub memory delete <memory-id> --expectedRevision <revision> --sourceReceipt <receipt-id> --idempotencyKey <key> --json"],
    flagNames: ["idempotencyKey", "expectedRevision", "sourceReceipt", "rationale", "reason", "json"]
  },
  "memory:list": {
    synopsis: "List actor-visible hub memories with optional namespace and limit filters.",
    examples: ["hub memory list --json"],
    flagNames: ["namespace", "limit", "json"]
  },
  "skill-activation-mode": {
    synopsis: "Operator: set harness skill activation to autonomous or manual-review.",
    examples: ["hub skill-activation-mode manual-review --json"],
    flagNames: ["json"]
  },
  "skill-autonomy-mode": {
    synopsis: "Operator: set workspace Skill Forge autonomy to off, recommend, or auto_bounded.",
    examples: ["hub skill-autonomy-mode recommend --json"],
    flagNames: ["json"]
  },
  "skill-closeout-enforcement": {
    synopsis: "Operator: set skill closeout enforcement to off, remind, or block_once.",
    examples: ["hub skill-closeout-enforcement remind --json"],
    flagNames: ["json"]
  },
  "skill-curation": {
    synopsis: "Plan curation of stale skills without applying changes.",
    examples: ["hub skill-curation --json"],
    flagNames: ["staleAfterDays", "archiveAfterDays", "json"]
  },
  "skill-doctor": {
    synopsis: "Inspect installed skill drift, closeout evidence, and rating advisories.",
    examples: ["hub skill-doctor --json"],
    flagNames: ["repoRoot", "surface", "session", "json"]
  },
  "skill-rollback": {
    synopsis: "Plan or apply one approval-bound rollback of the newest recorded skill-body write.",
    examples: [
      "hub skill-rollback --skillId <skill-id> --json",
      "hub skill-rollback --skillId <skill-id> --requestApproval --ttlMinutes 30 --json"
    ],
    flagNames: ["skillId", "versionId", "contributionReceiptId", "requestApproval", "ttlMinutes", "apply", "approvalId", "reason", "surface", "session", "runId", "json"]
  },
  "skill:doctor": {
    synopsis: "Inspect installed skill drift, closeout evidence, and rating advisories.",
    examples: ["hub skill doctor --json"],
    flagNames: ["repoRoot", "surface", "session", "json"]
  },
  "skill:rollback": {
    synopsis: "Plan or apply one approval-bound rollback of the newest recorded skill-body write.",
    examples: [
      "hub skill rollback --skillId <skill-id> --json",
      "hub skill rollback --skillId <skill-id> --requestApproval --ttlMinutes 30 --json",
      "hub skill rollback --skillId <skill-id> --apply --approvalId <approval-id> --json"
    ],
    notes: [
      "Without --apply this is read-only and returns the exact planHash an approval must bind to.",
      "--requestApproval mints a pending one-shot approval bound to that exact plan; --ttlMinutes optionally limits its lifetime.",
      "--apply requires a non-reusable, unconsumed approval for hub_rollback_skill_body bound to that planHash."
    ],
    flagNames: ["skillId", "versionId", "contributionReceiptId", "requestApproval", "ttlMinutes", "apply", "approvalId", "reason", "surface", "session", "runId", "json"]
  },
  "skill-embed-backfill": {
    synopsis: "Backfill skill embeddings; space unification can be planned before applying.",
    examples: ["hub skill-embed-backfill --spaceUnify --json"],
    flagNames: ["spaceUnify", "apply", "limit", "yes", "json"]
  },
  "skill-forge-aggregate": {
    synopsis: "Aggregate Forge observations and persist audited cross-actor recommendations.",
    examples: ["hub skill-forge-aggregate --json"],
    flagNames: ["verbose", "json"]
  },
  "skill-forge-dismiss": {
    synopsis: "Dismiss a Forge recommendation with revision-aware evidence.",
    examples: ["hub skill-forge-dismiss --clusterId <cluster-id> --json"],
    notes: [
      "With --expectedRevision (the recommendation revision you read): a dismissal that finds the recommendation moved on, or loses the race to advance it, returns status stale_recommendation with the expected and actual revisions and writes nothing: no feedback and no abandon event. actualRevision is a lower bound (expected + 1) when this process cannot yet see the other writer; read the recommendation again before acting on it."
    ],
    flagNames: ["recommendationId", "clusterId", "resourceId", "expectedRevision", "reason", "signalKind", "session", "json"]
  },
  "skill-forge-feedback": {
    synopsis: "Record feedback for a Forge signal and update its evidence.",
    examples: ["hub skill-forge-feedback --signalKind <signal-kind> --verdict <verdict> --json"],
    flagNames: ["clusterId", "candidateId", "signalKind", "verdict", "reason", "mergeThreshold", "observedLift", "json"]
  },
  "skill-improvements:list": {
    synopsis: "List visible Skill Gardener improvement recommendations, actionable by default.",
    examples: ["hub skill-improvements list --json"],
    flagNames: ["status", "limit", "json"]
  },
  "skill-improvements:resolve": {
    synopsis: "Resolve or dismiss a Skill Gardener recommendation; dismissal requires a reason.",
    examples: ["hub skill-improvements resolve --resourceId <recommendation-id> --resolution dismissed --reason <reason> --json"],
    flagNames: ["resourceId", "resolution", "repoRoot", "reason", "json"]
  },
  "skill-install": {
    synopsis: "Plan or apply installation of an authored draft skill into a supported surface's skill root.",
    examples: ["hub skill-install --slug <slug> --contentFile <file> --json"],
    flagNames: ["surface", "homeDir", "slug", "name", "contentFile", "content", "force", "apply", "json"]
  },
  "skill-merge": {
    synopsis: "Merge at least two skills into a named candidate using an authored body and revision-aware evidence. An oversized merged body lands with a warning instead of being refused.",
    examples: ["hub skill-merge --targets <skill-id-1>,<skill-id-2> --name <name> --description <description> --contentFile <file> --json"],
    notes: [
      "With --expectedRevision (the recommendation revision you read): when the recommendation has already moved on, the command returns status stale_recommendation with the expected and actual revisions and writes nothing. If the merge lands but advancing the recommendation loses a race, the merge is kept, the command still succeeds, and the output carries a recommendationAdvance notice with the expected and actual revisions. actualRevision is a lower bound (expected + 1) when this process cannot yet see the other writer; read the recommendation again before acting on it."
    ],
    flagNames: ["targets", "name", "description", "contentFile", "content", "recommendationId", "clusterId", "expectedRevision", "sourceReceipt", "session", "json"]
  },
  "skill:find": {
    synopsis: "Search visible skills by a positional query or query flag.",
    examples: ["hub skill find --query <query> --json"],
    flagNames: ["query", "homeDir", "surface", "json"]
  },
  "skill:forge": {
    synopsis: "Evaluate receipt-backed session lessons and persist a skill candidate or an explicit no-skill closeout.",
    examples: ["hub skill forge --surface codex --noSkillReason no_durable_learning --json"],
    flagNames: ["session", "noSkillReason", "skillCloseoutUnavailable", "surface", "task", "loadedSkill", "toolCount", "sourceReceipt", "observation", "subject", "reason", "errorRecovery", "integrationPattern", "repoConvention", "forceSkill", "verbose", "json"]
  },
  "skill:get": {
    synopsis: "Load a visible skill by id or slug and record authoritative load evidence.",
    examples: ["hub skill get <slug> --json"],
    flagNames: ["now", "skillId", "name", "homeDir", "surface", "session", "json"]
  },
  "skill:list": {
    synopsis: "List visible skills with optional lexical filtering.",
    examples: ["hub skill list --json"],
    flagNames: ["query", "name", "homeDir", "surface", "global", "json"]
  },
  "skill:sync": {
    synopsis: "Plan or apply synchronization of installed skill packages with the hub; pull optionally propagates hub revisions.",
    examples: ["hub skill sync --json"],
    flagNames: ["homeDir", "dedupDecision", "surface", "pull", "apply", "acceptLocal", "extractSecrets", "rewriteLocal", "adoptUnmanaged", "verbose", "json"]
  },
  "sync-skills": {
    synopsis: "Plan or apply synchronization of installed skill packages with the hub; pull optionally propagates hub revisions.",
    examples: ["hub sync-skills --json"],
    flagNames: ["homeDir", "dedupDecision", "surface", "pull", "apply", "acceptLocal", "extractSecrets", "rewriteLocal", "adoptUnmanaged", "verbose", "json"]
  },
  "skills-adoption": {
    synopsis: "Report scoped skill adoption over a bounded activity window.",
    examples: ["hub skills-adoption --json"],
    flagNames: ["days", "topN", "json"]
  },
  "skills-mode": {
    synopsis: "Operator: set harness skill ownership to hub-owned or advisory.",
    examples: ["hub skills-mode hub-owned --json"],
    flagNames: ["json"]
  },
  "soul": {
    synopsis: "Create a governed Soul profile with briefing and source receipt evidence.",
    examples: ["hub soul --name <name> --body <briefing> --json"],
    flagNames: ["sourceReceipt", "name", "description", "subject", "body", "content", "soulStatus", "global", "visibility", "mode", "appliesToSurface", "tone", "boundary", "anchor", "json"]
  },
  "soul-event": {
    synopsis: "Record a governed Soul evolution event against a profile id; without --resourceId it records against the active Soul profile in scope.",
    examples: ["hub soul-event --resourceId <profile-id> --subject <summary> --json"],
    flagNames: ["resourceId", "eventType", "subject", "content", "sourceReceipt", "json"]
  },
  "souls": {
    synopsis: "List scoped Soul profiles and render the active profile for a surface and lifecycle.",
    examples: ["hub souls --json"],
    flagNames: ["surface", "lifecycle", "limit", "json"]
  },
  "sources": {
    synopsis: "List registered context sources in the resolved scope.",
    examples: ["hub sources --json"],
    flagNames: ["json"]
  },
  "vault": {
    synopsis: "Vault source family: connect a repository, sync documents, inspect status, or export documents.",
    examples: ["hub vault --help --json"],
    flagNames: ["json"]
  },
  "vault-connect": {
    synopsis: "Connect a Git repository as a vault context source.",
    examples: ["hub vault-connect <repo-url> --json"],
    flagNames: ["repoUrl", "branch", "name", "slug", "homeDir", "json"]
  },
  "vault:connect": {
    synopsis: "Connect a Git repository as a vault context source.",
    examples: ["hub vault connect <repo-url> --json"],
    flagNames: ["repoUrl", "branch", "name", "slug", "homeDir", "json"]
  },
  "vault-export": {
    synopsis: "Plan or apply document export to a vault repository, optionally without pushing.",
    examples: ["hub vault-export --json"],
    flagNames: ["contextSource", "repoUrl", "vaultRoot", "branch", "exportNamespace", "exportProfile", "apply", "full", "noPush", "homeDir", "json"]
  },
  "vault:export": {
    synopsis: "Plan or apply document export to a vault repository, optionally without pushing.",
    examples: ["hub vault export --json"],
    flagNames: ["contextSource", "repoUrl", "vaultRoot", "branch", "exportNamespace", "exportProfile", "apply", "full", "noPush", "homeDir", "json"]
  },
  "vault-status": {
    synopsis: "Inspect a vault context source and its Git synchronization state.",
    examples: ["hub vault-status --json", "hub vault-status --health --json"],
    notes: [VAULT_STATUS_HEALTH_NOTE],
    flagNames: ["contextSource", "branch", "health", "surface", "staleAfterDays", "json"]
  },
  "vault:status": {
    synopsis: "Inspect a vault context source and its Git synchronization state.",
    examples: ["hub vault status --json", "hub vault status --health --staleAfterDays 30"],
    notes: [VAULT_STATUS_HEALTH_NOTE],
    flagNames: ["contextSource", "branch", "health", "surface", "staleAfterDays", "json"]
  },
  "vault-sync": {
    synopsis: "Plan or apply vault document synchronization and optional post-commit hook installation.",
    examples: ["hub vault-sync --json"],
    flagNames: ["contextSource", "repoUrl", "vaultRoot", "branch", "apply", "full", "head", "installHook", "uninstallHook", "homeDir", "maxBytes", "embedBudgetTokens", "json"]
  },
  "vault:sync": {
    synopsis: "Plan or apply vault document synchronization and optional post-commit hook installation.",
    examples: ["hub vault sync --json"],
    flagNames: ["contextSource", "repoUrl", "vaultRoot", "branch", "apply", "full", "head", "installHook", "uninstallHook", "homeDir", "maxBytes", "embedBudgetTokens", "json"]
  },
  "activate-member": {
    synopsis: "Activate an invited workspace member with an associated user identity.",
    examples: ["hub activate-member --memberId <member-id> --userId <user-id> --json"],
    flagNames: ["memberId", "userId", "json"]
  },
  "add-crew-member": {
    synopsis: "Add an owner to a resource crew, optionally linking a member and role.",
    examples: ["hub add-crew-member --crewId <crew-id> --ownerId <owner-id> --json"],
    notes: [
      "One governed hub.add_resource_crew_member call: the first run returns needs_approval and exits 1 with nothing added; after approval, re-run with --approvalId <approvalId> (or `hub invocation-resume --handle <resumeHandle>`). Exit 0 only when the member was added."
    ],
    flagNames: ["crewId", "ownerId", "memberId", "role", "approvalId", "json"]
  },
  "agent-event": {
    synopsis: "Record an agent inbound event; dispatch optionally materializes a claimable task without executing its target.",
    examples: ["hub agent-event --sourceEvent <event-name> --json"],
    flagNames: ["sourceProvider", "surface", "sourceEvent", "content", "input", "triggerId", "externalEventId", "idempotencyKey", "inboundStatus", "dispatch", "json"]
  },
  "agent-first": {
    synopsis: "Read the agent-first contract, omitting a known body when its hash matches.",
    examples: ["hub agent-first --json"],
    flagNames: ["surface", "knownAgentFirstHash", "knownContractHash", "json"]
  },
  "agent-heartbeat": {
    synopsis: "Record agent presence and optionally pull war-room deltas from a sequence cursor.",
    examples: ["hub agent-heartbeat --json"],
    flagNames: ["surface", "session", "presence", "sinceSequence", "json"]
  },
  "agents": {
    synopsis: "List agent identities and presence in the resolved workspace and project.",
    examples: ["hub agents --json"],
    flagNames: ["json"]
  },
  "approval:deny-stale": {
    synopsis: "Deny stale pending approvals with a recorded reason; excludes host execution tickets.",
    examples: ["hub approval deny-stale --olderThanDays 7 --reason <reason> --dryRun --json"],
    flagNames: ["reason", "olderThanDays", "now", "dryRun", "ownerOverride", "json"]
  },
  "approval:release-reservation": {
    synopsis: "Owner/admin: release an ambiguous execution's approval reservation with an audited reason.",
    examples: ["hub approval release-reservation --approval <approval-id> --reason <reason> --json"],
    flagNames: ["approval", "approvalId", "reason", "surface", "session", "json"]
  },
  "approval:sweep": {
    synopsis: "Expire unattended approvals; applies unless a dry run is requested. Applying needs a writing seat (owner, admin, or editor).",
    examples: ["hub approval sweep --dryRun --json"],
    flagNames: ["now", "dryRun", "json"],
    notes: [
      "A real sweep writes approval state and receipts, so it is authorized before any approval is looked up, whether or not one is due: the acting seat must be write-privileged (owner, admin, or editor). Viewer and operator seats are refused. --dryRun writes nothing and previews any clock.",
      "--now may run up to 60 seconds ahead of the hub clock for any writing seat (clock skew between processes). A --now further ahead expires approvals before their TTL has elapsed, which is a decision rather than housekeeping: only an owner or admin may do it, and an editor is refused. A --now that is not a real instant is refused for every seat. Without --now the hub clock is used and the future-clock rule never applies."
    ]
  },
  "approvals": {
    synopsis: "List ordinary approvals, optionally filtered by pending, approved, rejected, or expired status.",
    examples: ["hub approvals --json"],
    flagNames: ["status", "json"]
  },
  "approve-promotion": {
    synopsis: "Approve a pending resource audience promotion.",
    examples: ["hub approve-promotion --promotionId <promotion-id> --json"],
    flagNames: ["promotionId", "approvalId", "subject", "json"]
  },
  "bind-agent": {
    synopsis: "Bind the acting agent to a seat profile, optionally for a session or expiry.",
    examples: ["hub bind-agent --resourceId <seat-profile-id> --json"],
    notes: [
      "One governed hub.bind_agent_to_seat call: the first run returns needs_approval and exits 1 with nothing bound; after approval, re-run with --approvalId <approvalId> (or `hub invocation-resume --handle <resumeHandle>`). Exit 0 only when the registration was written. The authorizer is the acting actor's workspace member: --boundBy is only a confirmation, and any other value is refused before an approval is requested."
    ],
    flagNames: ["resourceId", "boundBy", "session", "expiresAt", "approvalId", "json"]
  },
  "change-role": {
    synopsis: "Change a workspace member's assigned role.",
    examples: ["hub change-role --memberId <member-id> --role viewer --json"],
    flagNames: ["memberId", "role", "json"]
  },
  "checkpoint": {
    synopsis: "Create a feature checkpoint of versioned resources in the resolved scope.",
    examples: ["hub checkpoint --name <checkpoint-name> --json"],
    flagNames: ["name", "description", "resourceKind", "sourceReceipt", "json"]
  },
  "create-crew": {
    synopsis: "Create a resource crew in the resolved scope.",
    examples: ["hub create-crew --name <crew-name> --json"],
    notes: [
      "One governed hub.create_resource_crew call: the first run returns needs_approval and exits 1 with nothing created; after approval, re-run with --approvalId <approvalId> (or `hub invocation-resume --handle <resumeHandle>`). Exit 0 only when the crew was created."
    ],
    flagNames: ["name", "slug", "content", "approvalId", "json"]
  },
  "create-project": {
    synopsis: "Create a workspace-owner-owned project; requires live project.create elevation.",
    examples: ["hub create-project --name <project-name> --json"],
    flagNames: ["name", "slug", "json"]
  },
  "decrypt": {
    synopsis: "Request governed decryption of an encrypted payload JSON object.",
    examples: ["hub decrypt --content <encrypted-payload-json> --json"],
    flagNames: ["content", "key", "json"]
  },
  "disable-member": {
    synopsis: "Disable a workspace member with an optional reason.",
    examples: ["hub disable-member --memberId <member-id> --json"],
    flagNames: ["memberId", "reason", "json"]
  },
  "elevation": {
    synopsis: "Inspect an agent's active owner-elevation tier, capabilities, and grant history.",
    examples: ["hub elevation --json"],
    flagNames: ["targetActor", "json"]
  },
  "elevation-grant": {
    synopsis: "Workspace owner: grant an agent a build, admin, or root elevation tier.",
    examples: ["hub elevation-grant --tier build --json", "hub elevation-grant --tier build --approvalId <approval-id> --json"],
    notes: ["Runs the governed hub.grant_owner_elevation tool: the first call returns needs_approval and writes no grant; re-run with the decided --approvalId."],
    flagNames: ["tier", "targetActor", "reason", "grantedBy", "approvalId", "json"]
  },
  "elevation-revoke": {
    synopsis: "Workspace owner: revoke an owner-elevation grant.",
    examples: ["hub elevation-revoke --grantId <grant-id> --json", "hub elevation-revoke --grantId <grant-id> --approvalId <approval-id> --json"],
    notes: ["Runs the governed hub.revoke_owner_elevation tool: the first call returns needs_approval and changes nothing; re-run with the decided --approvalId."],
    flagNames: ["grantId", "reason", "revokedBy", "approvalId", "json"]
  },
  "encrypt": {
    synopsis: "Encrypt supplied plaintext; prefer stdin or a content file to keep plaintext out of argv.",
    examples: ["hub encrypt --contentFile <file> --json"],
    flagNames: ["stdin", "contentFile", "content", "key", "keyScope", "resourceType", "sensitivity", "surface", "json"]
  },
  "encryption": {
    synopsis: "Show the workspace and project encryption posture without key material.",
    examples: ["hub encryption --json"],
    flagNames: ["json"]
  },
  "grant-share": {
    synopsis: "Grant cross-workspace access to a resource, optionally with a positive TTL.",
    examples: ["hub grant-share --resourceKind memory --resourceId <resource-id> --granteeWorkspace <workspace-id> --json"],
    flagNames: ["resourceKind", "resourceId", "granteeWorkspace", "ttlMinutes", "granteeOwner", "permission", "json"]
  },
  "hub-token": {
    synopsis: "Operator: mint a short-lived hub JWT for the resolved identity and scope.",
    examples: ["hub hub-token --json"],
    flagNames: ["homeDir", "surface", "userId", "expiresInSeconds", "json"]
  },
  "identify-agent": {
    synopsis: "Inspect the acting agent identity, access, and surface connection contract.",
    examples: ["hub identify-agent --json"],
    flagNames: ["surface", "json"]
  },
  "invite-member": {
    synopsis: "Invite a workspace member with a seat role.",
    examples: ["hub invite-member --email <email> --json"],
    flagNames: ["role", "userId", "email", "json"]
  },
  "members": {
    synopsis: "List workspace members and their seat assignments.",
    examples: ["hub members --json"],
    flagNames: ["json"]
  },
  "seats": {
    synopsis: "List workspace members and their seat assignments.",
    examples: ["hub seats --json"],
    flagNames: ["json"]
  },
  "mode": {
    synopsis: "List available governance modes and the resolved active mode.",
    examples: ["hub mode --json"],
    flagNames: ["surface", "scope", "session", "targetActor", "json"]
  },
  "mode:list": {
    synopsis: "List available governance modes and the resolved active mode.",
    examples: ["hub mode list --json"],
    flagNames: ["surface", "scope", "session", "targetActor", "json"]
  },
  "mode:clear": {
    synopsis: "Clear a governance mode activation in the selected scope.",
    examples: ["hub mode clear --json"],
    flagNames: ["surface", "scope", "session", "targetActor", "onlySurface", "projectRoot", "json"]
  },
  "mode:set": {
    synopsis: "Activate a governance mode in the selected scope, optionally with an expiry.",
    examples: ["hub mode set --name safe --json"],
    flagNames: ["name", "surface", "scope", "session", "ttlHours", "targetActor", "onlySurface", "projectRoot", "json"]
  },
  "mode:show": {
    synopsis: "Inspect a governance mode and report any local codebase bypass marker.",
    examples: ["hub mode show --json"],
    flagNames: ["name", "surface", "scope", "session", "targetActor", "projectRoot", "json"]
  },
  "policy-timeline": {
    synopsis: "List policy timeline events filtered by run, actor, session, or surface.",
    examples: ["hub policy-timeline --json"],
    flagNames: ["runId", "actor", "session", "surface", "limit", "json"]
  },
  "projects": {
    synopsis: "List projects in the resolved workspace.",
    examples: ["hub projects --json"],
    flagNames: ["json"]
  },
  "promote-resource": {
    synopsis: "Request promotion of a resource to a broader audience.",
    examples: ["hub promote-resource --resourceKind memory --resourceId <resource-id> --toAudience workspace-shared --json"],
    flagNames: ["resourceKind", "resourceId", "toAudience", "crewId", "subject", "approvalId", "json"]
  },
  "receipt": {
    synopsis: "Append a manual receipt; it does not prove trusted tool execution.",
    examples: ["hub receipt --json"],
    flagNames: ["subject", "content", "session", "tool", "risk", "status", "idempotencyKey", "json"]
  },
  "record-contribution": {
    synopsis: "Record a skill contribution hash and evidence; the skill body is not persisted.",
    examples: ["hub record-contribution --name <skill-name> --content <body> --json"],
    notes: [
      "With --expectedRevision (the recommendation revision you read): when the recommendation has already moved on, the command returns status stale_recommendation with the expected and actual revisions and writes nothing. If the contribution lands but advancing the recommendation loses a race, the contribution is kept, the command still succeeds, and the output carries a recommendationAdvance notice with the expected and actual revisions. actualRevision is a lower bound (expected + 1) when this process cannot yet see the other writer; read the recommendation again before acting on it."
    ],
    flagNames: ["name", "content", "recommendationId", "clusterId", "expectedRevision", "triggerReason", "tools", "compat", "supportFiles", "sourceReceipt", "resourceId", "description", "parentVersion", "candidateId", "session", "json"]
  },
  "registrations": {
    synopsis: "List agent registrations in the resolved scope.",
    examples: ["hub registrations --json"],
    flagNames: ["json"]
  },
  "rename-project": {
    synopsis: "Rename the in-scope project's display name; requires live project.rename elevation.",
    examples: ["hub rename-project --name <project-name> --json"],
    flagNames: ["name", "json"]
  },
  "revoke-binding": {
    synopsis: "Revoke an agent-to-seat registration by id.",
    examples: ["hub revoke-binding --resourceId <registration-id> --json"],
    notes: [
      "One governed hub.revoke_agent_registration call: the first run returns needs_approval and exits 1 with the registration still active; after approval, re-run with --approvalId <approvalId> (or `hub invocation-resume --handle <resumeHandle>`). Exit 0 only when the registration was revoked. The revoker is the acting actor's workspace member: --boundBy is only a confirmation, and any other value is refused before an approval is requested."
    ],
    flagNames: ["resourceId", "boundBy", "subject", "approvalId", "json"]
  },
  "revoke-share": {
    synopsis: "Revoke a resource share grant with an optional reason.",
    examples: ["hub revoke-share --grantId <grant-id> --json"],
    flagNames: ["grantId", "resourceId", "subject", "json"]
  },
  "rollback-plan": {
    synopsis: "Plan a checkpoint rollback after loading its resource versions; does not apply the rollback.",
    examples: ["hub rollback-plan --checkpointId <checkpoint-id> --json"],
    flagNames: ["checkpointId", "json"]
  },
  "seat-onboard": {
    synopsis: "Onboard a member from a position template using an email or user id.",
    examples: ["hub seat-onboard --template <position-key> --email <email> --json"],
    flagNames: ["template", "email", "userId", "role", "json"]
  },
  "seat-profile": {
    synopsis: "Create a seat profile with revision-tracked briefing and identity preferences.",
    examples: ["hub seat-profile --memberId <member-id> --json"],
    notes: [
      "One governed hub.create_seat_profile call: the first run returns needs_approval and exits 1 with nothing created; after approval, re-run with --approvalId <approvalId> (or `hub invocation-resume --handle <resumeHandle>`). Exit 0 only when the profile was created."
    ],
    flagNames: ["memberId", "name", "legalName", "handle", "pronouns", "role", "languages", "timezone", "body", "content", "tone", "expertise", "boundary", "anchor", "seatStatus", "visibility", "mode", "appliesToSurface", "sourceReceipt", "approvalId", "json"]
  },
  "seat-profile-event": {
    synopsis: "Append an evolution event against a seat profile id.",
    examples: ["hub seat-profile-event --resourceId <profile-id> --subject <summary> --json"],
    notes: [
      "One governed hub.record_seat_profile_event call: the first run returns needs_approval and exits 1 with nothing recorded; after approval, re-run with --approvalId <approvalId> (or `hub invocation-resume --handle <resumeHandle>`). Exit 0 only when the event was recorded."
    ],
    flagNames: ["resourceId", "eventType", "subject", "content", "sourceReceipt", "approvalId", "json"]
  },
  "seat-profiles": {
    synopsis: "List seat profiles visible in the resolved scope.",
    examples: ["hub seat-profiles --json"],
    flagNames: ["json"]
  },
  "seat-template": {
    synopsis: "Create a position template with an assignable base role.",
    examples: ["hub seat-template --label <label> --baseRole viewer --json"],
    flagNames: ["label", "baseRole", "body", "content", "riskCeiling", "audience", "capabilities", "toolDefaults", "setDefault", "json"]
  },
  "seat-template:create": {
    synopsis: "Create a position template with an assignable base role.",
    examples: ["hub seat-template create --label <label> --baseRole viewer --json"],
    flagNames: ["label", "baseRole", "body", "content", "riskCeiling", "audience", "capabilities", "toolDefaults", "setDefault", "json"]
  },
  "seat-template:list": {
    synopsis: "List position templates and effective member policies.",
    examples: ["hub seat-template list --json"],
    flagNames: ["includeArchived", "json"]
  },
  "seat-templates": {
    synopsis: "List position templates and effective member policies.",
    examples: ["hub seat-templates --json"],
    flagNames: ["includeArchived", "json"]
  },
  "seat-template:update": {
    synopsis: "Update a position template by key.",
    examples: ["hub seat-template update --template <position-key> --label <label> --json"],
    flagNames: ["template", "label", "body", "content", "baseRole", "riskCeiling", "audience", "capabilities", "toolDefaults", "setDefault", "seatStatus", "json"]
  },
  "secret": {
    synopsis: "Operator: manage encrypted workspace secrets; set accepts stdin or SERAI_SECRET_VALUE, and get never reveals plaintext.",
    examples: ["hub secret list --json"],
    flagNames: ["name", "stdin", "reveal", "value", "json"]
  },
  "tuning": {
    synopsis: "Show resolved workspace tuning knobs and the active override revision.",
    examples: ["hub tuning --json"],
    flagNames: ["json"]
  },
  "tuning:show": {
    synopsis: "Show resolved workspace tuning knobs and the active override revision.",
    examples: ["hub tuning show --json"],
    flagNames: ["json"]
  },
  "tuning:activate": {
    synopsis: "Activate a tuning override revision using its approval.",
    examples: ["hub tuning activate --revisionId <revision-id> --approvalId <approval-id> --json"],
    flagNames: ["revisionId", "resourceId", "approvalId", "approval", "session", "json"]
  },
  "tuning:propose": {
    synopsis: "Propose a JSON tuning override for governed approval.",
    examples: ["hub tuning propose --values <json-object> --json"],
    flagNames: ["values", "input", "surface", "session", "reason", "json"]
  },
  "tuning:revisions": {
    synopsis: "List workspace tuning override revisions.",
    examples: ["hub tuning revisions --json"],
    flagNames: ["limit", "json"]
  },
  "versions": {
    synopsis: "List readable resource version history and the scope's version ledger.",
    examples: ["hub versions --json"],
    flagNames: ["resourceKind", "resourceId", "limit", "json"]
  },
  "whoami": {
    synopsis: "Show the acting agent identity, seat role, surface, and resolved scope.",
    examples: ["hub whoami --json"],
    flagNames: ["surface", "json"]
  },
  "workspace-settings": {
    synopsis: "Read workspace settings or change the owner/admin host-execution toggle.",
    examples: ["hub workspace-settings --json"],
    flagNames: ["allowHostExecution", "json"]
  },
  hooks: {
    synopsis: "List harness profiles and recent hook events for the bound workspace and project.",
    examples: ["hub hooks --json", "hub hooks --since 2026-09-01T00:00:00Z --json"],
    notes: ["--since requires an ISO timestamp and reads the complete matching event window. Without it, window.windowBounded reports whether the recent-event cap was reached."],
    flagNames: ["since", "workspace", "project", "json"]
  },
  "hooks:count": {
    synopsis: "Count scoped hook events and tool-call receipts in an inclusive, bounded time window.",
    examples: ["hub hooks count --since 2026-09-01T00:00:00Z --until 2026-09-02T00:00:00Z --json"],
    notes: [
      "--since is required; --until defaults to the current time. This returns counts only, never event metadata rows.",
      "MCP clients use the read-only hub_count_hook_events tool (health domain) with the same window rules; scope comes from the authenticated token."
    ],
    flagNames: ["since", "until", "workspace", "project", "json"]
  },
  "mem0-status": {
    synopsis: "Show the resolved external memory provider and current connection state for this scope.",
    examples: ["hub mem0-status --json"],
    flagNames: ["surface", "limit", "memoryMode", "workspace", "project", "actor", "json"]
  },
  "mem0-offload-plan": {
    synopsis: "Inspect the external memory provider context before proposing an offload.",
    examples: ["hub mem0-offload-plan --json"],
    flagNames: ["surface", "limit", "memoryMode", "workspace", "project", "actor", "json"]
  },
  "mem0-bootstrap": {
    synopsis: "Bootstrap the scoped mem0 agent from captured provider output or an API key.",
    examples: ["hub mem0-bootstrap --mem0OutputPath <file> --json"],
    flagNames: ["mem0OutputPath", "mem0Output", "apiKey", "surface", "agentCaller", "ownerEmail", "mem0UserId", "mem0AgentId", "mem0AppId", "workspace", "project", "actor", "json"]
  },
  "mem0-offload": {
    synopsis: "Submit a memory candidate to the governed mem0 offload tool.",
    examples: ["hub mem0-offload --namespace work --subject <subject> --content <content> --json"],
    flagNames: ["namespace", "subject", "name", "content", "confidence", "originPath", "sourceReceipt", "workspace", "project", "actor", "json"]
  },
  "mem0-search": {
    synopsis: "Search the connected mem0 provider. Requires --query or --task and an actor-bound session.",
    examples: ["hub mem0-search --query <query> --limit 10 --json"],
    flagNames: ["query", "task", "limit", "memoryMode", "workspace", "project", "actor", "json"]
  },
  "mem0-detect": {
    synopsis: "Inspect local mem0 configuration signals and report connection options without exposing keys.",
    examples: ["hub mem0-detect --json"],
    flagNames: ["homeDir", "workspace", "project", "actor", "json"]
  },
  "mem0-import": {
    synopsis: "Plan or apply import of an existing mem0 export as acknowledged memory candidates.",
    examples: ["hub mem0-import --recordsFile <file> --json", "hub mem0-import --recordsFile <file> --apply --json"],
    flagNames: ["recordsFile", "apply", "workspace", "project", "actor", "json"]
  },
  tools: {
    synopsis:
      "List the governed tool catalog scoped to this workspace/project/actor/surface, as bounded route plans. Read-only discovery: it never opens a provider connection, activates a tool, resolves a credential or grants execution permission. A name that is absent here is absent from THIS scope, not proof it does not exist on the host.",
    examples: [
      "hub tools --json",
      "hub tools --name github.create_issue --json",
      "hub tools --query memory --limit 50 --json",
      "hub tools --provider mcp --name-prefix mem0. --limit 10 --json"
    ],
    notes: [
      "The page is BOUNDED: --limit defaults to 16 even when you do not type the flag, and is capped at 100. The response carries total, totalMatched, returned, limit and truncated — read truncated before concluding a tool is missing, and narrow the filters or raise --limit rather than assuming the catalog ends at 16.",
      "--name is an exact, case-insensitive tool-name match. --query and --nameContains (alias --name-contains) are the same case-insensitive name substring filter (not semantic search, not provider-side discovery); --namePrefix (alias --name-prefix) is a case-insensitive prefix match; --provider and --namespace match the catalog row exactly. Every filter AND-composes, so passing both intersects them.",
      "--provider and --namespace carry schema-wide defaults (composio / agent.note) that belong to other verbs, so they narrow the catalog ONLY when typed explicitly. An omitted flag is not a filter.",
      "A filter typed after a bare -- is not a filter either: oclif stops parsing flags there and hands the rest through as positional arguments.",
      "An explicitly blank --name or --query matches nothing instead of widening to the whole catalog.",
      "For ranked lexical search across hub tools AND the catalog, use the MCP tool hub_find_tools; for cursor pagination, use hub_list_tools."
    ],
    flagNames: ["name", "query", "nameContains", "namePrefix", "provider", "namespace", "limit", "workspace", "project", "actor", "surface", "json"]
  },
  // A106-d: the first-run verbs README.md, docs/QUICKSTART.md and docs/ONBOARDING.md tell a reader
  // to type. Every one of them rendered a blank row in docs/CLI_REFERENCE.md and fell through to
  // the global flag dump on `--help`, which is the worst possible first impression of the product.
  // `cli-reference-ratchet.test.ts` pins that they stay described.
  status: {
    synopsis:
      "One screen of the bound scope: the workspace and its projects, the registered agents, the pending-approval count, and how many tools, MCP connections, context sources, documents, soul profiles, harness profiles and active keys this actor can see — plus the agent-first contract and any codebase bypass. In a bypassed repository, the command returns before hub hydration: `governed` is false because no project context, policy, approvals, or receipts were loaded; `repository` gives the repository root as found from the working directory (the first ancestor holding `.git`, else that directory; not symlink-resolved) and the bypassed binding; `bypass` gives the active source and, for a marker, its path; and `identity` gives only non-secret local agent metadata (or configured: false).",
    examples: [
      "hub status --json",
      "hub status --projectRoot /path/to/repo --json"
    ],
    notes: [
      "Read-only. It projects the hydrated runtime snapshot and writes nothing — no receipt, no version.",
      "`bypass` is the field to read first: a `.serai-bypass` marker (or SERAI_BYPASS=1) in the tree silences every hook, and status says so instead of reporting a governed hub.",
      "Counts are scope-filtered, so the same workspace reads differently from a different repository: project-scoped rows appear only when they match the bound project."
    ],
    flagNames: ["surface", "workspace", "project", "actor", "projectRoot", "json"]
  },
  connect: {
    synopsis:
      "Bind this repository to Serai: enroll (or recover) the durable agent identity, write .serai/config.json, and install the harness wiring — skills, hooks and the hub shim — for every requested surface.",
    examples: [
      "hub connect --dryRun --json",
      "hub connect --surfaces claude-code,codex --json",
      "hub connect --never --json"
    ],
    notes: [
      "Requires a git repository unless --global: .serai/config.json needs an unambiguous authority boundary, so connect refuses elsewhere and tells you to `git init` first.",
      "--dryRun returns the whole plan, including the local-skill mirror, and changes nothing. Drop it to apply.",
      "--never is the opposite verb: it plants a .serai-bypass marker plus an owner grant so Serai stays silent in this tree, and skips enrollment entirely.",
      "--surfaces takes a comma-separated list (a single --surface is accepted too); without either, connect installs for the surfaces it detects on this machine.",
      "Hermes home precedence: an explicit --homeDir (then <homeDir>/.hermes) > the HERMES_HOME environment variable > ~/.hermes. HERMES_HOME must be an absolute path with no '..' segment; anything else is refused rather than falling back. update, doctor and disconnect resolve the same home, and the machine note is written to SOUL.md (an older Soul.md is renamed).",
      "The agent token is minted before any file is planted and outlives the one-time claim code, so a second surface connect on the same machine reuses the same identity."
    ],
    flagNames: [
      "surfaces", "surface", "global", "force", "dryRun", "never",
      "skillLayout", "noSkillImport", "homeDir", "repoRoot", "projectRoot", "json"
    ]
  },
  bypass: {
    synopsis:
      "Owner-only consent that lets a .serai-bypass marker silence Serai for one canonical repository.",
    examples: ["hub bypass --grant ~/code/repo --json"],
    notes: [
      "Writes ~/.serai/bypass.json with a grant for the canonical repository root and remote fingerprint; the registry must remain owner-only (0600).",
      "A .serai-bypass marker alone does not grant consent. hub connect --never plants the marker and grant together."
    ],
    flagNames: ["grant", "json"]
  },
  update: {
    synopsis:
      "Reconcile the installed harness — skills, hooks and CLI shims — from this repository into your home directory for every connected surface. Local-only: it reads and writes files, never a workspace, project, actor or receipt.",
    examples: [
      "hub update --dryRun --json",
      "hub update --json",
      "hub update --snooze 24h --json"
    ],
    notes: [
      "--dryRun reports exactly what would change and writes nothing.",
      "Files you edited yourself are skipped rather than overwritten: a locally-modified or unmanaged item is reported as skipped unless --includeLocalModified, and a backup is written unless --skipBackup.",
      "--snooze only records a snooze window (a duration like 24h, 90m, 3600s or 7d) on the installed-harness record and returns; it reconciles nothing.",
      "Because it is local-only it needs no scoped authentication, which is the point: the machine that most needs `hub update` is the one whose harness wiring is broken."
    ],
    flagNames: [
      "surfaces", "surface", "dryRun", "snooze", "includeLocalModified", "skipBackup",
      "homeDir", "repoRoot", "projectRoot", "json"
    ]
  },
  receipts: {
    synopsis:
      "Read the receipt audit trail for the bound scope, newest first — every governed tool call the hub recorded. Filters compose: --tool by prefix, --actor, a --since/--until window, or one exact --receiptId.",
    examples: [
      "hub receipts --json",
      "hub receipts --tool github. --limit 20 --json",
      "hub receipts --receiptId <receipt-id> --json"
    ],
    notes: [
      "--tool matches by PREFIX, so --tool github. narrows to one provider rather than one tool.",
      "--receiptId is an exact, index-backed lookup that loads the row even when it is older than the ordinary hydration window; every other filter projects the hydrated snapshot only.",
      "`windowBounded` in the envelope reports when the snapshot hit that window or the match count exceeded the returned page, so a short story never reads as all-time coverage.",
      "--since must be earlier than or equal to --until; an inverted window is refused rather than silently returning nothing."
    ],
    flagNames: ["limit", "tool", "actor", "since", "until", "receiptId", "workspace", "project", "json"]
  },
  "memory:search": {
    synopsis:
      "Rank the hub's scoped memories against a query string and return the best matches. Read-only, and --query is required — an empty query is refused rather than quietly returning everything.",
    examples: [
      "hub memory search --query \"deploy rule\" --json",
      "hub memory search --query \"release gate\" --limit 5 --json"
    ],
    notes: [
      "Scope is the bound workspace and project plus the resolving actor; a memory outside that scope is never returned.",
      "`degraded` in the envelope reports incomplete memory hydration, so a thin result set stays distinguishable from an empty store.",
      "Use `hub memory list` to page the namespace without a query, and `hub memory record` to propose a change."
    ],
    flagNames: ["query", "limit", "workspace", "project", "actor", "json"]
  },
  "coach:cards": {
    synopsis:
      "List every Coach capability card this build ships — slug, title, one-liner, domains and depth. A static catalog: it reads no workspace state.",
    examples: ["hub coach cards --json"],
    notes: [
      "Use `hub coach card <slug>` for one card, and `hub coach` for the suggestions Coach actually derives from this workspace's usage."
    ],
    flagNames: ["json"]
  },
  "coach:card": {
    synopsis:
      "Show one Coach capability card. The slug may be positional (`hub coach card <slug>`) or --slug; an unknown slug is refused by name instead of returning an empty card.",
    examples: [
      "hub coach card receipts-audit --json",
      "hub coach card --slug governed-routing --json"
    ],
    notes: [
      "Card bodies are authored in the build, not stored per workspace, so the same slug returns the same card everywhere.",
      "`hub coach cards` lists the available slugs."
    ],
    flagNames: ["slug", "json"]
  },
  "mcp-tool-pin": {
    synopsis:
      "Pin an imported MCP catalog tool to an explicit risk level. A privileged local governance edit: it never opens the MCP connection, writes its own receipt, and refuses below an owner/admin seat.",
    examples: [
      "hub mcp-tool-pin --tool <catalog tool name or id> --risk write --reason \"reviewed: writes to the tracker\" --json"
    ],
    notes: [
      "--risk must be typed explicitly; the flag carries a schema-wide default of \"read\", so an omitted flag is refused rather than silently pinned at read.",
      "--tool and --reason are required. The pin is recorded against the workspace catalog entry, not the live provider."
    ],
    flagNames: ["tool", "risk", "reason", "workspace", "project", "actor", "surface", "json"]
  },
  "mcp-tool-unpin": {
    synopsis:
      "Clear a risk pin from an imported MCP catalog tool and return it to the catalog's inferred risk. Same owner/admin seat requirement and its own receipt.",
    examples: [
      "hub mcp-tool-unpin --tool <catalog tool name or id> --reason \"provider narrowed the scope\" --json"
    ],
    notes: [
      "--tool and --reason are required; unpinning without a stated reason is refused.",
      "Unpinning does not re-open the MCP connection or re-import the tool."
    ],
    flagNames: ["tool", "reason", "workspace", "project", "actor", "surface", "json"]
  },
  "bench-cycle": benchCycleHelpDetail,
  "bench-cycle:run": {
    ...benchCycleHelpDetail,
    synopsis: "Run or hash-resume one deterministic W0 self-improvement cycle under hard cell, token, and wall-clock caps; lock contention exits 5 without starting bench work."
  },
  "bench-cycle-run": {
    ...benchCycleHelpDetail,
    synopsis: "Run or hash-resume one deterministic W0 self-improvement cycle under hard cell, token, and wall-clock caps; lock contention exits 5 without starting bench work."
  },
  "bench-stage-candidate": {
    ...benchStageCandidateHelpBody,
    synopsis: "Stage one static self-improvement candidate manifest as the pending tuning override for the fixed hub-candidate bench workspace, idempotent on cycle id plus manifest hash."
  },
  "bench-l2:frame-report": {
    ...benchL2FrameReportHelpBody,
    synopsis: "Run one hubful L2 arm over the frame battery and emit the per-task frame report the cycle runner compares arms with."
  },
  "bench-l2-frame-report": {
    ...benchL2FrameReportHelpBody,
    synopsis: "Run one hubful L2 arm over the frame battery and emit the per-task frame report the cycle runner compares arms with."
  },
  "bench-l2:promotion-record": {
    ...benchL2PromotionRecordHelpBody,
    synopsis: "Render the auditable promotion record for a candidate from an already-joined L2 evidence file; it reads and reports, and decides nothing."
  },
  "bench-l2-promotion-record": {
    ...benchL2PromotionRecordHelpBody,
    synopsis: "Render the auditable promotion record for a candidate from an already-joined L2 evidence file; it reads and reports, and decides nothing."
  },
  "hermes-pending": {
    synopsis:
      "Inspect the machine-local Hermes pending-skill outbox and governed transitions without mutation. Apply the printed frozen plan with --apply --yes --planHash <sha256>; any file or governance drift is refused before recovery. Drain the approved records with --drain --yes.",
    examples: [
      "hub hermes-pending --json",
      "hub hermes-pending --verbose --json",
      "hub hermes-pending --apply --yes --limit 16 --planHash <sha256> --json",
      "hub hermes-pending --drain --yes --limit 16 --json"
    ],
    notes: [
      "Pending files contain no workspace/project id; apply is allowed only in a project-bound repository and prints the selected scope.",
      "Deferred support-file operations, conflicts, malformed records, cross-scope custody, and changed-since-plan files remain untouched and retryable.",
      "The default inspect mode writes no receipts, candidates, events, or files, and prints the plan hash required by apply.",
      "Ingest runs the same secret, trust, and validation gate as `hub skill save`: a refused body parks as a `refused` record with the finding kind only, mints no candidate, and leaves the pending file in place.",
      "--drain applies only records whose Hub skill a human already activated (web /skills Approve for agent/background-review candidates, or an admin using the hub_install_skill MCP tool; Hermes curator candidates with origin gardener require admin activation). It writes the approved body under ~/.serai/materialized/hermes/skills, never into ~/.hermes/skills, never edits Hermes configuration, refuses when the Hermes host capability attestation is missing, and counts write_file/remove_file records as deferred instead of retrying them."
    ],
    flagNames: ["apply", "drain", "yes", "limit", "planHash", "homeDir", "verbose", "workspace", "project", "actor", "json"]
  },
  version: {
    synopsis:
      "Print local CLI build metadata by default. Record a governed resource version only when both --operation and a target (--resourceId, --name, or --subject) are explicit.",
    examples: [
      "hub version --json",
      "hub --version",
      "hub version --operation create --resourceId <id> --content '{\"a\":1}' --json"
    ],
    notes: [
      "Bare version reads are local: they require no hub identity or backend and never create a resource version.",
      "Use hub versions to read resource-version history."
    ],
    flagNames: [
      "operation", "resourceKind", "resourceId", "name", "subject", "content", "description", "sourceReceipt", "surface", "json"
    ]
  },
  adoption: {
    synopsis:
      "Reports routed/declined adoption with requested-window, observed-span, and authoritative coverage qualifiers; SessionStart refuses an unqualified ratio unless coverage is verified complete.",
    examples: ["hub adoption --json", "hub adoption --windowDays 7 --json"],
    notes: ["--windowDays (alias --window-days) sets the reporting window. --days remains supported and takes precedence when both are supplied; omission keeps the 14-day adoption default."]
  },
  doctor: {
    synopsis:
      "Inspect local Serai wiring, enrollment, runtime provenance, sync health, process state, and local advisory findings and operator notices without network access by default; neither marks wiring unhealthy. JSON includes a versioned, allowlist-only operational profile. Pass --deep for one authenticated hub round trip; --probe implies --deep and adds receipt hydration; --reap sends SIGTERM to proven-orphan bench sync daemons.",
    examples: [
      "hub doctor --surface codex --json",
      "hub doctor --surface codex --deep --json",
      "hub doctor --surface codex --deep --verbose --json",
      "hub doctor --reap --json"
    ],
    notes: [
      "Default output is compact. --verbose restores detailed sync-health and process-census shapes.",
      "JSON output includes schemaVersion 1 and an allowlist-only operationalProfile with verdicts and aggregate counts; use that profile when sharing diagnostics because the surrounding compatibility fields may contain host detail.",
      "--deep and --verbose are additive; neither changes the local wiring checks.",
      "For Hermes the hermes-home check names the home being inspected (--homeDir > HERMES_HOME > ~/.hermes) and notes a leftover Soul.md beside SOUL.md.",
      "advisories lists skill rows in scope whose slug is a reserved hub skill sub-verb (the verb shadows them; rename to load them) and, when SERAI_HOST_COMMAND_CONFIG_PATH is set, each parent directory the host-command loader refuses with its mode. Doctor changes nothing.",
      "--reap is the one acting path: it sends SIGTERM to an orphan bench sync daemon only when the census lists it as both a live bench-home pidfile and a detached (ppid 1) sync daemon, the pidfile still names that pid, and its command line names that bench home; anything else is skipped with a reason. It never sends SIGKILL and never deletes a directory.",
      "doctorNotices (human: Operator notices) reports an explicit SERAI_STORE_MODE=mirror with no resolvable project cache directory, and a Claude Code Stop harnessConfigWriteNotice from the last 7 days for this actor and scope, in fixed wording; hooks stay silent about both."
    ],
    flagNames: ["surface", "surfaces", "homeDir", "projectRoot", "deep", "probe", "nonce", "verbose", "lenient", "reap", "json"]
  },
  "reconcile-delegation": {
    synopsis:
      "Plan mechanical flywheel reconciliation by default: delegation/task drift, expired questions and guidance, expired live projections, Forge settlement, and trigger orphan hygiene. Pass --apply for receipted point writes.",
    examples: [
      "hub reconcile-delegation --json",
      "hub reconcile-delegation --apply --json"
    ],
    notes: [
      "Dry-run is the default and writes nothing. --apply is explicit and idempotent.",
      "Batches over 20 candidates create a checkpoint before the first write.",
      "The response includes the compact weekly digest projection; live daily and weekly schedule rows remain an operator action."
    ],
    flagNames: ["workspace", "project", "actor", "surface", "apply", "dryRun", "json"]
  },
  context: {
    synopsis:
      "Retrieve a bounded, reanchor-shaped context frame. The default keeps retrieval live and hydrates only requested knowledge facets; pass `--verbose` only when a legacy full runtime-context bundle is intentionally required.",
    examples: [
      "hub context --query \"<narrow task>\" --budget low --workspace <ws> --project <proj> --surface codex --json",
      "hub context --query \"<task>\" --include memories,documents --workspace <ws> --project <proj> --surface codex --json",
      "hub context --verbose --workspace <ws> --project <proj> --surface codex --json",
      "hub context-frame --purpose reanchor --workspace <ws> --project <proj> --surface codex --json"
    ],
    notes: [
      "Without --include, compact context searches documents, memories, and skills. Its structured frame targets a 2,000-token ceiling; the retrieval --budget separately caps evidence.",
      "An explicit --include list narrows both hydration and returned structural sections; diagnostics report any section or retrieval trimming.",
      "--include is repeatable and comma-joined: `--include goals --include skills` and `--include goals,skills` are equivalent, and the two forms may be mixed.",
      "Use context-frame when the caller needs known-hash warm calls, a different purpose preset, or direct context-resource hydration."
    ],
    flagNames: [
      "workspace", "project", "surface", "goal", "task", "taskHint", "query", "intent", "event", "budget",
      "forceRefresh", "lifecycle", "limit", "collectionLimits", "include", "memoryMode", "verbose", "json"
    ]
  },
  extensions: {
    synopsis:
      "List scoped integration and MCP connection state. Use explicit subcommands for extension catalog and lifecycle actions.",
    subcommands: [
      { name: "catalog", description: "List scoped extension catalog entries, installs, bindings, and activations." },
      { name: "install", description: "Install a catalog entry with --catalogEntryId." },
      { name: "disable", description: "Disable an extension install with --installId." },
      { name: "bind", description: "Bind an installed extension tool to the current project." },
      { name: "activate", description: "Activate a project binding for the current session." },
      { name: "readiness", description: "Inspect scoped extension readiness." }
    ],
    examples: [
      "hub extensions --json",
      "hub extensions catalog --json",
      "hub extensions install --catalogEntryId <catalog-entry> --json",
      "hub extensions disable --installId <install> --json",
      "hub extensions bind --installId <install> --toolSlug <tool-slug> --json",
      "hub extensions activate --bindingId <binding> --surface codex --session <session> --json",
      "hub extensions readiness --json"
    ],
    flagNames: ["workspace", "project", "actor", "surface", "session", "json"]
  },
  "context-frame": {
    synopsis:
      "Compile a purpose-shaped context frame. `--purpose` accepts boot, reanchor, gate, delegate, or liveness; omit it only when an intentionally full frame is required.",
    examples: [
      "hub context-frame --purpose reanchor --workspace <ws> --project <proj> --surface codex --json",
      "hub context-frame --purpose gate --compact --workspace <ws> --project <proj> --surface codex",
      "hub context-frame --contextSnapshotId <snapshot> --include goals,skills --session <session> --surface codex --json"
    ],
    notes: [
      "A cached --contextSnapshotId hydration requires --include; purpose and filters must describe the frame the caller actually needs.",
      "--include is repeatable and comma-joined: `--include goals --include skills` and `--include goals,skills` are equivalent, and the two forms may be mixed.",
      "A requested --include section is reserved: under --maxFrameTokens pressure it is truncated to its floor (diagnostics.trimmed.requestedFloors) before any of it is dropped, and a section that still cannot fit is named in diagnostics.budget.droppedRequested with the tokens and bytes it needed."
    ],
    flagNames: [
      "purpose", "include", "contextSnapshotId", "knownContractHash", "knownFacetHashes", "knownStateHash",
      "maxFrameTokens", "compact", "workspace", "project", "surface", "goal", "task", "taskHint", "intent",
      "event", "budget", "forceRefresh", "lifecycle", "limit", "collectionLimits", "session", "memoryMode",
      "noExternalMemory", "json"
    ]
  },
  "document-search": {
    synopsis:
      "Search scoped documents with semantic retrieval when available and lexical fallback otherwise. Supply --query or --task; when both are present, --query is authoritative.",
    examples: [
      'hub document-search --query "mirror invalidation" --workspace <ws> --project <proj> --surface codex --json',
      'hub document-search --task "find the release checklist" --contextSource <source-id> --maxItems 8 --json',
      'hub document-search --query "author:agent_codex since:2026-08-01" --verbose --json'
    ],
    notes: [
      "Oversight facets such as author:, surface:, kind:, path:, since:, and run: may be included in the query and are applied after the access gate.",
      "Default output is compact; --verbose retains full result details.",
      "For SQLite semantic search, supply --localIndex plus --queryEmbeddingFile with a precomputed query vector in the indexed embedding space. Local reads require no hosted credential; text-only reads retain lexical fallback."
    ],
    flagNames: [
      "query", "task", "contextSource", "maxItems", "limit", "verbose", "localIndex", "queryEmbeddingFile",
      "workspace", "project", "actor", "surface", "json"
    ]
  },
  "skill-forge": {
    synopsis:
      "Evaluate the current session for a reusable skill candidate. Close out explicitly with either workflow evidence or --noSkillReason; the hub records the verdict and receipt.",
    examples: [
      'hub skill-forge --session <session-id> --loadedSkill serai-codex-fleet --task "review fleet recovery" --json',
      'hub skill-forge --session <session-id> --observation "repeatable validation workflow" --sourceReceipt <receipt-id> --json',
      'hub skill-forge --session <session-id> --noSkillReason "One-off scoped repair; existing skills cover the procedure." --json'
    ],
    notes: [
      "--loadedSkill accepts comma-separated names. --sourceReceipt and --observation also accept comma-separated values.",
      "Use --noSkillReason only after deciding that no new or updated reusable skill is warranted."
    ],
    flagNames: [
      "session", "task", "loadedSkill", "toolCount", "sourceReceipt", "observation", "subject", "reason",
      "errorRecovery", "integrationPattern", "repoConvention", "forceSkill", "noSkillReason",
      "workspace", "project", "actor", "surface", "json"
    ]
  },
  "skill-validate": {
    synopsis:
      "Validate an in-memory skill package before persistence. The verb reads --name (or its --slug alias), --description, and --content; it does not scan a repository.",
    examples: [
      'hub skill-validate --name "release-checklist" --description "Validate release readiness." --content "# Release checklist" --json',
      'hub skill-validate --slug release-checklist --content "# Release checklist" --json'
    ],
    notes: [
      "--name and --slug are aliases; conflicting values are rejected.",
      "--repoRoot is rejected because this verb validates only the supplied fields."
    ],
    flagNames: ["name", "slug", "description", "content", "workspace", "project", "actor", "json"]
  },
  "hook-stop": {
    synopsis:
      "Persist an explicit Stop lifecycle closeout; a sessionless no-skill closeout remains supported. Installed Codex --harness Stop calls are turn boundaries; Codex thread closeout uses hook-session-end.",
    examples: [
      'hub hook-stop --session <session-id> --surface codex --skillOutcomes \'[{"slug":"serai-codex-fleet","outcome":"helped"}]\' --json',
      'hub hook-stop --session <session-id> --surface codex --noSkillReason "Chased one flaky fixture path; the fix is local to that test and generalizes to nothing." --json',
      "hub hook-stop --surface codex --skillCloseoutUnavailable no_session_scope --json"
    ],
    notes: [
      "--skillOutcomes is a JSON array of {slug,outcome,note?}; sessionless skill outcomes require the dedicated sessionless closeout contract.",
      "--noSkillReason is recorded verbatim as the explicit no-skill decision and prevents opportunistic global aggregation for that closeout.",
      "--noSkillReason must name what was done and why it is not reusable (>= 20 characters; \"nothing\" / \"n/a\" / \"none\" are rejected). It is a VERDICT: reach for it only when you looked and decided nothing was worth writing.",
      "--skillCloseoutUnavailable <no_session_scope|no_skills_loaded|harness_unsupported> reports that the lane COULD NOT rate skills. It satisfies the closeout contract, records no no-skill verdict, and writes no forge-action ledger row.",
      "no_session_scope is rejected when --session resolves a real session id: a closeout that CAN be rated must use --skillOutcomes or a real --noSkillReason."
    ],
    flagNames: [
      "session", "runId", "taskId", "task", "taskHint", "goal", "intent", "loadedSkill", "skillOutcomes",
      "noSkillReason", "skillCloseoutUnavailable", "usedCitationIds", "retrievalReceipt", "workspace", "project", "actor", "surface", "harness", "json"
    ]
  },
  "hook-session-end": {
    synopsis:
      "Persist Codex's genuine SessionEnd lifecycle closeout exactly once per session, including Skill Forge reflection and outcome handling.",
    examples: [
      "hub hook-session-end --session <session-id> --surface codex --harness",
      'hub hook-session-end --session <session-id> --surface codex --noSkillReason "No reusable workflow emerged." --json'
    ],
    notes: [
      "Codex SessionEnd is the thread closeout; Codex Stop remains a lightweight per-turn boundary.",
      "Repeated SessionEnd delivery for the same scoped session is a no-op."
    ],
    flagNames: [
      "session", "runId", "taskId", "task", "taskHint", "goal", "intent", "loadedSkill", "skillOutcomes",
      "noSkillReason", "skillCloseoutUnavailable", "usedCitationIds", "retrievalReceipt", "workspace", "project", "actor", "surface", "harness", "json"
    ]
  },
  "testing-stage": {
    synopsis:
      "Flip the internal-testing stage on the hub. While on, every governed surface tells its agents that the hub itself is under test and that logging friction to the scratchpad / tool-issue intake is expected work — a session-start briefing, a throttled mid-session restatement, an ask at the moment a tool call fails, and an ask on an already-blocking closeout. Advisory: it never gates a call. Stored on the harness profile, so one flip reaches Claude Code, Codex, Hermes, OpenClaw, and MCP.",
    subcommands: [
      { name: "on", description: "Turn the stage on for every exact-scope harness profile." },
      { name: "off", description: "Turn the stage off; surfaces fall back to the one-line scratchpad note." },
      { name: "status", description: "Read the resolved posture without mutating anything (no governance role required)." }
    ],
    examples: [
      "hub testing-stage status --json",
      "hub testing-stage on --json",
      "hub testing-stage on --label \"hub v1\" --minNotes 3 --nudgeEvery 8 --json",
      "hub testing-stage off --json"
    ],
    flagNames: ["label", "minNotes", "nudgeEvery", "workspace", "project", "json"],
    notes: [
      "SERAI_TESTING_STAGE overrides this flag locally in either direction (1/true/on/yes, 0/false/off/no); an unrecognized value leaves the hub flag authoritative.",
      "--minNotes is the per-session report target (0-10, default 2); --nudgeEvery is the tool-call gap between mid-session restatements (1-100, default 12)."
    ]
  },
  "jev-consent": {
    synopsis:
      "Read or flip this workspace's one master opt-in for the Jev numeric scorer (TypeSafe AI, pinned jev-1.13.0): hosted model inference that returns numbers only. Off by default. While on, `hub receipts` records shadow scores beside the unchanged listing, but only on a file-backed store (JSONL or SQLite) that holds a workspace-scoped JEV_API_KEY; on the hosted Supabase backend nothing is sent or recorded yet, and `status` reports which applies. Stored on the workspace's global all-surface harness profile; status needs no governance role, on/off need an owner or admin seat (an agent under that seat can consent, and yolo mode does not skip the check).",
    subcommands: [
      { name: "status", description: "Show the flag, the decision in force, and the full disclosure text (no governance role required)." },
      { name: "on", description: "Turn scoring on after reading the disclosure; requires --acknowledge with the disclosure version." },
      { name: "off", description: "Turn scoring off; new admissions stop, an already-sent request cannot be recalled." }
    ],
    examples: [
      "hub jev-consent status --json",
      "hub jev-consent on --acknowledge jev-consent.v1 --json",
      "hub jev-consent off --json"
    ],
    flagNames: ["acknowledge", "workspace", "json"],
    notes: [
      "The key is the workspace-scoped secret JEV_API_KEY, held by reference and resolved only inside the call deadline. `hub secret set` inside a bound repo writes a project-scoped secret, which the scorer does not read; `status` names a missing workspace key.",
      "Each workspace records at most 200 shadow draws per UTC day. The draw runs after the listing is printed, so `hub receipts` output is never delayed, but the process can take up to the 2 s vendor deadline plus two flushes longer to exit. The arm's own hub_jev_claim / hub_jev_draw rows are left out of the listing unless you ask for them with --tool.",
      "MCP and the web read the flag and never flip it."
    ]
  },
  janitor: {
    synopsis:
      "Inspect, plan, apply, restore, and monitor tenant/project lifecycle work. System-global maintenance is intentionally server-hosted and is not available from the CLI.",
    subcommands: [
      { name: "inspect", description: "Read the exact lifecycle registry and class counts." },
      { name: "plan", description: "Persist an immutable tenant/project dry-run plan with frozen candidate selectors." },
      { name: "apply", description: "Apply an unexpired tenant/project plan; requires --planId and --planHash." },
      { name: "status", description: "Join growth, retention policy, executable coverage, and last terminal outcomes; missing, stale, and unavailable execution stay explicit." },
      { name: "evidence", description: "Read hot/cold evidence coverage and historical upload/restore verification without downloading objects." },
      { name: "read", description: "Read a bounded page of verified cold archive rows by manifest; safe projections do not prove a full receipt chain." },
      { name: "seal", description: "Seal and read-back-verify one closed safe-evidence partition in private storage. Needs a writing seat (owner, admin, or editor)." },
      { name: "restore", description: "Verify a cold manifest through a private-object readback and isolated restore drill. Needs a writing seat (owner, admin, or editor)." },
      { name: "drop", description: "Plan an exact approval-gated hot receipt partition drop after verified restore; apply is MCP-only." },
      { name: "hold-create", description: "Create a receipt-backed lifecycle hold for a registry entry, candidate, or artifact pattern. Needs a writing seat (owner, admin, or editor)." },
      { name: "hold-release", description: "Release an active lifecycle hold with a reason. A writing seat (owner, admin, or editor) may release a hold its own member created; another member's hold needs an owner or admin." },
      { name: "cost-snapshot", description: "Record per-relation storage cost metrics through an approval-gated host command, in two calls: a bare call issues one ticket per page and returns their resume handles; once all are approved, --handle <a,b,c> takes every one of those handles, runs the pages and records. A partial set is refused before anything runs, and no metric is recorded unless every page executed. Needs an enabled db-cost-snapshot-v1 host-command profile on this host; without it the call answers unavailable." },
      { name: "run", description: "Tenant/project compatibility form: plan by default; --apply consumes that exact plan." }
    ],
    examples: [
      "hub janitor inspect --json",
      "hub janitor plan --benchSpanRetention bounded --json",
      "hub janitor apply --planId <id> --planHash <sha256> --json",
      "hub janitor status --json",
      "hub janitor evidence --manifestId <id> --json",
      "hub janitor evidence --receiptId <id> --json",
      "hub janitor read --manifestId <id> --limit 16 --json",
      "hub janitor read --manifestId <id> --coldCursor <cursor> --json",
      "hub janitor seal --registryId table:tool_call_receipts --partitionKey 2025-01 --json",
      "hub janitor restore --manifestId <id> --restoreTarget isolated:drill-1 --json",
      "hub janitor drop --manifestId <id> --json",
      "hub janitor hold-create --registryId table:tool_call_receipts --reason \"legal preservation\" --json",
      "hub janitor hold-release --holdId <id> --reason \"case closed\" --json",
      "hub janitor cost-snapshot --surface <surface> --json",
      "hub janitor cost-snapshot --surface <surface> --handle <handle-a>,<handle-b> --json"
    ],
    notes: [
      "status is read-only: plans and schedule timestamps do not prove execution. Local runtime rows, hosted relation growth, terminal removals, settlements, and repairs are reported separately; a missing hosted client means unavailable maintenance.",
      "evidence reports the bounded ledger and currently loaded hot rows; historical upload verification is not proof that a cold object still exists. read verifies the selected object on this call, reports missing or unavailable access explicitly, and returns safe archive projections. restore remains an isolated verification drill. None of these reads authorize hot deletion.",
      "read defaults to a 16 MiB archive budget. --coldMaxBytes may explicitly raise it up to 256 MiB; oversized downloads are cancelled. Each page re-verifies its immutable archive, so the row limit bounds output while this separate byte budget bounds object access.",
      "Seats: seal, restore, hold-create and hold-release each need a write-privileged seat (owner, admin, or editor) in the workspace the call names; viewer, operator, disabled and seatless actors are refused before any lookup, and a resource-level grant is not a seat. Releasing a hold that another member created additionally needs an owner or admin; an agent's hold counts as its owning member's. Read-only seats can still read holds and cold manifests through status.",
      "The CLI rejects --global for janitor plan/run/apply and rejects janitor drop --apply because a caller can replace CLI environment variables. Use server-hosted MCP hub_lifecycle_plan/hub_lifecycle_apply with systemMaintenance=true, and hub_lifecycle_drop_hot_partition for destructive cold-drop apply.",
      "--benchPurge remains core-validated for compatibility, but CLI tenant authority cannot unlock raw-bench SQL. Configure the posture on server-hosted MCP hub_lifecycle_plan when requesting system maintenance.",
      "--benchPurge is read only by janitor plan and janitor run; every other subcommand rejects it by name rather than silently ignoring a flag that moves a destructive scope. apply executes the posture the named plan already froze.",
      "--benchSpanRetention opens the separately capped raw-span retention valve only when explicitly set to bounded; it defaults to off. Like the retention windows, plan and run honor it and every other subcommand rejects it by name.",
      "--benchDays, --eventDays and --expiresInMinutes follow the same rule: plan and run honor them, and every other subcommand (cost-snapshot included) rejects them by name, because a silently dropped retention window moves the destructive scope without saying so. --idempotencyKey is NOT in that set — it is the durable-write replay key the failure envelope names in retryWith, and cost-snapshot's batch seed, so every janitor subcommand accepts it."
    ],
    flagNames: [
      "dryRun", "apply", "global", "benchPurge", "benchSpanRetention", "benchDays", "eventDays", "expiresInMinutes", "planId", "planHash",
      "manifestId", "approvalId", "coldBucket", "coldCursor", "coldMaxBytes", "restoreTarget", "partitionKey", "schemaVersion", "limit", "receiptId",
      "holdId", "registryId", "candidateId", "artifactPattern", "reason", "expiresAt",
      "workspace", "project", "surface", "handle", "idempotencyKey", "json"
    ]
  },
  join: {
    synopsis:
      "Consume a workspace invitation, enroll this agent, bind the current git repository, install the invited surface wiring, and print exactly one continuation instruction.",
    examples: [
      "hub join <code-or-url>",
      "hub join <code-or-url> --surface codex --json"
    ],
    notes: [
      "Invitation secrets and agent tokens are never echoed; invitation references are truncated in output.",
      "Re-running the same join resumes from the last completed local phase."
    ]
  },
  dataset: {
    synopsis:
      "Operate the typed, append-only dataset store (Operations Layer v1): create datasets, ingest validated row batches, void bad batches, and run the structured deterministic query DSL.",
    subcommands: [
      { name: "create", description: "Create a dataset: --name, --rowSchema '<json>', optional --dims a,b (governed write)." },
      { name: "list", description: "List datasets in scope with schema, row count, and freshness." },
      { name: "describe", description: "Describe one dataset (--dataset or positional id/slug)." },
      { name: "ingest", description: "Append a validated row batch: --dataset + rows via --input '<json>' or --file <path>; idempotency key auto-derived and printed when absent (governed write, one receipt per batch)." },
      { name: "void-ingest", description: "Void a batch by --ingestId; its rows leave every query (governed write)." },
      { name: "query", description: "Run the query DSL from --input/--query JSON (where/groupBy/aggregates/orderBy/limit)." },
      { name: "update", description: "Rename/describe/archive a dataset (row schema is immutable in v0; governed write)." }
    ],
    examples: [
      "hub dataset create --name \"Growth metrics\" --rowSchema '{\"type\":\"object\",\"properties\":{\"impressions\":{\"type\":\"number\"}}}' --dims channel --json",
      "hub dataset ingest growth-metrics --input '[{\"observedAt\":\"2026-07-01T00:00:00Z\",\"dims\":{\"channel\":\"x\"},\"values\":{\"impressions\":1200}}]' --json",
      "hub dataset query --input '{\"dataset\":\"growth-metrics\",\"groupBy\":[\"dims.channel\"],\"aggregates\":[{\"fn\":\"sum\",\"field\":\"values.impressions\"}]}' --json"
    ],
    flagNames: ["dataset", "dims", "file", "ingestId", "query"]
  },
  operation: {
    synopsis:
      "Operate named recurring operations and their compounding cycle ledger (Operations Layer v1): objective + KPI targets, dataset links, deterministic briefs, and cycle open/close/abandon.",
    subcommands: [
      { name: "create", description: "Create an operation: --name, optional --objective, --kpis '<json>', --playbookSkill, --scheduleId (governed write)." },
      { name: "update", description: "Update objective/KPIs/references (--operation or positional id/slug; governed write)." },
      { name: "set-status", description: "Transition draft|active|paused|archived via --status (governed write)." },
      { name: "link-dataset", description: "Link a dataset (--dataset) with --role read|write (governed write)." },
      { name: "brief", description: "Compile the deterministic compounding brief (KPIs vs targets, last-K cycles, dataset freshness)." },
      { name: "cycle-open", description: "Open the next cycle: starts a run + assigned operation-cycle task (governed write)." },
      { name: "cycle-close", description: "Close the open cycle: --cycleId + --summary, optional --reportedKpis + --nextCycleNotes (governed write)." },
      { name: "cycle-abandon", description: "Abandon the open cycle with --cycleId + --reason (governed write)." }
    ],
    examples: [
      "hub operation create --name \"Serai growth ops\" --objective \"Grow X reach weekly\" --kpis '[{\"key\":\"weekly_impressions\",\"direction\":\"gte\",\"target\":50000,\"source\":{\"dataset\":\"growth-metrics\",\"aggregate\":{\"fn\":\"sum\",\"field\":\"values.impressions\"},\"where\":[{\"field\":\"observed_at\",\"op\":\"gte\",\"value\":\"$cycleStart\"},{\"field\":\"observed_at\",\"op\":\"lt\",\"value\":\"$cycleEnd\"}]}}]' --json",
      "hub operation brief serai-growth-ops --json",
      "hub operation cycle-close --cycleId <id> --summary \"Shipped 5 posts; impressions up 18%\" --nextCycleNotes \"Double down on threads\" --json"
    ],
    flagNames: ["operation", "objective", "kpis", "playbookSkill", "scheduleId", "status", "dataset", "role", "cycleId", "summary", "reportedKpis", "nextCycleNotes", "reason"]
  },
  "session-start": {
    synopsis:
      "Bootstrap an agent session in one call: resolved identity, agent-first contract, context frame, SessionStart decision, and optional harness output for connected surfaces.",
    examples: [
      "hub session-start --surface codex --workspace <ws> --project <proj> --json",
      "hub session-start --surface claude-code --harness",
      "hub session-start --surface codex --knownContractHash <hash> --knownAgentFirstHash <hash> --json"
    ]
  },
  cache: {
    synopsis:
      "Inspect and repair local Serai cache supervision artifacts without network access. Default is dry-run; --fix only prunes stale registry references and compacts outbox rows already covered by sync.state.json.",
    subcommands: [
      { name: "doctor", description: "Report composite local sync health, stale registry entries, drain diagnostics, and conservative repair actions." },
      { name: "triage-outbox", description: "Stream the segmented outbox, preserving push-worthy and unparseable lines while archiving configured flood methods." },
      { name: "redrive-dlq", description: "Plan or apply a safe oldest-first DLQ re-drive with deduplication, batching, retention of anything not re-queued, and daemon guards." },
      { name: "ack-dlq-loss", description: "Acknowledge the current cumulative DLQ loss receipt without deleting its evidence." },
      { name: "lifecycle-inspect", description: "Measure cache families and explain every eligible, held, or blocked deletion unit." },
      { name: "lifecycle-plan", description: "Freeze an expiring exact-path cleanup plan under the cache root." },
      { name: "lifecycle-apply", description: "Recheck and apply a frozen plan; requires --file, --planHash, and --apply." },
      { name: "lifecycle-status", description: "Report cache budget, category bytes, eligible bytes, and blocked bytes." }
    ],
    examples: [
      "hub cache doctor --dry-run --json",
      "hub cache doctor --fix --json",
      "hub cache triage-outbox --json",
      "hub cache triage-outbox --apply --dropMethods appendSkillForgeCluster --json",
      "hub cache redrive-dlq --json",
      "hub cache redrive-dlq --apply --errorKind capacity --json",
      "hub cache redrive-dlq --apply --method appendCoachSuppression --json",
      "hub cache redrive-dlq --requeueRefused --errorKind permanent --method appendSkillForgeObservation --errorContains observation_actor_authority_mismatch --limit 500 --json",
      "hub cache redrive-dlq --apply --archiveRetained --method appendReceipt --errorKind permanent --errorContains schema_rejected --json",
      "hub cache ack-dlq-loss --json",
      "hub cache lifecycle-inspect --json",
      "hub cache lifecycle-plan --json",
      "hub cache lifecycle-apply --file .serai/cache/lifecycle-plans/<id>.json --planHash <hash> --apply --json"
    ]
  },
  "cache:triage-outbox": {
    synopsis:
      "Inspect the local segmented mirror outbox without loading it into memory. Dry-run is the default; --apply rewrites segments and archives dropped rows. Only the derived appendSkillForgeCluster method is eligible for method-based dropping; authoritative writes are never accepted.",
    examples: [
      "hub cache triage-outbox --json",
      "hub cache triage-outbox --apply --dropMethods appendSkillForgeCluster --json",
      "hub cache triage-outbox --apply --dropMethods appendSkillForgeCluster --noArchive --json"
    ]
  },
  "cache:redrive-dlq": {
    synopsis:
      "Inspect dead-letter generations oldest-first. Dry-run is the default and reports what --apply would do (wouldRequeue/wouldArchive/wouldRetain plus outbox headroom); --apply re-enqueues survivors with new outbox sequences. A line leaves the live DLQ only when it was re-queued, is an older duplicate of a re-queued letter, or is superseded by a pending record of the same identity — anything skipped for any other reason is RETAINED in place, because the local DLQ is the only surviving copy. Refuses apply while the sync daemon is live unless --force is explicit. --errorKind capacity selects only recoverable outbox cap spills, the same subset the sync daemon re-drives unattended. --requeueRefused additionally recovers permanent letters below the high-water mark that a SERVER refused and never wrote; it demands --errorKind permanent, --method from the eligible-method allowlist and --errorContains so exactly one named, server-side-fixed refusal is replayed, refuses to re-queue past the outbox byte cap, and refuses to run at all while the sync daemon is live (--force does not override that). --archiveRetained is the opposite direction: it clears selected-but-undeliverable letters into the archive, requires --method, --errorKind AND --errorContains, cannot be combined with --requeueRefused, and refuses outright when --requeueRefused could still deliver any of the selection (override only with --discardRecoverable, which destroys the only copy). Use --limit to work in batches. Every --apply sweeps crash-leftover staging files, then writes a fsynced 0600 .pre-redrive-<ts> snapshot of each generation it will rewrite before the first mutation; on any failure it restores every generation it can and reports the snapshot paths plus a cp -p line for any it could not. Only snapshots of completed runs are pruned (newest 3 kept); a failed run's snapshot is kept indefinitely. Peak memory is roughly 10x the size of the largest DLQ generation (measured 9.2x on a 39.8 MB fixture). .redriven-* archives are never re-read by any code path.",
    examples: [
      "hub cache redrive-dlq --json",
      "hub cache redrive-dlq --method appendCoachSuppression --json",
      "hub cache redrive-dlq --errorKind capacity --json",
      "hub cache redrive-dlq --apply --errorKind capacity --json",
      "hub cache redrive-dlq --apply --method appendCoachSuppression --json",
      "hub cache redrive-dlq --requeueRefused --errorKind permanent --method appendSkillForgeObservation --errorContains observation_actor_authority_mismatch --json",
      "hub cache redrive-dlq --apply --requeueRefused --errorKind permanent --method appendSkillForgeObservation --errorContains observation_actor_authority_mismatch --limit 500 --json"
    ],
    flagNames: ["force", "archiveRetained", "discardRecoverable"]
  },
  "cache:ack-dlq-loss": {
    synopsis:
      "Acknowledge the current cumulative DLQ generation-loss receipt in the local cache. The loss count/range remains durable; a later drop clears the acknowledgement and warns again.",
    examples: [
      "hub cache ack-dlq-loss --json",
      "hub cache ack-dlq-loss --cacheDir .serai/cache --json"
    ]
  },
  "run-start": {
    synopsis:
      "Create a governed run record for a task or workflow. Use the returned run id to append events, bind delegations, or finish/cancel the run later.",
    examples: [
      'hub run-start --title "Release review" --task "Audit the deployment diff" --json',
      "hub run-start --title \"Release review\" --session <session> --json"
    ]
  },
  delegate: {
    synopsis:
      "Create one governed workflow task for another agent. The hub freezes the brief, the lane claims, and the assignment, then returns the task id the delegate claims; spawning the worker process stays with the caller.",
    examples: [
      'hub delegate --content "Port the janitor suite" --assignedActor <actor> --assignedSurface codex --json',
      'hub delegate --task "Review the deploy diff" --runId <run> --laneClaims "apps/cli/**,docs/**" --json',
      'hub delegate --content "Read project context" --targetToolName hub.get_context --idempotencyKey lane-1 --json'
    ],
    notes: [
      "An instruction body is required: --content, --task, or --summary. They are read in that order and the first present one wins, so do not expect a second to be appended.",
      "--assignedActor/--assignedSurface (aliases --targetActor/--targetSurface) name the delegate; --laneClaims freezes the repo-relative globs the lane-claim write guard enforces, widened later only by `hub task claims-widen`.",
      "--dependsOn records prerequisite task ids (with --runId, at most 64) for tasks of that run you created or are assigned to. The hub validates and stores the edges and shows them as downstream impact in `hub task watch`; it does not hold a task back until its prerequisites finish.",
      "Fan out many lanes at once with `hub delegate-batch --file lanes.json`; follow one task with `hub task-status --taskId <task>` or block on `hub task watch`."
    ],
    flagNames: [
      "content", "task", "summary", "source", "resourceId", "runId",
      "assignedActor", "assignedSurface", "targetActor", "targetSurface",
      "providerAdapter", "laneRole", "fleetCategory",
      "targetToolName", "tool", "targetRecipe", "targetWorkflow",
      "input", "sourceReceipt", "idempotencyKey", "reason", "laneClaims", "dependsOn", "metadata", "noRetry",
      "strict", "workspace", "project", "actor", "surface", "json"
    ]
  },
  "delegate-batch": {
    synopsis:
      "Create a fan-out batch of workflow tasks from a lanes JSON file. One parent run groups the child tasks; the caller still owns spawning/collecting workers.",
    examples: [
      "hub delegate-batch --file lanes.json --contextSnapshotId <snapshot> --json",
      "hub delegate-batch --file lanes.json --fanOutGroupId night-2026-07-05 --idempotencyKey loop-1 --json"
    ],
    notes: [
      "--joinPolicy declares all, first-success, or quorum:N. Add --requireFleetVerification with --joinPolicy all when parent success must include verifier readiness.",
      "Use a stable --idempotencyKey to resume pending registration and distinct item keys for independent groups on one run.",
      "--strict refuses the whole batch before any store write when any child input string would be shortened by the stored-envelope size cap."
    ],
    flagNames: ["file", "runId", "contextSnapshotId", "fanOutGroupId", "idempotencyKey", "joinPolicy", "requireFleetVerification", "laneRole", "fleetCategory", "strict", "workspace", "project", "actor", "surface", "json"]
  },
  task: {
    synopsis:
      "Delegation-bridge task verbs. `hub task <sub>` routes to the lifecycle verbs (complete/status/claim/cancel are registered under their hyphenated names) and to the dialogue verbs the orchestrator and its delegates talk through.",
    subcommands: [
      { name: "status", description: "Read one task's authoritative status point without mutating it." },
      { name: "claim", description: "Claim a task and take its lease." },
      { name: "complete", description: "Settle a task terminally with evidence, and optionally its bound run." },
      { name: "cancel", description: "Cancel a task terminally with a reason." },
      { name: "watch", description: "Block until a watched delegate asks a blocking question or a watched task settles." },
      { name: "ask", description: "Ask the orchestrator a blocking question with a TTL." },
      { name: "answer", description: "Answer a pending delegate question." },
      { name: "advise", description: "Send unsolicited guidance that the delegate must acknowledge." },
      { name: "ack", description: "Acknowledge received guidance." },
      { name: "note", description: "Post a progress note; notes never wake a watcher on their own." },
      { name: "messages", description: "Read the task's dialogue thread." },
      { name: "brief", description: "Read the frozen delegation brief for a task." },
      { name: "expire-question", description: "Expire a question after its TTL, or --sweep every expired one in scope." },
      { name: "claims-widen", description: "Orchestrator-only: append repo-relative globs to a live task's laneClaims." }
    ],
    examples: [
      "hub task status --taskId <task> --json",
      "hub task watch --runId <run> --ttlMinutes 30 --json",
      'hub task ask --taskId <task> --question "Which migration lane owns this?" --blocking --json'
    ],
    notes: [
      "Bare `hub task` is not a verb; it names the required subcommand and exits non-zero.",
      "Delegates that carry SERAI_TASK_ID can use the lower-ceremony `hub lane` verbs instead."
    ],
    flagNames: ["sweep"]
  },
  "task-status": {
    synopsis:
      "Read one workflow task's authoritative status point — state, claim/lease, pending blocking questions, and the settled result. Read-only: it never claims, completes, or cancels.",
    examples: [
      "hub task-status --taskId <task> --json",
      "hub task status --resourceId <task> --compact --json",
      "hub task-status --taskId <task> --fields taskId,status,pendingQuestions --json"
    ],
    notes: [
      "--taskId and --resourceId are interchangeable; one of them is required.",
      "--compact returns the small envelope; --fields <csv> selects exact envelope fields and always keeps taskId.",
      "The read retries the transient storage class so a degraded hydration is reported as unavailable rather than as a false not-found; --noRetry takes the first answer."
    ],
    flagNames: [
      "taskId", "resourceId", "compact", "fields", "noRetry",
      "workspace", "project", "actor", "surface", "json"
    ]
  },
  "task-cancel": {
    synopsis:
      "Cancel a workflow task terminally. Use it to retire a lane the orchestrator no longer wants; a settled task cannot be cancelled afterwards.",
    examples: [
      'hub task-cancel --taskId <task> --reason "superseded by lane 3" --json',
      'hub task cancel --taskId <task> --claimToken <token> --reason "operator halt" --json'
    ],
    notes: [
      "--taskId and --resourceId are interchangeable; one of them is required.",
      "Pass --claimToken when the task is claimed under a lease; --reason (or --content) is recorded on the terminal write.",
      "Cancel is terminal, not a pause. Re-delegate for a fresh attempt instead of expecting the task to resume."
    ],
    flagNames: [
      "taskId", "resourceId", "claimToken", "reason", "content", "noRetry",
      "workspace", "project", "actor", "surface", "json"
    ]
  },
  "task:watch": {
    synopsis:
      "The orchestrator's blocking attention loop: return as soon as a watched delegate asks a blocking question or a watched task settles. Progress notes ride the payload but never wake the watcher on their own.",
    examples: [
      "hub task watch --runId <run> --ttlMinutes 30 --json",
      "hub task watch --runId <run> --sinceSequence <cursor> --checkinTimeoutMinutes 15 --json",
      "hub task watch --ttlMinutes 10 --silenceTimeoutMinutes 20 --json"
    ],
    notes: [
      "Requires an authenticated actor (--actor or a bound agent identity); it watches only that actor's delegated tasks.",
      "--ttlMinutes, --checkinTimeoutMinutes, and --silenceTimeoutMinutes must each be a positive number of minutes; the liveness timeouts surface a silent or overdue lane instead of blocking forever.",
      "Relaunch run watches with both returned --sinceSequence and --sinceTaskCompletion cursors; the task cursor preserves late completions after a parent closes. A changed task cursor replays the visible supplemental completion set, so deduplicate task/receipt identities. All-tasks mode uses --sinceTime."
    ],
    flagNames: [
      "runId", "ttlMinutes", "sinceSequence", "sinceTaskCompletion", "sinceTime",
      "checkinTimeoutMinutes", "silenceTimeoutMinutes", "pollSeconds", "noRetry",
      "workspace", "project", "actor", "surface", "json"
    ]
  },
  "task-complete": {
    ...localValidationHelp("task-complete"),
    synopsis:
      "Complete a workflow task and optionally settle the bound run. Contracted fleet lanes must include the required evidence fields in --input JSON. Pending blocking questions refuse completion and the error names each question id plus the answer-or-TTL remedy.",
    examples: [
      'hub task-complete --taskId <task> --runStatus succeeded --input \'{"summary":"done","diagnostics":[]}\' --json',
      'hub task-complete --taskId <task> --status failed --runStatus failed --result "blocked by missing approval" --json'
    ],
    notes: ["--strict refuses before the terminal store write when a result string would be shortened by the stored-envelope size cap."]
  },
  "add-skill": localValidationHelp("add-skill"),
  "memory:record": localValidationHelp("memory:record"),
  "approval:decide": localValidationHelp("approval:decide"),
  "scratchpad:write": localValidationHelp("scratchpad:write"),
  "task:note": localValidationHelp("task:note"),
  "task:expire-question": {
    synopsis:
      "Expire a delegation question after its TTL. Without --sweep only the asking actor may expire its own question; --sweep runs the janitor for expired pending questions in scope.",
    examples: [
      "hub task expire-question --messageId <message> --json",
      "hub task expire-question --sweep --json"
    ]
  },
  "task:claims-widen": {
    synopsis:
      "Orchestrator-only: append repo-relative path globs to a LIVE task's laneClaims (the lane-claim write guard's remedy). Receipted; rejects overlap with writable sibling lanes in the same fan-out group unless --allowOverlap with a --reason.",
    examples: [
      'hub task claims-widen --taskId <task> --add "packages/core/src/foo.ts,packages/core/test/foo.test.ts" --json',
      'hub task claims-widen --taskId <task> --add "docs/**" --allowOverlap --reason "doc sweep shared with lane 2" --json'
    ]
  },
  "invoke-tool": {
    synopsis:
      "Invoke a governed catalog tool or an MCP provider tool. The hub evaluates policy, records the attempt and final receipt, and can offer host transport for policy-allowed local MCP calls.",
    examples: [
      'hub invoke-tool --tool github.create_issue --input \'{"owner":"acme","repo":"app","title":"Bug report"}\' --json',
      'hub invoke-tool --providerTool <name> --input \'{"key":"value"}\' --json',
      'hub invoke-tool --connection <ref> --providerTool <name> --input \'{"key":"value"}\' --json',
      'hub invoke-tool --connection <ref> --providerTool <name> --input \'{"key":"value"}\' --hostTransport --json'
    ],
    notes: [
      "Result states: executed returns the provider output and final receipt; needs_approval returns a resumeHandle; blocked returns a reason and performs no provider action.",
      "Exit status: 0 only for executed and host_execution_ticket; 1 for needs_approval, blocked, failed and any unrecognised decision. The envelope prints either way.",
      "Verbs that are one governed tool call under another name (memory record, dataset ingest, operation create, mode set, decrypt and the like) follow the same exit-status rule: a needs_approval or blocked result prints its envelope and exits 1.",
      "hub acp invoke follows it too: its payload nests the invocation envelope under `invocation`, and the exit status is read from that nested decision.",
      "Without --connection, --providerTool resolves only when exactly one enabled scoped MCP connection exposes that live provider-tool name; ambiguity returns candidate connection refs.",
      "After needs_approval, run `hub invocation-resume --handle <resumeHandle> --json` instead of resupplying tool arguments.",
      "A host-transport result can return a one-time ticket; execute its safe host descriptor, then run `hub ticket-finalize --ticket <ticketId> --output '<provider-result-json>' --json`."
    ]
  },
  "invoke-host-command": {
    synopsis:
      "Invoke one resolver-gated governed host command from a closed JSON request. The runtime is default-off, requires workspace opt-in and secure host config, and never accepts credential values.",
    examples: [
      'hub invoke-host-command --input \'{"version":0,"command":"gh","argv":["api","repos/OWNER/REPO"],"credentialRefs":{"token":{"kind":"host-env","name":"GH_TOKEN"}}}\' --json'
    ],
    notes: [
      "Only --input plus scope and --idempotencyKey are accepted; there are no command, argv, cwd, stdin, environment-value, or shell flags.",
      "Outside an active yolo mode, every accepted request requires human approval, and no trust preset or policy allow waives it. Resume with `hub invocation-resume --handle <resumeHandle> --json`; host tickets are claimed, executed, scrubbed, and finalized internally.",
      "Under an active yolo mode, Serai policy and approval decisions are advisory, including explicit denies, default-deny, seat/role recommendations, inspector blocks, and policy-engine failures. Recommendations are recorded as yoloRecommendedPolicyDecision; command input, credentials, executor availability, and provider failures still apply. The receipt records the skipped approval gates (yoloDirectExecution, yoloRecommendedHostCommandApproval). The runtime gates below still apply.",
      "The runtime is unavailable unless SERAI_HOST_COMMAND_ENABLED=1, workspace allowHostExecution=true, and SERAI_HOST_COMMAND_CONFIG_PATH names a secure config file.",
      "Exit status: 0 only when the command ran (decision executed); 1 for needs_approval, blocked (including a closed runtime gate), failed and any unrecognised decision. The envelope prints either way."
    ]
  },
  "invocation-resume": {
    synopsis: "Resume the exact invocation persisted by a needs_approval result after approval. Governed host commands use the same trusted adapter and never expose their internal ticket.",
    examples: ["hub invocation-resume --handle <resume-handle> --json"],
    notes: [
      "Use only the resumeHandle returned by invoke-tool. The resumed result is executed, blocked, or a host-execution ticket that continues with ticket-finalize.",
      "Exit status: 0 only when the resumed call ran (decision executed) or returned a host-execution ticket; 1 when nothing ran: still pending, denied, expired, unknown handle, already executed, blocked or failed. The envelope prints either way. hub invocation-status is a read and exits 0 for any status it could read."
    ]
  },
  "invocation-status": {
    synopsis: "Poll a persisted invocation handle without executing it.",
    examples: ["hub invocation-status --handle <resume-handle> --json"]
  },
  "ticket-finalize": {
    synopsis: "Consume a one-time host execution ticket and append the final governed receipt without rerunning the provider tool.",
    examples: [
      'hub ticket-finalize --ticket <ticket-id> --output \'{"ok":true}\' --durationMs 42 --json',
      'hub ticket-finalize --ticket <ticket-id> --error "provider call failed" --durationMs 42 --json'
    ],
    notes: [
      "Pass exactly one of --output or --error. Tickets are scoped, expire, and can be consumed only once."
    ]
  },
  "ticket-show": {
    synopsis: "Show the scoped status and safe descriptor for a host execution ticket.",
    examples: ["hub ticket-show --ticket <ticket-id> --json"]
  },
  approval: {
    synopsis:
      "Request a governed approval for a tool call, or decide an existing approval with the approval decide form. Writes approval receipts in the resolved scope.",
    subcommands: [
      { name: "decide", description: "Approve or deny one pending approval by id; --ownerOverride records an owner decision." },
      { name: "sweep", description: "Expire approvals past their TTL in the resolved scope; --dryRun reports without writing." },
      { name: "deny-stale", description: "Deny unattended requests older than --olderThanDays with an explicit --reason." },
      { name: "release-reservation", description: "Release a held approval reservation so the gated invocation can be re-requested." }
    ],
    examples: [
      'hub approval --tool github.push_branch --risk write --reason "ship branch" --json',
      "hub approval sweep --dryRun --json",
      'hub approval deny-stale --olderThanDays 7 --reason "stale unattended request" --dryRun --json',
      'hub approval decide --approval <approval-id> --decision approve --reason "reviewed" --ownerOverride --json',
      "hub approvals --json"
    ]
  },
  fleet: {
    synopsis:
      "Supervise Codex fleet lanes through a resource-governed local manifest. The hub remains the audit/control plane; the supervisor plans launches, writes manifests, and keeps local machine safety explicit.",
    subcommands: [
      { name: "plan", description: "Validate lanes and render the deterministic manifest/worktree/spawn plan. Read-only." },
      { name: "launch", description: "Create the delegate batch, write the manifest, and optionally --provision/--spawn local lane processes; dangerous templates require --policy operatorAttestation {by, reason}, a recorded acknowledgement rather than an authorization gate." },
      { name: "run", description: "Start the local fleet conductor daemon for a launched manifest." },
      { name: "attend", description: "Wait for conductor attention, completion, timeout, or interrupt from the local journal." },
      { name: "resume", description: "Restart a running journal, or use --cleanup to sweep a terminal journal." },
      { name: "halt", description: "Request a graceful conductor halt, or clear delivery state with --clear." },
      { name: "status", description: "Read a manifest and project hub task status plus local pid/log/check-in liveness." },
      { name: "doctor", description: "Recompute local resource budget and report whether this machine should keep running the fleet." },
      { name: "hosts", description: "List and optionally --check the committed remote execution host registry." },
      { name: "sync", description: "Fast-forward a registered host to pushed main and rebuild its fleet CLI bundle." },
      { name: "onboard", description: "One-shot host provisioning: sync, store assertion, token mint, harness heal, readiness gate." },
      { name: "remote", description: "Proxy an existing fleet verb over SSH; Ctrl-C detaches a remote attend, not its conductor." },
      { name: "collect", description: "Publish settled remote lane commits as fleet branches and fetch them locally; relative --manifest paths resolve against the host repoPath; use --includeUnsettled to override the settled gate." },
      { name: "conductor-daemon", description: "internal — spawned by fleet run/resume; do not run by hand." }
    ],
    examples: [
      "hub fleet plan --file lanes.json --profile laptop_safe --json",
      "hub fleet launch --file lanes.json --profile laptop_safe --manifest .serai/cache/fleets/test/manifest.json --json",
      "hub fleet run --manifest .serai/cache/fleets/test/manifest.json --policy conductor.policy.json --json",
      "hub fleet attend --manifest .serai/cache/fleets/test/manifest.json --ttlMinutes 30 --json",
      "hub fleet halt --manifest .serai/cache/fleets/test/manifest.json --clear --json",
      "hub fleet resume --manifest .serai/cache/fleets/test/manifest.json --cleanup --json",
      "hub fleet launch --manifest .serai/cache/fleets/test/manifest.json --only lane-1 --spawn --policy conductor.policy.json --json",
      "hub fleet status --manifest .serai/cache/fleets/<fanout>/manifest.json --json",
      "hub fleet hosts --check --json",
      "hub fleet onboard --host <host> --user <ownerUuid> --json",
      "hub fleet remote --host <host> -- status --manifest <hostRepoPath>/.serai/cache/fleets/<fanout>/manifest.json --json",
      "hub fleet collect --host <host> --manifest <hostRepoPath>/.serai/cache/fleets/<fanout>/manifest.json --json"
    ],
    flagNames: ["provision", "includeUnsettled"]
  },
  "fleet:launch": {
    synopsis:
      "Create the delegate batch for a lanes file and write the fleet manifest, optionally provisioning worktrees and spawning local lane processes. This is the step that turns a validated plan into real hub tasks and real machine load.",
    examples: [
      "hub fleet launch --file lanes.json --profile laptop_safe --manifest .serai/cache/fleets/<fanout>/manifest.json --json",
      "hub fleet launch --file lanes.json --maxConcurrent 4 --baseCommit origin/main --provision --json",
      "hub fleet launch --manifest .serai/cache/fleets/<fanout>/manifest.json --only lane-1 --spawn --policy conductor.policy.json --json"
    ],
    notes: [
      "Without --only, --file <lanes.json> is required; the manifest path defaults under this repo's .serai fleet cache when --manifest is omitted.",
      "--only re-launches a single lane from an EXISTING manifest and therefore requires --manifest or SERAI_FLEET_MANIFEST; the lane id must already be in that manifest.",
      "A live conductor owns spawning: `--only ... --spawn` is refused while it holds the manifest, and the error names the pid — change pacing with `hub fleet halt` then `hub fleet resume`.",
      "Spawning a dangerous lane template requires --policy carrying an operatorAttestation {by, reason}; it is written into the manifest before any process starts. Only non-empty, bounded fields are checked: it records the local operator's acknowledgement and is not an authorization gate, since local same-identity launch is the accepted trust model.",
      "Dry-run the same inputs first with `hub fleet plan`, which is read-only.",
      "A launch whose --manifest or --fleetDir resolves INSIDE another fleet's lane worktree is refused: the parent's teardown would delete the whole child fleet and the parent's doctor census would never see its lanes. Re-point the path, or pass --yes to launch there anyway. --yes is the shared destructive-action confirmation, so it also waives this check.",
      "The invoking directory is not what decides that check. A lane worktree bound to the same workspace and project as the primary checkout resolves its default fleet cache to the PRIMARY checkout, so a default-flag launch from inside a lane nests nothing and passes it.",
      "The installed `hub` launcher adds a separate check on the invoking directory: `hub fleet launch` run from inside a fleet lane worktree (.serai/cache/fleets/<group>/worktrees/<lane> or below) exits 2 before the CLI loads, whatever the state paths are. Run it from the primary checkout, or pass --yes. Help for the verb is still answered there."
    ],
    flagNames: [
      "file", "manifest", "only", "provision", "spawn", "spawnTemplate", "policy", "profile",
      "maxConcurrent", "laneRole", "fleetCategory", "fanOutGroupId", "baseCommit", "input",
      "styleContract", "logDir", "staggerMs", "fleetDir", "yes",
      "workspace", "project", "actor", "surface", "json"
    ]
  },
  lane: {
    synopsis:
      "Low-ceremony delegate commands. Lane verbs use --taskId or SERAI_TASK_ID so agents can check in, publish evidence notes, and complete without carrying hub ids manually.",
    subcommands: [
      { name: "env", description: "Render the safe SERAI_* environment contract for a lane." },
      { name: "status", description: "Read the lane task status." },
      { name: "note", description: "Post a progress note. Uses --note, --content, --summary, or a positional note." },
      { name: "artifact", description: "Publish a V0 artifact as a structured progress note. Use --kind and --summary/--content." },
      { name: "diagnostics", description: "Derive touchedFiles from the lane's git diff, group them by owning workspace, optionally --run each scoped test command, and emit a ready-to-paste completion diagnostics array. Narrow with --paths <globs>." },
      { name: "done", description: "Complete the lane using --input JSON or a --summary payload; --strict refuses over-cap result strings before the store write." }
    ],
    examples: [
      'SERAI_TASK_ID=<task> hub lane note --note "checked in" --json',
      'hub lane artifact --kind test-evidence --summary "pnpm test passed" --json',
      'hub lane diagnostics --paths "packages/core/**" --baseCommit origin/main --run --json',
      'hub lane done --summary "implemented fleet plan" --json'
    ],
    flagNames: ["taskId", "content", "input", "strict"]
  },
  roi: {
    synopsis:
      "Receipt-native governance ROI for the scope: governed call volume by status/risk, block/fail rates, approval coverage, real latency p50/p95 (startedAt→completedAt), reported cost (metadata.usage), and visible-sequence adjacency. Read-only, deterministic — the hub runs no model and writes nothing. `visibleSequenceAdjacency` (deprecated alias: `chainContiguousByScope`) is NOT chain integrity and NOT tamper evidence — it only checks that receipt `sequence` values are adjacent inside the hydrated window; it never verifies genesis, previousReceiptHash, or receiptHash. Read it as a loss/window smell.",
    examples: [
      "hub roi --workspace <ws> --project <proj> --json",
      "hub roi --json   # resolved-scope rollup of what the substrate actually did"
    ]
  },
  "policy-rule-upsert": {
    synopsis:
      "Owner/admin write path for a validated Cedar rule. Upserts into a workspace-global draft bundle and creates that draft on first use; never activates policy implicitly.",
    examples: [
      'hub policy-rule-upsert --ruleKey deny-shell --effect forbid --resourceKind Tool --actionFamily execute --cedarPolicy "forbid(principal, action, resource);" --json'
    ]
  },
  "policy-bundle-set-status": {
    synopsis:
      "Owner/admin activation or archival for an authored policy bundle. Activation refuses an empty bundle so default-deny cannot be enabled accidentally.",
    examples: [
      "hub policy-bundle-set-status --bundleId <bundle-id> --status active --json",
      "hub policy-bundle-set-status --bundleId <bundle-id> --status archived --json"
    ]
  },
  "bench-traces": {
    synopsis:
      "The canonical scoped read of the bench_traces corpus: a bounded public projection (id, at, decisionKind, surface, timingMs, tuningVersion, codeVersion) for the resolved workspace/project. Payload bodies, stable actor identity, and unconstrained session correlation are intentionally excluded. Defaults to 50 rows and is capped at 500 (--limit); filter with --session, --decisionKind, and --since. `truncated: true` means the cap was hit — narrow the filters rather than raising the limit.",
    examples: [
      "hub bench-traces --json",
      "hub bench-traces --limit 200 --decisionKind hook.decision --json",
      "hub bench-traces --session <sessionRef> --since 2026-08-01T00:00:00.000Z --json"
    ]
  },
  health: {
    synopsis:
      "Computed-on-read hub health for the resolved workspace/project scope. Shows retrieval, skills, governance, and reliability axes side by side; no blended top-line score. Optional --snapshot persists a local v2 history row; live Supabase writes still require SERAI_SCHEMA_V2_WRITES=1 after db:push. Optional --benchReport displays repo bench reward as a separate stream.",
    examples: [
      "hub health --workspace <ws> --project <proj> --json",
      "hub health --benchReport .bench/history/<stamp>.json",
      "hub health --snapshot"
    ]
  },
  // D9/A14: the agent-facing parent page. `hub skill` is a READ — a slug loads, anything else is a
  // query — and the nine sub-verbs are reserved names, so a skill can never be minted by accident
  // from a discovery call. Proposing a body-less candidate stayed on `hub add-skill`, which now
  // requires its three fields instead of defaulting them.
  skill: {
    synopsis:
      "Load one skill by slug, or search when the positional is not a slug. `hub skill` with no positional prints the nine sub-verbs and writes nothing. Scope auto-resolves; no --workspace/--project/--actor.",
    subcommands: [
      { name: "get", description: "Read one skill by slug (the only way to reach a skill whose slug is a reserved sub-verb name)." },
      { name: "save", description: "Write an authored SKILL.md body: gate it, mint the hub revision, plant the stamped file, record the ledger row." },
      { name: "rate", description: "Correct an inferred verdict for this session: misled | stale (helped | neutral accepted, never required)." },
      { name: "find", description: "Ranked search over skills visible in scope. Read-only." },
      { name: "sync", description: "Reconcile on-disk skills with the hub (alias of `hub sync-skills`)." },
      { name: "forge", description: "Session closeout: record the skill verdict or an explicit no-skill reason." },
      { name: "list", description: "Enumerate skills visible in scope." },
      { name: "doctor", description: "Per-skill staleness: verbs, tools, and paths a skill names that no longer exist; this session's closeout facts; and a warning when a repair the gardener is waiting to confirm got no rating in 7 days." },
      { name: "rollback", description: "Plan or apply one approval-bound rollback of the newest recorded skill-body write." }
    ],
    examples: [
      "hub skill serai-codex-fleet --json",
      "hub skill \"verify a deploy before reporting\" --json",
      "hub skill --json"
    ],
    notes: [
      "A positional that exactly matches a slug (hub row or installed local file) returns the body and mints the load row; anything else is treated as a query and returns the ranked list with no load.",
      "get, save, rate, find, sync, forge, list, doctor, and rollback are reserved: a skill with one of those slugs is reachable only through `hub skill get <slug>`.",
      "`hub skill` never proposes a skill. Use `hub skill save <slug> --contentFile -` for an authored body, or `hub add-skill --name ... --description ... --triggerReason ...` for an explicit body-less proposal."
    ],
    flagNames: ["json", "query", "name", "skillId", "limit", "session", "surface", "homeDir"]
  },
  "skill:save": {
    // Synopsis, examples, and flag list come from the local validation spec so the page and the
    // pre-store rules cannot drift; only the notes are authored here.
    ...localValidationHelp("skill:save"),
    notes: [
      "Name, description, and trigger come from the body frontmatter when it has them, else from --name/--description/--triggerReason. The hub never invents them.",
      "An existing slug updates in place as the next revision; it never inserts a second active-slug row.",
      "--projectTree (alias --project-tree) writes the repo .agents/skills tree instead, and is refused from a git worktree: the repo tree is one-way from the primary checkout (OD7).",
      "--contentFile - reads the body from stdin, which keeps the SKILL.md out of argv.",
      "--sourceReceipt <id,...> is the receipt-provenance flag the design calls --from-receipt; it populates the candidate's sourceReceiptIds.",
      "--recommendationId <id> names the Skill Forge recommendation this save answers (the MCP twin hub_skill_save takes the same field). A save that lands advances that recommendation's revision, a new slug records it as the Forge decision identity, and the body version records it as sourceRecommendationId. An id not in scope is an error.",
      "--expectedRevision <n> (needs --recommendationId) is the recommendation revision you read: when it has moved on, the save refuses with error code stale_recommendation and the actual revision, writes nothing, and exits 1. If the save lands but advancing the recommendation loses a race, the save still succeeds and returns a recommendationAdvance notice with the expected and actual revisions."
    ]
  },
  "skill:rate": {
    synopsis:
      "Record ONE skill outcome for the current session. Only needed to contradict an inferred verdict: misled or stale. helped and neutral are accepted and never required.",
    examples: [
      "hub skill rate serai-codex-fleet misled --why \"Named a conductor flag that no longer exists.\" --json",
      "hub skill rate serai-skill-forge stale --session <session-id> --json"
    ],
    notes: [
      "The session defaults to the session id the harness last recorded for this actor and surface; pass --session when no hook event has run yet.",
      "An unknown slug returns the nearest slugs instead of writing an outcome.",
      "The Stop closeout may ask once per session for a verdict on each skill the gardener repaired and is waiting to confirm, when you worked after loading it; answering is optional."
    ],
    flagNames: ["json", "session", "why", "note", "surface", "homeDir"]
  },
  "skill-get": {
    synopsis:
      "Read one Serai skill from the resolved workspace/project skill registry by id or slug/name. Misses return skill_not_found with a local-file fallback hint.",
    examples: [
      "hub skill-get --skillId serai-agent-bootstrap --json",
      "hub skill-get --name serai-skill-forge --json"
    ]
  },
  "skill-list": {
    synopsis:
      "List Serai skills visible in the resolved workspace/project scope. Use --query or --name to filter, and --global for workspace-global skills.",
    examples: [
      "hub skill-list --json",
      "hub skill-list --query deploy --json",
      "hub skill-list --global --json"
    ],
    flagNames: ["name"]
  },
  "skill-find": {
    synopsis:
      "Search Serai skills visible in the resolved workspace/project scope using core skill attribution search. Read-only; use --query to search and --limit to cap results.",
    examples: [
      "hub skill-find --query deploy --json",
      "hub skill-find --query \"skill forge\" --limit 5 --json"
    ]
  },
  "skill-use": {
    synopsis:
      "Resolve and load a Serai skill by --skillId or --query for the current task. Increments view/use counters and emits a hub_use_skill load event; loading alone is not application.",
    examples: [
      "hub skill-use --skillId serai-agent-bootstrap --session <session-id> --json",
      "hub skill-use --query \"skill forge\" --intent \"closeout learning\" --runId <run-id> --json"
    ]
  },
  "skill-apply": {
    synopsis:
      "Record application of a previously loaded skill against an executed work receipt from the same actor, project, and session. The receipt proves work; the causal skill claim remains actor-attested.",
    examples: [
      "hub skill-apply --skillId <skill-id> --session <session-id> --receiptId <work-receipt-id> --json"
    ]
  },
  "report-tool-issue": {
    synopsis:
      "Report a failed or misbehaving native, Serai, or MCP tool into the receipt-backed scratchpad triage queue. Tool identifiers are free-form.",
    examples: [
      'hub report-tool-issue --tool "mcp__serai_hub_session_start" --content "Rejected because SERAI_HUB_TOKEN was missing" --severity high --labels reliability,tooling --json'
    ],
    notes: [
      "Pass exactly one of --content or --contentFile. Use --contentFile <path>, or --contentFile - for stdin, when the body contains backticks, $(), or newlines.",
      SCRATCHPAD_LABEL_GUIDANCE
    ],
    flagNames: ["contentFile"]
  },
  intake: {
    synopsis:
      "Record one observation through the unified intake service and return its canonical envelope. Defaults to the scratchpad face; tool issues require --tool, while harness-report preserves the existing harness report ingestion path.",
    examples: [
      'hub intake --content "Approval latency blocks the loop." --kind friction --area approvals --labels ux,reliability --json',
      'hub intake --face tool-issue --tool mcp__serai_hub_session_start --content "Returned a malformed payload." --severity high --json',
      'hub intake --face harness-report --content \'{"schemaVersion":"harness-run-report.v1",...}\' --json'
    ],
    notes: [
      "JSON exposes noteId, canonicalNoteId, outcome, occurrenceCount, firstSeenAt, lastSeenAt, and up to three similarOpen notes.",
      "Repeat --idempotencyKey for replay-safe callers. Human output names the outcome, occurrence count, and similar open titles.",
      "Pass exactly one of --content or --contentFile. Use --contentFile <path>, or --contentFile - for stdin, when the body contains backticks, $(), or newlines."
    ],
    flagNames: [
      "json",
      "content",
      "contentFile",
      "kind",
      "face",
      "tool",
      "labels",
      "severity",
      "area",
      "title",
      "idempotencyKey"
    ]
  },
  scratchpad: {
    synopsis:
      "Log and resolve internal hub friction/improvement notes — the dogfood signal Serai mines to fix the hub. Any non-open note can reopen with a reason; same-status non-open resolves are no-ops. Your surface, runtime family, and session are stamped automatically.",
    subcommands: [
      {
        name: "write",
        description:
          `Log a note. Requires exactly one of --content/--contentFile. Optional: --kind <friction|bug|improvement|idea|praise>, --area <hub part>, --labels <comma list>, --severity <low|medium|high>, --title <title>, --status. ${SCRATCHPAD_LABEL_GUIDANCE}`
      },
      {
        name: "list",
        description:
          "List active (open and triaged) notes for the scope, newest-first, with totalCount/returnedCount/truncated. Resolved and wontfix leave this queue automatically; --status all includes history, and --status resolved shows resolved history. A recurrence reopens a resolved finding but never a wontfix one, so wontfix is a durable mute rather than a deprioritisation. Optional legacy filters: --kind, --status, --area, --limit. DTO filters: --face, --labels, --severity, --minOccurrenceCount, --updatedSince, --canonicalOnly. Use --countOnly to omit note DTOs and --groupBy <kind|severity|area|status> for a facet rollup over the selected queue; pair it with --status all to see closed buckets."
      },
      {
        name: "resolve",
        description:
          'Transition one note, or up to 1000 unique comma-separated ids via `--noteIds`/`--ids`, with `--status <open|triaged|resolved|wontfix>`; any non-open note can reopen with a reason; same-status non-open resolves are no-ops. A batch prevalidates every transition, uses one hydrated store, and emits one audit receipt per note. It finalizes each note+receipt pair before advancing; a partial failure reports durableCompletedIds, failedId, and resumeIds instead of pretending the batch is one database transaction.'
      },
      {
        name: "reopen",
        description:
          'Explicitly reopen any non-open note with provenance: `hub scratchpad reopen --noteId <id> --reason "..."`.'
      },
      {
        name: "merge",
        description:
          "Non-destructively link a duplicate: `hub scratchpad merge <dupId> --into <canonicalId>`. Sets duplicate_of_id; neither note is deleted."
      },
      {
        name: "reconcile-audits",
        description:
          "Repair notes whose receipt append failed (audit.status=pending): dry-run by default, pass --apply to re-append the authoritative receipt idempotently."
      }
    ],
    examples: [
      'hub scratchpad write --kind bug --area approvals --labels ux,reliability --content "Approval gate latency makes the loop painful" --workspace <ws> --project <proj> --surface codex --session <session-id> --json',
      "hub scratchpad list --face scratchpad --severity high --minOccurrenceCount 2 --canonicalOnly --limit 20",
      "hub scratchpad list --countOnly --groupBy severity --json",
      "hub scratchpad list --status all --json",
      "hub scratchpad list --status resolved --json",
      'hub scratchpad resolve 1234abcd-5678-... --status resolved --reason "fixed in abc1234"',
      'hub scratchpad resolve --ids 1234abcd-...,5678abcd-... --status resolved --reason "fixed in abc1234"',
      'hub scratchpad reopen --noteId 1234abcd-5678-... --reason "defect reproduced"',
      "hub scratchpad merge <duplicate-uuid> --into <canonical-uuid> --json",
      "hub scratchpad reconcile-audits --json",
      "hub scratchpad reconcile-audits --apply --json"
    ],
    notes: [
      SCRATCHPAD_LABEL_GUIDANCE,
      "Workspace/project default from the repo binding when available. Actor identity comes from the durable token; never substitute a fixture actor id.",
      "Pass --surface for the actual caller and --session when the host supplied one. Without a host session, observation writes mint and durably register a scoped process session so the note remains attributable.",
      "Pass exactly one of --content or --contentFile. Use --contentFile <path>, or --contentFile - for stdin, when the body contains backticks, $(), or newlines."
    ],
    flagNames: ["contentFile", "title", "updatedSince", "noteIds"]
  },
  log: {
    synopsis:
      "Append a worklog decision, milestone, or direction entry in the resolved project scope. Summaries are limited to 400 characters. Use --global for workspace-global context.",
    examples: [
      'hub log --kind decision --title "Keep worklog append-only" --summary "All worklog writes are append-only and receipt-backed." --json',
      "hub log --global --kind direction --title \"Release lane owner\" --summary \"Executor owns CLI/MCP verbs.\" --ref commit:abc123 --json"
    ],
    notes: ["--summary (or its --content alias) accepts at most 400 characters."],
    flagNames: ["content"]
  },
  worklog: {
    synopsis:
      "List recent worklog entries for the resolved scope, newest-first. Project scope includes workspace-global entries. `hub worklog append` is an alias for the `hub log` append verb.",
    examples: [
      "hub worklog --json",
      "hub worklog --kind decision --since 2026-07-06T00:00:00.000Z --limit 10 --json",
      'hub worklog append --kind milestone --title "Ship E7" --summary "Alias routes to hub log." --json'
    ],
    notes: [
      "--since accepts an ISO-8601 timestamp with a zone, or a YYYY-MM-DD date read as UTC midnight. A time without a zone is refused."
    ]
  },
  "skill-improvements": {
    synopsis:
      "Inspect and close Skill Gardener improvement recommendations. List is read-only; resolve writes an audited resolution and requires actor attribution.",
    subcommands: [
      {
        name: "list",
        description:
          "List actionable improvement rows for the resolved scope by default. Optional: --status <open|in-progress|resolved|dismissed>, --limit."
      },
      {
        name: "resolve",
        description:
          'Close a row by id: `hub skill-improvements resolve --resourceId <id> --resolution <resolved|dismissed>`. Dismissed requires --reason.'
      }
    ],
    examples: [
      "hub skill-improvements list --status open --limit 20 --json",
      'hub skill-improvements resolve --resourceId skill_improvement_... --resolution dismissed --reason "covered by new skill" --json'
    ]
  }
};

export function buildCommandsPayload(flags: CliFlagSummary[]) {
  return {
    commands: commands.map((name) => ({ name })),
    flags
  };
}

/**
 * Resolve the help detail for a dispatch label, falling back to the parent family entry for a
 * `parent:subcommand` variant that has no scoped entry of its own.
 *
 * `commandVariantFor` mints colon labels (`fleet:collect`, `task:messages`, `cache:doctor`, …)
 * for every two-word invocation, but the detail map is keyed by hand. Without this fallback
 * `hub fleet collect --help` dropped through to the ~350-flag global dump even though `fleet`
 * carries full family help two characters away. Same bounded parent-family rule the dispatcher
 * already uses for hydration diets (`fallbackDispatchHydrationSections`), and it is deliberately
 * colon-only: hyphen labels such as `context-stats` are their OWN verbs, not subcommands of
 * `context`, so inheriting a same-prefix verb's help there would be a lie rather than a fallback.
 */
export function resolveCommandHelpDetail(command: string): CommandHelpDetail | undefined {
  const exact = commandHelpDetails[command];
  if (exact) return exact;
  const colon = command.indexOf(":");
  if (colon <= 0) return undefined;
  return commandHelpDetails[command.slice(0, colon)];
}

function publicCommandHelpDetail(detail: CommandHelpDetail | undefined): CommandHelpDetail | undefined {
  if (!detail?.subcommands) return detail;
  return {
    ...detail,
    subcommands: detail.subcommands.filter((subcommand) => !subcommand.description.startsWith("internal"))
  };
}

/**
 * The flag names a scoped help page must show: the entry's declared `flagNames` UNION every flag
 * its own examples type out.
 *
 * A page that prints `hub extensions install --catalogEntryId <id>` as an example and then omits
 * `--catalogEntryId` from the flag list is worse than the global dump — it reads as "this verb does
 * not accept that flag". `extensions` declared only the six scope flags, so its four lifecycle
 * flags were already missing from `hub extensions --help`, and colon inheritance spread that
 * narrowing to all six `extensions:*` labels (which previously fell through to the full catalog).
 * Deriving the union from the examples fixes both and cannot drift: a new example that uses a flag
 * pulls that flag into the rendered list automatically.
 */
export function scopedFlagNamesFor(detail: CommandHelpDetail | undefined): Set<string> | undefined {
  if (!detail) return undefined;
  const names = new Set(detail.flagNames ?? []);
  for (const example of detail.examples ?? []) {
    for (const token of example.matchAll(/--([A-Za-z][A-Za-z0-9-]*)/g)) {
      if (token[1]) names.add(token[1]);
    }
  }
  return names.size > 0 ? names : undefined;
}

export function buildCommandHelpPayload(command: string | undefined, flags: CliFlagSummary[]) {
  const known = command ? commands.includes(command) : false;
  const detail = command ? publicCommandHelpDetail(resolveCommandHelpDetail(command)) : undefined;
  const fallbackDetail: CommandHelpDetail | undefined = command && known && !detail
    ? {
        synopsis: `Run hub ${command.replaceAll(":", " ")}.`,
        notes: ["See `hub commands --json` for the command inventory. Run `hub --help` for shared flags."]
      }
    : undefined;
  const scopedFlagNames = scopedFlagNamesFor(detail);
  // Match aliases too: examples spell the operator-facing form (`--bench-purge`), while the flag
  // catalog is keyed by the canonical name.
  const inScope = (flag: CliFlagSummary): boolean =>
    scopedFlagNames!.has(flag.name) || (flag.aliases?.some((alias) => scopedFlagNames!.has(alias)) ?? false);
  return {
    command,
    known,
    usage: command ? `hub ${command.replaceAll(":", " ")} [flags]` : "hub <command> [flags]",
    flags: command ? (scopedFlagNames ? flags.filter(inScope) : []) : flags,
    // Per-command synopsis/subcommands/examples when the verb has them (handler-routed multi-subverb
    // commands like scratchpad); the renderer shows this instead of the full global flag dump.
    detail,
    fallbackDetail,
    // Top-level help lists the full inventory. Unknown-command help stays bounded and returns only
    // close matches, otherwise a typo such as `attend --help` produced a 49KB global dump.
    commands: known ? undefined : command ? suggestCommandNames(command) : commands
  };
}

function editDistance(left: string, right: string): number {
  const previous = Array.from({ length: right.length + 1 }, (_value, index) => index);
  for (let leftIndex = 1; leftIndex <= left.length; leftIndex += 1) {
    let diagonal = previous[0] ?? 0;
    previous[0] = leftIndex;
    for (let rightIndex = 1; rightIndex <= right.length; rightIndex += 1) {
      const above = previous[rightIndex] ?? rightIndex;
      const next = Math.min(
        above + 1,
        (previous[rightIndex - 1] ?? leftIndex) + 1,
        diagonal + (left[leftIndex - 1] === right[rightIndex - 1] ? 0 : 1)
      );
      diagonal = above;
      previous[rightIndex] = next;
    }
  }
  return previous[right.length] ?? Math.max(left.length, right.length);
}

function suggestCommandNames(command: string): string[] {
  const needle = command.toLowerCase();
  const scored = commands.map((candidate) => {
    const normalized = candidate.toLowerCase();
    const segments = normalized.split(/[-:]/);
    const segmentMatch = segments.includes(needle);
    const distance = Math.min(editDistance(needle, normalized), ...segments.map((segment) => editDistance(needle, segment)));
    return { candidate, segmentMatch, distance };
  });
  const threshold = Math.max(2, Math.floor(needle.length / 3));
  return scored
    .filter((item) => item.segmentMatch || item.distance <= threshold)
    .sort((left, right) => Number(right.segmentMatch) - Number(left.segmentMatch) || left.distance - right.distance || left.candidate.localeCompare(right.candidate))
    .slice(0, 8)
    .map((item) => item.candidate);
}

/**
 * Group flat verb names by their leading token (split on the first `-`/`:`) so `hub --help`
 * renders `task`, `task:ask`, `task-status` together instead of a 245-line wall. Derived from
 * the existing names, so it never drifts out of sync with a hand-maintained category map.
 */
function groupCommandNames(names: readonly string[]): Array<{ group: string; items: string[] }> {
  const groups = new Map<string, string[]>();
  for (const name of names) {
    const key = name.split(/[-:]/)[0] || name;
    const list = groups.get(key);
    if (list) list.push(name);
    else groups.set(key, [name]);
  }
  return [...groups.entries()]
    .map(([group, items]) => ({ group, items }))
    .sort((a, b) => a.group.localeCompare(b.group));
}

function renderFlagLines(flags: CliFlagSummary[]): string[] {
  return flags.map((flag) => {
    const aliases = [flag.char ? `-${flag.char}` : undefined, `--${flag.name}`, ...(flag.aliases?.map((alias) => `--${alias}`) ?? [])]
      .filter(Boolean)
      .join(", ");
    return `  ${aliases}${flag.description ? `  ${flag.description}` : ""}`;
  });
}

export function renderCommandHelp(payload: ReturnType<typeof buildCommandHelpPayload>): string {
  const lines = [`Usage: ${payload.usage}`, ""];
  const detail = payload.detail ?? payload.fallbackDetail;
  if (payload.command && !payload.known) {
    lines.push(`Unknown command "${payload.command}".`, "");
  }
  // A command with its own detail (subcommands/syntax/examples) shows that instead of the ~350-flag
  // global dump — the dump is noise for a handler-routed verb and buried its real syntax.
  if (detail) {
    lines.push(detail.synopsis, "");
    if (detail.subcommands?.length) {
      lines.push("Subcommands:");
      for (const sub of detail.subcommands) {
        lines.push(`  ${sub.name}  ${sub.description}`);
      }
      lines.push("");
    }
    if (detail.examples?.length) {
      lines.push("Examples:");
      for (const example of detail.examples) {
        lines.push(`  ${example}`);
      }
      lines.push("");
    }
    if (detail.notes?.length) {
      lines.push("Notes:");
      for (const note of detail.notes) {
        lines.push(`  ${note}`);
      }
      lines.push("");
    }
    // Gate on the EFFECTIVE scoped set, not the declared one: an entry whose flags come only from
    // its examples still gets a real flag list instead of a page that shows `--host` in an example
    // and no flags at all.
    if (scopedFlagNamesFor(detail) && payload.flags.length > 0) {
      lines.push("Flags:");
      lines.push(...renderFlagLines(payload.flags), "");
    }
    lines.push("All hub flags are shared; run `hub --help` for the full set or `hub commands --json` for the machine-readable list.");
    return lines.join("\n");
  }
  if (payload.command && !payload.known) {
    if (payload.commands?.length) {
      lines.push("Closest commands:");
      for (const { items } of groupCommandNames(payload.commands)) {
        lines.push(`  ${items.join(", ")}`);
      }
      lines.push("");
    } else {
      lines.push("No close command match.", "");
    }
    lines.push("Run `hub <command> --help` for one command, or `hub commands --json` for the machine-readable inventory.");
    return lines.join("\n");
  }
  // Command discovery first: when no specific (known) command is targeted — top-level
  // `hub --help`/`hub help`, or a wrong verb — lead with the grouped verb list so agents can
  // find a command without having to fail into it, THEN the shared flag set. Previously the
  // ~350 global flags were dumped first and the verb list was buried (or, for bare `hub --help`,
  // absent because it defaulted to status-specific help).
  if (payload.commands?.length) {
    lines.push("Commands:");
    for (const { items } of groupCommandNames(payload.commands)) {
      lines.push(`  ${items.join(", ")}`);
    }
    lines.push(
      "",
      "Run `hub <command> --help` for one command, or `hub commands --json` for the machine-readable list.",
      "",
      "Global flags (hub shares one flag set across commands):"
    );
  } else {
    lines.push("Flags (hub shares one global flag set; not every flag applies to this command):");
  }
  lines.push(...renderFlagLines(payload.flags));
  return lines.join("\n");
}
