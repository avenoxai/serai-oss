export interface RequiredFlag {
  name: string;
  description: string;
}

export interface LocalRequiredFlagRule {
  mode: "all" | "any";
  flags: readonly RequiredFlag[];
  message: string;
  when?: {
    name: string;
    values: readonly string[];
    defaultValue?: string;
    caseInsensitive?: boolean;
  };
}

export interface LocalEnumFlagRule {
  name: string;
  values: readonly string[];
  message: (value: string) => string;
  caseInsensitive?: boolean;
}

export interface LocalUuidFlagRule {
  name: string;
}

export interface LocalJsonFlagRule {
  name: string;
  shape: "object" | "array" | "any";
  message: string;
}

export interface LocalCliCommandSpec {
  synopsis: string;
  examples: readonly string[];
  notes?: readonly string[];
  helpFlags: readonly string[];
  required?: readonly LocalRequiredFlagRule[];
  enums?: readonly LocalEnumFlagRule[];
  uuids?: readonly LocalUuidFlagRule[];
  json?: readonly LocalJsonFlagRule[];
}

export function hasRequiredFlagValue(value: unknown): boolean {
  if (typeof value === "string") return value.trim().length > 0;
  if (Array.isArray(value)) return value.length > 0;
  if (typeof value === "number") return Number.isFinite(value);
  return value !== undefined && value !== null;
}

/**
 * Validate a command's required flags as one aggregate so operators can repair
 * a call in one round-trip instead of discovering one missing flag at a time.
 */
export function requireFlags(
  flags: Record<string, unknown>,
  required: readonly RequiredFlag[],
  verb: string
): void {
  const missing = required.filter(({ name }) => !hasRequiredFlagValue(flags[name]));
  if (missing.length === 0) return;
  if (missing.length === 1) {
    throw new Error(`${verb} requires ${missing[0]?.description}.`);
  }
  throw new Error(`${verb} requires: ${missing.map(({ description }) => description).join(", ")}.`);
}

/**
 * One refusal for every unmet requirement. A single unmet requirement keeps its own message
 * verbatim; several are reported together, in the order given, so the caller repairs the call in
 * one round-trip. Returns undefined when nothing is unmet.
 */
export function unmetRequirementsMessage(messages: readonly string[]): string | undefined {
  return messages.length === 0 ? undefined : messages.join(" ");
}

// Keep per-verb help focused on the verb contract. Scope/identity flags remain
// discoverable through `hub --help`; repeating them here recreates the global dump.
const COMMON_SCOPE_HELP_FLAGS = ["json"] as const;

/**
 * Agent-facing verbs whose handler-level deterministic checks must also run at
 * the pre-store boundary. Keep these rules aligned with the handler contracts:
 * moving a rejection earlier must not create a new rejection for valid input.
 */
export const localCliCommandSpecs: Readonly<Record<string, LocalCliCommandSpec>> = {
  "memory:record": {
    synopsis: "Submit an evidence-backed ADD, UPDATE, NOOP, or DELETE memory reconciliation proposal.",
    examples: [
      'hub memory record --operation ADD --namespace agent --subject "deploy rule" --content "Run the release gate." --sourceReceipt <receipt-id> --idempotencyKey <key> --json',
      'hub memory record --operation UPDATE --namespace agent --subject "deploy rule" --content "Run the new release gate." --memoryPriors \'[{"id":"<memory-id>","expectedRevision":1,"relation":"supersedes"}]\' --sourceReceipt <receipt-id> --idempotencyKey <key> --json',
      'hub memory record --operation NOOP --sourceReceipt <receipt-id> --idempotencyKey <key> --rationale "Existing memory remains authoritative." --json',
      'hub memory record --operation DELETE --memoryPriors \'[{"id":"<memory-id>","expectedRevision":1,"relation":"supersedes"}]\' --sourceReceipt <receipt-id> --idempotencyKey <key> --json'
    ],
    notes: [
      "ADD and UPDATE require --namespace, --subject, and --content; UPDATE and DELETE also require at least one --memoryPriors row.",
      "NOOP and DELETE do not accept or require dummy candidate content. Every proposal requires evidence and an idempotency key."
    ],
    helpFlags: [
      ...COMMON_SCOPE_HELP_FLAGS,
      "operation", "namespace", "subject", "content", "confidence", "memoryPriors",
      "sourceReceipt", "idempotencyKey", "rationale", "reason", "audience", "crewId",
      "maxAudience", "aliases", "stableEntityRef", "validAt", "validUntil"
    ],
    required: [
      {
        mode: "all",
        flags: [{ name: "idempotencyKey", description: "--idempotencyKey" }],
        message: "memory mutation requires --idempotencyKey."
      },
      {
        mode: "all",
        flags: [{ name: "sourceReceipt", description: "--sourceReceipt" }],
        message: "memory mutation requires --sourceReceipt evidence."
      },
      ...(["namespace", "subject", "content"] as const).map((name) => ({
        mode: "all" as const,
        flags: [{ name, description: `--${name}` }],
        message: `memory record ADD/UPDATE requires --${name}.`,
        when: {
          name: "operation",
          values: ["ADD", "UPDATE"],
          defaultValue: "ADD",
          caseInsensitive: true
        }
      })),
      {
        mode: "all",
        flags: [{ name: "memoryPriors", description: "--memoryPriors" }],
        message: "memory record UPDATE/DELETE requires --memoryPriors with at least one prior.",
        when: {
          name: "operation",
          values: ["UPDATE", "DELETE"],
          defaultValue: "ADD",
          caseInsensitive: true
        }
      }
    ],
    enums: [{
      name: "operation",
      values: ["ADD", "UPDATE", "NOOP", "DELETE"],
      caseInsensitive: true,
      message: (value) => `Unknown memory operation "${value}". Expected one of: ADD, UPDATE, NOOP, DELETE`
    }],
    json: [{
      name: "memoryPriors",
      shape: "array",
      message: "--memoryPriors must be a JSON array."
    }]
  },
  "approval:decide": {
    synopsis: "Approve or deny one governed approval after validating its id and decision locally.",
    examples: [
      'hub approval decide --approval <approval-uuid> --decision approve --reason "reviewed" --json'
    ],
    helpFlags: [...COMMON_SCOPE_HELP_FLAGS, "approval", "approvalId", "decision", "reason", "ownerOverride"],
    required: [
      {
        mode: "any",
        flags: [
          { name: "approval", description: "--approval <id>" },
          { name: "approvalId", description: "--approvalId <id>" }
        ],
        message: "approval decide requires --approval <id>."
      },
      {
        mode: "all",
        flags: [{ name: "decision", description: "--decision approve|deny" }],
        message: "approval decide requires --decision approve|deny."
      }
    ],
    enums: [{
      name: "decision",
      values: ["approve", "approved", "deny", "denied", "reject", "rejected"],
      message: () => "Approval decision must be one of: approve, deny, approved, rejected."
    }],
    uuids: [{ name: "approval" }, { name: "approvalId" }]
  },
  "task-complete": {
    synopsis:
      "Complete one workflow task after validating its task id, terminal status, JSON evidence, and absence of pending blocking questions. A refusal names every blocking question id and its answer/TTL remedy.",
    examples: [
      'hub task-complete --taskId <task-uuid> --runStatus succeeded --input \'{"summary":"done"}\' --json'
    ],
    helpFlags: [
      ...COMMON_SCOPE_HELP_FLAGS,
      "taskId",
      "resourceId",
      "claimToken",
      "runStatus",
      "input",
      "result",
      "content",
      "diagnostics",
      "reason",
      "strict"
    ],
    required: [{
      mode: "any",
      flags: [
        { name: "taskId", description: "--taskId" },
        { name: "resourceId", description: "--resourceId" }
      ],
      message: "task-complete requires --taskId or --resourceId."
    }],
    enums: [{
      name: "runStatus",
      values: ["succeeded", "failed", "blocked"],
      message: (value) => `Unknown run status "${value}". Expected one of: succeeded, failed, blocked`
    }],
    uuids: [{ name: "taskId" }, { name: "resourceId" }],
    json: [
      { name: "input", shape: "object", message: "--input must be a JSON object." },
      { name: "content", shape: "object", message: "--content must be a JSON object." },
      {
        name: "diagnostics",
        shape: "array",
        message: "--diagnostics must be a JSON array."
      }
    ]
  },
  "task:note": {
    synopsis:
      "Post one durable progress note on a delegated task. The FIRST note also checks the lane in, so the stall detector stops counting it as never-checked-in.",
    examples: [
      'hub task note --taskId <task-uuid> --surface codex --note "checked in" --json'
    ],
    helpFlags: [...COMMON_SCOPE_HELP_FLAGS, "taskId", "note", "content", "surface", "idempotencyKey", "metadata"],
    required: [
      {
        // The handler accepts either spelling; surface that in --help and reject it at
        // the pre-store boundary instead of after the store round-trip. --taskId is NOT
        // required here: `hub task note <taskId> --note ...` is a valid positional form,
        // and moving a rejection earlier must never reject input the handler accepts.
        mode: "any",
        flags: [
          { name: "note", description: "--note <text>" },
          { name: "content", description: "--content <text>" }
        ],
        message: "task note requires --note or --content."
      }
    ],
    uuids: [{ name: "taskId" }]
  },
  // D10/A14: `hub skill save` is the FIRST CLI verb that writes a skill body to the hub. The
  // body is mandatory and must arrive out-of-band (--contentFile -), because a SKILL.md in argv
  // is both unreadable and a credential-leak surface. The slug stays positional, so it is
  // deliberately NOT a required flag here.
  "skill:save": {
    // The rendered page is `{ ...localValidationHelp("skill:save"), notes }` in cli-help.ts, so this
    // IS the source for the synopsis, examples, and flag list — not a second copy of them.
    synopsis:
      "Save an authored SKILL.md body as one unit: secret + package + trust gate, hub revision, stamped file in the canonical personal root (~/.agents/skills/<slug>), then the sync-ledger row. Any blocking finding refuses and writes nothing.",
    examples: [
      "hub skill save codex-fleet-teardown --contentFile - --json",
      "hub skill save codex-fleet-teardown --contentFile briefs/teardown.md --sourceReceipt <receipt-id> --json",
      'hub skill save deploy-check --content "# Deploy check" --description "Verify deploy state." --triggerReason "Repeated deploy verification." --json',
      "hub skill save deploy-check --contentFile - --recommendationId <recommendation-id> --expectedRevision 2 --json"
    ],
    helpFlags: [
      ...COMMON_SCOPE_HELP_FLAGS,
      "slug",
      "name",
      "description",
      "triggerReason",
      "content",
      "contentFile",
      "sourceReceipt",
      "session",
      "recommendationId",
      "expectedRevision",
      "surface",
      "homeDir",
      "projectTree",
      "repoRoot",
      "force"
    ],
    required: [{
      mode: "any",
      flags: [
        { name: "content", description: "--content <text>" },
        { name: "contentFile", description: "--contentFile <path|->" }
      ],
      message: "skill save requires --content or --contentFile (the authored SKILL.md body; use --contentFile - for stdin)."
    }]
  },
  // The old propose path, with its silent defaults removed. `hub add-skill` used to default
  // name/description/triggerReason, which is how `hub skill <anything>` produced a durable
  // candidate called `agent-generated-skill`. An explicit body-less proposal stays legal; an
  // accidental one does not.
  "add-skill": {
    synopsis:
      "Propose a body-less skill candidate from workflow evidence. Every field is explicit: there are no defaults.",
    examples: [
      'hub add-skill --name "release-checklist" --description "Validate release readiness." --triggerReason "Repeated release verification." --json'
    ],
    notes: [
      "With --expectedRevision (the recommendation revision you read): when the recommendation has already moved on, the command returns status stale_recommendation with the expected and actual revisions and writes nothing. If the proposal lands but advancing the recommendation loses a race, the proposal is kept, the command still succeeds, and the output carries a recommendationAdvance notice with the expected and actual revisions. actualRevision is a lower bound (expected + 1) when this process cannot yet see the other writer; read the recommendation again before acting on it."
    ],
    helpFlags: [...COMMON_SCOPE_HELP_FLAGS, "name", "description", "triggerReason", "reason", "recommendationId", "clusterId", "expectedRevision", "sourceReceipt", "session"],
    required: [
      {
        mode: "all",
        flags: [
          { name: "name", description: "--name <skill name>" },
          { name: "description", description: "--description <what it does>" }
        ],
        message: "add-skill requires --name and --description; it no longer defaults them."
      },
      {
        // The handler has always read the trigger from --reason; --triggerReason is the spelling
        // the design names. Accept either, require one.
        mode: "any",
        flags: [
          { name: "triggerReason", description: "--triggerReason <why this recurs>" },
          { name: "reason", description: "--reason <why this recurs>" }
        ],
        message: "add-skill requires --triggerReason (--reason is accepted as the existing spelling)."
      }
    ]
  },
  "scratchpad:write": {
    synopsis: "Write one dogfood feedback note after validating its body and bounded vocabulary locally.",
    examples: [
      'hub scratchpad write --kind bug --area approvals --content "Approval latency blocks the loop." --json'
    ],
    helpFlags: [
      ...COMMON_SCOPE_HELP_FLAGS,
      "content",
      "kind",
      "area",
      "severity",
      "status",
      "subject",
      "idempotencyKey",
      "metadata"
    ],
    required: [{
      mode: "all",
      flags: [{ name: "content", description: "--content" }],
      message: "scratchpad write requires --content (the note body)."
    }],
    enums: [
      {
        name: "kind",
        values: ["friction", "bug", "improvement", "idea", "praise"],
        message: (value) => `Unknown scratchpad kind "${value}". Expected one of: friction, bug, improvement, idea, praise`
      },
      {
        name: "severity",
        values: ["low", "medium", "high"],
        message: (value) => `Unknown scratchpad severity "${value}". Expected one of: low, medium, high`
      },
      {
        name: "status",
        values: ["open", "triaged", "resolved", "wontfix"],
        message: (value) => `Unknown scratchpad status "${value}". Expected one of: open, triaged, resolved, wontfix`
      }
    ],
    json: [{ name: "metadata", shape: "object", message: "--metadata must be a JSON object." }]
  }
};
