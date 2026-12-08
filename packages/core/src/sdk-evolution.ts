import type { SdkCapabilityKey } from "./contracts/index.js";
import type {
  GovernedHostCommandV0SdkOwnerCapability,
  JevSubstrateSdkOwnerCapability,
  PublicFailureSdkOwnerCapability,
  ToolDiscoverySdkOwnerCapability
} from "./contracts/sdk-capabilities.js";
import type { AgentTemplateManifest } from "./types.js";

/** Goal-link validation follows the existing readable resource set. */
export const GOAL_LINK_RESOURCE_KIND_SDK_IMPACT = {
  ownerCapabilities: ["goals", "sharing"] as const satisfies readonly SdkCapabilityKey[],
  disposition: "runtime-only",
  reason: "Goal links reject unsupported resource kinds with the existing unknown-resource refusal before links, receipts or versions are stored. All nine shareable kinds retain their scope and audience checks; existing inert links remain readable as stored history and excluded from goal context. No repository method, resource kind, durable schema or portable manifest field is added."
} as const;

/** Agent inventory bounds belong to the MCP projection of existing identities. */
export const MCP_AGENT_DIRECTORY_LIMIT_SDK_IMPACT = {
  ownerCapabilities: ["kernel"] as const satisfies readonly SdkCapabilityKey[],
  disposition: "runtime-only",
  reason: "hub_list_agents accepts an optional integer limit from 1 to 1000, defaults to the first 200 scoped identities, and adds total for the full scoped directory. Like GET /api/agents, it has no continuation cursor. Existing scope and identity authority and the agents array shape are preserved; no store method, durable schema or portable manifest field is added."
} as const;

/** Counter integrity is enforced at increment boundaries, without a replay migration. */
export const RETRIEVAL_USAGE_INTEGRITY_SDK_IMPACT = {
  ownerCapabilities: ["retrieval", "contextAssembler"] as const satisfies readonly SdkCapabilityKey[],
  disposition: "runtime-only",
  reason: "Usage helpers reject malformed required arrays, source identities and enums, invalid present touched counters, and calculated counters outside the nonnegative SQL integer range. Absent optional injection counters retain legacy zero. Context citation use and MCP/CLI useful-feedback paths precompute the whole usage batch before consuming evidence or appending feedback/receipts. This deterministic refusal guarantee is not transactional I/O atomicity. Existing journals remain readable, unrelated rows are not validated, and identity hashes, deduplication, item caps and exact-time injection idempotency remain intact. No schema or repository contract changes."
} as const;

/** Imported permit applicability tightens without rewriting durable trust presets. */
export const IMPORTED_TRUST_PRESET_RISK_SDK_IMPACT = {
  ownerCapabilities: ["trustPresets"] as const satisfies readonly SdkCapabilityKey[],
  disposition: "runtime-only",
  reason: "Legacy, imported or replayed always_allow presets without an explicit risk no longer contribute permit rules. Risk-agnostic ask_before and never_allow restrictions and valid scoped explicit-risk permits remain applicable. Normal policy evaluation still applies; this is not an unconditional deny. Stored rows are unchanged, and operators must reconfigure affected permits through the authorized explicit-risk path. No schema, repository or portable resource is added."
} as const;

// PR #1477 SDK impact: Scratchpad updatedSince string cursors require strict zoned instants and compare at nanosecond precision. Date cursors and legacy web Date.parse inputs remain accepted; stored legacy timestamps retain their fallback. This is a runtime-only validation/read correction over scratchpad, with no repository, schema or portable resource added.
// PR #1478 SDK impact: Mode TTL timestamp overflow gains a named diagnostic before mutation; authority ordering, positive-finite validation, defaults and valid finite expiry semantics remain unchanged. This runtime-only modes correction adds no repository, schema or portable resource.
// PR #1481 SDK impact: Custom MCP tunnel invocation and intake paths reject non-string idempotencyKey values before dispatch instead of dropping them. Existing absent, empty and nonempty string behavior and replay-key derivation remain unchanged. This is runtime-only input validation over existing invocation/scratchpad/recipe contracts, with no repository, schema or portable resource added.


/** In-process malformed payloads retain the existing fail-closed invocation boundary. */
export const TOOL_INPUT_INSPECTION_SDK_IMPACT = {
  ownerCapabilities: ["kernel", "extensions"] as const satisfies readonly SdkCapabilityKey[],
  disposition: "runtime-only",
  reason: "Throwing payload reflection fails before hashing with invalid_tool_input and a static inspection diagnostic, distinct from excessive nesting. Compact validation runtime faults use the existing ToolInputValidationError envelope. PublicOperationInputError.is adds safe local error identity recognition without reflecting on a thrown value. No trap error details are exposed; ordinary depth, schema and accessor traversal behavior is retained. This changes no policy authority, durable fields, repository methods or portable capabilities and makes no JSON-transport Proxy claim."
} as const;

/** Versioned Forge coverage remains operational provenance owned by existing capabilities. */
export const FORGE_AGGREGATE_WATERMARK_V2_SDK_IMPACT = {
  ownerCapabilities: ["skills", "dataLifecycle"] as const satisfies readonly SdkCapabilityKey[],
  disposition: "runtime-only",
  reason: "New aggregateWatermark metadata carries a v2 schema marker and domain-separated ID digest using strict timestamp order and binary ID ties. Eviction verifies complete unique membership, counts and exact boundaries. Unmarked legacy metadata is verified against exact historical-current-locale or en-US hashes without rewriting it; unknown versions and unmatched records remain blocked. Older readers fail closed on v2 digests. This changes durable operational metadata encoding, not observationProvenance, repository methods, database schema, resource kinds or portable template content."
} as const;

/** Existing restore and capacity state retain their runtime ownership boundaries. */
export const RESTORE_CAPACITY_BOUNDARIES_SDK_IMPACT = {
  ownerCapabilities: ["dataLifecycle", "kernel"] as const satisfies readonly SdkCapabilityKey[],
  disposition: "runtime-only",
  reason: "A restore target refuses overlapping access during its own write and publishes a path only after successful immutable storage, preserving the prior snapshot after replacement failure. Nonfinite supervisor state uses bounded defaults without changing finite hysteresis behavior. These are instance-local and exported-state corrections, not cross-process locking or a new store, schema or portable capability."
} as const;

/** Strict observation clocks preserve unknown evidence and existing sequence authority. */
export const OPERATION_LIVE_CLOCK_BOUNDARIES_SDK_IMPACT = {
  ownerCapabilities: ["operations", "triggers", "workflowTasks"] as const satisfies readonly SdkCapabilityKey[],
  disposition: "runtime-only",
  reason: "Operation cycle openings and War Room emission/builders refuse invalid explicit clocks before mutation. Read ordering, liveness and schedule-derived windows preserve strict instant precision; unknown progress does not prove staleness, and event filtering preserves the durable sequence head. Trigger ID ties use binary order. Existing records, boolean result shapes, repository methods and portable resources remain unchanged."
} as const;

/** Token evidence and measurement identity keep their existing meaning and recipe. */
export const TOKEN_MEASUREMENT_INPUT_BOUNDARIES_SDK_IMPACT = {
  ownerCapabilities: ["contextAssembler", "benchTrace"] as const satisfies readonly SdkCapabilityKey[],
  disposition: "runtime-only",
  reason: "Tokenizer and chunker exports refuse non-string text without coercion; supplied chat turns must be strings. Admission counts, splits and the reported multiplier share the effective finite positive value; exact emission measurement remains independent. Existing split-window normalization remains unchanged. Measurement JSON rejects ancestor cycles while preserving shared DAGs, its one-argument API and v1 key-order/digest recipe. No schema, repository or portable contract is added."
} as const;

/** Existing semantic evidence and feedback clocks keep their runtime-only representation. */
export const RETRIEVAL_VECTOR_FEEDBACK_BOUNDARIES_SDK_IMPACT = {
  ownerCapabilities: ["retrieval", "contextAssembler"] as const satisfies readonly SdkCapabilityKey[],
  disposition: "runtime-only",
  reason: "Local semantic scoring withholds empty, zero and nonfinite vectors without changing common-prefix scoring or valid orthogonal zero similarity. Feedback ordering and latest-observation comparisons retain exact strict instants, with deterministic document ties and idempotent replay. Negative-feedback counts and decay stay unchanged. Existing unavailable reasons, records, repository methods and portable resources remain intact."
} as const;

/** Document history preserves byte/count retention while comparing exact clock evidence. */
export const DOCUMENT_HISTORY_ORDERING_SDK_IMPACT = {
  ownerCapabilities: ["documents", "retrieval"] as const satisfies readonly SdkCapabilityKey[],
  disposition: "runtime-only",
  reason: "History rejects invalid explicit clocks before retrieval evidence is appended and compares strict nanosecond window boundaries without changing sequence authority, count selection, byte selection or newest-revision fallback. Inventory, scoped document reads and equal-score local index candidates use deterministic binary ties. Scope, ACL, storage schema, index limits and repository shapes remain unchanged."
} as const;

/** Selection and diagnostics corrections use existing invocation contracts. */
export const TOOL_ROUTE_SELECTION_BOUNDARIES_SDK_IMPACT = {
  ownerCapabilities: ["kernel", "extensions"] as const satisfies readonly SdkCapabilityKey[],
  disposition: "runtime-only",
  reason: "An absent caller session gives no ownership preference over a finalized receipt. Snapshot selection compares available strict timestamp precision and binary IDs without changing durable timestamp canonicalization or uncertainty handling. Nonfinite depth limits use the existing default; malformed compact schemas and unreadable MCP errors avoid custom coercion, and scoped ambiguity labels use binary order. This adds no durable fields, portable resources or repository methods and makes no broader input-accessor or cancellation claim."
} as const;

/** Forge corrections retain existing recommendation and action-ledger authority. */
export const FORGE_REVISION_EVIDENCE_BOUNDARIES_SDK_IMPACT = {
  ownerCapabilities: ["skills", "kernel"] as const satisfies readonly SdkCapabilityKey[],
  disposition: "runtime-only",
  reason: "Curation rejects invalid supplied clocks. Recommendation revisions require nonnegative safe integers and refuse overflow before action or cluster writes while retaining missing-revision and ungated compatibility. Nonfinite observation and first-mint caps use existing defaults; recent receipt evidence uses strict chronology, sequence and binary ID ties. Existing scope checks, CAS, schemas, repository methods and portable resources remain intact."
} as const;

/** The web schedule host owns timer lifecycle and exact discovery cutoffs. */
export const SCHEDULE_RUNTIME_BOUNDARIES_SDK_IMPACT = {
  ownerCapabilities: ["schedules", "backend"] as const satisfies readonly SdkCapabilityKey[],
  disposition: "runtime-only",
  reason: "Web instrumentation replaces its process timer after awaited loading, validates timer bounds and rejects invalid tick clocks before store work. The internal ScheduleDueQueryFailureReason adds invalid-clock; due queries validate before client construction and preserve the accepted cutoff spelling and precision. Existing per-target final flushes, execution lease timing, store methods, durable records and portable manifests remain unchanged."
} as const;

/** Cipher readers enforce the material sizes produced by the existing GCM writers. */
export const ENCRYPTION_MATERIAL_BOUNDARIES_SDK_IMPACT = {
  ownerCapabilities: ["secrets"] as const satisfies readonly SdkCapabilityKey[],
  disposition: "runtime-only",
  reason: "Payload and wrapped data-key readers require string material, 12-byte nonces and 16-byte authentication tags before decryption. Empty plaintext remains supported. This rejects truncated tags without changing writer output, encryption providers, key identity checks, envelopes, repository methods or portable resources."
} as const;

/** Delegation cursors preserve exact observed chronology without inventing liveness. */
export const DELEGATION_OBSERVATION_BOUNDARIES_SDK_IMPACT = {
  ownerCapabilities: ["workflowTasks", "delegation", "kernel"] as const satisfies readonly SdkCapabilityKey[],
  disposition: "runtime-only",
  reason: "Nonfinite message limits use the existing default while finite scan limits keep their semantics. Watch validates explicit caller clocks and cursors, orders strict instants at nanosecond precision, preserves sequence precedence and keeps the time cursor monotonic. Invalid stored times cannot establish liveness; pending questions retain attention independently. CLI validation preserves accepted cursor spelling. No durable field, repository method, transport shape or portable manifest piece is added."
} as const;

/** Existing history, document and scratchpad reads require complete and valid evidence. */
export const STATE_SELECTION_BOUNDARIES_SDK_IMPACT = {
  ownerCapabilities: ["skills", "kernel", "documents", "scratchpad"] as const satisfies readonly SdkCapabilityKey[],
  disposition: "runtime-only",
  reason: "Skill rollback rejects corrupt numeric revision authority before writes while retaining legacy absent and package-semver metadata. History selectors preserve their sequence precedence and use strict instants with binary ties. Checkpoint rollback requires every referenced scoped version. Vault title matching uses nonblank string evidence. Document lifecycle rejects invalid injected clocks; repair selects a valid latest job or writes fresh repair evidence. Scratchpad selection separates invalid timestamps from valid chronology. These corrections add no schema, store method, portable resource or installer action."
} as const;

/** Existing context hints and deadlines retain their scoped, bounded runtime contracts. */
export const CONTEXT_RUNTIME_BOUNDARIES_SDK_IMPACT = {
  ownerCapabilities: ["contextAssembler", "harness", "skills"] as const satisfies readonly SdkCapabilityKey[],
  disposition: "runtime-only",
  reason: "Skill-hint suppression filters session scope before its lookback window and orders strict instants with deterministic ties; invalid lookback inputs use the existing default. Equal-score tool hints use binary name ties. Invalid custom hydration deadlines use the existing 8000ms default and report the applied value; explicit zero and original build failures remain intact. No durable schema, repository method, exported result shape, portable manifest field or installer action is added."
} as const;

/** Reviewed evidence and ordering repairs compose existing runtime contracts. */
export const RUNTIME_EVIDENCE_BOUNDARY_CORRECTIONS_SDK_IMPACT = {
  ownerCapabilities: ["backend", "kernel", "dataLifecycle", "contextAssembler", "retrieval", "benchTrace", "tuningOverrides", "policyAuthoring", "policyTimelineReadModel"] as const satisfies readonly SdkCapabilityKey[],
  disposition: "runtime-only",
  reason: "Invalid frame limits, hydration clocks, sync observations and drop-approval expiry are refused or withheld from freshness evidence without inventing successful measurements. Bounded persistence workers join dispatched writes before returning failure. Retrieval and benchmark scores retain valid evidence; tuning comparisons preserve structural types. Authored policy selection and timeline ordering use strict instants with deterministic ties. Uncertain in-flight attempts, post-effect receipt and approval finalization, and prior failed effects reuse DURABLE_WRITE_UNCONFIRMED and same-key recovery, preserving the existing error constructor export. Router-owned receipt identity and outcome take precedence over adapter telemetry; executor-measured usage retains precedence over caller attribution. These repairs add no durable schema, repository method, portable manifest field or installer lifecycle action."
} as const;

/** Active YOLO preserves advisory policy and truthful execution/audit outcomes. */
export const YOLO_ADVISORY_FAILURE_SDK_IMPACT = {
  ownerCapabilities: ["harness", "kernel", "policyAuthoring", "trustPresets"] as const satisfies readonly SdkCapabilityKey[],
  disposition: "runtime-only",
  reason: "Active scoped YOLO records policy blocks and approval recommendations without enforcing them. Authenticated hook failure handling preserves the admitted advisory posture until expiry, and host process failures retain execution diagnostics and conservative write-uncertainty semantics instead of becoming policy denials. Audit degradation remains explicit. These corrections add no durable schema, repository method, portable manifest field or installer lifecycle action; genuine identity, input, credential and executor failures remain failures."
} as const;

/** #772: dashboard edits compare the database row read; project rename stays last-write-wins. */
export const WEB_SKILL_CANDIDATE_CAS_SDK_IMPACT = {
  ownerCapabilities: ["backend", "skills"] as const satisfies readonly SdkCapabilityKey[],
  disposition: "runtime-only",
  reason: "The Supabase skill_candidates row gains a database-owned revision advanced by every insert/update writer. Web candidate actions compare their server-read revision before replacing the row and return a fixed 409 on a lost race. The token stays inside the DAO and database; SkillCandidate, store contracts, MCP schemas, portable manifests and installer actions do not change. Projects retain last-write-wins naming."
} as const;


/** Empty injected clocks are invalid at the MCP liveness boundary. */
export const MCP_LIVENESS_CLOCK_SDK_IMPACT = {
  ownerCapabilities: ["harness", "kernel"] as const satisfies readonly SdkCapabilityKey[],
  disposition: "runtime-only",
  reason: "An explicitly empty liveness now value is rejected before evaluation or writes rather than selecting the host clock. Omitted clocks and accepted nonempty clock spellings preserve their behavior; invalid-clock errors use static copy. No resource, store contract, MCP schema, portable manifest field or lifecycle action changes."
} as const;

/** Typed policy failure provenance accompanies live invocation results. */
export const POLICY_REASON_CODE_PROPAGATION_SDK_IMPACT = {
  ownerCapabilities: ["kernel", "policyAuthoring", "trustPresets"] as const satisfies readonly SdkCapabilityKey[],
  disposition: "runtime-only",
  reason: "The optional policyReasonCode field preserves engine_failure from the policy evaluator on initial and resolved-identity blocked invocation results. The web mode response withholds engine text using that provenance instead of a reason prefix. Block decisions, approval gates and receipt hashing remain unchanged; no durable schema, repository method or portable manifest field is added."
} as const;

/** Cloud backlog fixes affect runtime evidence and web failure responses only. */
export const CLOUD_HARNESS_MODE_FIXES_SDK_IMPACT = {
  ownerCapabilities: ["harness", "trustPresets"] as const satisfies readonly SdkCapabilityKey[],
  disposition: "runtime-only",
  reason: "Skill-load evidence recognizes complete POSIX command carriers and excludes direct skill writers. Failed web mode execution answers 500 with static failure copy and requests a fresh read. Shell write destinations also enforce fleet claims and read-only lanes, retaining all cwd candidates; literal Git removals and download output options enter the existing config guard. Secret, skill and memory guard reasons omit caller paths and resolution errors while categories and required actions remain unchanged. These changes preserve policy and approval authority and add no durable resource, store method, portable manifest field or installer lifecycle."
} as const;

/** CLI corrections preserve existing durable capabilities and transport authority. */
export const CLI_SMALL_FIXES_SDK_IMPACT = {
  ownerCapabilities: ["harness", "skills", "goals", "seatTemplates"] as const satisfies readonly SdkCapabilityKey[],
  disposition: "runtime-only",
  reason: "Local fleet remote --json returns bounded stdout/stderr and optional truncation through the scrubbed envelope while preserving governance, remote arguments and exit codes. Memory block refresh/removal preserves authored bytes; explicit empty goal/seat-template descriptions and zero Forge tool counts reach existing update contracts; skill rate/save reject invalid --now before mutation. These CLI corrections add no repository method, resource kind, durable schema, portable manifest field or installer lifecycle."
} as const;

/** Narrow runtime outcome evidence, never a portable claim of task benefit or authority. */
export const CAPABILITY_OUTCOME_EVIDENCE_SDK_IMPACT = {
  ownerCapabilities: ["metricSnapshots", "kernel", "enrichmentFeedback", "skills", "delegation", "workflowTasks", "hostHooks"] as const satisfies readonly SdkCapabilityKey[],
  disposition: "runtime-only",
  reason: "Capability outcome v2 names each observed claim, its source-record/scenario denominator, unknown/excluded evidence, retained-window coverage and unmeasured authorization, storage durability and task benefit. Exact outbox receipt bindings, explicit skill verdicts and valid terminal frontend aggregates strengthen read-side evidence. Versioned snapshot dimensions and companion counts prevent silent continuity with the old metric meaning. No writer, policy, store method, schema, portable manifest or installer action changes."
} as const;

/** Package entrypoints and passive planners compose existing runtime capabilities. */
export const CORE_DEPENDENCY_BOUNDARIES_SDK_IMPACT = {
  ownerCapabilities: ["backend", "kernel", "runReadModel", "schedules"] as const satisfies readonly SdkCapabilityKey[],
  disposition: "runtime-only",
  reason: "Additive runtime, runs, decisions and local-store package subpaths isolate provider loading and capability reads. openRuntimeStore loads the selected adapter asynchronously while the synchronous compatibility factory keeps its public behavior. RunsSnapshot exposes only runs and runEvents. Passive backend selection, schedule claims and outbox recovery take explicit facts; hosts retain clocks, entropy, I/O, scheduling and existing optional recall/scoring. No durable schema, repository method, manifest piece or installer lifecycle is added."
} as const;

/** Schema observations and backend enforcement describe one runtime, not portable desired state. */
export const SCHEMA_COMPATIBILITY_SDK_IMPACT = {
  ownerCapabilities: ["backend", "kernel", "skills"] as const satisfies readonly SdkCapabilityKey[],
  disposition: "runtime-only",
  reason: "HubStore.getSchemaCompatibility adds a versioned, read-only report separating object presence, enforcement and scoped SQLite/Supabase evidence. Resource-version expectedParentVersion requests no longer downgrade to unchecked appends; local unsupported writers refuse them, and requireEnforcementProof refuses unknown enforcement before mutation. createResourceVersion forwards the same typed options as appendResourceVersion, and reconcile reads this contract instead of an ad-hoc support flag. Supabase observations are client-scoped; imported SQLite genesis, local schema compatibility and engine integrity remain distinct runtime evidence. No migration, backend selection, portable manifest piece or installer action is added."
} as const;

/** Shared public input authority over the existing complete dataset/operation tool family. */
export const PUBLIC_OPERATION_CONTRACTS_SDK_IMPACT = {
  ownerCapabilities: ["datasets", "operations"] as const satisfies readonly SdkCapabilityKey[],
  disposition: "runtime-only",
  reason: "Sixteen existing native dataset/operation schemas, their MCP adapters and CLI field projections share typed field contracts. CLI keeps positional references, JSON/file input, alias flags and its omitted-list-limit convention. Native/MCP listings share 50/200 bounds; brief inputs follow the existing zero-history and cap semantics. Unknown fields and unsupported nested shapes are refused instead of stripped or coerced. CLI adds dueAt forwarding and explicit null reference clears. Compact catalog tokens, policy/approval authority, receipts, backend wiring, durable fields, repositories and portable manifests are unchanged. HTTP uses its existing governed hub_invoke_tool route. Other operation families remain outside this slice."
} as const;

/** CLI enum refusal classification: Local enum assertions use the existing UNSUPPORTED_ENUM_VALUE carrier, including for ordinary invalid values; caller-controlled outage text remains nonretryable. This is a runtime CLI failure projection correction. No accepted enum, repository port, durable schema, portable manifest or installer lifecycle changes. */
/** CLI parser refusal classification: Malformed numeric maps and strict timestamps use existing INVALID_TOOL_INPUT; unknown retrieval sources use UNSUPPORTED_ENUM_VALUE. This changes runtime CLI failure projection while preserving valid inputs and nullish map defaults. No repository port, durable schema, portable manifest or installer lifecycle changes. */
/** CLI overhead benchmark iteration validation: The synthetic CLI overhead benchmark refuses supplied nonfinite or below-one iteration counts before measurement. Omitted CLI flags retain the shared parsed default; the direct handler undefined fallback remains unchanged. This is runtime diagnostics validation, not a new repository port, durable schema, portable manifest or installer lifecycle. */
/** Additive failure projection is a live response contract, never portable desired state. */
export const PUBLIC_FAILURE_PROJECTION_SDK_IMPACT = {
  ownerCapabilities: ["diagnosticsReadModel", "kernel", "extensions"] as const satisfies readonly PublicFailureSdkOwnerCapability[],
  disposition: "runtime-only",
  reason: "CLI problem/governed output, MCP thrown/returned/proxy results, HTTP tunnel results and shared web response wrappers expose a reserved failure slot using the existing HubErrorEnvelope taxonomy. Legacy transport fields, HTTP/exit status and resumable approval/effect state remain owned by their current wrappers. Classification aliases and tightening-only retry projections are shared; receipt authority survives only local receipt ownership or process-local MCP marks. No router retry decision, durable resource, repository method, manifest piece, migration or installer lifecycle action changes."
} as const;

/** Policy composition evidence describes current runtime decisions, never portable authority. */
export const POLICY_COMPOSITION_SDK_IMPACT = {
  ownerCapabilities: ["policyAuthoring", "trustPresets", "harness", "kernel"] as const satisfies readonly SdkCapabilityKey[],
  disposition: "runtime-only",
  reason: "The shared scoped tool evaluator composes existing trust presets, elevation, authored policy and approval facts. PolicyEvaluationResult adds optional per-pass rule identity and binding-source evidence; hook and invocation decision receipts carry policyExplanation in existing metadata. The injectable deny overlay is checked against the shared restrictive ordering and malformed decisions fail closed. Whole-call Cedar failures in either authorization pass are binding engine failures, never yolo-relaxable approval requirements. No resource kind, repository method, table, template field or installer lifecycle changes. Authored-bundle selection, Cedar skip-on-error semantics and the distinct governed-yolo/hook-advisory contracts remain unchanged."
} as const;

/** Lease recovery composes existing claims and linked lifecycle rows at runtime. */
export const WORKFLOW_LEASE_RECOVERY_SDK_IMPACT = {
  ownerCapabilities: ["workflowTasks", "schedules", "delegation", "backend"] as const satisfies readonly SdkCapabilityKey[],
  disposition: "runtime-only",
  reason: "Task and schedule readers project lease ownership, recovery action, independent linked statuses and the actual backend claim atomicity. Strict host instants and finite representable leases refuse ambiguous terminal writes or replacement; unresolved sweep failures retain the refused claim evidence. Stale schedule continuations preserve a successor token, and replay repairs schedule finalization from an already committed task. Task reclaims retain child and receipt evidence without reopening a terminal parent. A valid expired token is reclaimable after its holder disappears; a holderless live lease still refuses terminal writes. These are application semantics over existing claims, rows and receipts, not a heartbeat, recovery daemon, backend finalization CAS, new durable field or portable policy. SQLite continues to guarantee local-file claim exclusion only."
} as const;
/** Native emission evidence describes existing outputs; it never grants context authority. */
export const CONTEXT_DELIVERY_CAPTURE_SDK_IMPACT = {
  ownerCapabilities: ["contextAssembler", "benchTrace", "hostHooks"] as const satisfies readonly SdkCapabilityKey[],
  disposition: "runtime-only",
  reason: "The existing opt-in context.output trace gains bounded context-delivery.v1 metadata for selected, compiled and emitted evidence, complete application-envelope byte identity, and separately reported citations. Actual skill draftContent, identity-bound rendered markdown and goal descriptions count as bodies; passive descriptors stay pointers. Per-emission identity is distinct from payload reuse; no raw evidence bodies are persisted by the capture. The readiness report optionally validates supplied capture/wire observations without authenticating them or certifying runtime recovery, model receipt or correctness. No repository method, resource kind, manifest piece, template or schema migration is added."
} as const;

/** Shared read declarations validate state availability on the existing context operations. */
export const CONTEXT_READ_REQUIREMENTS_SDK_IMPACT = {
  ownerCapabilities: ["contextAssembler", "kernel", "backend"] as const satisfies readonly SdkCapabilityKey[],
  disposition: "runtime-only",
  reason: "Frame, bootstrap, preview and resource operations derive CLI and MCP hydration sections, authority requirements and budgets from one declaration. Backend-owned scoped read coverage is checked before context projection; selected facets bypass TTL reuse, missing or truncated current authority refuses and optional context remains degraded. Current tuning and custom seat/mode restrictions come from the admitted read. Snapshot-only mirrors cannot prove live authority. These are runtime read requirements and ephemeral hydration diagnostics, with no new store method, durable table, portable policy or installer step."
} as const;

/** Current scoped resource reads replace authorization by cached snapshot identity. */
export const CONTEXT_CONTINUATION_SDK_IMPACT = {
  ownerCapabilities: ["contextAssembler", "compaction", "hostHooks"] as const satisfies readonly SdkCapabilityKey[],
  disposition: "runtime-only",
  reason: "Existing context resource reads revalidate current scope and authority, return content-bound completeness and invalidation metadata, and accept bounded maxTokens, offset and expectedContentHash continuation inputs. The HTTP surface resolves the same resource pointers. Host-owned named skill selection runs after scope and audience admission and before catalog presentation limits, with no new transport input. Resource token budgets include their host-owned HTTP/MCP wrappers. Compound ledger completeness and recovery cover every constituent collection, including checkpoint windows. Missing optional skills report body-free degradation before visibility lookup; successful reads still enforce visibility. Compact cards retain the governance floor and an actionable recovery route; recipe-backed CLI continuations rebuild current truth and legacy cached-frame replay is refused. Artifact loads require current scoped artifact state, inspect bounded content and receipt evidence, and add explicit integrity/freshness/recovery metadata without rewriting stored artifacts. Snapshots and artifacts are not freshness or approval grants. Existing repository contracts, durable schemas, portable manifests and installer lifecycle remain unchanged."} as const;

/** Readable retrieval authority is a runtime projection over existing scoped records. */
export const RETRIEVAL_AUTHORITY_SCOPE_SDK_IMPACT = {
  ownerCapabilities: ["retrieval", "contextAssembler", "memory", "tuningOverrides"] as const satisfies readonly SdkCapabilityKey[],
  disposition: "runtime-only",
  reason: "Native ranking and opt-in supersession admission derive authority from the complete scoped, live, audience-readable record assembly before a SQL result window. Hidden and inferred records cannot demote visible evidence; a self-edge cannot demote its own subject. Baseline provider recall rows retain advisory authority in retrieval: they cannot supply retirement edges or suppress hub canonicals through near-dedupe. Existing factors, defaults, durable records, repository methods and portable manifest pieces stay unchanged. Frame annotation, collection projection and contradiction policy remain separate activation decisions."
} as const;

/** Vector coverage describes runtime evidence, not a portable index or provider configuration. */
export const NATIVE_RETRIEVAL_FALLBACK_SDK_IMPACT = {
  ownerCapabilities: ["retrieval", "contextAssembler"] as const satisfies readonly SdkCapabilityKey[],
  disposition: "runtime-only",
  reason: "RetrievalSemanticCoverage describes evaluated scoped records or a materialized SQL window in existing receipt metadata. Missing or faulting local cosines report degraded execution while partial coverage is reported as coverage, invalid scores cannot become cosine evidence, and unavailable scorers retain deterministic lexical fallback while caller cancellation propagates. No repository method, durable schema, index, portable manifest field or workspace tuning activation is added."
} as const;

/** Document reads share caller-selected limits and ranking knobs across retrieval backends. */
export const DOCUMENT_READ_TUNING_SDK_IMPACT = {
  ownerCapabilities: ["documents", "retrieval", "tuningOverrides"] as const satisfies readonly SdkCapabilityKey[],
  disposition: "runtime-only",
  reason: "Optional tuning on existing document context and search input types selects existing retrieval RPC knobs and shared context/search bounds for lexical results, semantic projections and provider fallbacks. Default callers retain existing limits, and all paths keep their scoped audience and revision gates. This adds no repository method, durable resource, tuning activation, portable manifest piece or authority."
} as const;

/** Bounded MCP skill summaries are transport presentation over existing readable skills. */
export const MCP_SKILL_LIST_BOUNDS_SDK_IMPACT = {
  ownerCapabilities: ["skills"] as const satisfies readonly SdkCapabilityKey[],
  disposition: "runtime-only",
  reason: "hub_skill_list and hub_list_skills accept an optional integer limit of 1 through 200, default to 50 readable summaries, and report total matching readable skills. Callers can narrow by the existing query and scope inputs; no cursor, durable field, repository method, manifest piece or installer lifecycle changes."
} as const;

/** Bounded MCP seat-template listings are transport presentation over existing positions. */
export const MCP_SEAT_TEMPLATE_LIST_BOUNDS_SDK_IMPACT = {
  ownerCapabilities: ["seatTemplates"] as const satisfies readonly SdkCapabilityKey[],
  disposition: "runtime-only",
  reason: "hub_list_seat_templates accepts an optional integer limit of 1 through 1000, defaults to 200 like GET /api/positions, applies it to both templates and member policies, and reports total visible templates. defaultTemplateKey is still resolved from the full set. No cursor, durable field, repository method, manifest piece or installer lifecycle changes."
} as const;

/** Opt-in context admission is a runtime read projection over existing memory and tuning ledgers. */
export const CONTEXT_ADMISSION_PARITY_SDK_IMPACT = {
  ownerCapabilities: ["contextAssembler", "memory", "tuningOverrides"] as const satisfies readonly SdkCapabilityKey[],
  disposition: "runtime-only",
  reason: "The existing explicit-supersession gate also withholds its scoped memory/fact rejections from compiled collections before their caps. Positive-evidence admission adds metadata.match to selected items; authority annotation carries recorded memory source. Admission receipt drops add sourceKind and frames explain withheld history through hydrationHints. context-frame.v1, hashes, resolver shapes, durable rows, manifest pieces and registry defaults are unchanged. Offline quality profiles are explicit tuning inputs, not promotion or operator authority."
} as const;

/** Codex Apps Sites handling is host-runtime policy, not portable desired state. */
export const CODEX_APPS_SITES_SDK_IMPACT = {
  ownerCapabilities: ["harness"] as const satisfies readonly SdkCapabilityKey[],
  disposition: "runtime-only",
  reason: "Codex Apps connector calls are host-supplied tools, classified per call at runtime: on the Codex surface the read-only Sites search tool is host-native-allow (the native host permission flow controls it and Serai records a planned receipt), any other Codex Apps tool asks with requiredAction capability_gap, and an uncataloged hub_invoke_tool call carries use_host_connector or capability_gap instead of register_tool, so MCP reports POLICY_BLOCKED rather than TOOL_NOT_FOUND. A catalog row, authored policy, inspection and approvals stay authoritative. No catalog resource, store contract, manifest piece or installer lifecycle action is added."
} as const;

/** A CLI-only projection over existing doctor reads is runtime presentation, not SDK content. */
export const DOCTOR_OPERATIONAL_PROFILE_SDK_IMPACT = {
  ownerCapabilities: ["harness", "backend"] as const satisfies readonly SdkCapabilityKey[],
  disposition: "runtime-only",
  reason: "doctor --json projects the existing composed verdict and aggregate local health counts into a versioned allowlist. It adds no store method, resource kind, manifest piece, installer action, authority, or persisted state."
} as const;

/** Existing portable recipe dependsOn semantics; no new manifest field or runtime authority. */
export const TASK_DEPENDENCIES_SDK_IMPACT = {
  ownerCapabilities: ["recipes"] as const satisfies readonly SdkCapabilityKey[],
  recipeGraphValidation: {
    disposition: "portable",
    pieces: ["recipes"],
    boundary: "Existing recipe step IDs and dependsOn edges must form an acyclic graph with unique known prerequisites. Validation, import, installer readiness and run admission share this rule; historical versions remain unchanged. Producer/check metadata is deferred."
  }
} as const;

/** Fan-out group isolation changes execution evidence and run closure, not portable templates. */
export const FANOUT_GROUP_ISOLATION_SDK_IMPACT = {
  ownerCapabilities: ["delegation", "workflowTasks"] as const satisfies readonly SdkCapabilityKey[],
  groupSettlement: {
    disposition: "runtime-only",
    reason: "Shared parent runs close after every declared fan-out group records settlement. Join fallbacks require the requested group identity and reject foreign winners. Existing run summaries and events retain their shapes; no schema, manifest or installer changes."
  }
} as const;

/** A declared verification requirement belongs to one runtime group, never to a template. */
export const FANOUT_LIFECYCLE_SDK_IMPACT = {
  ownerCapabilities: ["delegation", "workflowTasks"] as const satisfies readonly SdkCapabilityKey[],
  disposition: "runtime-only",
  reason: "delegate-batch can opt into requireFleetVerification with joinPolicy all; the receipt and per-group run summary preserve that requirement, and terminal failed/blocked verification cannot produce parent success. Per-group registration markers and count/hash inventories prevent a partial child snapshot from deciding the first settlement. Scoped typed settlement evidence admits later reads; legacy collection events do not settle a declaration. Fresh settlement writes must match actual child outcomes and the deterministic plan; read admission checks immutable winners and recomputes required verification. Explicit run success uses that admission before event replay, terminal summaries preserve owned declarations, and settled groups reject new children. Batch-owned children refuse a newer allocated generation when prior work is terminal, including omitted hydrated rows. Foreign-group batch dedup is rejected without relinking or cloning committed tasks. Fleet views separate the immutable join decision from outstanding tasks and expose empty unresolved declarations only on open parents. Post-child-write evaluation contains missing sibling evidence while explicit joins still refuse it. Run watch adds a constant-size supplemental task snapshot cursor for completions outside a sealed event sequence, retaining task/receipt identities through result compaction. Existing ledgers and backend primitives suffice; no repository method, schema migration, portable manifest field or installer lifecycle change."
} as const;

/** PR #346: explicit delegation prerequisites are run-local execution state, not template content. */
export const DELEGATION_DEPENDS_ON_SDK_IMPACT = {
  ownerCapabilities: ["delegation", "workflowTasks"] as const satisfies readonly SdkCapabilityKey[],
  disposition: "runtime-only",
  reason: "delegate and delegate-batch accept an optional dependsOn list of task ids from the same run and scope that the caller may see; it is validated before any write (unknown, repeated, self and cyclic edges refused, at most 64 ids) and kept as metadata.dependsOn on the workflow task row, which is a reserved metadata key. The ids name tasks of one installation's run, so they cannot be exported or installed. No repository method, table, manifest piece, installer step or lifecycle action changes; recipe step dependsOn stays the portable form under TASK_DEPENDENCIES_SDK_IMPACT."
} as const;

/** Composio provider authentication does not replace governed integration authority. */
export const COMPOSIO_NOAUTH_READINESS_SDK_IMPACT = {
  ownerCapabilities: ["extensions"] as const satisfies readonly SdkCapabilityKey[],
  bindingReadiness: {
    disposition: "runtime-only",
    reason: "Composio readiness requires a scoped integration and an active tool. Strict noAuth metadata waives provider-account authentication only; ordinary tools also require an account id. Existing policy, approval, host-adapter and emergency-disable gates remain authoritative. No store, manifest, installer or lifecycle shape changes."
  }
} as const;

/** HUBREV-P7 / D5(b): the harness-config path guard is hook-runtime behavior, not template content. */
export const HARNESS_CONFIG_GUARD_SDK_IMPACT = {
  ownerCapabilities: ["harness", "hostHooks"] as const satisfies readonly SdkCapabilityKey[],
  harnessConfigGuard: {
    disposition: "runtime-only",
    reason: "A native write, or a shell command that writes, to hook or hub wiring config (.claude/settings*.json, .codex/config.toml, a surface hooks.json, .serai/config.json) is a PreToolUse decision category computed from the tool input and host-resolved paths. It binds wherever the existing enforcement posture binds and is recorded, flagged, under advisory posture. No harness-profile rule, manifest field, store contract or migration is added; the flag, the redacted path spelling and the path class live in existing hook-event and receipt metadata, and the closeout line is rendered from that metadata onto the Stop record."
  },
  unresolvedWriteTarget: {
    disposition: "runtime-only",
    reason: "A native write whose target the host could not resolve (a link cycle, a component it may not read, a Windows spelling that names a different object than its text) is its own PreToolUse decision category, unresolved-write-target-guard, computed from the host-supplied path resolutions already on the hook input. It binds wherever the secret guard binds while that guard is on and is recorded like the other path guards otherwise. No harness-profile rule, manifest field, store contract or migration is added; the category and the resolution error live in existing hook-event and receipt metadata."
  }
} as const;

/** HUBREV-P7 / P0-05: ambiguous lane identity fails closed inside the existing lane guards. */
export const LANE_IDENTITY_GUARD_SDK_IMPACT = {
  ownerCapabilities: ["harness", "workflowTasks"] as const satisfies readonly SdkCapabilityKey[],
  ambiguousLaneIdentity: {
    disposition: "runtime-only",
    reason: "When several live lane tasks are bound to one actor in one run and the hook carries no task id, the lane-claim guard denies writes outside every writable candidate's laneClaims instead of treating the call as lane-less. It reads existing workflow-task fields (laneClaims, assignee, claimer, fleet lane metadata) and adds no durable field, manifest piece or lifecycle action."
  }
} as const;

export type AgentTemplateManifestEnvelopeField =
  | "version"
  | "id"
  | "templateVersion"
  | "displayName"
  | "description"
  | "targetSurfaces"
  | "metadata";

/** Every manifest field outside the stable identity/metadata envelope is a puzzle piece. */
export type TemplatePuzzlePiece = Exclude<
  keyof AgentTemplateManifest,
  AgentTemplateManifestEnvelopeField
>;

export interface TemplatePuzzlePieceContract {
  readonly ownerCapabilities: readonly SdkCapabilityKey[];
  readonly boundary: string;
}

/**
 * Exhaustive manifest-piece ownership. Adding an optional field to
 * AgentTemplateManifest fails typecheck until it is owned and its portability
 * boundary is written here.
 */
export const TEMPLATE_PUZZLE_PIECES = {
  soul: {
    ownerCapabilities: ["souls"],
    boundary: "Profile blueprint only; evolution history and live activation state remain runtime-owned."
  },
  goal: {
    ownerCapabilities: ["goals"],
    boundary: "Goal lens blueprint only; goal-resource links remain explicitly deferred."
  },
  policy: {
    ownerCapabilities: ["modes", "seatTemplates", "trustPresets"],
    boundary: "Portable mode name, seat-template key, and explicit trust overrides; live grants and approvals remain runtime-owned. The mode name is a precondition, never a write: install and upgrade require it to already govern the target scope through the governed hub.set_mode path and block otherwise, so a template cannot change enforcement posture."
  },
  connections: {
    ownerCapabilities: ["extensions"],
    boundary: "Catalog slug, prompt slots, and safe config only; tenant IntegrationConnection ids and credentials remain runtime-owned."
  },
  recipes: {
    ownerCapabilities: ["recipes"],
    boundary: "Recipe definitions or stable slug references only; plans, runs, and execution history remain runtime-owned."
  },
  datasets: {
    ownerCapabilities: ["datasets"],
    boundary: "Typed dataset containers only; rows, ingests, corrections, and query results are never template content."
  },
  documents: {
    ownerCapabilities: ["documents"],
    boundary: "Portable inline Markdown only; audiences, markings, context bindings, revisions, chunks, and index jobs remain runtime-owned."
  },
  operations: {
    ownerCapabilities: ["operations"],
    boundary: "Operation definitions and dataset links only; cycles, measurements, outcomes, and source receipts are never template content."
  },
  schedules: {
    ownerCapabilities: ["schedules"],
    boundary: "Portable recurrence intent only; claims, fires, task/run state, and internal janitor schedules remain runtime-owned."
  },
  harness: {
    ownerCapabilities: ["harness"],
    boundary: "Declarative harness rules only; hook events, live decisions, and receipts remain runtime-owned."
  }
} as const satisfies Record<TemplatePuzzlePiece, TemplatePuzzlePieceContract>;

export type TemplatePortabilityDisposition =
  | {
      readonly disposition: "portable";
      readonly pieces: readonly TemplatePuzzlePiece[];
      readonly boundary: string;
    }
  | {
      readonly disposition: "deferred";
      readonly reason: string;
    }
  | {
      readonly disposition: "runtime-only";
      readonly reason: string;
    };

/**
 * Exhaustive SDK capability -> template disposition ledger. The key union comes
 * from SdkCapabilityContractMap, which the conformance suite pins bidirectionally
 * to HubStore. A new SDK capability therefore cannot compile until this decision is
 * made in the same change.
 */
export const SDK_CAPABILITY_TEMPLATE_DISPOSITIONS = {
  backend: {
    disposition: "runtime-only",
    reason: "Backend feature flags describe host persistence capabilities, not portable desired state."
  },
  // SUPABASE_BOUNDED_READS_SDK_IMPACT: deterministic windows, scoped read RPCs and maintained
  // current-head pointers are implementations of existing kernel/skills/retrieval reads. Their
  // schemas remain backend-specific; no HubStore method, resource kind, portable field or write
  // authority changes. Missing-schema fallbacks preserve independently deployed optional hosts.
  // Graph version-head authority, signed continuation and atomic page completion are also
  // runtime kernel projections; the web/RPC read adds no portable capability or template piece.
  kernel: {
    disposition: "runtime-only",
    reason: "Receipts, approvals, versions, policies, and event buses are governance substrate and audit history."
  },
  // Retained war-room WORM and versioned frozen-retention execution are runtime controls;
  // they expose no new portable capability, tenant policy knob or template piece.
  dataLifecycle: {
    disposition: "runtime-only",
    reason: "Lifecycle plans, applies, holds, metrics, manifests, restore drills, and retention history are live governance and operations state; no tenant retention record is portable template content."
  },
  documents: {
    disposition: "portable",
    pieces: ["documents"],
    boundary: TEMPLATE_PUZZLE_PIECES.documents.boundary
  },
  memory: {
    disposition: "runtime-only",
    reason: "Memories, facts, provider state, offload candidates and reconciliation proposals are living knowledge and execution state, never template content. Atomic reconciliation, prior-revision/audience validation, saga recovery, provider-confirmation receipts and explicit canonical catalog-schema upgrades extend the existing runtime memory capability without a portable manifest piece. Native ADD preserves its authorized comparison priors without retirement or supersedes links; this correction to the existing runtime mutation contract adds no portable state, repository method or lifecycle surface."
  },
  session: {
    disposition: "runtime-only",
    reason: "Sessions and session intent are live execution state."
  },
  coach: {
    disposition: "runtime-only",
    reason: "Coach suppressions and adoption observations are seat-specific telemetry."
  },
  scratchpad: {
    disposition: "runtime-only",
    reason: "Scratchpad notes are dogfood feedback with their own lifecycle. Covers the spr-unify unified-intake surface (occurrence ledger, content/occurrence keys, labels, similarOpen preflight, unified list DTO, correlation stamping) and the intake honesty seam (pending audit markers, reconciliation receipts): recurrence evidence, audit-repair state, and correlation are live telemetry, never template content."
  },
  worklog: {
    disposition: "runtime-only",
    reason: "Worklog entries are append-only project direction history. Covers settleWorklogReceipt (A84): flipping the append receipt to executed once its durable row is committed is audit-ledger settlement, so it adds no template piece, resource kind, or manifest surface."
  },
  metricSnapshots: {
    disposition: "runtime-only",
    reason: "Metric snapshots are derived telemetry."
  },
  contextExposures: {
    disposition: "runtime-only",
    reason: "Context exposures are offer-to-render-to-use-to-outcome evidence for live retrieval decisions. Covers the W-37-10 citation-use split (`usedAt` / `used_at`, `markContextCitationUse`): separating delivery, explicit use, and verified valence adds a durable measurement column and one pure patch seam to an already runtime-only ledger — it introduces no resource kind, manifest piece, installer lifecycle action, or portable template field, and per-workspace use history is never template content."
  },
  setupProgress: {
    disposition: "runtime-only",
    reason: "Workspace setup progress is tenant-specific lifecycle state."
  },
  contextSources: {
    disposition: "deferred",
    reason: "Portable source identity, host bindings, audience, and credential custody do not yet share one safe contract."
  },
  retrieval: {
    disposition: "runtime-only",
    reason: "Retrieval receipts, embeddings, ranking state, and usage are derived runtime data."
  },
  sharing: {
    disposition: "runtime-only",
    reason: "Audience markings, grants, crews, and promotions are operator-owned security state."
  },
  handoffs: {
    disposition: "runtime-only",
    reason: "Handoffs are live cross-seat/session transfer records."
  },
  recipes: {
    disposition: "portable",
    pieces: ["recipes"],
    boundary: TEMPLATE_PUZZLE_PIECES.recipes.boundary
  },
  workflowTasks: {
    disposition: "runtime-only",
    reason: "Workflow tasks, including their idempotent creation lineage, are claimable execution state and result history. Covers listOrphanWorkflowTaskCandidates: a backend-optional targeted read of rows whose creation receipt is missing, used only by the lifecycle janitor's integrity repair. It reads audit lineage that already exists rather than declaring any desired state, so it adds no template piece, resource kind, or manifest surface."
  },
  schedules: {
    disposition: "portable",
    pieces: ["schedules"],
    boundary: TEMPLATE_PUZZLE_PIECES.schedules.boundary
  },
  triggers: {
    disposition: "deferred",
    reason: "Trigger targets and external/code identities need a portable authority and activation contract first."
  },
  delegation: {
    disposition: "runtime-only",
    reason: "Delegations, their generation-scoped run lineage, and dialogue are live workflow state. Web answers request owner-override consent separately from ordinary answers; this changes no portable capability or template content."
  },
  compaction: {
    disposition: "runtime-only",
    reason: "Compaction artifacts summarize runtime history."
  },
  souls: {
    disposition: "portable",
    pieces: ["soul"],
    boundary: TEMPLATE_PUZZLE_PIECES.soul.boundary
  },
  crew: {
    disposition: "runtime-only",
    reason: "Seat profiles, agent registrations, and human identity bindings are tenant-owned."
  },
  seatTemplates: {
    disposition: "portable",
    pieces: ["policy"],
    boundary: "Templates reference an existing seat-template key; positions and invitations retain their own lifecycle."
  },
  goals: {
    disposition: "portable",
    pieces: ["goal"],
    boundary: TEMPLATE_PUZZLE_PIECES.goal.boundary
  },
  datasets: {
    disposition: "portable",
    pieces: ["datasets"],
    boundary: TEMPLATE_PUZZLE_PIECES.datasets.boundary
  },
  operations: {
    disposition: "portable",
    pieces: ["operations"],
    boundary: TEMPLATE_PUZZLE_PIECES.operations.boundary
  },
  extensions: {
    disposition: "portable",
    pieces: ["connections"],
    boundary: TEMPLATE_PUZZLE_PIECES.connections.boundary
  },
  acp: {
    disposition: "runtime-only",
    reason: "ACP descriptors, capability snapshots, and sessions are negotiated live transport state."
  },
  workspaces: {
    disposition: "runtime-only",
    reason: "Workspace identity and settings are the install scope, not nested template content."
  },
  workspaceMembers: {
    disposition: "runtime-only",
    reason: "A seat member may be materialized from policy.seatTemplateKey, but people and invitations are not authored manifest pieces."
  },
  joinInvitations: {
    disposition: "runtime-only",
    reason: "Join invitations are single-use bearer credentials for live tenancy; codes, claims, and expiry are never authored manifest pieces."
  },
  ownerApiKeys: {
    disposition: "runtime-only",
    reason: "Owner API keys are credentials and can never be template content."
  },
  secrets: {
    disposition: "runtime-only",
    reason: "Templates carry prompt slots or vault references only; encrypted payloads and plaintext are never portable content. Shared secret detection and structured/prose sanitation at ingest and CLI/MCP/hook output are runtime confidentiality boundaries over existing surfaces."
  },
  modes: {
    disposition: "portable",
    pieces: ["policy"],
    boundary: "Only a stable mode name is portable; applied trust rows and active-mode state remain runtime-owned."
  },
  harness: {
    disposition: "portable",
    pieces: ["harness"],
    // SDK-impact decision (hermes-w0): the serai-hermes native plugin and its connect
    // artifacts (~/.hermes/plugins/serai-hermes, plugins.enabled entry, serai.json runtime
    // contract, surface-stamped MCP registration) are machine-local runtime wiring —
    // runtime-only, never template content. No new store contract; no ledger key.
    //
    // SDK-impact decision (flowly): the flowly surface widens an existing enum and reuses
    // the harness piece unchanged — it adds no resource kind, store contract, manifest
    // piece, or lifecycle action. Its connect artifacts (the active profile's config.json
    // mcpServers.serai entry and that profile's skills/ tree, both resolved through
    // FLOWLY_HOME / active_profile) are machine-local runtime wiring on the same footing
    // as the Hermes artifacts above — runtime-only, never template content. A template
    // that names flowly in skill `compatibility` or `appliesToSurfaces` stays portable
    // because the surface name is already part of the portable enum; nothing about a
    // given machine's profile layout travels with it. No new ledger key.
    boundary: TEMPLATE_PUZZLE_PIECES.harness.boundary
  },
  trustPresets: {
    disposition: "portable",
    pieces: ["policy"],
    boundary: "Only explicit template overrides are portable; unrelated tenant presets and approval history remain operator-owned."
  },
  policyAuthoring: {
    disposition: "runtime-only",
    reason: "Authored Cedar bundles and rules are receipted live authority with an activation lifecycle (routing-w1); portable policy intent travels through the mode, seat-template, and trust-preset pieces."
  },
  enrichmentFeedback: {
    disposition: "runtime-only",
    reason: "Enrichment feedback is post-use telemetry."
  },
  hostHooks: {
    disposition: "runtime-only",
    reason: "Hook events and enforcement decisions are live host/audit state."
  },
  skills: {
    disposition: "deferred",
    reason: "Template skill references wait until runtime skill identity, version selection, provenance, activation, and lossless support-file ownership share one contract. Hermes W2 pending operations, Curator decisions, native actuation receipts, and machine-local materializations are runtime history, not template content. Migrations 20260912000100 (per-install ledger key + retired-local), 20260912000200 (content_sha_v2 + merge base), 20260912000300 (support-file content column) and 20260912000400 (version-lineage CAS) provide the database substrate; docs/DB_PLAN.md alone owns their live apply state. Two portability gaps remain: the reconciler does not own support-file content end to end, so a manifest still cannot round-trip a complete skill package, and 20260912000100 deliberately keeps the legacy `skill_sync_state_surface_root_slug_idx`, which stops two installs holding distinct ledger rows for one slug until a follow-up migration drops it."
  },
  agentTemplates: {
    disposition: "runtime-only",
    reason: "Template catalogs, versions, installs, and ownership ledgers are the packaging lifecycle and cannot recursively template themselves."
  },
  agentPresence: {
    disposition: "runtime-only",
    reason: "Heartbeats and live agent presence are ephemeral execution state."
  },
  benchTrace: {
    disposition: "runtime-only",
    reason: "Benchmark traces and experiment decisions are evaluation telemetry. CONTINUOUS_MEASUREMENT_SDK_IMPACT: foreground worker observations, bounded filesystem inventory and resumable caller manifests are runtime-only evaluation artifacts; they add no portable manifest piece or hub scheduler capability. Consumed tuning snapshot identity and explicit not-consumed hook provenance describe one invocation; they add no portable desired state. SystemEval filesystem captures and production-build evidence are runtime evaluation artifacts; they add no portable manifest piece or store capability. Descriptor-safe final-emission traces retain measured metadata and hashes without contribution bodies; they add no durable collection or portable manifest piece. Per-metric measured-versus-structural provenance on a perf capture (serai.perf-capture.v1 metricProvenance, W-36-3) is measurement honesty inside that same filesystem evaluation artifact: it introduces no resource kind, store contract, portable manifest field, or installer-owned lifecycle action, and an evaluation run never becomes template content."
  },
  tuningOverrides: {
    disposition: "runtime-only",
    reason: "Workspace tuning overrides are measured, approval-backed runtime policy state. Invocation-owned immutable snapshots and hook execution plans carry that existing state through consumers; they add no manifest piece, repository capability, or installer lifecycle action."
  },
  kernelReadModel: {
    disposition: "runtime-only",
    reason: "Kernel projections expose live scoped state and audit history."
  },
  // Exact emitted-text R/provenance helpers are runtime measurement primitives
  // under the existing assembler; they add no portable capability or template piece.
  contextAssembler: {
    disposition: "runtime-only",
    reason: "Context frames and bundles are derived per request/session. Fixed semantic-judge-unavailable diagnostics and inert deprecated compatibility exports are runtime context behavior, not portable template content; no new manifest piece or installer action is introduced. Descriptor-safe contribution capture, exact final-byte admission, obligation accounting and server-side emission profiles are runtime primitives. Host adoption and public tool/profile delivery remain separate from exporting the primitive."
  },
  kernelScopeProbe: {
    disposition: "runtime-only",
    reason: "Scope probes resolve live authority and tenant identity."
  },
  runReadModel: {
    disposition: "runtime-only",
    reason: "Run timelines and events are execution history."
  },
  diagnosticsReadModel: {
    disposition: "runtime-only",
    reason: "Diagnostics bundles are point-in-time runtime projections."
  },
  policyTimelineReadModel: {
    disposition: "runtime-only",
    reason: "Policy timelines are audit projections, not desired configuration."
  },
  delegationReadModel: {
    disposition: "runtime-only",
    reason: "Delegation status and messages are live workflow projections."
  },
  agentTenancy: {
    disposition: "runtime-only",
    reason: "Actors, seats, and tenancy bindings are the authority boundary of an install."
  }
} as const satisfies Record<SdkCapabilityKey, TemplatePortabilityDisposition>;

/**
 * Same-change SDK-impact decision for SP-04, the governed memory-provider input and result
 * contract (docs/architecture/memory-provider-contract-v1.md). Every piece is host runtime
 * behaviour at the provider boundary: nothing adds a resource kind, HubStore method, template
 * piece or installer lifecycle action, and provider acknowledgement never becomes native memory.
 */
export const MEMORY_PROVIDER_CONTRACT_SDK_IMPACT = {
  ownerCapabilities: ["memory"] as const satisfies readonly SdkCapabilityKey[],
  credentialAvailability: {
    disposition: "runtime-only",
    reason: "credentialResolved reports whether the host could resolve the current mem0 credential for this context assembly. It is derived at read time and never exports a credential or adds portable provider configuration."
  },
  governedSearchFilters: {
    disposition: "runtime-only",
    reason: "hub_search_external_memory accepts optional caller filters that are validated locally and ANDed with the bound mem0 entity scope for one live read. They narrow a request; they are not stored, not portable desired state, and cannot widen the tenant."
  },
  providerResultClassification: {
    disposition: "runtime-only",
    reason: "Typed failure reasons (quota-exceeded, rate-limited, invalid-filters, missing-credential, cancelled, timeout, provider-error, malformed-response) and their retry policy are read-time diagnostics on search results and failed-receipt metadata, not template content."
  },
  offloadAcknowledgementContract: {
    disposition: "runtime-only",
    reason: "The single-add, bounded event-poll acknowledgement, the not_configured pre-dispatch no-effect, and the providerDelivery/nativeMemoryAccepted result fields describe one governed invocation. Native acceptance still goes through governed reconciliation, so no memory state becomes template content."
  }
} as const;

/**
 * Same-change SDK-impact decision for the additive compact document-search response fields.
 *
 * CLI `document-search` and MCP `hub_search_documents` both expose the same agent projection.
 * These fields make live search evidence easier to interpret, but they do not add a resource,
 * HubStore capability, template puzzle piece, or installer lifecycle action.
 */
export const DOCUMENT_SEARCH_COMPACT_RESPONSE_SDK_IMPACT = {
  ownerCapabilities: ["documents"] as const satisfies readonly SdkCapabilityKey[],
  perHitStalenessSignals: {
    disposition: "runtime-only",
    reason: "ageDays, isStale, and needsReindex are derived per-hit fields on the live CLI/MCP document-search response. They project existing document timestamps and tuning without creating portable desired state."
  },
  matchQualityEnvelope: {
    disposition: "runtime-only",
    reason: "matchQuality.anyLiteralMatch and matchQuality.anyTokenMatch summarize why the current compact result set matched. The envelope is additive read-time evidence over existing search hits, not template content or durable SDK state."
  }
} as const;

/** Same-change SDK-impact decision for CD-4 runtime tool discovery. */
export const TOOL_DISCOVERY_SDK_IMPACT = {
  ownerCapabilities: ["extensions"] as const satisfies readonly ToolDiscoverySdkOwnerCapability[],
  currentCallableContract: {
    disposition: "runtime-only",
    reason: "Existing MCP discovery publishes canonical identities, schema revisions, bounded descriptor/manifest cursors and optional hub_call or direct request metadata revision checks. Generated proxy snapshots reject current catalog/schema drift before governed invocation; authenticated HTTP responses describe the direct handler map and separate generic catalog route. These are live transport observations, not permission grants or portable desired state. No store method, resource kind, migration or installer action changes."
  },
  processLocalHubManifest: {
    disposition: "runtime-only",
    reason: "hub_find_tools ranks the registered process-local hub manifest without adding a resource kind, durable store contract, template field, or installer lifecycle action."
  },
  scopedCatalogSchemaProjection: {
    disposition: "runtime-only",
    reason: "Authenticated catalog search and hub_get_tool_schema project the current scoped capabilities inventory at read time; the inventory already belongs to extensions and nothing new is portable."
  },
  exactTargetActivation: {
    disposition: "runtime-only",
    reason: "hub_call activates only an explicitly named static target in its process-local manifest, then uses the unchanged target validation, authentication, policy and receipt path. Dynamic providers require explicit enablement. Named domain-load mismatches return a schema lookup route without activating tools. No resource kind, store contract or portable template field is added."
  }
} as const;

/** Same-change SDK-impact decision for approval-gated native source publication. */
export const GOVERNED_GIT_PUSH_SDK_IMPACT = {
  ownerCapabilities: ["extensions", "kernel"] as const satisfies readonly SdkCapabilityKey[],
  nativeSourcePublication: {
    disposition: "runtime-only",
    reason: "git.push is a live native catalog action over an already configured repository remote. Its approval and receipts use existing kernel ledgers; no manifest piece, store contract, installer action, or portable branch state is added."
  },
  boundInputDisplay: {
    disposition: "runtime-only",
    reason: "All input-bound approval creation paths derive credential-free, allowlisted metadata.boundInput from a plain JSON snapshot. Web and CLI independently verify its exact five string fields against the existing input hash; the stored metadata.boundInputHashMatches flag conveys no display authority. Existing input hashes, approval validation and one-time consumption are unchanged. This is per-request display and audit metadata, never portable template content; no store method, schema column, CLI/MCP tool schema or installer action changes."
  },
  inputBoundApproval: {
    disposition: "runtime-only",
    reason: "git.push approvals must carry the input hash that binds the resolved push URL, refspec and commit. The rule is enforced when an approval is validated. It adds no approval column, template piece or lifecycle action, and an approval that is already stored is never rewritten."
  }
} as const;

/**
 * Same-change SDK-impact decision for the production data-lifecycle program.
 *
 * The capability composes existing kernel, schedule, and metric repositories.
 * Its typed policy registry is checked-in runtime policy, while every plan,
 * execution, hold, manifest, restore, alert, and cold object remains scoped
 * operational state rather than an agent-template puzzle piece.
 */
export const DATA_LIFECYCLE_EVIDENCE_SDK_IMPACT = {
  ownerCapabilities: ["dataLifecycle", "kernel", "backend", "benchTrace", "metricSnapshots", "schedules"] as const satisfies readonly SdkCapabilityKey[],
  terminalExecutionReadout: {
    disposition: "runtime-only",
    reason: "Lifecycle status joins observed growth, policy, executor availability, terminal receipt effects, and scheduled execution references. Additive receipt and schedule metadata identifies a live backend and outcome; no receipt hash encoding, durable relation, resource kind, or portable template field changes."
  },
  compactionEconomics: {
    disposition: "runtime-only",
    reason: "A bounded offline preview prices retained raw/error rows and eight metric insert payloads per rollup. Frozen-plan creation and direct janitor runs share one bounded preview/refusal helper and conservatively refuse the whole compaction item if the supplied window is unavailable or exposes a non-reducing cohort, before hosted rollup planning. Both direct dry runs and plan-before-apply runs enforce that veto. Its logical UTF-8 byte estimates do not prove physical reclamation or complete hosted byte coverage. Existing frozen plans and SQL content fences retain their original contract."
  },
  retainedColdEvidence: {
    disposition: "runtime-only",
    reason: "Scoped bounded manifest-ledger reads and verified archive pages expose retained safe evidence through janitor evidence/read. The optional Supabase ledger reader and bounded object adapter are installation-specific read seams; restore coverage is additive execution evidence. No archive or receipt hash format, hot-drop approval prerequisite, template piece, or installer action changes."
  }
} as const;

export const DATA_LIFECYCLE_SDK_IMPACT = {
  ownerCapabilities: ["dataLifecycle"] as const satisfies readonly SdkCapabilityKey[],
  policyRegistry: {
    disposition: "runtime-only",
    reason: "The exhaustive registry is system-authored runtime policy and a schema coverage guard, not tenant-authored desired state."
  },
  planAndApplyHistory: {
    disposition: "runtime-only",
    reason: "Frozen plan hashes, candidates, applies, failures, and approvals are live scoped governance evidence."
  },
  systemMaintenanceIntentSurface: {
    disposition: "runtime-only",
    reason: "Server-hosted MCP systemMaintenance is the only system-global per-invocation intent selector; trusted server configuration derives authority. System-global lifecycle intent and authority are runtime-only and never portable template content."
  },
  coldTierEvidence: {
    disposition: "runtime-only",
    reason: "Cold manifests, object locations, integrity hashes, restore drills, and partition-drop evidence describe one live installation."
  },
  hostLifecycleState: {
    disposition: "runtime-only",
    reason: "Fleet, worktree, outbox, cache budget, dead-letter, and active-process guards are machine-local runtime state."
  },
  tenantPolicyTemplates: {
    disposition: "deferred",
    reason: "Portable tenant retention presets require a separate authority, validation, installer ownership, and lifecycle decision."
  },
  integrityRepairLedger: {
    disposition: "runtime-only",
    reason: "The non-destructive integrity repairs declared beside the terminal ledgers (today: the workflow_tasks creation-receipt repair) are system-authored runtime policy over one installation's own damaged rows. A template can neither carry another installation's orphan population nor authorize a repair against it; the repair mints audit evidence, which is live governance history, never portable template content."
  }
} as const;

/**
 * Same-change SDK-impact decision for the pre-launch waitlist capture.
 *
 * The waitlist is a system-global web launch resource, not a tenant capability or
 * agent-template puzzle piece. Postgres owns the canonical list; Resend is only a
 * best-effort projection whose contact id/backfill state remains installation-local.
 */
export const WAITLIST_CAPTURE_SDK_IMPACT = {
  ownerCapabilities: ["dataLifecycle"] as const satisfies readonly SdkCapabilityKey[],
  durableSignupList: {
    disposition: "runtime-only",
    reason: "waitlist_signups is system-global launch operations state governed by the lifecycle registry, not portable tenant desired state."
  },
  publicCaptureApi: {
    disposition: "runtime-only",
    reason: "POST /api/waitlist is a deployment-specific unauthenticated launch edge with dedicated abuse controls, not a reusable HubStore or template lifecycle surface."
  },
  resendMirrorState: {
    disposition: "runtime-only",
    reason: "Resend contact ids, sync timestamps, and backfill progress project one installation's canonical Postgres rows into an external audience."
  },
  repositoryContract: {
    disposition: "deferred",
    reason: "A public SDK repository is unnecessary until waitlist capture becomes a reusable hub capability rather than a single web deployment concern."
  },
  templatePortability: {
    disposition: "runtime-only",
    reason: "Signup addresses, source attribution, and mirror state are operational data and must never enter an agent template."
  }
} as const;

/**
 * Same-change SDK-impact decision for the Hermes W2 native skill loop.
 *
 * W2 composes existing SkillsRepository, HarnessRepository, candidate,
 * contribution, lifecycle, receipt, and SkillSyncState contracts. None of its
 * native host state is a new manifest puzzle piece or public SDK capability.
 */
export const HERMES_W2_SKILL_LOOP_SDK_IMPACT = {
  ownerCapabilities: ["skills", "harness"] as const satisfies readonly SdkCapabilityKey[],
  pendingOperationTelemetry: {
    disposition: "runtime-only",
    reason: "Hermes pending JSON is a transient outbox; canonical candidates, contributions, lifecycle state, and receipts remain live runtime state."
  },
  curatorTransitionDecisions: {
    disposition: "runtime-only",
    reason: "Pre-transition proposals, allow/defer decisions, hook events, and replay receipts are live governance history."
  },
  nativeSurfaceActuation: {
    disposition: "runtime-only",
    reason: "Hermes apply/reject execution and provenance reconciliation are machine-local runtime effects backed by receipts."
  },
  operatorPendingRecovery: {
    disposition: "runtime-only",
    reason: "The explicit Hermes pending plan/apply command inspects machine-local outbox files and composes existing skill, receipt, and native transition contracts; it adds no portable resource or manifest field."
  },
  hostCompatibilityProbe: {
    disposition: "runtime-only",
    reason: "The non-executing bounded Hermes analyzer and its metafile-derived CLI bundle attestation bind machine-local runtime bytes and exact build inputs to a reviewed normalized-AST fingerprint, a bounded static local-import closure, and external top-level discoverability during build/connect/update/doctor; they add no durable resource, portable manifest piece, or installer-owned template state."
  },
  globalExternalMaterialization: {
    disposition: "runtime-only",
    reason: "The Hub-owned Hermes external directory, write-approval setting, sync ledger, and cache files are connect-managed machine state."
  },
  portableSkillPackages: {
    disposition: "deferred",
    reason: "Portable skill identity, versions, activation, provenance, and install ownership do not yet share one manifest contract. W2's public verb rename and one-release aliases add no manifest piece. Migrations 20260912000100 and 20260912000300 provide the install-keyed ledger column and index and the support-file storage substrate; docs/DB_PLAN.md alone owns their live apply state. The remaining gap is a manifest contract, reconciler ownership of support-file bytes, and the follow-up migration that drops the legacy `skill_sync_state_surface_root_slug_idx`: while 20260912000100 keeps that index, two installs still cannot hold distinct ledger rows for one slug."
  },
  supportFilePackages: {
    disposition: "deferred",
    reason: "Lossless write_file/remove_file package ownership is not implemented; those pending operations fail closed. Migration 20260912000300 provides the `skill_support_files.content` substrate, while docs/DB_PLAN.md alone owns its live apply state. The remaining gap is that packages/core has no support-file writer at all — the only reader selects candidate_id and path — so the reconciler cannot own support-file content end to end."
  },
  projectScopedHermesDiscovery: {
    disposition: "deferred",
    reason: "Hermes 0.21.0 DOES scan a repository's .agents/skills through trusted_project_dirs (skill_utils.py:410), so the repo tree is host-native there and the earlier 'fetch-only' claim was stale (§12 N13). What is still missing is a SESSION-scoped external discovery seam: external_dirs is machine-global configuration, so a project's skills cannot enter and leave discovery with the session that owns them. Until that exists, project scope is not a portable template piece."
  }
} as const;

/** Same-change SDK-impact decision for receipt-linked skill application checkpoints. */
export const SKILL_APPLICATION_CHECKPOINT_SDK_IMPACT = {
  ownerCapabilities: ["skills"] as const satisfies readonly SdkCapabilityKey[],
  receiptLinkedApplication: {
    disposition: "runtime-only",
    reason: "Application checkpoints are session-scoped attribution telemetry bound to executed work receipts; they are live causal evidence for promotion, not portable agent-template desired state."
  },
  checkpointSurfaceVerbs: {
    disposition: "runtime-only",
    reason: "hub_record_skill_application / skill-apply expose the runtime checkpoint; they add no HubStore capability and no manifest piece — the skill body an agent applies remains owned by the existing skills capability."
  }
} as const;

/** Same-change SDK-impact decision for the SSPP/1 skill package schema and strict codec. */
export const SKILL_PACKAGE_PROTOCOL_V1_SDK_IMPACT = {
  ownerCapabilities: ["skills"] as const satisfies readonly SdkCapabilityKey[],
  portableArtifactSchema: {
    disposition: "deferred",
    reason: "SkillPackageArtifactV1 is the portable-by-design half of SSPP/1 — runtime-neutral identity, catalog, activation contract, typed requirement clauses, verification contract, exact procedure bytes, and support resources with no workspace ids, host paths, secrets, or target assertions. It stays deferred until the package store, the template puzzle piece, installer ownership, and vertical-pack end-to-end coverage land; a schema and codec alone move no durable state."
  },
  scopedReleaseEnvelope: {
    disposition: "runtime-only",
    reason: "SkillPackageRecordV1, manifest.binding, and manifest.provenance carry workspace/project binding, publication status, local source receipts, and controlled-origin evidence; that is installation state and audit history, never template content."
  },
  contentAddressing: {
    disposition: "runtime-only",
    reason: "artifactDigest, packageDigest, and the raw-byte procedure/support digests are integrity identities computed at publication and re-verified at decode; they add no HubStore capability, no versioned resource kind, and no manifest piece of their own."
  },
  strictCodecDiagnostics: {
    disposition: "runtime-only",
    reason: "Strict unknown-key rejection and legacy-migration diagnostics are decode-time evidence for receipts and migration reports; the canonical serializer is the storage form, not a portable template surface."
  }
} as const;

/** Same-change SDK-impact decision for durable Forge discoveries in the improvement inbox. */
export const SKILL_FORGE_IMPROVEMENT_INBOX_SDK_IMPACT = {
  ownerCapabilities: ["skills"] as const satisfies readonly SdkCapabilityKey[],
  clusterProjection: {
    disposition: "runtime-only",
    reason: "Cluster evidence, operator inbox state, revisions, and decisions are live learning telemetry and governance history, not portable agent-template desired state."
  },
  authoredSkillBoundary: {
    disposition: "runtime-only",
    reason: "The inbox records a proposal only; the connected agent still authors or links a reviewed skill through the existing skills capability."
  },
  noiseNameRefusal: {
    disposition: "runtime-only",
    reason: "FORGE-NOISE-0925: a cluster proposes a new skill only under a usable name (isNoiseSkillCandidateName / forgeClusterProposalName); otherwise aggregation stores record-no-skill with a noSkillReason and the projection, coach card, cross-actor emitter and Stop line skip it. It changes which live proposals are recorded, not any table, column, store method, resource kind, manifest piece or installer action."
  },
  staleProposalAutoDismiss: {
    disposition: "runtime-only",
    reason: "FORGE-NOISE-0925-FU3: an apply gardener pass moves an open Forge inbox row to dismissed when its cluster became record-no-skill or lost a usable proposal name, with one hub_skill_improvement_auto_dismiss receipt per row, and returns that row to open when the cluster is a valid proposal again. Both are status transitions of an existing skill_improvements row; the marker lives in the row's existing metadata jsonb and the receipt in the existing ledger. No table, column, status value, store method, resource kind, manifest piece or installer action is added, and which proposals a workspace's telemetry invalidated is live history, never template content."
  }
} as const;

/**
 * skill-usage-priority.v0 (2026-09-22) — the gardener orders its repair queue by DERIVED use/view
 * attention and reports the summary on each queued row. See
 * docs/architecture/adr-skill-usage-priority-v0.md.
 */
export const SKILL_USAGE_PRIORITY_SDK_IMPACT = {
  ownerCapabilities: ["skills"] as const satisfies readonly SdkCapabilityKey[],
  derivedAttentionOrdering: {
    disposition: "runtime-only",
    reason: "deriveSkillAttention is a pure fold over skill usage rows, outcome events and native hook-observed load attribution rows the hub already writes. It only reorders which open recommendations a capped gardener pass delegates first and opens none of its own; no table, column, counter, store method, resource kind, manifest piece or installer lifecycle action is added, and the summary is stripped from every durable skill-improvement write."
  },
  passReportAttentionField: {
    disposition: "runtime-only",
    reason: "The optional attention field on gardener pass results (and hub gardener-run --json) is an additive advisory projection recomputed every pass and never read back as authority. Existing fields and callers are unchanged, and one workspace's read activity is live telemetry, never portable template content."
  }
} as const;

/**
 * PRLAND-0923-F3 (wave2-0924) — a dismissed gardener row reopens for a finding its dismissal did
 * not cover, and a dismissal lapses after `settings.gardener.dismissalExpiryDays`.
 */
export const SKILL_IMPROVEMENT_DISMISSAL_COVERAGE_SDK_IMPACT = {
  ownerCapabilities: ["skills"] as const satisfies readonly SdkCapabilityKey[],
  uncoveredFindingReopen: {
    disposition: "runtime-only",
    reason: "A dismissed skill_improvements row returning to open when this pass's queue carries a finding its dismissal did not cover changes one existing row's status transition inside the gardener pass. The row, its columns and its status enum are unchanged, so there is no migration, no new resource kind, no store method and no manifest piece; which findings a workspace's delegates dismissed, and when, is live repair history that never becomes portable template content."
  },
  dismissalExpirySetting: {
    disposition: "runtime-only",
    reason: "settings.gardener.dismissalExpiryDays sits beside the existing gardener knobs (enabled, intervalHours, maxRecommendationsPerPass, inProgressStaleHours) in the workspace settings blob, read by gardenerConfigFromWorkspace. The gardener block is not an AgentTemplateManifest piece and no installer plan/apply/upgrade/uninstall step owns it, so this knob is a deployment's repair cadence, not portable desired state."
  },
  passReportCount: {
    disposition: "runtime-only",
    reason: "reopenedDismissedCount on the gardener pass result (hub gardener-run --json, MCP) and on the hub_gardener_run receipt is an additive count beside reactivatedRecommendationCount and reopenedDeferredOutcomeCount. Existing fields and callers are unchanged, and the receipt is audit history."
  }
} as const;

/**
 * wave2-0924 review fix to PRLAND-0923-F2 — a repaired low-effectiveness row is confirmed only on
 * positive, complete post-repair evidence, judged against a counter baseline stamped at resolve.
 */
export const SKILL_IMPROVEMENT_OUTCOME_EVIDENCE_SDK_IMPACT = {
  ownerCapabilities: ["skills"] as const satisfies readonly SdkCapabilityKey[],
  outcomeBaselineMetadata: {
    disposition: "runtime-only",
    reason: "The resolve (and later the dismissal and the confirmation) stamps the skill's lifetime outcome counters on the improvement row's metadata.outcomeBaseline. That is an existing jsonb column the Supabase writer and reader already carry verbatim, so there is no migration, no new column, store method, resource kind or manifest piece; one workspace's repair bookkeeping is runtime history, never template content."
  },
  evidenceRule: {
    disposition: "runtime-only",
    reason: "outcomeEvidenceSince reopens on failures either the outcome events or the counter delta show: below outcomeConfirmMinRatings by the absolute two-misled-or-one-stale rule, from there on by the misled/stale share, and also when the newest 20 events alone fail the share. It confirms only when every counted rating is visible as an event, there are enough of them from at least two distinct sessions (the run id standing in for a missing session) and the share is low. It changes when an existing runtime row is confirmed or reopened; no contract, table or lifecycle action is added."
  },
  confirmationKnobs: {
    disposition: "runtime-only",
    reason: "settings.gardener.outcomeConfirmMinRatings and outcomeConfirmMaxFailureShare sit beside the other gardener knobs in the workspace settings blob, validated with a warn-once fallback. The gardener block is not an AgentTemplateManifest piece and no installer step owns it."
  },
  awaitingReport: {
    disposition: "runtime-only",
    reason: "awaitingOutcomeEvidence (and its count on the hub_gardener_run receipt) is an additive pass-report field naming the pending rows the pass could neither confirm nor reopen, and why. Existing fields and callers are unchanged."
  },
  resolvedRowReopen: {
    disposition: "runtime-only",
    reason: "A resolved skill_improvements row returning to open on a new safety-rescan or doctor finding, or on failing ratings since its resolution, is one more transition of an existing runtime row inside the gardener pass, reported as the additive reopenedResolvedCount. No column, status value, store method or manifest piece is added."
  }
} as const;

/** Same-change SDK-impact decisions for the G158/G207 public CLI contract changes. */
export const SKILLS_CLI_PUBLIC_CONTRACT_SDK_IMPACT = {
  ownerCapabilities: ["skills", "harness"] as const satisfies readonly SdkCapabilityKey[],
  skillValidateInputContract: {
    disposition: "runtime-only",
    reason: "The skill-validate --slug alias, conflicting --name/--slug rejection, and explicit --repoRoot rejection refine one host CLI's validation grammar over the existing skills capability. They add no durable resource, store contract, manifest piece, or portable lifecycle action."
  },
  crossSurfaceDivergenceReadModel: {
    disposition: "runtime-only",
    reason: "The crossSurfaceForks report (per-copy surface, path, hash, status, remedy) and the doctor/update reconciliation guidance describe machine-local skill-copy hashes and host paths; cross-surface divergence is informational and never blocks reconciliation. This drift projection must never become portable template content and adds no new durable capability."
  }
} as const;

/**
 * Same-change SDK-impact decision for the autoskill-0912 W2 skill verb surface
 * (DESIGN §3.4 / §10 A9 / §10 A14).
 *
 * W2 renames the agent-facing half of the skills MCP domain to the nine canonical
 * `hub_skill*` verbs, keeps the nine old names dispatchable for one release, adds a
 * first-class alias mechanism to the MCP surface, and puts exactly one skills tool
 * in the eager bootstrap manifest. Every piece of it is one surface's verb grammar
 * over the EXISTING skills capability: no new durable resource, no new store
 * contract, no manifest piece, no lifecycle action.
 */
export const SKILL_VERB_SURFACE_PARITY_SDK_IMPACT = {
  ownerCapabilities: ["skills", "harness"] as const satisfies readonly SdkCapabilityKey[],
  canonicalVerbNames: {
    disposition: "runtime-only",
    reason: "The nine hub_skill* names (hub_skill, hub_skill_get, hub_skill_save, hub_skill_rate, hub_skill_find, hub_skill_sync, hub_skill_forge, hub_skill_list, hub_skill_doctor) are one transport's public verb grammar, chosen to equal the CLI sub-verbs so a procedure transfers between surfaces. The skill bodies, candidates, usage rows, outcome events, and receipts they read and write are already owned by the skills capability."
  },
  oneReleaseToolAliases: {
    disposition: "runtime-only",
    reason: "An alias (hub_get_skill -> hub_skill_get, hub_find_skill -> hub_skill_find, hub_use_skill -> hub_skill, hub_list_skills -> hub_skill_list, hub_propose_skill/hub_add_skill -> hub_skill_save, hub_evaluate_skill_forge -> hub_skill_forge, hub_plan_skill_sync/hub_apply_skill_sync -> hub_skill_sync) holds no loader entry: it is absent from tools/list and from the published schema, is resolved to its canonical before any domain, hydration, or policy lookup, and stamps _deprecated { alias, use, removeAfter } on its response. Deprecation windows are transport compatibility state and never template content."
  },
  nativeExecutorStringAliases: {
    disposition: "runtime-only",
    reason: "handleSkills accepts hub.skill_save / hub.skill_sync / hub.skill_forge as additive spellings of hub.propose_skill / hub.apply_skill_sync / hub.evaluate_skill_forge. The governed catalog row a live workspace holds still carries the old name, so the MCP surface keeps routing through the existing row and no tools-table migration is implied by the rename."
  },
  authoredBodyCompatibility: {
    disposition: "runtime-only",
    reason: "MCP and native proposal/save calls, and the native hub.add_skill executor, resolve supported authored-body carriers before selecting the save composition: content/draftContent precede legacy evidence.draftContent, including explicit blank overrides. Bodyless proposals remain supported candidates on the native hub.propose_skill / hub.add_skill executors and CLI hub add-skill; the MCP hub_skill_save verb and its aliases closed their one-release body-optional window and refuse a missing or blank body with a static empty_body sentence before any store read or governed invocation, which narrows one transport's accepted input and adds no schema field. Successful body saves stamp bodyless:false over caller or historical evidence. This corrects runtime dispatch and evidence, adds no resource, store method, manifest piece or portable lifecycle action, and does not sunset the existing transport/native aliases. The synchronous add_skill graph mutation runs the same reserved-slug and body-gate rungs before its insert and refuses a held slug instead of revising it; that is the same runtime-only gate on one more caller. The native bodyless branch (hub.add_skill / hub.propose_skill without authored bytes) applies that graph path's bodyless rules through shared helpers: reserved slug refused, hub-computed evidence keys dropped from the row and the dedup query; also runtime-only. saveSkillBody now removes those six keys (draftContent, generatedBy, contentSha, bodyless, trust, latestAgentSave) from caller evidence itself on both its create and update branch, and the native executor strips before building the dedup query on the body-carrying path too; the list and helper moved beside saveSkillBody with a re-export. Stored row evidence on update and every other caller key are unchanged: runtime-only, no store, manifest or lifecycle change. The same helper also drops hub-written records (sync, sourcePath, origin, bench, latestAcceptedLocalContribution) and addAgentSkill's lifecycle keys from caller evidence on every door; saveSkillBody validates caller evidence on update, asks the pre-similarity refusals before preparing embeddings on create, and refuses a reserved slug derived from the resolved name. All runtime-only gate tightening on existing callers."
  },
  bootstrapLoadVerb: {
    disposition: "runtime-only",
    reason: "hub_skill joins BOOTSTRAP_TOOLS (and skills joins BOOTSTRAP_DOMAINS) so loading procedural memory does not require a hub_load_tools round-trip first. Which tools a transport advertises eagerly is a manifest-economics decision for that transport, not portable desired state."
  },
  declaredForgeCloseoutOnTheForgeVerb: {
    disposition: "runtime-only",
    reason: "SKR-30: hub_skill_forge now carries the caller's own noSkillReason / skillCloseoutUnavailable through the same two core asserts hub_hook_event runs at Stop, and the native forge executor threads them into the existing declaredNoSkillReason / declaredCloseoutUnavailable inputs. No new enum value, no new ledger row kind, no migration."
  },
  reservedSlugOnEveryWriteDoor: {
    disposition: "runtime-only",
    reason: "The reserved sub-verb slugs are refused on every door that writes a skill row: mergeSkills, CLI hub add-skill, and skill sync plan/apply now run the reserved-slug rung saveSkillBody, the add_skill graph mutation and the native executor already ran, with the same sentence. @serai/core additionally exports reservedAddSkillSlugRefusal and appendAddSkillRefusalReceipt so the CLI shares them instead of copying; mergeSkills and skill sync, which sit on the slim hook import graph, use reservedSkillSlugRefusal, a compile-time-checked mirror of reservedSkillVerbNames. The reconciler behind hub skill reconcile / hub pull runs the same rung at plan (queued, reserved sentence) and apply (one blocked hub_add_skill receipt, no row). CLI hub add-skill maps the typed reserved_slug refusal for a write seat to a problem and exit 1; a seat without write keeps the prior authority answer. On the same doors the store's canonical-key guard is answered as a typed slug_taken refusal without candidate ids (native executor and add_skill graph mutation, as the CLI already did), and the stored id strings sourceReceiptIds / sessionId pass skillIdStringsRefusal inside addAgentSkill and saveSkillBody (secret_detected or validation_failed, field named, value never). This only narrows which names and id strings a write accepts and types two refusals; SelfServiceResult gains an optional refusal code. It adds no resource kind, store method, manifest piece, CLI flag, or MCP schema field."
  },
  portableSkillPackagesFlipSchedule: {
    disposition: "deferred",
    reason: "The skills and portableSkillPackages flip to portable remains deferred until the manifest piece, installer ownership, runtime hydration, reconciler ownership of support-file bytes, and vertical-pack end-to-end coverage share one contract. The one-tree layout and per-install ledger key alone do not complete that product contract, and a verb rename does not change it."
  }
} as const;

/**
 * PRLAND-0923-F9 (wave2-0924) — `hub skill save` gains `--recommendationId` and
 * `--expectedRevision`, the Skill Forge decision identity and revision gate its MCP twin
 * `hub_skill_save` already carried.
 */
export const SKILL_SAVE_RECOMMENDATION_GATE_SDK_IMPACT = {
  ownerCapabilities: ["skills"] as const satisfies readonly SdkCapabilityKey[],
  cliSaveRecommendationFlags: {
    disposition: "runtime-only",
    reason: "The two flags are the CLI spelling of fields hub_skill_save already accepts: the save checks the existing recommendation revision gate (checkRecommendationRevision) before reading the body, passes the id to saveSkillBody as the create branch's Forge decision identity and the body version's sourceRecommendationId, and advances the recommendation with advanceRecommendationRevisionCas after a landed save, as the MCP route does. It is one host CLI's grammar over the existing skills capability: no new resource kind, store method, manifest piece or installer lifecycle action, and which recommendation a save answered is runtime learning history, never portable template content."
  },
  /** WAVE2-0924-SKILL-FU2: the advance after a landed save is a compare-and-set, not check-then-write. */
  recommendationRevisionCompareAndSet: {
    disposition: "runtime-only",
    reason: "The flags added no store method; closing the check-then-write race behind them did. SkillsRepository.compareAndSetSkillForgeCluster(cluster, expectedRevision) is one store method over the existing skill_forge_clusters.revision column: a conditional UPDATE on Supabase, the write lock or transaction on the JSONL and SQLite stores, a process-local check on the in-memory and mirror stores. It adds no table, column, migration, resource kind, manifest piece or installer lifecycle action. A save whose advance loses the race still reports the landed body and carries an additive recommendationAdvance notice; which writer answered a recommendation is runtime learning history, never portable template content."
  },
  /** w12-reco-cas-rest: the remaining advance sites and the full-row cluster write use the same gate. */
  recommendationRevisionRemainingWrites: {
    disposition: "runtime-only",
    reason: "Body-less propose, record-contribution, merge and dismiss now advance through the existing compareAndSetSkillForgeCluster store method instead of check-then-write, on the CLI verbs and the governed native executors; a landed write that loses the race carries the same additive recommendationAdvance notice and a lost dismissal is refused as stale_recommendation. The Supabase full-row cluster write became an update guarded on revision plus an insert that ignores an existing row, so a stale snapshot cannot lower a revision. It adds no store method, table, column, migration, resource kind, manifest piece or installer lifecycle action: both are runtime concurrency behaviour over the existing skill_forge_clusters.revision column, never portable template content."
  }
} as const;

/** Required completion-result vocabulary is runtime validation, not portable state. */
export const FLEET_VERIFICATION_STATUS_VALIDATION_SDK_IMPACT = {
  ownerCapabilities: ["delegation", "workflowTasks"] as const satisfies readonly SdkCapabilityKey[],
  disposition: "runtime-only",
  reason: "Successful fleet completions whose contract requires verificationStatus reject values outside passed, failed, or blocked, using existing token normalization. This check is vocabulary only: stored history, manifest schemas and installer behavior remain unchanged, and how the status ranks against reviewDecision is decided separately by FLEET_VERIFICATION_PRECEDENCE_SDK_IMPACT."
} as const;

/**
 * Issue #189: verificationStatus outranks reviewDecision, fail closed. A runtime join/readiness
 * rule over fields the completion contract already carries, not portable state.
 */
export const FLEET_VERIFICATION_PRECEDENCE_SDK_IMPACT = {
  ownerCapabilities: ["delegation", "workflowTasks"] as const satisfies readonly SdkCapabilityKey[],
  disposition: "runtime-only",
  reason: "An approve verdict makes a fleet lane ready only when verificationStatus is passed: failed, blocked, unrecognized, or (where the lane's contract declares the field) missing statuses keep the join not ready with the stable code verification_not_passed, for the reviewing lane and for an executor's own status alike. A contradictory completion is still stored as a record and returns the code. The rule is computed at read time from existing safeResult fields, so stored results are re-read under it; fleet-join-verification.v1 gains two additive computed fields and task completion one advisory return field. No resource kind, store method, manifest piece, template content or installer lifecycle action changes."
} as const;

/** Same-change SDK-impact decision for fleet conductor host reliability. */
export const FLEET_CONDUCTOR_RUNTIME_CEILING_SDK_IMPACT = {
  ownerCapabilities: ["delegation", "workflowTasks"] as const satisfies readonly SdkCapabilityKey[],
  permissionSkippedEnvironmentManifest: {
    disposition: "runtime-only",
    reason: "Provider-specific permission-skipped child environment manifests, named credential denial, lane-scoped HOME/TMP paths, and explicit unknown-provider compatibility logging govern execution-host process launch; environment names, capability references, and host paths are not portable template content."
  },
  dangerousLaunchOperatorAttestation: {
    disposition: "runtime-only",
    reason: "The operatorAttestation {by, reason} requirement for dangerous launch templates records a bounded local operator acknowledgement in the execution-host manifest and conductor journal. It does not authenticate a human or grant authorization; local same-identity launch is the accepted trust model. It adds no HubStore capability or portable template piece."
  },
  laneProviderAdapters: {
    disposition: "runtime-only",
    reason: "Lane provider adapters, spawn templates, process matchers, readiness probes, and host-local provider credentials are execution-host state; they do not add HubStore capabilities or portable template content."
  },
  conductorPolicy: {
    disposition: "runtime-only",
    reason: "maxLaneMinutes governs live execution-host process supervision and local conductor journal state; it is not portable agent-template desired state."
  },
  conductorGateDeadline: {
    disposition: "runtime-only",
    reason: "Conductor verification gates own a POSIX process group and request SIGKILL at deadline or generation cancellation, but only while the gate shell is still running: after it exits the group id is never signalled again. A shell that exited keeps its real exit code and a lingering output-pipe holder becomes a result warning after a bounded drain; orderly stop waits for bounded closure before releasing ownership and reports unconfirmed cleanup. Timeout stays exit 124 and means the shell itself outlived the deadline. This execution-host cleanup is not portable template content, rollback evidence, or authority to retry an uncertain effect."
  },
  logicalSessionContinuity: {
    disposition: "runtime-only",
    reason: "The orchestrator SERAI_SESSION_ID is persisted only at fleet scope; sessionless lanes never inherit it, while a future explicit per-lane session may supply its own carrier. Outside an explicit lane carrier, CLAUDE_CODE_SESSION_ID supplies the host-native fallback. These are live execution identity."
  },
  deterministicOwnershipBundles: {
    disposition: "runtime-only",
    reason: "Named ownership bundles expand repo-specific lane claims before delegation and remain local execution-host declarations, not portable template content."
  },
  roleAwareLogWatchdog: {
    disposition: "runtime-only",
    reason: "Frozen-log stall detection is host liveness policy for writable lanes; read-only lanes retain process and hub check-in supervision without write-output assumptions."
  },
  styleContractAudit: {
    disposition: "runtime-only",
    reason: "The resolved style contract id is persisted only in the execution-host-local fleet manifest so respawn and audit can reconstruct the exact lane prompt policy; it is not portable template content."
  },
  manifestMutationSerialization: {
    disposition: "runtime-only",
    reason: "Manifest-wide read-transition-write serialization and atomic local publication preserve concurrent execution-host lane ownership; the manifest and its locks remain machine-local runtime state."
  },
  processOwnershipFencing: {
    disposition: "runtime-only",
    reason: "Exclusive mode-0600 single-link regular-file pidfile claims, an independent proof-lost survivor spawn fence, and generation-bound readiness plus TERM/KILL reinspection protect execution-host-local process supervision; process ids, tokens, sidecars, metadata, and signals are never template content."
  },
  canonicalReviewerDecision: {
    disposition: "runtime-only",
    reason: "Fleet programs lift reviewer authority only from the live task safeResult.reviewDecision field; summaries remain non-authoritative execution output, not portable template state."
  },
  verificationBeforeIntegration: {
    disposition: "runtime-only",
    reason: "Fleet integration runs the live canonical verified fan-out join before any local commit inspection or cherry-pick; this is execution-host safety ordering, not portable template state."
  },
  immutableReviewedHeads: {
    disposition: "runtime-only",
    reason: "Writable lane heads and bounded linear commit sets are captured in the execution-host program-call journal, bound to reviewer safe results, and rechecked before integration; they are live run evidence rather than template state."
  },
  typedIntegrationEffects: {
    disposition: "runtime-only",
    reason: "Checked-in mutation programs declare integration effects and use the canonical join/review/head gate for normal or custom integration; this is host execution policy, not portable desired state."
  },
  structuredProgramReports: {
    disposition: "runtime-only",
    reason: "Mutation-program reports persist bounded structured data without a shell command; report files and program-call entries are local execution audit output."
  },
  haltJournalBeforeConsumption: {
    disposition: "runtime-only",
    reason: "The operator halt control file and the conductor journal are execution-host-local supervision state: the halt is journaled before the control record is stamped consumed so a crash in the gap leaves an unconsumed request over an applied halt, and an unconsumed halt survives resume. Neither the control file nor its consumption disposition becomes portable template content."
  },
  durableGenerationIdentity: {
    disposition: "runtime-only",
    reason: "The initial conductor meta line and each resume or terminal-cleanup generation line persist the execution-host-local generation number with its startedAt identity before that generation performs effects. They disambiguate halt attribution and local journal ownership without adding a HubStore capability, resource kind, template piece, or portable lifecycle surface."
  },
  noDefaultProgramShellExecutor: {
    disposition: "runtime-only",
    reason: "The conductor adds no shell executor of its own; program shell commands run through an explicitly injected executor when one is supplied and the program host's own default when none is, and BOTH paths sit behind the unconditional at-effect-time ownership guard. Gate execution stays execution-host behavior and adds no HubStore capability or template content."
  },
  laneRunWindowContinuity: {
    disposition: "runtime-only",
    reason: "Per-run watch window bounds drive a run-scoped re-hydration, merged non-destructively into the snapshot, and a task-status re-derivation for lane runs whose hydrated suffix proves lost events. The repair is per-run isolated and backed off, reads the durable system of record, and produces no new resource kind or portable desired state."
  },
  conductorLifecycleBounds: {
    disposition: "runtime-only",
    reason: "The all-lanes task-terminality reconcile (finishReconcileSeconds), the absolute conductor runtime ceiling (maxConductorHours), the delta-based log-growth kill veto, and the lane exit-status file as process-terminal evidence all govern one execution-host daemon's supervision of local processes over local journal/manifest state. They read the durable system of record but add no HubStore capability, resource kind, or portable template piece."
  },
  atomicJournalRecords: {
    disposition: "runtime-only",
    reason: "Conductor event, effect-result, and program-call records are bounded best-effort — framing included. Events shrink only declared truncatable fields and chunk oversized lane registration across the reducer's additive vocabulary; effect-result detail and program-call error keep their leading evidence; an oversized structured program result first shrinks its delegate-written quarantineReason and summary so the settlement pin survives, and only a result that still overflows without prose becomes an explicit resume-cache-unavailable error rather than a mutilated success. For a lane call that replacement is a stated trade, not a pure win: a torn finished record would have re-attached through the started record with no repeated effect, while a destroyed result escalates. A shrunk program-call error is never allowed to reach the empty string, because the resume cache reads it by truthiness and an empty error would replay as a finished call with an undefined result. Meta and effect records, plus any record whose fixed identity alone exceeds the budget, remain unbounded rather than destroyed. The cleanup sweep's effect-result is bounded but appends under its own cleanup pidfile rather than the daemon's, so this is partial host write hygiene rather than any atomicity or serialization guarantee. The journal remains disposable execution-host audit output beside the manifest."
  }
} as const;

/** Same-change SDK-impact decision for bounded scratchpad intake metadata. */
export const SCRATCHPAD_INTAKE_BOUNDS_SDK_IMPACT = {
  ownerCapabilities: ["scratchpad"] as const satisfies readonly SdkCapabilityKey[],
  boundedMetadata: {
    disposition: "runtime-only",
    reason: "Scratchpad metadata limits and safe-envelope redaction constrain every live dogfood intake, generic store append, duplicate aggregation, resolution merge, and persistence path; metadata remains runtime feedback rather than portable template content."
  },
  boundedResolutionReason: {
    disposition: "runtime-only",
    reason: "Scratchpad resolution reasons share the canonical metadata string and byte ceiling before redaction; they are live audit annotations rather than portable template state."
  },
  supabaseCanonicalMetadataCas: {
    disposition: "runtime-only",
    reason: "The service-only Supabase metadata probe, id-and-digest attestation, SQLSTATE-bounded retry, typed repair-required failure, and response normalization govern live scratchpad persistence and cache safety; they do not create portable desired state."
  },
  correlationPartnerLookup: {
    disposition: "runtime-only",
    reason: "The optional ScratchpadRepository.findCorrelationPartnerId store method is a best-effort, deadline-bounded read of recent same-tool notes that stamps relatedNoteIds on a new intake candidate; it adds no resource kind, lifecycle action, or portable template content."
  }
} as const;

/**
 * Same-change SDK-impact decision for the mirror-first memory ADD outbox. Admission and isolated
 * replay sit behind the default-off SERAI_CLI_MIRROR_FIRST_WRITES; the network retry
 * classification does not, because it covers every outbox replay method. `invokeMemoryAdd` joins
 * the mirror outbox's replay methods as a replay-only journal tag (it is not a HubStore method),
 * and `MirrorSnapshotStore.queueMemoryAdd` journals an ADD only when the governed invoke would run
 * it without an approval. Replay runs that same governed invoke on the durable store. Nothing here
 * adds a resource kind, a required HubStore method, a manifest piece or an installer lifecycle
 * action.
 */
export const MEMORY_ADD_OUTBOX_REPLAY_SDK_IMPACT = {
  ownerCapabilities: ["memory"] as const satisfies readonly SdkCapabilityKey[],
  approvalFreeAdmission: {
    disposition: "runtime-only",
    reason: "Admission asks the orchestrator's own access, input-schema, inspection and policy evaluation (evaluateGovernedToolPolicy) whether the ADD would execute without an approval, first against the local mirror and again against the hydrated durable store at replay. An ADD with priors, an approval id or a run id, and any ADD policy would gate, keeps the live governed invoke. It is a host routing decision over the existing hub.record_memory contract, never portable desired state."
  },
  isolatedIdempotentReplay: {
    disposition: "runtime-only",
    reason: "The drain replays each queued ADD alone. It settles the target's queued writes first, then hydrates the scope, re-checks admission and runs the governed invoke, and it acks only after that record's own writes settle, under the caller's idempotency key. The outbox record and its dead-letter entry hold the full memory proposal, candidate content included, at rest in the gitignored .serai/cache outbox and DLQ; admission refuses a secret-like namespace, subject or content (assertSafeMemoryContent) before anything is journaled, and the retry ledger keeps only the record key and its last error. All of it is execution-host cache state that never becomes template content."
  },
  networkRetryClassification: {
    disposition: "runtime-only",
    reason: "Transport failures (undici fetch failed with its system-error cause, ECONNREFUSED, ENOTFOUND, EAI_AGAIN and similar codes) are retried under the existing five-attempt replay budget instead of being dead-lettered on the first drain. The classification applies to every outbox replay method (hook events, scratchpad notes, receipts and queued memory ADDs alike), with or without SERAI_CLI_MIRROR_FIRST_WRITES; a 23505 unique violation still dead-letters as permanent, and an exhausted budget still ends in attempts-exhausted. It is a local replay policy over existing outbox records, not a store contract."
  }
} as const;

/** Same-change SDK-impact decision for SEC-03 executor egress containment. */
export const SEC_03_EXECUTOR_EGRESS_SDK_IMPACT = {
  ownerCapabilities: ["kernel", "extensions", "secrets"] as const satisfies readonly SdkCapabilityKey[],
  invocationLocalTaints: {
    disposition: "runtime-only",
    reason: "Resolved connector credentials and vault plaintext are invocation-local executor state; only aggregate scrub and opaque-fallback counts may enter receipt metadata."
  },
  boundedContainment: {
    disposition: "runtime-only",
    reason: "Complete taint-window matching has bounded preparation and scan work. The work_limit and invalid_taints opaque reasons discard the entire invocation result rather than expose unchecked content; these exported execution-result reasons add no durable resource, portable field, or manifest authority."
  },
  connectorEmergencyGate: {
    disposition: "runtime-only",
    reason: "The exact-connector emergency disable reason is live workspace operating policy and receipt evidence, never portable template content."
  },
  hostAdapterContract: {
    disposition: "runtime-only",
    reason: "Host adapters receive an invocation-local readonly taint set and secret-free containment counters solely to scrub remote egress before it reaches CLI, proxy, hash, log, or receipt consumers."
  }
} as const;

/**
 * Same-change SDK-impact decision for the internal-testing stage
 * (`AgentHarnessProfile.rules.testingStage`, `packages/core/src/testing-stage.ts`).
 *
 * Runtime-only on purpose, and ENFORCED rather than merely asserted: the manifest
 * normalizer passes `harness` through by cast, so `validateHarness` rejects the field
 * outright. A template that carried it would tell a customer's agents that THIS hub
 * deployment is under internal test — an operational posture of one live workspace, never
 * portable desired state.
 */
export const TESTING_STAGE_SDK_IMPACT = {
  ownerCapabilities: ["harness", "scratchpad"] as const satisfies readonly SdkCapabilityKey[],
  harnessProfileFlag: {
    disposition: "runtime-only",
    reason: "The testing-stage flag is live operational posture on one workspace's harness profile — which deployment is currently under internal test — and is rejected by template manifest validation rather than carried as portable desired state."
  },
  injectedBriefingCopy: {
    disposition: "runtime-only",
    reason: "Session-start briefings, prompt reinforcements, friction nudges, and the closeout ask are rendered per hook fire from the resolved stage; injected copy is transport output, never manifest content or a lifecycle action."
  },
  reinforcementBucketMetadata: {
    disposition: "runtime-only",
    reason: "The spent-bucket marker on a UserPromptSubmit hook event is live session throttle evidence, in the same class as coach suppression and skill-hint offers; it creates no durable resource kind."
  }
} as const;

/** Same-change SDK-impact decision for closeout retry and response-shape reliability. */
export const CLOSEOUT_RELIABILITY_SDK_IMPACT = {
  ownerCapabilities: ["harness", "skills"] as const satisfies readonly SdkCapabilityKey[],
  satisfiedSessionSignalReuse: {
    disposition: "runtime-only",
    reason: "Satisfied Stop and PreCompact markers are live session evidence used to avoid redundant Skill Forge hydration; they are not template content."
  },
  compactCliStopResponse: {
    disposition: "runtime-only",
    reason: "The compact-by-default hook-stop response is a CLI transport projection over existing hook, receipt, Skill Forge, and outcome records."
  },
  closeoutObservationHydrationDiet: {
    disposition: "runtime-only",
    reason: "Stop and PreCompact evaluate current-session evidence without observation hydration; ordinary Forge evaluation uses a bounded recent window, while explicit aggregation and explicit CLI gardener-run retain the historical corpus. Scheduled/triggered gardener history ownership remains deferred to F12. These are runtime state, not template content."
  },
  retainedCloseoutEvidenceCheckpoint: {
    disposition: "runtime-only",
    reason: "The mirror-owned closeout-evidence checkpoint is host-local runtime state: its primary, backup, and durable required marker are not a template piece, resource kind, or installer-owned file. It is not freely rebuildable after high-water-mark advancement and before snapshot coverage, when the replicas can hold the only readable positive; required replicas therefore fail closed when unavailable."
  },
  declaredNoSkillCloseout: {
    disposition: "runtime-only",
    reason: "A caller-declared no_skill_reason at Stop/PreCompact is live closeout judgement recorded verbatim on the hook event and Skill Forge receipt; it adds no resource kind, store contract, or manifest rule, and it suppresses only the offload candidate the hub would otherwise have manufactured from its own derived text."
  }
} as const;

/** Same-change SDK-impact decision for agent-startup and MCP discovery ergonomics. */
export const AGENT_STARTUP_ERGONOMICS_SDK_IMPACT = {
  ownerCapabilities: [
    "session",
    "harness",
    "contextAssembler",
    "skills",
    "extensions",
    "diagnosticsReadModel"
  ] as const satisfies readonly SdkCapabilityKey[],
  bootstrapCompletionMarker: {
    disposition: "runtime-only",
    reason: "The bootstrap=complete marker is host-rendered SessionStart transport state that prevents a duplicate bootstrap call; it is not durable desired state or portable template content."
  },
  explicitNativeRestoreIdentity: {
    disposition: "runtime-only",
    reason: "Automatic compaction restore matches actor, repository scope, surface and native session, plus an explicit run when supplied. Delegation restore uses an explicit task identity rather than guessing from active tasks sharing an actor. These are runtime projections of existing hook/task/artifact fields, with no new resource, persistence column or portable template field."
  },
  skillHintNoiseFiltering: {
    disposition: "runtime-only",
    reason: "Generic-token suppression and explicit skill-name override are runtime retrieval-ranking semantics over the existing skill catalog, not a new skill resource or manifest field."
  },
  supportSafeMcpErrors: {
    disposition: "runtime-only",
    reason: "Core-owned typed MCP failure envelopes, stable recovery verdicts, and diagnosticRef/receipt correlation are runtime-only support-safe transport projections over live failures; raw causes remain in redacted server logs, no new durable resource or store capability is introduced, and the envelope is not portable template content."
  },
  providerValidationOwnership: {
    disposition: "runtime-only",
    reason: "Deferred provider validation for discovered MCP tools without inputSchema is invocation-time connector behavior recorded on receipts; it creates no portable schema or installer ownership."
  },
  compactToolDiscovery: {
    disposition: "runtime-only",
    reason: "Compact pagination plus explicit full-schema hydration are MCP catalog read projections over existing extension and tool records, not durable capability state."
  },
  frameBudgetFallback: {
    disposition: "runtime-only",
    reason: "Compact SessionStart fallback, frameFallback diagnostics, and skipped-budget ANN selection are per-call context rendering decisions over existing session and context capabilities."
  }
} as const;

/** Same-change SDK-impact decision for AX-9 MCP catalog exposure posture. */
export const MCP_EXPOSURE_MODE_SDK_IMPACT = {
  ownerCapabilities: ["extensions"] as const satisfies readonly SdkCapabilityKey[],
  stdioCatalogProjection: {
    disposition: "runtime-only",
    reason: "SERAI_MCP_ADVERTISE_FULL_CATALOG selects a process-local stdio tools/list projection over the existing registered tool catalog; it adds no resource kind, store contract, template field, or installer-owned lifecycle action."
  },
  lazyLoaderCompatibility: {
    disposition: "runtime-only",
    reason: "Keeping hub_load_tools callable and idempotent in full-catalog mode is transport compatibility behavior over the same governed handlers and receipts, not portable desired state."
  }
} as const;

/** Same-change SDK-impact decision for AX-8 context-injection telemetry. */
export const CONTEXT_INJECTION_TELEMETRY_SDK_IMPACT = {
  ownerCapabilities: ["harness", "contextAssembler"] as const satisfies readonly SdkCapabilityKey[],
  perFireInjectionRecord: {
    disposition: "runtime-only",
    reason: "context-injection-telemetry.v1 is redacted per-fire measurement stamped onto the existing hook-event and receipt ledgers; it adds no resource kind, store contract, manifest field, or installer-owned lifecycle action, and audit history never becomes template content."
  },
  contextStatsProjection: {
    disposition: "runtime-only",
    reason: "The hub context-stats injectionCost block is a read-side projection over those existing ledgers with an explicit hydrated-versus-authoritative coverage verdict; it is observability over live rows, not portable desired state."
  }
} as const;

/** Same-change SDK-impact decision for AX-14 generated L2 evaluation batteries. */
export const GENERATED_L2_BATTERIES_SDK_IMPACT = {
  ownerCapabilities: ["benchTrace"] as const satisfies readonly SdkCapabilityKey[],
  generatedBatteryArtifacts: {
    disposition: "runtime-only",
    reason: "Generated L2 task specs, fixtures, setup/checker modules, and content-identity manifests are benchmark evaluation artifacts. They add no resource kind, store contract, portable manifest field, or installer-owned lifecycle action."
  },
  batteryMeasurementRecords: {
    disposition: "runtime-only",
    reason: "Failure-recovery and context/skill arm contrasts are benchTrace evaluation telemetry over live runs; their recovery, token, context-use, and regression observations are not portable desired configuration."
  }
} as const;

/** Same-change SDK-impact decision for AX-13 governance-eligibility metrics. */
export const GOVERNANCE_ELIGIBILITY_SDK_IMPACT = {
  ownerCapabilities: ["diagnosticsReadModel", "benchTrace"] as const satisfies readonly SdkCapabilityKey[],
  eligibilityClassifier: {
    disposition: "runtime-only",
    reason: "governance-eligibility.v3 is a pure versioned classifier over receipt/hook-shaped records already in the ledgers; it introduces no resource kind, store contract, or lifecycle action, and its tri-state verdict is a measurement of live traffic rather than portable template content. V2 separated governed targets from routing observations; v3 additionally excludes first-party host app reads from eligible traffic. Denominators across versions are not comparable."
  },
  systemEvalDiagnosticAxes: {
    disposition: "runtime-only",
    reason: "The bench measure-all --governance source now feeds mapGovernanceReport's diagnostic-only gov_* axes into the aggregate measurement, but they remain absent from SYSTEM_EVAL_SPEC, carry no floor or composite weight, and persist no snapshot family; promotion to a scored source would be a separate versioned change."
  }
} as const;

/** Same-change SDK-impact decision for AX-14's joined promotion artifact. */
export const PROMOTION_RECORD_SDK_IMPACT = {
  ownerCapabilities: ["benchTrace", "diagnosticsReadModel"] as const satisfies readonly SdkCapabilityKey[],
  machineReadableRecord: {
    disposition: "runtime-only",
    reason: "serai.promotion-record.v1 joins versioned benchmark, governance, fault-injection, and release-verdict evidence already produced at runtime; it adds no resource kind, store contract, manifest piece, or installer lifecycle action, and evaluation history is never portable template content."
  },
  cliEmission: {
    disposition: "runtime-only",
    reason: "bench-l2 promotion-record is a deterministic read-side projection from caller-supplied evidence files. Its optional JSON output path is an operator artifact, not durable hub state or portable desired state."
  }
} as const;

/** Same-change SDK-impact decision for local-first hook and mirror reliability. */
export const HOOK_MIRROR_RELIABILITY_SDK_IMPACT = {
  ownerCapabilities: ["harness", "skills"] as const satisfies readonly SdkCapabilityKey[],
  linkedWorktreeCacheIdentity: {
    disposition: "runtime-only",
    reason: "Linked worktrees with the same repo binding share one host-local mirror/outbox identity; cache paths and daemon scopes are execution-host state, not portable template content."
  },
  coldHookOfflineDegradation: {
    disposition: "runtime-only",
    reason: "Cold bound PreToolUse and PermissionRequest hooks classify at the local mirror boundary instead of synchronously hydrating Supabase; lifecycle hooks keep their completeness gate and existing offline policy still governs possibly-catalog tools."
  },
  boundedDaemonHydration: {
    disposition: "runtime-only",
    reason: "Routine mirror synchronization hydrates the bounded Forge observation window and replays queued operations in fair 100-record slices per scope, repeating rounds only inside a per-cycle time budget and record ceiling, while complete history remains reserved for explicit aggregation and gardener operations."
  },
  queuedWorkScopeRetention: {
    disposition: "runtime-only",
    reason: "The sync daemon keeps a scope registered while its outbox work moves (recently drained, or queued records that drained or grew within 24 h), prunes stuck queues after one attempt, restores a scope it pruned when new records queue there, and reports an opted-out (SERAI_SYNC_DAEMON=0) writer; the scope registry, outbox and notes are execution-host state, not portable template content."
  },
  preloadedMirrorSnapshotHandoff: {
    disposition: "runtime-only",
    reason: "MirrorSnapshotStoreOptions.preloaded is an in-process hand-off of one host-local snapshot parse so a hook fire reads snapshot.json once instead of twice; the cache file, its scope validation, and the store's boot decisions are execution-host state, not template content or portable desired state."
  },
  mirrorSnapshotContentProjection: {
    disposition: "runtime-only",
    reason: "projectMirrorSnapshotDataset and the MIRROR_PROJECTION_VERSION content contract decide which per-field CONTENT a host-local snapshot.json carries so a cold hook parses less JSON. No durable resource kind, store contract, manifest piece, or lifecycle action changes: the durable row shape is untouched, the outbox still replays the records a hook wrote rather than rows re-read from the cache, and a snapshot written under an older content contract is rejected at the header gate and reseeded. Read-cache shape is execution-host state, not template content or portable desired state."
  },
  degradedFacetCarryForward: {
    disposition: "runtime-only",
    reason: "When a transient read failure degrades the Forge observation window, retrieval or documents facet of a daemon mirror refresh, the host republishes that facet's rows from the scope's previous snapshot.json and records it in the header's staleFacets marker; every other facet stays required. The snapshot, its header marker and the daemon's refresh options are execution-host state, not template content or portable desired state."
  },
  mirrorProjectionRolloutGuard: {
    disposition: "runtime-only",
    reason: "Host-local mirror publication always replaces foreign projections, warning once per process/cache/observed-foreign/local version to restart long-running mirror consumers; permissive legacy snapshots retain a version-zero stamp. These cache compatibility guards are execution-host state, not portable template content or durable resources."
  }
} as const;

/**
 * Same-change SDK-impact decision for the visible advisory bypass nudge.
 *
 * The rule is durable desired harness behavior carried by the existing template
 * harness puzzle piece. Hook events, per-session dedupe evidence, and funnel
 * counters remain live runtime telemetry.
 */
export const ADVISORY_BYPASS_NUDGE_SDK_IMPACT = {
  ownerCapabilities: ["harness"] as const satisfies readonly SdkCapabilityKey[],
  coachBypassNudgeRule: {
    disposition: "portable",
    pieces: ["harness"] as const satisfies readonly TemplatePuzzlePiece[],
    boundary:
      "rules.coach.bypassNudge is portable declarative coaching policy; shown markers, session dedupe history, and adoption counters remain runtime-owned."
  }
} as const;

/** Same-change SDK-impact decision for the public hub-adoption readout. */
export const HUB_ADOPTION_READOUT_SDK_IMPACT = {
  ownerCapabilities: ["harness", "metricSnapshots"] as const satisfies readonly SdkCapabilityKey[],
  publicReadout: {
    disposition: "runtime-only",
    reason: "HubAdoptionReadout is a bounded live projection over hook and receipt evidence; coverage and observed-span fields describe the current runtime ledger and never become template desired state."
  },
  capabilityGapCounts: {
    disposition: "runtime-only",
    reason: "HubAdoptionReadout.capabilityGaps consumes retained hook-event capabilityGap metadata as fixed count-only kind, gate, and scope-reason buckets. Resolver ids, evidence, commands, environment values, credentials, and unknown metadata keys are discarded; the additive projection is live governance telemetry, not portable desired state."
  },
  cliSurface: {
    disposition: "runtime-only",
    reason: "hub adoption renders the same live projection and its authority qualifier; it adds no durable resource kind, repository contract, or installer lifecycle."
  },
  catalogEvidence: {
    disposition: "runtime-only",
    reason: "A catalog-free or incompletely hydrated adoption snapshot reports null catalogIdentity, leaves catalog-dependent external calls unknown, refuses the adoption ratio while any remain and refuses comparable trends. The host catalogAvailable seam changes only live readout evidence; no durable resource, store contract, template or installer action is added."
  }
} as const;

/**
 * Explicit SDK-impact decision for the A138 forward-only SECURITY DEFINER successors (A152).
 *
 * These entries identify the exact source commits and migration versions. They classify restored
 * runtime function bodies and ACLs only; this ledger entry does not announce, version, or imply an
 * SDK release.
 */
export const SECURITY_DEFINER_SUCCESSOR_RPCS_SDK_IMPACT = {
  ownerCapabilities: ["sharing", "datasets"] as const satisfies readonly SdkCapabilityKey[],
  successors: [
    {
      sourceCommit: "2611422af90f4801c754d745abf37f3f440b3336",
      migrationVersion: "20260807174247",
      migrationFile: "20260807174247_confidential_access_fail_closed_successor.sql",
      rpcNames: [
        "can_read_resource",
        "can_read_resource_as_viewer",
        "can_mutate_resource"
      ],
      disposition: "runtime-only",
      reason: "Commit 2611422af restores fail-closed confidential-access checks and the reviewed execute ACLs by replacing existing Postgres function bodies. It changes live authorization behavior over existing sharing state, but adds no SDK resource kind, store contract, manifest piece, lifecycle action, or public client signature."
    },
    {
      sourceCommit: "db5f7b39fcf3302e2a25bcfa5c8673279b341b49",
      migrationVersion: "20260807174248",
      migrationFile: "20260807174248_dataset_query_strict_count_field_successor.sql",
      rpcNames: ["dataset_query"],
      disposition: "runtime-only",
      reason: "Commit db5f7b39f restores the strict count-field rejection inside the existing service-role-only dataset_query function and reasserts its ACL without changing the RPC signature. This is runtime query validation over existing dataset state, not a portable template or new SDK capability."
    }
  ],
  sdkRelease: {
    created: false,
    reason: "No SDK release or template version is created or claimed: both successors are runtime-only repairs to existing database functions."
  }
} as const;

/** Same-change SDK-impact decisions for cli-auth-a's public CLI JSON contract changes. */
export const CLI_AUTH_A_PUBLIC_CONTRACT_SDK_IMPACT = {
  publicSurface: "cli",
  ownerCapabilities: ["extensions", "backend"] as const satisfies readonly SdkCapabilityKey[],
  bareExtensionsInventory: {
    ownerCapability: "extensions" as const satisfies SdkCapabilityKey,
    disposition: "runtime-only",
    reason: "Bare hub extensions --json now renders the existing workspace/project-scoped live connection inventory on the CLI surface. Connection records and their current readiness are runtime state; this adds no portable connection field, resource kind, or template lifecycle action."
  },
  hydrationDegradationEnvelope: {
    ownerCapability: "backend" as const satisfies SdkCapabilityKey,
    disposition: "runtime-only",
    reason: "Every CLI JSON result now carries process-local hydration degradation diagnostics, including the failing facet/table, when the backend snapshot is incomplete. The envelope reports one command process's live read authority and adds no HubStore contract, durable resource kind, or portable template field."
  }
} as const;

/**
 * Same-change SDK-impact decision for governed-invocation idempotency scope and the two-pass
 * (provisional then resolved-identity) passthrough policy route.
 *
 * All four surfaces are invocation-time governance and audit history. The one store-contract
 * change — the optional `sessionScope` field on `ensureReceiptLoadedByIdempotencyKey` — selects
 * how a durable read is scoped at call time; it is not a resource kind, carries no desired state,
 * and defaults to the pre-existing `"exact"` behavior, so no manifest piece, installer lifecycle
 * action, or hydration surface gains or loses anything.
 */
export const GOVERNED_INVOCATION_IDEMPOTENCY_SCOPE_SDK_IMPACT = {
  ownerCapabilities: ["kernel"] as const satisfies readonly SdkCapabilityKey[],
  durableIdempotencyReadScope: {
    disposition: "runtime-only",
    reason: "ensureReceiptLoadedByIdempotencyKey gains an optional sessionScope selector (default \"exact\") so tool-router replay can point-read across the same actor's other sessions. A returned receipt is durably confirmed ledger authority rather than an optimistic cache hit. This is runtime read-scoping over tool_call_receipts, never portable desired state, and tenant isolation stays on the workspace/project/actor predicates."
  },
  crossSessionReplaySelection: {
    disposition: "runtime-only",
    reason: "Deterministic selection among receipts sharing one idempotency key (own session, then final over non-final, then newest by started_at with id as tiebreak) is live retry classification over audit history; the widened scope also widens the conflict surface, which fails closed rather than executing."
  },
  resolvedIdentityPolicyEvidence: {
    disposition: "runtime-only",
    reason: "provisionalPolicyDecision, provisionalTargetToolName, resolvedIdentityPolicyDecision, and resolvedIdentityPolicyReevaluation are receipt metadata recording which gate judged a call; audit history never becomes template content merely because it exists."
  },
  resolvedIdentityApprovalClaim: {
    disposition: "runtime-only",
    reason: "Claiming the admitting approval after the resolved-identity verdict, and the resolved_identity_approval_unavailable / resolved_identity_budget_exhausted blocked stages, are one-time approval lifecycle and session-budget enforcement — live governance, not a durable capability or public template surface."
  }
} as const;

/**
 * Same-change SDK-impact decision for the stale-read reconciliation pair (backlog A89 + A98).
 *
 * The one store-contract change is the optional `ensureScopedReceiptLoadedById` method on
 * `ReceiptLedger`. Like `ensureReceiptLoadedByIdempotencyKey`'s `sessionScope` selector above, it
 * scopes a durable read at call time over the existing `tool_call_receipts` ledger. It introduces
 * no resource kind, no manifest piece, no installer lifecycle action, and no hydration surface.
 */
export const STALE_READ_RECONCILIATION_SDK_IMPACT = {
  ownerCapabilities: ["kernel"] as const satisfies readonly SdkCapabilityKey[],
  scopedReceiptPointRead: {
    disposition: "runtime-only",
    reason: "ensureScopedReceiptLoadedById is an optional ReceiptLedger read that carries workspace/project/actor predicates into the tool_call_receipts point read so a caller-supplied receipt id cannot become a cross-tenant read. It is read scoping over audit history, never portable desired state, and backends that cannot answer it omit it and report unknown."
  },
  delegationReadArbitration: {
    disposition: "runtime-only",
    reason: "The delegation-message read arbitrates a non-empty snapshot only for backends whose point read reaches a newer authority. The optional delegationPointReadsAuthoritative marker lets a runtime wrapper describe that live routing without changing durable state, resource kinds, template pieces, lifecycle actions, or hydration surfaces."
  },
  worklogReconciliationVerdict: {
    disposition: "runtime-only",
    reason: "hub log --idempotencyKey reconciliation state (committed/unknown), its evidence and unverified candidate lists, and the authoritativeRead qualifier are live retry classification over receipt history; a local snapshot hit is reported as an unverified candidate and never as evidence."
  }
} as const;

/** Same-change SDK-impact decision for governed-host-command.v0. */
export const GOVERNED_HOST_COMMAND_V0_SDK_IMPACT = {
  ownerCapabilities: ["kernel", "harness", "hostHooks"] as const satisfies readonly GovernedHostCommandV0SdkOwnerCapability[],
  requestDescriptorAndBackend: {
    disposition: "runtime-only",
    reason: "Host-command requests, normalized descriptors, ephemeral tool identity, and the host-command backend are invocation and execution-host state, never portable template content."
  },
  approvalReplayAndTickets: {
    disposition: "runtime-only",
    reason: "Sealed approval replay, one-time pre-spawn claims, encrypted payloads, and ticket receipts are transient kernel execution evidence composed from existing ledgers."
  },
  nativeRewriteRule: {
    disposition: "runtime-only",
    reason: "Exact native-command recognition is live harness inspection output and adds no manifest rule in v0."
  },
  builtinResolverProfiles: {
    disposition: "runtime-only",
    reason: "Built-in resolver grammars are code-owned runtime safety boundaries shared by the harness and host hooks."
  },
  hostAllowlistAndCredentialReferences: {
    disposition: "runtime-only",
    reason: "Executable pins, destination allowlists, and credential source names describe one execution host and must never be exported."
  },
  lifecycleSurfaces: {
    disposition: "runtime-only",
    reason: "Invocation, resume, status, and hashes-only ticket inspection operate on live kernel execution state."
  },
  customResolverProfiles: {
    disposition: "deferred",
    reason: "Operator-authored resolver portability, signing, installer ownership, and profile-conflict semantics are not designed in v0."
  }
} as const;

/** Same-change SDK-impact decision for SEC-02's versioned hub-token scope contract. */
export const HUB_TOKEN_SCOPE_V2_SDK_IMPACT = {
  ownerCapabilities: ["kernel"] as const satisfies readonly SdkCapabilityKey[],
  versionedClaims: {
    disposition: "runtime-only",
    reason: "Hub-token claim versions, enrollment references, project bindings, issue/expiry timestamps, and JWT identifiers are short-lived authentication material derived from current durable identity; they must never become portable agent-template content."
  },
  workspaceGlobalCapability: {
    disposition: "runtime-only",
    reason: "The explicit workspace-global actor capability is reviewed live authority on one durable actor record. Exporting it in a template would silently grant cross-project access in another workspace."
  },
  legacyCompatibility: {
    disposition: "runtime-only",
    reason: "The short-TTL legacy acceptance flag and counted warnings are rollout telemetry and removal state for one runtime, not portable desired configuration."
  },
  explicitDemoRuntimeAuthOverride: {
    disposition: "runtime-only",
    reason: "SERAI_RUNTIME_MODE=demo selects an in-memory fixture runtime with no durable enrollment scope to protect, so an inherited agent token must not block the CLI's fixture smoke. The exemption is scoped to that one CLI rejection and deliberately NOT to hubTokenAuthIsRequired(), which the MCP server reads to enforce token auth and strip server scope keys from published schemas — store selection must never decide authentication. Process-local test posture, never portable template authority."
  }
} as const;

/**
 * Same-change SDK-impact decision for honest capability-gap labelling and the widened
 * shell-equivalent inspection surface.
 *
 * All three additions describe what the HOST observed at one moment — which gate stopped a
 * governed route here, which cause the resolver profile declined for, and which native
 * primitive carried the command — so none of them becomes portable desired state. The gap
 * shape is persisted on hook events and receipts, so the compatibility direction matters and
 * is handled in code: `readHarnessCapabilityGap` validates gate/reason against closed sets and
 * drops anything it does not recognize, and `capabilityGapMessage` renders a gap with no
 * `reason` using the pre-existing wording, so rows written before this change still read.
 */
export const CAPABILITY_GAP_HONESTY_SDK_IMPACT = {
  ownerCapabilities: ["harness", "hostHooks"] as const satisfies readonly SdkCapabilityKey[],
  capabilityGapGateValues: {
    disposition: "runtime-only",
    reason: "HarnessCapabilityGap.gate names which gate stopped a resolved route on THIS host (workspace opt-in, host-command runtime, secure config, profile enabled/absent/scope, raw-definition opt-in). It is audit evidence persisted on hook events and receipts, never template desired state; unknown values are dropped on read so older and newer hosts interoperate."
  },
  capabilityGapScopeReason: {
    disposition: "runtime-only",
    reason: "The optional profile-scope reason (ambiguous profiles, unresolvable credential slot, oversize request, residual resolver grammar) records which cause was actually checked for one call. Absent on rows written before it existed, where the renderer keeps the original wording."
  },
  hostCommandRuntimeState: {
    disposition: "runtime-only",
    reason: "HarnessEnforcementConfig.hostCommandRuntime reports whether the host's default-dark process gate was on, so core can name the real cause instead of guessing. It describes one execution host's environment and is never exported."
  },
  shellEquivalentToolKeys: {
    disposition: "runtime-only",
    reason: "Registering write_stdin, local_shell, container.exec, and node_repl as inspected shell equivalents widens a code-owned runtime safety boundary shared by the harness and host hooks, in the same class as the built-in resolver grammars. It adds no resource kind, store contract, or manifest rule."
  },
  repoBoundReadOnlyTrust: {
    disposition: "runtime-only",
    reason: "The db-q read-only allowance is bound to one execution host's repo root and the helper's pinned content hash. Host paths and file identity must never be exported, and the pin is reviewed in-repo rather than carried as template content."
  },
  capabilityGapEvidence: {
    disposition: "runtime-only",
    reason: "HarnessCapabilityGap.evidence carries the inspector finding that motivated the gap record (G061 triage-0821) so PreToolUse reasons and route_absent advisories can name what was actually seen on THIS call. It is per-invocation audit evidence on hook events and receipts, never template desired state; hosts that predate the field render without it."
  },
  resumeUnreadableOutcome: {
    disposition: "runtime-only",
    reason: "Splitting resume_unreadable from resume_unknown (G096 triage-0821) distinguishes a ticket that exists but cannot be parsed from one that does not exist. It is a runtime approval-resume outcome label on one host's command envelope — no resource kind, manifest piece, or installer action changes; older hosts keep reporting the merged label."
  }
} as const;

/** Same-change SDK-impact decision for the credential-safe CLI identity read. */
export const CLI_IDENTITY_INSPECTION_SDK_IMPACT = {
  ownerCapabilities: ["kernel"] as const satisfies readonly SdkCapabilityKey[],
  whoamiCliSurface: {
    disposition: "runtime-only",
    reason: "hub whoami projects the caller's currently resolved actor, agent, workspace, project, seat role, and surface. Those are live credential and repository bindings, not portable template content; the verb adds no store contract or resource kind."
  },
  doctorSurfaceSelection: {
    disposition: "runtime-only",
    reason: "Bare hub doctor selects the invoking installable surface, falls back to the detected local census for a non-onboard runtime, and preserves the five-surface diagnostic census behind explicit --surfaces all. This is process-local diagnostic scope over live host wiring; it adds no durable resource, store contract, manifest piece, or installer-owned template state."
  }
} as const;

/**
 * Same-change SDK-impact decision for the SP-9 reserved-include contract on `context-frame.v1`.
 *
 * The change adds two OPTIONAL response diagnostics (`diagnostics.budget.droppedRequested`,
 * `diagnostics.trimmed.requestedFloors`) plus one tuning knob. Nothing here becomes template
 * content: a frame is compiled per call from live scope and never persisted as a portable
 * resource, the knob is workspace tuning (already an installer-independent override surface),
 * and older readers ignore both fields because they are absent unless a caller's own
 * `include[]` was floored or dropped.
 */
export const REQUESTED_INCLUDE_RESERVATION_SDK_IMPACT = {
  ownerCapabilities: ["contextAssembler", "retrieval"] as const satisfies readonly SdkCapabilityKey[],
  requestedIncludeFloor: {
    disposition: "runtime-only",
    reason: "The reserved floor is a per-call budget decision over live frame content. It changes which bytes one compiled response carries, not any durable resource kind, store contract, manifest piece, or installer-owned template state."
  },
  droppedRequestedDiagnostics: {
    disposition: "runtime-only",
    reason: "droppedRequested and requestedFloors are per-call budget accounting emitted only when the caller's own include[] was floored or dropped. They are audit-shaped runtime telemetry about one response, and runtime history never becomes template content merely because it exists."
  },
  requestedIncludeFloorKnob: {
    disposition: "runtime-only",
    reason: "frame.requestedIncludeFloorItems is a workspace tuning knob promoted through the existing override allowlist. Tuning overrides are live workspace configuration with their own governed write path; no new manifest piece or lifecycle action is introduced."
  }
} as const;

/**
 * Same-change SDK-impact decision for the SP-8 narrow delegation reads.
 *
 * The change moves `hub task ask --wait` / `hub task messages --taskId` off the workspace
 * hydration window and onto the keyed point reads that already existed
 * (`readWorkflowTaskPoint`, `readDelegationMessagePoint`), narrows the CLI hydration diet for a
 * task-keyed message read, and adds an optional `degraded` block to a read response. No store
 * method, resource kind, or durable row shape changes: the same rows are read, by key instead of
 * by window.
 */
export const DELEGATION_NARROW_READ_SDK_IMPACT = {
  ownerCapabilities: ["delegationReadModel", "kernel"] as const satisfies readonly SdkCapabilityKey[],
  keyedPollReads: {
    disposition: "runtime-only",
    reason: "Whether a poll tick re-hydrates the snapshot before its keyed read is a per-process latency decision over live rows. It introduces no store contract, resource kind, manifest piece, or lifecycle action — the durable read methods it selects between already exist."
  },
  taskScopedHydrationDiet: {
    disposition: "runtime-only",
    reason: "hydrationSectionsForCliCommand's taskScoped input narrows which facets ONE CLI dispatch hydrates. Hydration diets are runtime read plans over the same durable tables; they are never installer-owned template content. W-36-14 replaces the `undefined`-means-full fallback with the discriminated CliHydrationPlan (`none` | `facets` | `full` with a declared reason, full reachable only from FULL_HYDRATION_CLI_COMMANDS, whose allowlist is intentionally empty today), and W-36-16 gives every read-shaped verb the default hydration deadline with per-command overrides and one budget shared across retries. Both stay runtime-only for the same reason the diet itself does: they choose how much of the SAME durable tables one process reads and how long it may spend doing it. No store contract, resource kind, manifest piece, lifecycle action, or durable row shape changes, and an installer has nothing to carry."
  },
  degradedDelegationReadEnvelope: {
    disposition: "runtime-only",
    reason: "The degraded/retryHint block is per-call honesty about one response's hydration, emitted only when an execution-family facet failed to hydrate. Audit-shaped runtime telemetry never becomes template content merely because it exists, and older readers ignore an absent field."
  },
  taskKeyedWatchScope: {
    disposition: "runtime-only",
    reason: "SP-8-b makes `hub task watch --taskId` watch that one task through readWorkflowTaskPoint instead of silently ignoring the flag and scanning the workspace window. It selects between durable read methods that already exist and narrows one poll loop's facet diet to the run-event window; no store contract, resource kind, manifest piece, lifecycle action, or durable row shape changes."
  }
} as const;

/** Same-change SDK-impact decision for the SEC-05A skill-evidence quarantine. */
export const SEC_05A_FRAME_QUARANTINE_SDK_IMPACT = {
  ownerCapabilities: ["harness", "skills"] as const satisfies readonly SdkCapabilityKey[],
  passiveFrameSkillEvidence: {
    disposition: "runtime-only",
    reason: "context-frame.v1 replaces passive skill hints with untrustedEvidence descriptors and governed resource pointers. Active, candidate, and testing skill bodies are runtime content and never portable template state or passive frame bytes."
  },
  projectSafeLearningEvidence: {
    disposition: "runtime-only",
    reason: "Ordinary-viewer cluster and improvement projections replace raw actor, observation, receipt, and evidence identifiers with project-scoped opaque references; owner or aligned-seat projections retain the live evidence."
  },
  listAndSearchProjection: {
    disposition: "runtime-only",
    reason: "ISO-2 applies the same projection to MCP hub_list_skill_improvements and CLI skill-improvements list (viewer = the acting agent's seat, resolved as frames resolve it; no known actor projects every row) and to retrieval indexing, which always indexes the project-safe form so shared embedding rows never hold raw evidence. Response shapes are unchanged; only restricted values become opaque references."
  },
  reportAndDecisionProjection: {
    disposition: "runtime-only",
    reason: "ISO-2b projects what Skill Forge aggregation (MCP hub_run_skill_forge_aggregation, CLI skill-forge-aggregate), the gardener pass report (CLI gardener-run, dry run included) and the resolve/dismiss response (MCP, CLI, web decision) return to the acting seat, and a dismissal no longer aligns the dismisser with the row it dismissed; only a verified resolution aligns its resolver. Persisted rows, receipts and response shapes are unchanged."
  },
  packageBoundDirectiveActivation: {
    disposition: "deferred",
    reason: "trustedDirectiveHints and candidate activation remain unavailable until SKL-01/02 provide reviewed package persistence and explicit scope/audience activation; SEC-05A does not define portable package or activation fields."
  }
} as const;

export const TEMPLATE_LIFECYCLE_ACTIONS = [
  "list",
  "show",
  "validate",
  "import",
  "export",
  "plan-install",
  "install-or-upgrade",
  "status",
  "uninstall"
] as const;

export type TemplateLifecycleAction = (typeof TEMPLATE_LIFECYCLE_ACTIONS)[number];

export const TEMPLATE_LIFECYCLE_SURFACES = ["core", "cli", "mcp", "web"] as const;
export type TemplateLifecycleSurface = (typeof TEMPLATE_LIFECYCLE_SURFACES)[number];

export type TemplateLifecycleSupport =
  | { readonly status: "supported" }
  | { readonly status: "deferred"; readonly reason: string };

/**
 * Public lifecycle parity ledger. Unsupported does not mean forgotten: every gap
 * is an explicit deferral with a reason, and a new action fails typecheck until all
 * four surfaces classify it.
 */
export const TEMPLATE_LIFECYCLE_SURFACE_MATRIX = {
  core: {
    list: { status: "supported" },
    show: { status: "supported" },
    validate: { status: "supported" },
    import: { status: "supported" },
    export: { status: "supported" },
    "plan-install": { status: "supported" },
    "install-or-upgrade": { status: "supported" },
    status: { status: "supported" },
    uninstall: { status: "supported" }
  },
  cli: {
    list: { status: "supported" },
    show: { status: "supported" },
    validate: { status: "supported" },
    import: { status: "supported" },
    export: { status: "supported" },
    "plan-install": { status: "supported" },
    "install-or-upgrade": { status: "supported" },
    status: { status: "supported" },
    uninstall: { status: "supported" }
  },
  mcp: {
    list: { status: "supported" },
    show: { status: "supported" },
    validate: {
      status: "deferred",
      reason: "Import validates through core; a standalone MCP validation tool is not yet exposed."
    },
    import: { status: "supported" },
    export: {
      status: "deferred",
      reason: "MCP show returns the typed manifest; a projection-format export tool is not yet exposed."
    },
    "plan-install": { status: "supported" },
    "install-or-upgrade": { status: "supported" },
    status: { status: "supported" },
    uninstall: {
      status: "deferred",
      reason: "Actor-safe uninstall projection/confirmation semantics are intentionally unresolved on MCP."
    }
  },
  web: {
    list: { status: "supported" },
    show: { status: "supported" },
    validate: {
      status: "deferred",
      reason: "The web catalog accepts published manifests only and has no authoring validator."
    },
    import: {
      status: "deferred",
      reason: "Template authoring/import remains a CLI or MCP admin workflow."
    },
    export: {
      status: "deferred",
      reason: "The web detail view returns a safe manifest projection, not downloadable source formats."
    },
    "plan-install": { status: "supported" },
    "install-or-upgrade": { status: "supported" },
    status: { status: "supported" },
    uninstall: {
      status: "deferred",
      reason: "A browser uninstall flow needs explicit ownership/orphan review and confirmation UX first."
    }
  }
} as const satisfies Record<
  TemplateLifecycleSurface,
  Record<TemplateLifecycleAction, TemplateLifecycleSupport>
>;

/** Same-change SDK-impact decision for the B134/A139 approval-decision session binding fix. */
export const APPROVAL_DECISION_SESSION_BINDING_SDK_IMPACT = {
  ownerCapabilities: ["kernel"] as const satisfies readonly SdkCapabilityKey[],
  deciderScopedSessionBinding: {
    disposition: "runtime-only",
    reason: "DecideApprovalStoreInput accepts an optional durable decider session. The store validates its exact actor/workspace/project binding before mutation, prefers it for the decision receipt, and retains the requester's session as provenance. Omission preserves the conservative requester-session fallback. Seat and separation-of-duties authorization gates remain unchanged. This is runtime governance context, never portable template content."
  },
  runEventAnnotationNonFatal: {
    disposition: "runtime-only",
    reason: "The ApprovalDecided run event keeps the requester run's own actor/session binding and degrades to a recorded skip on the approval's metadata instead of rolling the decision back. Run events and approval metadata are governance audit history, which never becomes template content merely because it exists."
  }
} as const;

/** Current principal and lifetime decisions remain runtime approval governance. */
export const APPROVAL_CURRENT_AUTHORITY_SDK_IMPACT = {
  ownerCapabilities: ["kernel"] as const satisfies readonly SdkCapabilityKey[],
  disposition: "runtime-only",
  reason: "Approval decisions and expiry require current actor/project addressability, literal duty overrides and bounded canonical grant clocks with strict calendar-valid zoned ISO event and stored lifetime inputs. Known session rehomes defeat historical attribution, expiry receipts preserve foreign requester sessions only as metadata, human expiry excludes transport tickets, and validation hides foreign approvals. Existing builder signatures remain source compatible with optional current-session evidence. These repairs use existing approval/session fields and store operations; no portable resource, schema migration, template content or installer action is added."
} as const;

/** Same-change SDK-impact decisions for the cloud3 governance-contract cards (B-C3-*). */
export const GOVERNANCE_CONTRACTS_C3_SDK_IMPACT = {
  ownerCapabilities: ["kernel", "modes", "skills"] as const satisfies readonly SdkCapabilityKey[],
  lapsedPendingApprovalGrant: {
    disposition: "runtime-only",
    reason: "The shared decision planner refuses to GRANT a pending approval whose request lifetime has lapsed on the hub wall clock; a rejection stays available. DecideApprovalStoreInput, the approval resource kind and its columns are unchanged, and no SQL changes. Approval lifetimes are live governance state, never portable template content."
  },
  mcpSkillDoctorSessionCloseout: {
    disposition: "runtime-only",
    reason: "hub_skill_doctor accepts an optional sessionId and, for a session the authenticated actor provably owns, returns the read-time closeout facts with an explicit coverage statement. It is a public-surface schema addition over existing ledgers: no resource kind, store contract, manifest piece or installer action, and no rating or outcome row is inferred. Session audit history never becomes template content."
  },
  webOperatingModeGoverned: {
    disposition: "runtime-only",
    reason: "The web operating-mode panel changes a mode through the governed hub.set_mode / hub.clear_mode tools instead of a direct store write, and reports executed, needs_approval or blocked. The mode capability, its store contract and its portable manifest field are unchanged; the approval and its receipts are live authority, never template content."
  },
  templateModePrecondition: {
    disposition: "portable",
    reason: "policy.mode stays a portable manifest field with unchanged normalization, validation and serialization. Its installer semantics change: plan, install and upgrade verify that the mode already governs the target scope (established through the governed hub.set_mode path) and block otherwise; the installer no longer applies a mode, so AgentTemplateInstallStore drops applyMode. Uninstall never touched modes and still does not."
  }
} as const;

/** A template may turn a harness safety control on; it may not turn one off. */
export const TEMPLATE_HARNESS_SAFETY_CONTROLS_SDK_IMPACT = {
  ownerCapabilities: ["agentTemplates", "harness"] as const satisfies readonly SdkCapabilityKey[],
  disposition: "portable",
  reason: "harness.rules.requireHubForTools, requireReceipts and blockRawCredentials stay portable manifest fields with unchanged shape and serialization. Their accepted values narrow: manifest validation refuses false, so import rejects such a template. A version stored before the check is read with the control on at plan, install and upgrade, so no path layers false onto a harness profile; an owned profile an older install already wrote false into plans as drift. Operators still set these controls on their own profiles. No store method, resource kind or installer action changes."
} as const;

/** Same-change SDK-impact decision for the filesystem SessionStart injection budget. */
export const SESSION_START_INJECTION_BUDGET_SDK_IMPACT = {
  ownerCapabilities: ["harness", "hostHooks"] as const satisfies readonly SdkCapabilityKey[],
  hostRenderedInjectionBudget: {
    disposition: "runtime-only",
    reason: "Stable section ids, greedy budget selection, bootstrap reuse instructions, and per-render drop accounting describe host-rendered SessionStart transport state. They add no manifest field, durable resource, store contract, installer action, or portable template content."
  },
  injectionTrimMarker: {
    disposition: "runtime-only",
    reason: "The trim marker names the section ids one render dropped and the command that rehydrates them, so `bootstrap=complete` never reads as an empty operations queue. It is per-render honest-truncation copy over live host transport state — the same discipline diagnostics.trimmed.spineBlocks already carries on the structured frame — and adds no manifest field, durable resource, store contract, or installer action."
  },
  injectionBudgetKnob: {
    disposition: "runtime-only",
    reason: "frame.sessionStartInjectionMaxTokens promotes the previously hardcoded CLI ceiling to a workspace tuning knob through the existing override allowlist. Tuning overrides are live workspace configuration with their own governed write path; no new manifest piece, portable template content, or lifecycle action is introduced."
  }
} as const;

/**
 * Same-change SDK-impact decision for the web run-timeline actor-visibility contract (C7), plus
 * the FW-F2 follow-up that makes a targeted identity read — not the hydration window — the
 * authority behind its 403.
 */
export const RUN_TIMELINE_ACTOR_VISIBILITY_SDK_IMPACT = {
  ownerCapabilities: ["kernel", "workspaces"] as const satisfies readonly SdkCapabilityKey[],
  workspaceScopedByDefault: {
    disposition: "runtime-only",
    reason: "The web run-timeline read stops substituting the auth wall's resolved actorId for an absent client filter, bringing it onto the contract MCP and the CLI already implement (workspace-scoped, narrowed only on an explicit opt-in). RunReadModel.getRunTimeline's store contract, the run/run_event resource kinds, and every scope gate are unchanged; this is per-request read visibility on one surface, never portable template content."
  },
  requestedFilterValidation: {
    disposition: "runtime-only",
    reason: "A client-supplied actorId stays a filter REQUEST validated against the already-authorized workspace/project scope (403 otherwise), never an identity claim. It adds no manifest field, durable resource, installer action, or lifecycle surface — only an authorization decision made per web request."
  },
  targetedIdentityRead: {
    disposition: "runtime-only",
    reason: "WorkspaceRepository.readAgentIdentity is a REQUIRED targeted point read of one existing agent_identities row inside one workspace, added because dataset.actors is a newest-first REFRESH_ROW_WINDOW slice and therefore cannot answer an existence question — a seat older than the window drew the wall's 403 while its row existed. It is required rather than backend-optional precisely because an authorization decision must not degrade silently to the hydrated snapshot on a backend that lacks it. The method reads a row the schema already owns: no new table, column, resource kind, manifest piece, installer lifecycle action, or portable template content, and project scoping stays with the caller so the store never encodes a policy. Audit and identity history never become template content merely because a read can now reach them."
  }
} as const;

export const AUTHORIZATION_REFERENCE_POINT_READS_SDK_IMPACT = {
  ownerCapabilities: ["workspaces", "crew", "handoffs"] as const satisfies readonly SdkCapabilityKey[],
  scopedReferenceReads: {
    disposition: "runtime-only",
    reason: "Required workspace-keyed readSeatProfile and readAgentIdentity checks authorize existing seat-profile event and handoff writes without trusting windowed hydration. They add no table, column, resource kind, manifest content, installer action, or lifecycle surface; absent and foreign references share static refusals."
  },
  handoffCreationAuthority: {
    disposition: "runtime-only",
    reason: "Both handoff creation entry points require an active write-capable workspace caller before any target check or keyed read. Opening a durable cross-agent transfer is classified as write in the catalog and receipt, with approval required on the governed route. This tightens existing runtime authorization without adding a repository method, resource kind, manifest field, or portable template content."
  }
} as const;

/**
 * Same-change SDK-impact decision for the retrieval-authority split (F1/F2/F7).
 *
 * `retrieval.authorityContextEnabled` gated three semantically different mechanisms behind one
 * value, so the recorded conflict-family verdict could not attribute the regression to demotion
 * or to annotation. The knob is split into `retrieval.authorityDemotionEnabled` and
 * `retrieval.authorityAnnotationEnabled`, the old key survives as a compatibility alias, the
 * frame's answer-bearing retrieval evidence gains the authority marker the bulk collections
 * already had, and `RetrievalItem.asOf` carries the record's own date so the evidence line stops
 * degrading to "as of n/a" on crowded reads.
 */
export const RETRIEVAL_AUTHORITY_SPLIT_SDK_IMPACT = {
  ownerCapabilities: ["contextAssembler", "retrieval"] as const satisfies readonly SdkCapabilityKey[],
  authorityGateSplit: {
    disposition: "runtime-only",
    reason: "retrieval.authorityDemotionEnabled and retrieval.authorityAnnotationEnabled are workspace tuning knobs promoted through the existing override allowlist. Tuning overrides are live workspace configuration with their own governed write path; no manifest piece, durable resource kind, store contract, or installer lifecycle action changes."
  },
  deprecatedAliasCompatibility: {
    disposition: "runtime-only",
    reason: "retrieval.authorityContextEnabled stays registered and still implies BOTH successors whenever neither is explicitly set, so pinned bench arms and already-activated workspace tuning revisions keep their exact prior meaning. A resolved HubTuning carries no override provenance, so explicitness is read as differing from the registry default; an absent gate key in a partial tuning reads its registry default instead of throwing, which is what lets a tuning minted before the split resolve at all. The alias is live configuration compatibility, never portable template content."
  },
  authorityGateResolverExport: {
    disposition: "runtime-only",
    reason: "resolveAuthorityGates is re-exported from @serai/core so surfaces outside core that render or sweep authority (the L2 prompt capsule and knob sweep in apps/cli) read one gate semantic instead of re-deriving it from the deprecated alias. It is a pure function over live tuning configuration: no manifest piece, durable resource kind, store contract, or installer lifecycle action is involved, and nothing about it is installable template content."
  },
  retrievalEvidenceAuthorityMarker: {
    disposition: "runtime-only",
    reason: "The [authority: superseded] (confidence x) term on frame.retrieval.items is per-call presentation of one compiled response. It removes no candidate, mutates no durable row, and is absent unless the annotation knob is on. It also requires the bundle it renders to have been compiled with annotation on (ContextBundle.retiredSourceIds present): a frame whose tuning disagrees with its bundle's marks nothing rather than marking the metadata-only edges and silently missing every durable supersedes edge."
  },
  demotionIsARankingEdit: {
    disposition: "runtime-only",
    reason: "Authority demotion returns the ranking it was handed whenever no candidate carries authority state, and otherwise preserves rankRecords's exactPriority primary key for every row it did not demote. This is per-call ranking behaviour behind a workspace tuning knob: no manifest piece, durable resource kind, store contract, or installer lifecycle action changes, and a compiled ranking is runtime evidence that never becomes template content. DEFAULT_TUNING ranking is byte-identical before and after — the demotion gate is off by default, and the public bench corpus scores identically on the default and annotation arms."
  },
  inferredProvenanceNeverRanked: {
    disposition: "runtime-only",
    reason: "authorityScoreFactor carries no provenance: \"inferred\" leg. INV1 withholds inferred facts during record assembly and appendFact refuses to store one, so the multiplier was unreachable; admitting them as demoted-but-present would contradict the invariant and the public corpus scenario that labels the inferred row mustNotInclude. Removing dead ranking arithmetic changes no manifest piece, durable resource kind, store contract, or installer lifecycle action, and no measured arm moves."
  },
  searchableRecordsActorPrecondition: {
    disposition: "runtime-only",
    reason: "The actor precondition on audience-gated record assembly lives at the call sites, not inside buildSearchableRecords. buildRetrievalEmbeddingBackfillCandidates raises SearchableRecordsActorRequiredError because its enumeration is the truth an authoritativeSource repair GCs against, so a zero-candidate answer would delete the index; reads are already refused a level up by buildContextBundle's actor resolution; and the mem0 live-search arm keeps serving an actor-less frame as the documented skipped: missing-actor state. All three are per-call behaviour over an already-loaded dataset: no durable resource kind, store contract, manifest piece, or installer lifecycle action changes, and ContextBundleInput.actorId stays optional, so the public input contract is unchanged."
  },
  retrievalItemAsOf: {
    disposition: "runtime-only",
    reason: "RetrievalItem.asOf is a per-call projection of the searchable record's own validAt/createdAt onto one compiled retrieval response. It adds no durable resource kind, store contract, or manifest field, and older readers ignore it; retrieval responses are runtime evidence and never become template content. It is read into the frame evidence line and then stripped from frame.retrieval.items, so the frame contract and its token budget are unchanged. The projected shape is named FrameRetrievalItem = Omit<RetrievalItem, \"asOf\"> and the frame declares that type, so the strip is part of the compiled contract instead of a runtime-only invariant — still runtime-only for SDK purposes: no manifest piece or installer surface reads either type."
  }
} as const;

/**
 * skr-p0-0905 (2026-09-05) — the skill-system P0 wave from the model's-chair review
 * (reports/skill-system-review-0905/SYNTHESIS.md): skill hints carry a sanitized description,
 * matched terms and a token cost; lexical ranking is rarity- and field-weighted; a sessionless
 * closeout records `closeout-unavailable` instead of a no-skill verdict; bench fixtures are
 * excluded from skill telemetry; and a closeout rating on a shipped bundle skill adopts it as a
 * hub row under the same id `adopt-local-canonical` mints. Every piece is runtime-only.
 */
export const SKILL_SYSTEM_P0_SDK_IMPACT = {
  ownerCapabilities: ["skills", "contextAssembler", "harness"] as const satisfies readonly SdkCapabilityKey[],
  hintRenderContract: {
    disposition: "runtime-only",
    reason: "The hint line, the rarity-weighted lexical scorer and the cost-aware load-contract copy are per-call presentation of one compiled frame; the three new ContextFrameSkillDescriptor fields are optional projections of data the descriptor's source record already carries. No manifest field, resource kind, store contract or template content changes."
  },
  closeoutUnavailable: {
    disposition: "runtime-only",
    reason: "closeout-unavailable is a hook-receipt classification of a lane that could not rate skills; it writes no forge_action_events row (the PG enum is untouched), adds no lifecycle action, and the legacy no-session-scope sentence is reclassified at the CLI boundary. Nothing becomes template content."
  },
  benchTelemetryScope: {
    disposition: "runtime-only",
    reason: "isBenchSkillRecord filters bench fixtures out of skill aggregation, adoption, ranking and dashboard reads (includeBench opts back in) and the seeders stamp metadata.bench on rows they mint. It is read-side scoping over existing rows plus a provenance marker, not a new resource kind or manifest piece."
  },
  shippedSkillAdoption: {
    disposition: "runtime-only",
    reason: "A closeout rating on a shipped bundle skill adopts the byte-matching, trust-clean bundle file as a hub-provided skill row under the id adopt-local-canonical already mints, scoped to the closeout's workspace/project. The bundle itself is unchanged template content; the adoption is an idempotent runtime write over an existing lifecycle path."
  }
} as const;

/**
 * fu0905-G (2026-09-05) — the codex lane ladder becomes single-sourced: the quick tier drops its
 * separate model id and rides DEFAULT_CODEX_FLEET_MODEL at `low`, `metis` joins the other deep/gate
 * roles at `max`, the supervisor's over-spend warning reads the same ladder instead of a second
 * hand-written copy, and the CLI's L2 agent-under-test default IS the bench constant rather than a
 * duplicate literal. All of it is execution-host tuning; none of it is template content.
 */
export const CODEX_LANE_LADDER_SDK_IMPACT = {
  ownerCapabilities: ["delegation", "workflowTasks"] as const satisfies readonly SdkCapabilityKey[],
  singleSourcedRoleLadder: {
    disposition: "runtime-only",
    reason: "The role -> reasoning-effort ladder and the provider adapters derived from it are execution-host lane tuning, already classified runtime-only under FLEET_CONDUCTOR_RUNTIME_CEILING_SDK_IMPACT.laneProviderAdapters. fleetLaneRoleReasoningEffort only reads that ladder so the supervisor warning and the preset table cannot disagree; it adds no HubStore capability, resource kind, manifest piece, or installer lifecycle action, and a resolved adapter string is recorded as live task metadata rather than portable template state."
  },
  unifiedQuickTierModel: {
    disposition: "runtime-only",
    reason: "Retiring the quick tier's separate model id leaves one fleet model at four efforts. Persisted lane rows keep whatever adapter string they were minted with, so this changes what NEW lanes resolve, never a stored value; no serialization, validation, or template piece reads the model id."
  },
  sharedL2AgentDefault: {
    disposition: "runtime-only",
    reason: "The CLI's L2 agent-under-test default now imports L2_AGENT_DEFAULTS from @serai/bench instead of restating it, so one measurement harness cannot report two different reasoning efforts depending on which verb was called. It is measurement-run configuration recorded on run output, not a durable capability or portable template piece."
  }
} as const;

/**
 * FW-F3 (2026-09-05) — cross-run run-event paging.
 *
 * `listRunEventsFromDataset`, and therefore `HubStore.listRunEvents` on every backend plus the
 * `hub_list_run_events` MCP tool, still ordered a CROSS-RUN read by the per-run `sequence` and
 * took the first `limit` — the oldest slice of every run, the same class `buildRunTimeline`
 * already fixed. The read now shares that timeline's comparators and paging helper (newest-`limit`
 * at the head of the stream, forward from a cursor), and `ListRunEventsInput` gains `after`: a
 * `RunEventCursor` on the `(occurredAt, sequence, id)` triple the order is built from, so forward
 * paging across runs is expressible without gaps or duplicates at a tie.
 */
export const RUN_EVENT_CURSOR_PAGING_SDK_IMPACT = {
  ownerCapabilities: ["kernel"] as const satisfies readonly SdkCapabilityKey[],
  crossRunNewestPage: {
    disposition: "runtime-only",
    reason: "Ordering and window selection for one read of an existing resource kind. `runs` / `run_events` columns, the append path, per-run sequence assignment, and every scope gate are unchanged, and the within-run page a single-run caller already received is preserved byte for byte. No manifest piece, installer lifecycle action, or template content is involved: which slice of live audit history a query returns is runtime behavior and never becomes portable template content."
  },
  runEventCursor: {
    disposition: "runtime-only",
    reason: "`ListRunEventsInput.after` is an optional request parameter carrying the (occurredAt, sequence, id) triple of a row the caller already read back, not a durable resource, a stored cursor, or a new store contract method. It is compared with the comparator the page is sorted by, so it can only narrow a read that scope gates have already authorized; omitting it reproduces the previous head-of-stream behavior exactly, so existing callers and pinned SDK clients are unaffected."
  },
  mcpListRunEventsInput: {
    disposition: "runtime-only",
    reason: "hub_list_run_events gains an optional `after` object and returns `nextCursor` alongside the events it already returned. The tool name, its auth and scope gates, and the opt-in `filterActorId` narrowing knob are untouched, and an older client that sends neither field keeps working. MCP tool input schemas are runtime transport surface: they are not agent-template manifest pieces and no installer plan/apply/upgrade/uninstall path reads them."
  }
} as const;

/**
 * skr-p1-0905 (2026-09-06) — the skill-system P1 wave: mandatory skills get a canonical shape
 * (short contract body + references/), a self-enforcing body budget, one content digest with an
 * `x-serai:` provenance stamp on surface installs, the SessionStart prewarm line rendered through
 * the core hint renderer, MCP/skill-forge parity for the closeout contract, and a tracked install
 * set with an opt-in nested layout. Portable pieces name what still stands between them and the
 * vertical-pack e2e coverage the SDK gate expects (tracked as backlog SKR-26..29).
 */
export const SKILL_SYSTEM_P1_SDK_IMPACT = {
  ownerCapabilities: ["skills", "contextAssembler", "harness"] as const satisfies readonly SdkCapabilityKey[],
  skillShape: {
    disposition: "portable",
    reason: "serai-codex-fleet and serai-agent-bootstrap are template content; the restructure moves dated evidence into references/ support files that the package codec already carries. Shape guards (skill-doctrine-shape) pin the body budget and section order; no manifest field changes."
  },
  bodyBudget: {
    disposition: "portable",
    reason: "validateSkillPackage enforces warn 2000 / reject 5000 body tokens and frontmatter spec keys at authoring, validation and import entry points. The SSPP/1 decode path applies no content contract (existing packages keep decoding), the trust scan runs with contentContract:false, and only the bundle-canonical import path passes allowOversizedBundle. Vertical-pack e2e coverage of the escape is owed (SKR-26)."
  },
  digestUnification: {
    disposition: "runtime-only",
    reason: "canonicalLocalSkills, the import normalizer and the closeout overlay share one content digest helper; canonicalMatchesLocal can be true for the first time. No manifest or store contract changes; the fix is how existing bytes are compared."
  },
  provenanceStamp: {
    disposition: "portable",
    reason: "Surface installs written by the hub carry an x-serai frontmatter block (skillId, bundleVersion, contentSha, origin, status, trust, verifiedAt); the digest excludes exactly that block, and a forged or padded stamp cannot pass as identical. Bundle-canonical slugs are carved out until harness-manifest hashes the stamped bytes and reconcile/onboard write them (SKR-27)."
  },
  prewarmRender: {
    disposition: "runtime-only",
    reason: "The SessionStart prewarm line is per-call host injection rendered from already-hydrated skill records through the same sanitized single-line contract as the prompt-time block; slugs that are not canonical are dropped rather than re-spelled."
  },
  closeoutParity: {
    disposition: "runtime-only",
    reason: "hub_hook_event and hub skill-forge apply the same closeout-unavailable classification, reason floor and contradiction guard as CLI hook-stop through one core helper. No new resource kind or lifecycle action."
  },
  installLayout: {
    disposition: "portable",
    reason: "TOP_LEVEL_INSTALL_SKILLS and the explicit --skillLayout nested installer path change what hub connect writes to a surface; default flat is byte-identical to before. hub update and hub doctor follow the persisted layout; both explicit layouts are available."
  },
  trackedDoctrine: {
    disposition: "portable",
    reason: "fable-orchestration, serai-omp-fleet and serai-remote-codex become bundle skills under .agents/skills; serai-omp-fleet joins EXPECTED_SUBSKILLS and the router table, fable-orchestration is operator policy (OPERATOR_POLICY_SKILLS) and is never routed to."
  }
} as const;

/** P1X-7: bounded durable event reads serve cursors older than the hydrated head. */
export const DURABLE_RUN_EVENT_READ_SDK_IMPACT = {
  ownerCapabilities: ["kernel"] as const satisfies readonly SdkCapabilityKey[],
  scopedDurableEventReads: {
    disposition: "runtime-only",
    reason: "RunEventReadStore, refreshRunEventsForRead and resolveRunEventCursorForRead prepare live audit reads. Supabase refresh accepts existing run-event selectors and a scoped eventId point lookup, with filter-specific flight identity and bounded keyset paging. Complete local stores keep resolving from their history. No durable schema, template manifest, installer lifecycle or ownership changes."
  },
  cursorTransport: {
    disposition: "runtime-only",
    reason: "CLI --afterEvent and MCP after/nextCursor keep their current spelling and response shape; preparation now reaches events beyond the hydration window. Exact timestamp ordering and per-run sequence ordering remain the shared read contract."
  }
} as const;

/** REV-P7 B2: preserve scope metadata independently of the bounded event payload. */
export const DURABLE_RUN_EVENT_SCOPE_METADATA_SDK_IMPACT = {
  ownerCapabilities: ["kernel"] as const satisfies readonly SdkCapabilityKey[],
  scopeMetadata: {
    disposition: "runtime-only",
    reason: "getRunTimelineForRead and optional readRunEventScopeMetadata preserve CLI timeline counts, newest-scope cursors and truncation across bounded durable pages. They query existing audit rows without adding durable schema, template content or installer lifecycle. MCP keeps authenticated selector hydration and isolated read snapshots; refresh handles track the freshness projections they reuse."
  }
} as const;

/** SKR-27/28 completion (close-0909): host installs consume the existing skill package contract. */
export const SKILL_INSTALL_PROVENANCE_LAYOUT_SDK_IMPACT = {
  ownerCapabilities: ["skills", "harness"] as const satisfies readonly SdkCapabilityKey[],
  installedProvenance: {
    disposition: "runtime-only",
    reason: "Completes the shipped-bundle writer for the existing portable x-serai stamp. Host manifest hashes exclude recognized entrypoint provenance; support files retain their full content hashes. The local harness baseline and verification timestamps are runtime installation evidence, never template content. No new manifest field, resource kind, or store contract is introduced."
  },
  bidirectionalLayoutMigration: {
    disposition: "runtime-only",
    reason: "Connect, reconcile, doctor, and sync consume the existing flat/nested install set and persisted host preference. Migration verifies original package snapshots and exact canonical replacements before removing obsolete files. These host filesystem paths and compare-and-swap guards complete the SKR-28 runtime consumer; SDK package normalization, serialization, and portable ownership are unchanged."
  },
  localStampAuthority: {
    disposition: "runtime-only",
    reason: "Closeout adoption verifies a local body against the layout-correct shipped bundle and stores only canonical content. Editable installed stamps cannot supply hub row authority; there is no new lifecycle action or portable manifest piece."
  }
} as const;


export const MEMORY_EVIDENCE_DELIVERY_SDK_IMPACT = {
  ownerCapabilities: ["harness", "contextAssembler"] as const satisfies readonly SdkCapabilityKey[],
  filesystemMemoryDelivery: {
    disposition: "runtime-only",
    reason: "evidence-delivery.v1 projects admitted memory item source/citation identities and final filesystem section admission onto existing hook-event and receipt metadata. An 8 KiB UTF-8 ledger bound and exact selected/delivered/dropped totals expose identity omissions and preview truncation; delivery does not assert usage. No resource kind, store contract, manifest piece, or installer lifecycle action is added."
  }
} as const;


export const CONTEXT_READ_RECIPE_SDK_IMPACT = {
  ownerCapabilities: ["contextAssembler", "harness"] as const satisfies readonly SdkCapabilityKey[],
  readRecipe: {
    disposition: "runtime-only",
    reason: "CLI snapshot hydration persists a bounded, expiring actor/project/surface/session/lifecycle read recipe and hashed source identities separately from contract suppression and optional full frames. Replay re-reads authoritative data, refuses conflicting or ambiguous inputs, and reports tuning/source drift. No source bodies, durable knowledge, HubStore capability, manifest piece, or installer lifecycle are introduced."
  }
} as const;


/**
 * Same-change SDK-impact decision for W-37-9: the L2 cell outcome now records
 * how much of the hub-arm capsule was retrieval-supplied versus runner-supplied.
 */
export const L2_SEED_DELIVERY_SDK_IMPACT = {
  ownerCapabilities: ["benchTrace"] as const satisfies readonly SdkCapabilityKey[],
  cellDeliveryAttribution: {
    disposition: "runtime-only",
    reason: "L2CellSeedDelivery persists raw-frame versus delivered-capsule retrieval quality and the runner-supplied seed counters onto an existing benchmark cell outcome. It is measurement telemetry about one live battery run, reported through the bench experiment-event sidecar that already carries that outcome. No resource kind, store contract, manifest piece, or installer lifecycle action is added, and an unmeasured cell omits the field rather than reporting a zero."
  },
  seedDeliveryLane: {
    disposition: "runtime-only",
    reason: "L2SeedDeliveryMode selects which capsule bytes a hubful bench cell reads: shipping (exactly the retrieved frame, the certifying default) or oracle-diagnostic (the runner-targeted seed append behind the named bench-l2 frame-report surface). It is per-run measurement configuration recorded on the run's own outcomes, not installable desired state, and it adds no HubStore capability, resource kind, manifest piece, or installer lifecycle action. The capsule integrity gate remains a gate in both lanes; only the two checks that asserted the seed rescue had succeeded become recorded outcomes under shipping."
  }
} as const;

/**
 * Same-change SDK-impact decision for HUBREV-P1: the L2 hub arm reads the shipping
 * SessionStart render, runs are labelled certifying or exploratory under a named
 * protocol, and every cell records the prompt size its agent actually received.
 */
export const L2_SHIPPING_RENDER_SDK_IMPACT = {
  ownerCapabilities: ["benchTrace", "harness"] as const satisfies readonly SdkCapabilityKey[],
  sessionStartHarnessPreview: {
    disposition: "runtime-only",
    reason: "`session-start --harness --harnessPreview` runs the installed SessionStart hook's own adapter and handler with every write skipped (no hook event, receipt, exposures, skill view marks, session intent, traces, caches, mirror, sync daemon, or harness self-update) and prints the same hook envelope; SERAI_HARNESS_PREVIEW_OUT optionally receives the handler's structured result. It is a read-only view of an existing render: no new resource kind, store contract, manifest piece, HubStore capability, or installer lifecycle action, and installed hooks never pass the flag."
  },
  capsuleRenderer: {
    disposition: "runtime-only",
    reason: "L2CapsuleRenderer selects whether a hubful bench cell reads the shipping SessionStart injection (the certifying default) or the runner-capsule layout. It is per-run measurement configuration recorded on the run's own outcomes, not portable desired state, and adds no resource kind, manifest piece, or installer lifecycle action. The default harness profile bench-l2 seed writes on its own bench workspaces (the one `hub mode` creates) reuses the existing profile record so the SessionStart hook governs them; it is bench fixture state, never template content."
  },
  promptDeliveryAndLiftCertification: {
    disposition: "runtime-only",
    reason: "L2CellPromptDelivery sizes each cell's first-turn prompt at the adapter boundary, with the SessionStart outcome, hook wall time and adapter-append size behind it, and rides the existing bench experiment-event metadata; deliveredContext and liftCertification are report projections over those outcomes. Evaluation history never becomes template content, and the lift certificate authorizes no promotion or activation."
  }
} as const;


/** Runner presentation fidelity is evaluation telemetry, never portable configuration. */
export const CONTEXT_DELIVERY_PRESENTATION_SDK_IMPACT = {
  ownerCapabilities: ["benchTrace"] as const satisfies readonly SdkCapabilityKey[],
  capsulePresentationFidelity: {
    disposition: "runtime-only",
    reason: "Frame-authored retrieval preambles and final runner-capsule byte/token diagnostics describe one benchmark delivery. Presentation integrity and seeds appended after abstention are recorded outcomes, not host-consumption proof. Existing experiment-event metadata carries the cell attribution; no capability, resource kind, manifest piece, or installer lifecycle is added."
  },
  implicitPurposeBudget: {
    disposition: "runtime-only",
    reason: "The default-off frame.implicitPurposeBudgetEnabled tuning knob selects existing boot-sized budgets only for purposeless automatic frames without explicit includes. Explicit section/resource reads, purposes, and caps retain their existing behavior. It is runtime frame compilation tuning, not a new portable manifest piece or installer lifecycle."
  }
} as const;

export const SKILL_BODY_EVIDENCE_SDK_IMPACT = {
  ownerCapabilities: ["skills"] as const satisfies readonly SdkCapabilityKey[],
  bodyBoundAttribution: {
    disposition: "runtime-only",
    reason: "Existing skill attribution metadata binds exact UTF-8 authored-body digests to load, application and cited-outcome events. Serve identities are revision-aware; only current-body positive evidence qualifies, while validated v2 adverse history remains separately labelled. Unbound history is not backfilled into proof. No new durable table, template field, transport input, publisher or activation authority is introduced."
  }
} as const;

/**
 * DEC0924-C-NEW-2 / HUBREV-P5 (wave-vq-0924): the observed Stop closeout writes labeled evidence
 * rows again, and every closeout/rating evidence row says which channel produced it.
 */
export const SKILL_EVIDENCE_KIND_SDK_IMPACT = {
  ownerCapabilities: ["skills", "harness"] as const satisfies readonly SdkCapabilityKey[],
  observedCloseoutEvidence: {
    disposition: "runtime-only",
    reason: "An observed Stop/PreCompact closeout now appends at most one application and one verdict-free verified_outcome row per session, actor and skill into the existing skill_attribution_events ledger, labeled evidenceKind observed under evidence model closeout-observed.v1. It uses existing enum values (hook_observed_load, hook_event, neutral), adds no table, column or enum value and needs no migration. It is session audit history, never template content, and never a rating: no skill_outcome_events row, no usage counter, no promotion or gardener input. Each row's id derives from the evidence model, kind, session, actor and skill alone (LOADREG-F9), not from the fact timestamps its sourceHash still folds in, so a later Stop's duplicate collapses onto the same id; a session that spans the deploy of that id change may carry one duplicate pair."
  },
  evidenceKindLabels: {
    disposition: "runtime-only",
    reason: "metadata.evidenceKind (observed, self_reported, explicit_rating) on application and verified_outcome rows lets the adoption readout, the promotion projection and later A135 measurement weight or ignore each channel; an agent verdict supersedes an observed row for the same session and skill. It is a label on existing runtime rows plus a read-side split, with no manifest piece, store contract or installer lifecycle action."
  },
  selfReportedV2Stamp: {
    disposition: "runtime-only",
    reason: "Self-reported outcome rows now carry evidenceModel v2 and the authored-body digest like every other post-2026-07-11 outcome, so they stop looking like quarantined legacy rows. The stamp grants no promotion authority: the projection still requires a receipt-linked promotable class. Metadata is outside the sourceHash, so no replayed row changes identity and nothing is backfilled."
  }
} as const;

export const SKILL_REPAIR_CONFIRMATION_ASK_SDK_IMPACT = {
  ownerCapabilities: ["skills", "harness"] as const satisfies readonly SdkCapabilityKey[],
  stopRepairConfirmationAsk: {
    disposition: "runtime-only",
    reason: "The Stop closeout reminder may carry one optional line per skill asking for a helped, neutral, misled or stale verdict on a skill the gardener repaired and awaits ratings on, only when the hub observed governed work after the load, at most once per session and skill, never under enforcement off and never as a block. The once-per-session-and-skill bound is a skillRepairConfirmationAsked key on the existing hook_events metadata of the Stop that delivered it, carried across hook processes by the local mirror's closeout point read and a drain-preserved mirror sidecar file. The ask stops after two ignored asks per actor, skill and repair (B-SKILLEV-ASK-CAP): the per-actor ask history is a repairConfirmationAsks key in the existing skill usage metadata jsonb, written with the Stop's closeout unit and reset by a new repair key: no table, column, enum value or migration, no manifest piece and no installer action. It is session audit history, never template content."
  }
} as const;

/**
 * LOAD-REGRESSION-0925 F2: the observed Stop/PreCompact closeout on the local hook mirror reads this
 * session's rows from the pending outbox and a drain-preserved sidecar, not from the lagging
 * snapshot alone.
 */
export const SESSION_CLOSEOUT_OVERLAY_SDK_IMPACT = {
  ownerCapabilities: ["skills", "harness"] as const satisfies readonly SdkCapabilityKey[],
  observedCloseoutOverlay: {
    disposition: "runtime-only",
    reason: "A Stop or PreCompact closeout on a lagging store unions the session's rows held outside its snapshot (a newer snapshot generation, the drain sidecar, the pending outbox) into the observed-evidence read, and writes observed application and verified_outcome rows only when that read proves complete coverage; the persist spine drops them from any lagging-store closeout evaluated without it. The optional readSessionCloseoutOverlay store read exists only on the local mirror; every other store keeps its snapshot as the authority. No table, column, enum value, migration, manifest piece or installer action."
  },
  mirrorSessionRowsSidecar: {
    disposition: "runtime-only",
    reason: "The mirror drain copies the closeout-relevant session rows of each batch it did not dead-letter (work hook events, load reports, receipts, attribution and outcome rows, projected to the fields the closeout reads) into closeout-session-rows.json under the closeout evidence lock before it advances the high-water mark, with a seq watermark so a drain by an older build reads as a coverage gap. Snapshot publication, never the drain, prunes rows the durable candidate holds or that a drain-then-refresh publisher's cursor covers, and first re-checkpoints rows a stale candidate would hide. A write failure removes the file, so readers fail closed. It is a local cache file beside the existing closeout sidecars, never synced, never template content."
  }
} as const;

/**
 * LOAD-REGRESSION-0925 review F4: a sync daemon that booted on an older build keeps draining without
 * the closeout session-row sidecar, so every mirror closeout reads incomplete until it restarts.
 */
export const SYNC_DAEMON_BUILD_HANDOVER_SDK_IMPACT = {
  ownerCapabilities: ["kernel", "harness"] as const satisfies readonly SdkCapabilityKey[],
  daemonMirrorProtocol: {
    disposition: "runtime-only",
    reason: "The local sync-daemon pidfile gains mirrorProtocol (SYNC_DAEMON_MIRROR_PROTOCOL) and a diagnostic build stamp. A hook's ensureSyncDaemon replaces a live foreign holder below the current protocol through the existing wedge-replacement path, under its contained spawn limit and its cooldown, which is checked before the backend probe, and acts only if the pidfile still names that exact holder after the probe. The pidfile is a machine-local file under ~/.serai, never synced and never template content."
  },
  daemonBuildHandover: {
    disposition: "runtime-only",
    reason: "A running daemon compares a build stamp (a digest of the CLI's and core's built dist, source and manifests, never git state) after every cycle; once a changed stamp has held for the settle window it stops between cycles, releases the pidfile and spawns its successor through the contained spawn, and hub update restarts a live daemon whose protocol is older or whose recorded build differs, unless the process refuses daemon supervision. Process lifecycle only: no table, column, manifest piece, installer action or public input."
  }
} as const;

export const LOCAL_PATH_LOCK_SDK_IMPACT = {
  ownerCapabilities: ["kernel"] as const satisfies readonly SdkCapabilityKey[],
  localStorage: {
    disposition: "runtime-only",
    reason: "Shared local path locks retry only exclusive sentinel acquisition. Once acquired, the callback executes once; callback errors, including filesystem EEXIST, propagate after release. The async single-flight path also releases the sentinel if writing owner metadata fails. This is not rollback of prior callback effects or a redesign of stale-lock reclamation. No portable template, durable schema or public input changes."
  }
} as const;


export const SKILL_RATING_DROUGHT_SDK_IMPACT = {
  ownerCapabilities: ["skills"] as const satisfies readonly SdkCapabilityKey[],
  skillDoctorRatingDrought: {
    disposition: "runtime-only",
    reason: "CLI hub skill doctor and MCP hub_skill_doctor share a ratingDrought read (assessSkillRatingDrought): drought when a repair the gardener is waiting to confirm is at least 7 days old and got no skill_outcome_events rating for its skill in 7 days, idle when no repair awaits, unknown when the snapshot is degraded, outcome events are not loaded or the rating window does not reach back far enough. Same-slug in-workspace sibling ratings count for the repaired skill. The optional runtime-only countSkillRatingsSince read supplies bounded server counts for up to 20 sibling ids when only the hydrated window is incomplete; missing counts or failures remain unknown. It reads the hydrated snapshot, writes nothing beyond the doctor's existing read receipt (whose output hash covers the verdict, not the window start), and adds no table, column, manifest piece or installer action."
  }
} as const;

export const JSONL_TAIL_INTEGRITY_SDK_IMPACT = {
  ownerCapabilities: ["kernel"] as const satisfies readonly SdkCapabilityKey[],
  localStorage: {
    disposition: "runtime-only",
    reason: "Before appending under the write lock, the main JSONL journal and bench/tuning sidecars preserve a complete final record by adding its missing newline, or truncate only an incomplete final JSON record. Replay callback failures propagate instead of being classified as torn JSON. Malformed interior records remain errors. This does not make multi-record or cross-file writes crash-atomic. No portable template, durable schema or public input changes."
  }
} as const;


export const JSONL_TUNING_SERIALIZATION_SDK_IMPACT = {
  ownerCapabilities: ["kernel"] as const satisfies readonly SdkCapabilityKey[],
  localStorage: {
    disposition: "runtime-only",
    reason: "JSONL tuning proposals and activations hold the main journal lock followed by the tuning sidecar lock across refresh, synchronous validation, revision allocation, superseding and append. Overlapping writers observe the preceding mutation before selecting revisions or active state, including approval changes in the main journal. This prevents duplicate revision allocation and concurrent active revisions; it does not establish a crash transaction across the two files. No portable template, durable schema or public input changes."
  }
} as const;


/** Supabase approval decisions and their audit evidence share one commit boundary. */
export const ATOMIC_APPROVAL_DECISION_SDK_IMPACT = {
  ownerCapabilities: ["kernel"] as const satisfies readonly SdkCapabilityKey[],
  approvalDecisionReceipt: {
    disposition: "runtime-only",
    reason: "Atomic Supabase decision/receipt persistence changes runtime authority and audit consistency. Existing approval and receipt contracts remain unchanged; no template content or installer lifecycle is added."
  }
} as const;

export const SELF_IMPROVE_REVIEW_CONTEXT_SDK_IMPACT = {
  ownerCapabilities: ["kernel"] as const satisfies readonly SdkCapabilityKey[],
  originalReviewRequirements: {
    disposition: "runtime-only",
    reason: "The nightly fleet reviewer receives the original selector brief and normalized lane boundaries in its prompt. Existing task/head/evidence approval checks are unchanged; no new durable schema, public input or portable template capability."
  }
} as const;

/** Local process startup observation does not change portable fleet templates. */
export const FLEET_STARTUP_OBSERVATION_SDK_IMPACT = {
  ownerCapabilities: ["fleet"],
  disposition: {
    classification: "runtime-only",
    reason: "Observe local startup exits and exact ownership through the readiness window; distinguish zombie-only groups from living descendants. No durable schema or template change."
  }
} as const;

/** Nightly acceptance coverage is a program contract, not a stored template migration. */
export const SELF_IMPROVE_ACCEPTANCE_REVIEW_SDK_IMPACT = {
  ownerCapabilities: ["kernel"] as const satisfies readonly SdkCapabilityKey[],
  acceptanceCoverage: {
    disposition: "runtime-only",
    reason: "Fleet lane results optionally expose canonical acceptanceReviews for program validation; nightly selection requires acceptanceCriteria and exact passing criterion coverage before integration. Other programs retain their existing review contracts. No database migration."
  }
} as const;

/**
 * gptpro-0916 W-36-17 — retrieval-index maintenance moves off the context read.
 *
 * The repair/GC pass over the embedding_* tables was awaited on every context read and throttled
 * only by a map on the store INSTANCE, which is empty in every fresh CLI process and in apps/web's
 * per-request runtime store. The pass becomes a job hosted by the sync-daemon cycle, and its
 * completion stamp becomes durable so the window survives the process. A new durable relation is
 * exactly the kind of change this ledger exists to classify, so it is classified explicitly rather
 * than left implicit.
 */
export const RETRIEVAL_MAINTENANCE_OFFLOAD_SDK_IMPACT = {
  ownerCapabilities: ["retrieval", "contextAssembler"] as const satisfies readonly SdkCapabilityKey[],
  durableMaintenanceStamp: {
    disposition: "runtime-only",
    reason: "retrieval_maintenance_state holds one completed_at per (workspace, project, job): when a scope's index was last reconciled on THIS deployment. It is derived operational bookkeeping about a background job, not knowledge and not configuration — replaying it into another workspace would assert maintenance that never ran there, and an installer that owned it could suppress a real repair. It adds no manifest piece, no resource kind, no installer lifecycle action, and no HubStore capability beyond the store's own `runRetrievalMaintenance` host entrypoint and its read-only `retrievalMaintenanceDue` health check (an explicit status request; it never repairs, reports an unreadable stamp as stamp_unreadable, and accepts an optional abort signal for both of its reads). Context reads never repair; the sync daemon owns maintenance. Runtime and audit history never become template content merely because they are now durable."
  },
  readPathStalenessCheck: {
    disposition: "runtime-only",
    reason: "Context reads query the existing index without repair, including when the host stamp is absent, unreadable or stale. The bundle checks a memoized stamp after the RPC and reports maintenanceDue in retrieval/frame diagnostics, including HTTP MCP; a latency-critical frame read skips the check and reports not_checked, so no maintenance IO rides the frame deadline. The sync daemon owns maintenance for each identity and publishes completion stamps. Retrieval citations, budget and RPC degrade-to-lexical semantics remain unchanged; a missing host can leave semantic results stale until maintenance runs. The retired readEnsureIntervalMs knob remains accepted as a no-op for stored overrides. This runtime behavior adds no template content."
  },
  maintenanceJobHost: {
    disposition: "runtime-only",
    reason: "SupabaseHubStore.runRetrievalMaintenance and the sync-daemon's per-binding runner relocate WHERE existing work executes. The repair/GC semantics, the opportunistic repair limit, eager write-time document indexing, and the freshness/version requirements are unchanged, so no portable capability gains or loses behaviour. The runner refuses to exist without a host actor rather than enumerating zero audience-gated records and silently repairing nothing. It enumerates distinct host actor/surface identities (at most 16 per cycle, with logged skips) and hashes each identity into the existing job discriminator; stamps are never shared across audiences."
  }
} as const;

/**
 * HUBREV-P9 valve 1 (2026-09-24, HUBREV-D3): a bounded, rollup-free retention item for raw
 * `bench_latency_spans` in the frozen janitor plan, backed by an optional Supabase-store capability
 * the janitor probes for. It changes how one live installation spends its database; it declares
 * no tenant state.
 */
export const HUBREV_P9_BENCH_SPAN_RETENTION_SDK_IMPACT = {
  ownerCapabilities: ["dataLifecycle"] as const satisfies readonly SdkCapabilityKey[],
  benchSpanRetention: {
    disposition: "runtime-only",
    reason: "The expire-raw-bench-window plan item, its frozen selector, per-run cap and pacing (time budget, request interval, also read from the janitor schedule row's input), apply receipts and lifecycle.bench_span_retention metrics are live scoped lifecycle evidence of one installation. The count/list/delete methods are a backend-optional SupabaseHubStore capability probed by the janitor, not part of the portable repository contract, so no manifest piece, resource kind or installer action changes. Scheduled apply also accepts a trusted runtime claim deadline, stops new work at that deadline, and records lease-deadline/partial outcomes without canceling dispatched writes. These host timing and admission controls do not become template content."
  }
} as const;

/**
 * HUBREV-P9 valve 2 (2026-09-24, HUBREV-D3): background embedding of tool receipts and hook
 * events is held behind a class-S tuning cap that ships at 0. It bounds how much derived index one live
 * installation writes; it declares no tenant state.
 */
export const HUBREV_P9_RECEIPT_CHAT_HOLD_SDK_IMPACT = {
  ownerCapabilities: ["retrieval"] as const satisfies readonly SdkCapabilityKey[],
  receiptChatEmbeddingHold: {
    disposition: "runtime-only",
    reason: "retrieval.receiptChatRepairLimit is a class-S, non-overridable default in the system tuning registry. It caps what the maintenance job embeds for the tool-receipt and hook-event record families; it is not workspace configuration, adds no store capability or resource kind, and never becomes template content."
  }
} as const;

/**
 * gptpro-0916 / issue 37 (2026-09-16) — L2 contrast honesty.
 *
 * `L2RunReport` gains a `candidateVsOff` arm contrast so a candidate is measured against
 * "no hub at all" and not only against the incumbent it would replace. The frozen
 * promotion constants and the U equation are numerically unchanged: the new term reuses
 * `L2_PROMOTION_RULE.minDeltaSuccessPp`.
 */
export const L2_CONTRAST_HONESTY_SDK_IMPACT = {
  ownerCapabilities: ["benchTrace", "diagnosticsReadModel"] as const satisfies readonly SdkCapabilityKey[],
  absoluteReferenceContrast: {
    disposition: "runtime-only",
    reason: "candidateVsOff is a third pairwise contrast computed from cells a run already produced, plus one additional eligibility term over the existing frozen tolerance. It adds no resource kind, store contract, manifest piece, or installer lifecycle action; its diagnostic measurement key stays outside SYSTEM_EVAL_SPEC with no floor or composite weight, and a benchmark verdict over live runs is evaluation history that never becomes portable template content."
  },
  cacheAttributionMetadata: {
    disposition: "runtime-only",
    reason: "ktokInjectedFirstSeen/ktokInjectedRepeated rename the existing token split and keep ktokInjectedUncached/ktokInjectedCached as byte-identical derived aliases, so the frozen U weights and every stored number are unchanged; cacheAttribution is an honesty label on how that split was classified. It is measurement provenance on a benchmark run — no resource kind, store contract, manifest piece, or installer lifecycle action — and a report field that records how a token was priced is evaluation telemetry, never portable desired state."
  }
} as const;

/** L2 outcome sidecars analyze saved evidence without authorizing a runtime change. */
export const L2_OUTCOME_ANALYSIS_SDK_IMPACT = {
  ownerCapabilities: ["benchTrace", "diagnosticsReadModel"] as const satisfies readonly SdkCapabilityKey[],
  savedRunOutcomeAnalysis: {
    disposition: "runtime-only",
    reason: "serai.l2.outcome-analysis.v1 and the offline bench:l2:analyze command decompose existing L2 cells by declared coverage, bound infrastructure/usage missingness, and report observed-cost Pareto and valuation sensitivity. They are diagnostic evaluation history with no store methods, resource kinds, portable manifest pieces or installer lifecycle actions. The sidecar never executes an agent, rewrites its source report, feeds SystemEval, changes frozen U, or authorizes certification or promotion."
  }
} as const;

/** Offline performance release policy changes process status, not template content. */
export const PERF_RELEASE_GATE_SDK_IMPACT = {
  ownerCapabilities: ["benchTrace"] as const satisfies readonly SdkCapabilityKey[],
  releaseQualification: {
    disposition: "runtime-only",
    reason: "The perf CLI gate and compare --require-release consume the existing releaseQualified verdict: accepted progress with unpaid ceiling debt exits 3. Ordinary compare preserves its optimization-loop exits. These filesystem evaluation controls add no resource kind, store contract, portable manifest field, installer lifecycle action, or capture/verdict schema field."
  }
} as const;

/**
 * honest-0921 / JEVSYNC-BUG1 (2026-09-21) — the receipt hash gets a canonical timestamp domain.
 *
 * `hashReceipt` is sha256 over the whole receipt, so the BYTES of `startedAt`/`completedAt` were
 * part of the hash while the durable backend refused to return the bytes a writer sent: PostgREST
 * renders a `timestamptz` as `…+00:00` with trailing fractional zeros trimmed. Every
 * post-hydration recomputation was therefore false on production, and tool-catalog reconcile
 * refused its own attempt receipt. The fix defines the hash over ONE canonical spelling
 * (`canonicalReceiptTimestamp`) applied at mint, at write and at hydration.
 */
export const RECEIPT_HASH_CANONICAL_TIMESTAMP_SDK_IMPACT = {
  ownerCapabilities: ["kernel"] as const satisfies readonly SdkCapabilityKey[],
  canonicalTimestampDomain: {
    disposition: "runtime-only",
    reason: "canonicalReceiptTimestamp fixes the ENCODING a receipt hash is taken over — UTC, millisecond precision, trailing Z — so one instant has exactly one hashed spelling across every backend. It adds no resource kind, no manifest piece, no installer lifecycle action and no new HubStore method; the ToolCallReceipt shape, the chain fields and the SQL allocator's parameters are byte-for-byte unchanged. A receipt ledger is audit history that never becomes portable template content, so the rule travels with the runtime that writes it, not with an installable package."
  },
  strictVerification: {
    disposition: "runtime-only",
    reason: "Verification stays strict: exactly one normalization, never a search across spellings, so a receipt whose hash was taken over a non-canonical string remains legacy-unverifiable rather than silently accepted, and a rewritten INSTANT (not merely a rewritten spelling) still fails the hash. Nothing loosens tamper evidence and no verifier gains a fallback path."
  }
} as const;

/** Offline bench observations and proposals carry no deployment authority. */
export const OFFLINE_BENCH_ADMISSION_PROPOSALS_SDK_IMPACT = {
  ownerCapabilities: ["harness"] as const satisfies readonly SdkCapabilityKey[],
  offlineEvidence: {
    disposition: "runtime-only",
    reason: "Readiness admission, per-arm quality hashes and bounded candidate queues are local developer evidence. They neither authorize promotion nor add portable template content, a durable store contract or an installer lifecycle action. Candidate manifests retain their existing input schema."
  }
} as const;

/**
 * honest-0921 / L4 (2026-09-21) — recovering server-refused dead letters.
 *
 * `hub cache redrive-dlq` gains `--requeueRefused`, `--errorContains` and a `--limit` batch
 * ceiling, refuses to re-queue past the outbox byte cap, and stops archiving lines it did not
 * consume (`archived`/`retained` are now reported separately). Every one of those moves operates
 * on one machine's cache directory.
 */
export const REFUSED_DLQ_REDRIVE_SDK_IMPACT = {
  ownerCapabilities: ["harness"] as const satisfies readonly SdkCapabilityKey[],
  namedRefusalReplay: {
    disposition: "runtime-only",
    reason: "A dead letter, its recorded error text, the drain high-water mark and the outbox byte cap are host-local queue state produced by one installation's failed pushes. Re-queuing them mints fresh local sequences for records the durable store already dedupes by natural key; it adds no resource kind, store contract, manifest piece or installer lifecycle action. Exporting the refusal needle a single operator typed would describe one server's past defect, never portable desired state."
  },
  retentionAccounting: {
    disposition: "runtime-only",
    reason: "Splitting the result into archived and retained corrects local recovery bookkeeping: a line the re-drive did not consume stays the operator's only surviving copy instead of moving into a .redriven-* file no code path reads. This is CLI read-out honesty over machine-local files, not a durable capability, and the outbox headroom refusal is a host disk-budget guard rather than a governed limit."
  }
} as const;

/**
 * autoskill-0912 / W4D-2 (2026-09-22) — the skill embedding-space pin reaches the package barrel.
 *
 * `PINNED_SKILL_EMBEDDING_SPACE` and `resolveSkillForgeEmbeddingSpace` were exported by
 * `skill-forge/prepare-embeddings.ts` and `skill-forge/embeddings.ts` but not by the `@serai/core`
 * barrel, so the live attestation script reached them through a relative deep import into
 * `dist/skill-forge/` — a subpath the package `exports` map does not publish. A consumer outside
 * this tree had to restate the four-field tuple instead, which is precisely the drift the
 * attestation exists to detect.
 */
export const SKILL_EMBEDDING_SPACE_PIN_SDK_IMPACT = {
  ownerCapabilities: ["skills"] as const satisfies readonly SdkCapabilityKey[],
  barrelPublication: {
    disposition: "runtime-only",
    reason: "Publishing PINNED_SKILL_EMBEDDING_SPACE and resolveSkillForgeEmbeddingSpace on the barrel moves an already-exported constant and an already-exported pure resolver onto the published import path; it adds no resource kind, store contract, manifest piece or installer lifecycle action, and changes no stored bytes. The pin names the space live vectors are ALREADY in — it is a deployment fact about one installation's rows, not portable desired state a template could carry, so an installed pack must never ship it."
  },
  advisoryOnly: {
    disposition: "runtime-only",
    reason: "resolveSkillForgeEmbeddingSpace never throws, needs no credential and makes no network call, and the spaceMismatch it produces rides along on the skill-find plan as an advisory that nothing ranks on. Making it importable therefore grants no new authority: it cannot refuse a query, re-embed a row or change a retrieval verdict, so no installer lifecycle action or approval gate hangs off it."
  }
} as const;

/**
 * opusclean-0922 / L5 round 2 (2026-09-22) — the two fail-closed defaults behind the skill verbs.
 *
 * `classifySkillPublicationStatus` ended in a bare `return "published"`, so a status neither SEC-05A
 * reader recognised was served and named by default; it is now a total
 * `satisfies Record<SkillStatus, …>` map whose unknown answer is `undefined`. `saveSkillBody`
 * guarded with `!gate.allowed && gate.refusal`, so a rung refusing without naming itself fell
 * through into the write; `SkillBodyGateResult` is now a discriminated union whose refusing branch
 * requires the refusal, with `resolveSkillBodyGateRefusal` for the cast path.
 */
export const SKILL_VERB_FAIL_CLOSED_SDK_IMPACT = {
  ownerCapabilities: ["skills"] as const satisfies readonly SdkCapabilityKey[],
  statusClassification: {
    disposition: "runtime-only",
    reason: "SKILL_PUBLICATION_STATUS_CLASSES is a pure derivation over the existing SkillStatus enum: it stores nothing, changes no stored bytes, and adds no resource kind, store contract, manifest piece or installer lifecycle action. What it changes is the DEFAULT — an unrecognised status now classifies as undefined and both readers fall through to their ownership check, so a status a template could never carry cannot publish a body either."
  },
  gateRefusalShape: {
    disposition: "runtime-only",
    reason: "Narrowing SkillBodyGateResult into allowed/refused branches and publishing resolveSkillBodyGateRefusal tightens an already-exported in-process contract; no durable capability, resource kind, store contract or lifecycle action moves, and SkillSaveResult is unchanged. The authority it adds is negative: a gate that refuses without naming its rung can no longer be read as consent by the writer."
  },
  typedRefusals: {
    disposition: "runtime-only",
    reason: "SkillApprovalRefusalError and SkillImprovementRefusalError give two already-exported functions' deliberate refusals a class, a stable code and hub-authored publicMessage copy; message text is unchanged for the CLI, MCP and receipts. No durable record, resource kind, store contract, manifest piece or installer lifecycle action changes. The web boundary classifies by type and marks only these errorOrigin intentional; every other exception at those catch sites is a backend failure and is redacted, so an unknown error can no longer reach a client by not matching a keyword."
  }
} as const;

/** Local doctor projections over existing skill rows and host-command configuration. */
export const DOCTOR_LEGACY_ROW_AND_HOST_CONFIG_SDK_IMPACT = {
  ownerCapabilities: ["skills"] as const satisfies readonly SdkCapabilityKey[],
  advisories: {
    disposition: "runtime-only",
    reason: "hub doctor adds read-only advisory projections for existing skills whose slug is a reserved sub-verb and for group- or other-writable parent directories of the configured host-command file. It changes no loader error, authority decision, stored row, store contract, resource kind, manifest piece, installer action, CLI grammar or MCP schema."
  }
} as const;

/** Existing scratchpad read projection; no new persistence or template resource. */
export const SCRATCHPAD_ACTIVE_QUEUE_SDK_IMPACT = {
  ownerCapabilities: ["scratchpad"] as const satisfies readonly SdkCapabilityKey[],
  activeQueue: {
    disposition: "runtime-only",
    reason: "CLI, MCP and web lists default to open/triaged with explicit all-status history. Resolution removes a finding and its in-scope folded duplicates from the active projection; records, receipts and persisted statuses remain unchanged."
  }
} as const;

/**
 * adr-skill-body-ledger-v0 (2026-09-22/23; PR #39, version-ledger design, prland-0923) — every skill
 * body write recorded in the version ledger, and an approval-bound single-step rollback over it.
 *
 * No new relation or repository method: the recorder writes `resource_versions` through the
 * existing `appendResourceVersion` / `listResourceVersionHistory` contracts, and the rollback adds
 * one core operation over them. Classified explicitly because it changes what a durable ledger
 * holds and adds a lifecycle operation — exactly what this file exists to catch.
 */
export const SKILL_BODY_LEDGER_SDK_IMPACT = {
  ownerCapabilities: ["skills", "kernel"] as const satisfies readonly SdkCapabilityKey[],
  bodyWriteVersions: {
    disposition: "runtime-only",
    reason: "Recording saveSkillBody and sync-skills accept-local writes as skill resource versions (body, description, trigger, digest, writer tag, the writer's own receipt) is one workspace's edit history of its skills. It is audit history, and runtime or audit history never becomes template content merely because it is durable: a template installs skill bodies, never their revision history, and replaying versions into another workspace would assert edits that never happened there and hand its rollback bytes that workspace never held. It adds no relation, no resource kind (skill is already a versioned kind), no HubStore method, no manifest piece and no installer plan/apply/upgrade/uninstall ownership."
  },
  approvalBoundRollback: {
    disposition: "runtime-only",
    reason: "planSkillBodyRollback / applySkillBodyRollbackOnStore restore the newest recorded write's predecessor as a new revision of a skill already in the workspace, behind a one-shot approval bound to the plan hash. It operates on recorded history, not on desired state, so it is not a template lifecycle action (TEMPLATE_LIFECYCLE_ACTIONS installs templates; it never undoes a body edit), and its only surface is the CLI verb `hub skill rollback` (alias `hub skill-rollback`): a read-only plan by default, `--requestApproval` to mint a scoped, optionally expiring request whose input hash is the plan hash, and `--apply --approvalId` on the durable-mutation path, which forwards the plan to the same core checks and never supplies its own clock. Adding that caller changes no store contract, resource kind, manifest piece or installer lifecycle action, so the classification stays runtime-only. It has no MCP or web surface."
  }
} as const;

/**
 * prland-0922 / PR #40 (2026-09-22) — hub.record_fact validates supplied evidence before mutation.
 *
 * A supplied `sourceReceiptId` must name one executed, in-scope receipt the calling actor can read
 * and whose audience covers the fact (an unmarked receipt takes its own scope's audience); a
 * receipt past the hydration window is pulled in through the existing actor-scoped point read.
 * A malformed or future `validAt` and an explicitly empty optional field are refused, and conflict
 * clusters key on a JSON tuple instead of a `|`-joined string.
 */
export const FACT_EVIDENCE_SDK_IMPACT = {
  ownerCapabilities: ["memory"] as const satisfies readonly SdkCapabilityKey[],
  sourceReceiptPreconditions: {
    disposition: "runtime-only",
    reason: "hub.record_fact checks a supplied sourceReceiptId before it mints or supersedes anything: existence, executed status, workspace/project scope, the actor's existing read decision, and an audience that covers the fact, where an explicit receipt marking wins and an unmarked receipt takes its own scope's audience, the derivation memory evidence already uses. Failures ride the existing definitive no-effect envelope as typed codes. It adds no resource kind, required store method, manifest piece or installer lifecycle action: the out-of-window receipt load reuses the existing optional ensureScopedReceiptLoadedById read, the cited receipt's audience rows come through one new OPTIONAL SharingRepository point read, ensureResourceAudienceLoaded (workspace- and kind-scoped read scoping that windowed backends implement and complete snapshots omit), and a fact's receipt pointer is org-truth over audit history that never becomes portable template content."
  },
  validAtAndConflictKey: {
    disposition: "runtime-only",
    reason: "Refusing a validAt that is not an RFC 3339 date-time with a timezone or lies in the future, or an explicitly empty optional field, tightens the existing hub.record_fact input contract without changing the FactRecord shape; an accepted validAt is stored as its normalised UTC instant. The tuple conflict key only groups facts inside an in-process detection map, so no persisted identifier or hash changes. Neither is a durable capability or template content."
  }
} as const;

/**
 * issue-42 / PR #27 (2026-09-23) — the Jev typed-scorer substrate, admitted dark.
 *
 * One hosted numeric scorer (TypeSafe Jev, pinned jev-1.13.0) behind one workspace master opt-in,
 * every seam in shadow, fail-open to the incumbent. Every piece composes existing ledgers and
 * contracts; nothing here is portable template content, because consent to send material to an
 * outside vendor, the draws it produced and the key it used belong to one workspace's runtime.
 * See docs/architecture/adr-jev-typed-scorer-v1.md.
 */
export const JEV_SUBSTRATE_SDK_IMPACT = {
  ownerCapabilities: ["kernel", "harness", "secrets"] as const satisfies readonly JevSubstrateSdkOwnerCapability[],
  masterConsentRule: {
    disposition: "runtime-only",
    reason: "rules.jev lives on the workspace control profile (its one global all-surface harness profile), written only by setJevConsentOnStore under an owner/admin seat with a hub_jev_consent receipt and a harness-profile version. It needs no schema change and adds no resource kind. validateAgentTemplateManifest refuses harness.rules.jev, and template install, upgrade and uninstall carry a workspace's own value through unchanged, so an installed pack can never grant egress."
  },
  scorerLedgerRecords: {
    disposition: "runtime-only",
    reason: "A scored event writes at most one low-risk hub_jev_claim and one external hub_jev_draw into the existing WORM receipt ledger (manual receipts with the jev-substrate producer); nothing is written when no request can be composed, the daily budget is spent, the backend's ledger is only a window, consent admission fails, or the workspace holds no workspace-scoped key. They are audit history, never template content, and computeGovernanceRoi excludes both kinds so governed external-call counts and cost stay clean."
  },
  credentialReference: {
    disposition: "runtime-only",
    reason: "The key is held by reference ({{vault:JEV_API_KEY}}, a workspace-global secret) and resolved through resolveVaultCredentialReference, the one vault seam the external tool boundary also uses, inside the call deadline; an unresolved reference aborts before any HTTP. No secret value, env override or new store method exists."
  },
  servedContractDerivation: {
    disposition: "runtime-only",
    reason: "buildAgentFirstContract derives hubLlmExecutionMode, delegatedIntelligence, policy.hubExecutesLlmCalls and policy.mem0OnlyDelegatedIntelligence from the workspace consent in the dataset being served; with consent off the contract is byte-identical to the pre-Jev contract. A per-workspace runtime projection, not portable state. Public type change for SDK consumers: AgentFirstContract.policy.hubExecutesLlmCalls and policy.mem0OnlyDelegatedIntelligence widen from literals to boolean, DelegatedIntelligenceProvider widens to \"mem0\" | \"typesafe-jev\" and HubLlmExecutionMode to \"none\" | \"opt-in-shadow-numeric-scorer\", so code that pinned the old literals (for example const x: false = contract.policy.hubExecutesLlmCalls) must now narrow on the value."
  },
  hostSurfaces: {
    disposition: "runtime-only",
    reason: "`hub jev-consent status|on|off` (whose status reports whether this backend, ledger and key let the arm record) and the `hub receipts` shadow seam (run after the listing is printed, and leaving the arm's own rows out of it) are CLI surfaces over the kernel, harness and secrets capabilities, reached through the @serai/core/jev subpath; MCP and the web only read the flag. No MCP tool, web route, manifest piece or installer lifecycle action is added."
  },
  dailyDrawBudget: {
    disposition: "runtime-only",
    reason: "JEV_DAILY_DRAW_BUDGET bounds claims per workspace per UTC day as a code constant counted from the ledger in hand; a backend whose hydrated ledger is only a window fails closed. It is an egress and cost bound on one deployment, not a portable or user-facing control."
  }
} as const;

/**
 * Same-change SDK-impact decision for audience-marking completeness (PRLAND-0923-F10).
 *
 * Supabase hydrated `resource_scope_bindings` through the generic newest-first 1,000-row window,
 * and dual-read resolves an ABSENT marking to the resource's scope audience, which is wider than
 * seat-private: a private marking older than the window leaked its memory, document, skill or
 * receipt to every seat in scope. Markings are now paged in full up to REFRESH_MARKING_CEILING,
 * and the snapshot carries `resourceMarkingHorizons` so an absence it cannot vouch for resolves to
 * an owner-only UNKNOWN marking instead of the scope audience.
 */
export const AUDIENCE_MARKING_COMPLETENESS_SDK_IMPACT = {
  ownerCapabilities: ["sharing"] as const satisfies readonly SdkCapabilityKey[],
  markingHydration: {
    disposition: "runtime-only",
    reason: "The Supabase refresh reads the existing resource_scope_bindings rows newest-first up to a marking ceiling instead of the generic row window, and proves the read exhausted by an exact count on the first page rather than by a short page. Same table, same columns, same row mapping: no schema change, no new store method on the HubStore contract (the counted reader is internal to the Supabase backend), no resource kind, manifest piece or installer lifecycle action. It changes how much of an ACL table one refresh holds, never what a template carries."
  },
  gatedHydration: {
    disposition: "runtime-only",
    reason: "A sectioned Supabase refresh that hydrates documents, memory or skills also hydrates resourceAudience, and a refresh that reads no markings on a snapshot that never loaded them records the workspace unavailable. Hydration diets, facet names and the refresh contract are unchanged; this only decides which facets one refresh reads together."
  },
  completenessEvidence: {
    disposition: "runtime-only",
    reason: "HubDataset.resourceMarkingHorizons is hydration evidence (complete / truncated / unavailable per workspace) written only by the windowed Supabase refresh; complete-by-construction backends keep it empty, the JSONL journal never records it, and the hook mirror carries it only inside its cached snapshot of that refresh. It is a statement about one snapshot's completeness, not durable desired state, so it is never exported into a template, never installed, and never journaled as history."
  },
  failClosedResolution: {
    disposition: "runtime-only",
    reason: "resolveResourceMarking, findEffectiveResourceMarking and markingAbsenceIsConclusive take a ResourceMarkingSource that carries the evidence (a bare marking array is no longer accepted) and resolve an unprovable absence to an owner-only UNKNOWN marking (seat-private under a seat-private ceiling, no seat owner). For every kind the hub marks, the authority it adds is negative: a missing marking can narrow a read to the workspace owner but can never widen one past the real marking. Catalog and connection kinds, which no hub write path marks, keep their scope audience. No portable manifest piece changes."
  }
} as const;

/**
 * syncbloat-0923 — the daemon-mirrored local vector cache becomes a bounded-memory sharded store.
 *
 * `embeddings/vectors.json` was ONE JSON object that every sync-daemon pass and every CLI/MCP
 * context build read and parsed whole. At ~30k × 1536-dim vectors it sat a hair under V8's maximum
 * string length, every rewrite threw, the pass never advanced, and the daemon re-parsed ~535 MB
 * (~1.6 GB RSS) every two minutes. The cache is now a small manifest plus immutable float32 shards,
 * an attempt-cursor sidecar, a byte ceiling, and a one-time streamed migration of the legacy file.
 * That is a local store-contract change, so it is classified explicitly rather than left implicit.
 */
export const LOCAL_VECTOR_CACHE_SHARDS_SDK_IMPACT = {
  ownerCapabilities: ["retrieval"] as const satisfies readonly SdkCapabilityKey[],
  shardedVectorStore: {
    disposition: "runtime-only",
    reason: "The on-disk layout (manifest.json + shards/*.vec) is a host-local mirror of server-computed vectors keyed by the content-addressed embeddingInputHash. It is derived runtime data that one daemon rebuilds from embedding_all on any machine, so it is never template content: a pack that shipped it would carry another installation's vectors for rows that do not exist in the target workspace. No HubStore method, resource kind, manifest piece or installer lifecycle action changes; retrieval ranking and the SERAI_RETRIEVAL_LOCAL_VECTOR kill switch behave as before."
  },
  syncAttemptCursor: {
    disposition: "runtime-only",
    reason: "embeddings/sync-state.json records when this host last attempted a pull and how it ended, so a failed or partial pass backs off instead of re-running every cycle. It is scheduling bookkeeping about one host's daemon, not knowledge or configuration; replaying it elsewhere would suppress a pull that host never attempted."
  },
  byteCeiling: {
    disposition: "runtime-only",
    reason: "SERAI_EMBEDDING_CACHE_MAX_BYTES bounds the mirrored payload per host (default 2 GiB of float32). It is an operator resource limit on a local cache, read from the writer's process environment and recorded in that cache's manifest so readers agree with it (bounded by a fixed trust limit unless the reader's own environment is higher); it grants no authority, changes no stored hub state and has no portable counterpart."
  },
  legacyMigration: {
    disposition: "runtime-only",
    reason: "migrateLegacyEmbeddingCache converts a pre-existing vectors.json in bounded memory, resuming an interrupted conversion, and records the converted file (size + mtime) as the manifest's legacySource. Only the sync daemon, the singleton pidfile holder, removes the legacy file, and only once that record covers it, so a still-running pre-shard daemon never loses the file it reads. It moves bytes between two local formats of the same derived mirror; it creates no durable hub object and no installer step, and a template never carries either format or the coverage record."
  }
} as const;

/**
 * HUBREV-P4 (FE-S3a) — the hook diet. Per-event hook budgets written into the host hook config,
 * an in-process deadline in both hook entrypoints, SessionStart housekeeping moved to `hub
 * doctor`, a doctor hook-latency readout from host transcripts, the PreToolUse Coach cite cut,
 * and two SessionStart CPU cuts. Classified explicitly because the installed hook entries and the
 * doctor payload are public surfaces; none of it becomes template content.
 */
export const HOOK_DIET_SDK_IMPACT = {
  ownerCapabilities: ["harness", "hostHooks"] as const satisfies readonly SdkCapabilityKey[],
  hostHookTimeouts: {
    disposition: "runtime-only",
    reason: "CANONICAL_HOOKS now carries a per-event host `timeout` for Claude Code entries (Codex entries carry none, because Codex hashes the timeout into each hook's trust identity). The entries are installer-owned host wiring in ~/.claude/settings.json, reconciled by `hub update`; they are execution-host configuration, not portable template content, and add no resource kind, store contract or manifest piece."
  },
  inProcessHookDeadline: {
    disposition: "runtime-only",
    reason: "Both hook entrypoints race each fire against its event budget, counted from process start, and degrade by the existing posture contract (fail-open advisory context, the internal-error decision for PreToolUse, deny for PermissionRequest, a bootstrap-incomplete line for SessionStart). A fire that has started a governed auto-invoke is never answered by the deadline: the auto-invoke wait is capped inside it and its own envelope renders. A fired deadline appends one line to a host-local ledger. Per-process scheduling and host-local telemetry exhaust are runtime history, never template content."
  },
  sessionStartHousekeepingToDoctor: {
    disposition: "runtime-only",
    reason: "The SessionStart harness self-update report and the Hermes pending-outbox line leave the injection (at most one pointer line remains when someone must act, including the outbox alarm) and are recorded per surface in a host-local diagnostic file that `hub doctor` renders. It is a read-side projection of live host harness state; it creates no durable hub object and no installer lifecycle action."
  },
  doctorHookLatency: {
    disposition: "runtime-only",
    reason: "`hub doctor` reads host-measured hook wall times from the local Claude Code transcripts for the current checkout (successful prompt runs timed prompt-to-context, all-failure rows marked censored) plus the local deadline ledger and reports p50/p95 per event against its budget, red when blown. It is a read-only observation of one machine; it adds no store contract, resource kind or portable state."
  },
  pretoolCoachCiteRemoved: {
    disposition: "runtime-only",
    reason: "PreToolUse ask/deny reasons no longer append a Coach capability-card citation and no longer record a `pretool-recovery-cite` offer. Hook reason copy and offer telemetry are per-call runtime output; Coach's own session-window moments are unchanged."
  },
  sessionStartSingleMirrorParse: {
    disposition: "runtime-only",
    reason: "SessionStart hands its warm-mirror readiness parse to the runtime store (MirrorSnapshotStoreOptions.preloaded) and the in-memory ranker redacts each record once instead of twice. Both are per-process cost cuts over execution-host caches with identical outputs; no contract changes."
  }
} as const;

/**
 * Same-change SDK-impact decision for scratchpad-sol-0926 batch B-bd1c0296: Coach's
 * orchestrator-audience cards in fleet lanes, and the A13 closeout re-key fallback. Both are
 * read-time behaviour over existing rows; neither becomes template content.
 */
export const LANE_COACH_AND_CLOSEOUT_REKEY_SDK_IMPACT = {
  ownerCapabilities: ["coach", "harness"] as const satisfies readonly SdkCapabilityKey[],
  orchestratorAudienceCards: {
    disposition: "runtime-only",
    reason: "CapabilityCard.audience = \"orchestrator\" (the Worklog card) keeps a compiled-in card out of a fleet lane's Coach offers. A lane is a non-blank host lane role (SERAI_LANE_ROLE, carried by the optional laneRole input on BuildCoachSuggestionsInput, ContextBundleInput and HookEvaluationInput) or an active assigned fleet-lane task of any role whose run is linked to the evaluated session. Cards are typed modules, not stored rows: the field adds no resource kind, store contract, manifest piece or installer lifecycle action."
  },
  closeoutRekeyWindow: {
    disposition: "runtime-only",
    reason: "The A13 identity fallback window widens from 30 to 90 minutes and also recovers the original session's testing-stage scratchpad feedback. It reads existing hook events, receipts and notes at closeout time, persists nothing new, and never borrows outcome rows; no template carries it."
  }
} as const;

/**
 * Same-change SDK-impact decision for the scratchpad-sol-0926 fix batch B-985a3e31: direct MCP
 * schema rejections, required memory-offload provenance, and the CD-32 Skill Forge closeout key.
 * Every piece is a governed-invocation input contract, an error projection or receipt audit
 * history; none adds a resource kind, store contract, manifest piece or installer lifecycle action.
 */
export const CLOSEOUT_VERDICT_AND_INPUT_CONTRACT_SDK_IMPACT = {
  ownerCapabilities: ["extensions", "memory", "skills", "hostHooks"] as const satisfies readonly SdkCapabilityKey[],
  directSchemaRejectionEnvelope: {
    disposition: "runtime-only",
    reason: "Direct MCP dispatch returns a schema rejection as the structured invalid_tool_input result (field, code, the published bound, never caller string content) instead of a generic failure. It is a per-call error projection over unchanged tool schemas, not template content."
  },
  memoryOffloadProvenanceRequired: {
    disposition: "runtime-only",
    reason: "hub_record_memory_offload_candidate and the hub.offload_memory_to_mem0 catalog row require at least one sourceReceiptIds entry, and the native handler answers its absence with a definitive no-effect rejection. It tightens one governed invocation's input contract; live catalog rows converge through the existing catalog reconcile, and no memory state becomes portable."
  },
  forgeVerdictReceiptIdempotency: {
    disposition: "runtime-only",
    reason: "A declared Skill Forge verdict receipt is keyed on the closeout it belongs to (the hook event id, else the real session, else a per-call component) and its id is derived from that key. On a store without the atomic closeout a retry of a keyed closeout re-derives its rows under the stored receipt and its clock, writes only the rows the store does not hold yet, and writes the hook event last as the completion marker. Receipt keys, row identities and closeout replay handling are audit history, which never becomes template content."
  },
  turnScopedCloseoutCheckpoint: {
    disposition: "runtime-only",
    reason: "A later explicit hook-stop verdict (a no-skill reason or a closeout-unavailable code) in one Codex session is recorded under its own deterministic checkpoint event instead of replaying the first closeout, and a retry of that turn resolves to that checkpoint. The checkpoint's declared verdict rides on its event as a digest. Hook events are live lifecycle history; the verb, its flags and the installer wiring are unchanged."
  }
} as const;

/** Runtime read diets and a stack-only CLI projection do not add template content. */
export const CONTEXT_SOURCE_HYDRATION_SDK_IMPACT = {
  ownerCapabilities: ["documents", "crew", "memory", "recipes"] as const satisfies readonly SdkCapabilityKey[],
  disposition: "runtime-only",
  reason: "contextSources is an independent hydration projection over existing source rows; documents still includes it, and a refresh that selects documents reads, degrades and carries sources forward as documents. Crew resolves its existing stack without retrieval persistence. No manifest field, durable resource or installer action is added."
} as const;

/** Orvant C1: checker sensitivity is runtime evidence under the existing bench ledger. */
export const VERIFIER_CHALLENGES_SDK_IMPACT = {
  ownerCapabilities: ["benchTrace"] as const satisfies readonly SdkCapabilityKey[],
  observations: {
    disposition: "runtime-only",
    reason: "Scoped criterion, fixture/input and verifier digests plus bounded check evidence describe one authorized evaluation. No resource kind, store method, manifest field or installer lifecycle action is added."
  },
  admission: {
    disposition: "runtime-only",
    reason: "The pure sensitivity verdict and bench promotion report consume runtime observations; neither grants execution authority, promotes a skill nor changes tuning. Portable checker catalogs and conductor admission remain deferred."
  }
} as const;

/** C6: advice and evidence history stay in the existing runtime read model. */
export const RUN_RECOVERY_SDK_IMPACT = {
  ownerCapabilities: ["diagnosticsReadModel", "runReadModel", "kernelReadModel"] as const satisfies readonly SdkCapabilityKey[],
  disposition: "runtime-only",
  reason: "Recovery advice and receipt history are bounded read projections; no portable manifest, installer action, durable resource or autonomous retry is added."
} as const;

/** Orvant C2 first slice: shared criterion traceability, before generic task enforcement. */
export const ACCEPTANCE_CONTRACT_SDK_IMPACT = {
  ownerCapabilities: ["workflowTasks", "delegation"] as const satisfies readonly SdkCapabilityKey[],
  snapshotAndReview: {
    disposition: "runtime-only",
    reason: "Bounded scoped criteria/check declarations, task generation, immutable executor heads and review verdicts describe runtime acceptance evidence. The pure validator relies on caller-authenticated reviewer and scoped evidence resolution; it grants no authority. No resource kind, store method, manifest piece or installer lifecycle action is added."
  },
  nightlyExtraction: {
    disposition: "runtime-only",
    reason: "The nightly program reuses its exact coverage/pass/anchored-evidence validator from an isolated core subpath. Existing head, overall evidence, lane success and promotion gates retain their verdicts. Generic task persistence, CLI/MCP adapters and join enforcement follow separately; portable manifest criteria and a normalized durable acceptance domain remain deferred."
  }
} as const;

/** Orvant C4: verification identity is execution history, not portable checker policy. */
export const VERIFICATION_INPUT_MANIFEST_SDK_IMPACT = {
  ownerCapabilities: ["kernel", "workflowTasks", "delegation"] as const satisfies readonly SdkCapabilityKey[],
  identity: {
    disposition: "runtime-only",
    reason: "Scoped task generation, criterion snapshot, verifier/config/fixture/input bytes, declared input versions, pinned heads and execution profiles identify runtime verification. Adds no store method, resource kind or portable manifest field."
  },
  hostCollection: {
    disposition: "runtime-only",
    reason: "Contained immutable-git and working-tree byte collection detects observed drift and does not authorize execution, attest isolation or establish a new baseline. Runner admission, durable drift evidence and manifest-owned checker policy remain follow-ups."
  }
} as const;

/** Verifier identity and challenge coverage remain evidence with explicit host trust limits. */
export const VERIFIER_PROOF_SDK_IMPACT = {
  ownerCapabilities: ["kernel", "benchTrace", "workflowTasks", "delegation"] as const satisfies readonly SdkCapabilityKey[],
  disposition: "runtime-only",
  reason: "Joined verifier evidence binds observed input identities to a separately host-admitted required check and challenge plan. Reports expose drift, missing independent admission, weak behavior and coverage limited to the admitted cases. The additive verification subpath keeps local collection and the fixed Node runner independent of the full domain barrel. Host collection, declared input coverage, execution and pre/post observation limits remain explicit; author-supplied JSON and cached digests cannot supply trusted admission. Existing acceptance and review readouts distinguish these proof limits from readiness, and no report grants permission to land. No store method, durable resource, schema, portable checker policy, manifest piece or installer lifecycle action is added."
} as const;

/** C5: read projections retain original message answer/TTL authority. */
export const QUESTION_PACKS_SDK_IMPACT = {
  ownerCapabilities: ["delegationReadModel", "workflowTasks"] as const satisfies readonly import("./contracts/sdk-capabilities.js").QuestionPacksSdkOwnerCapability[],
  decisionRoots: {
    disposition: "runtime-only",
    reason: "Optional scoped task-version references in question metadata identify a live decision; they confer no answer, approval, or portable template authority."
  },
  questionPacks: {
    disposition: "runtime-only",
    reason: "Question packs are explicit opt-in participant-filtered read projections with original message IDs and explicit window coverage, never shared resolution state."
  },
  attentionOrdering: {
    disposition: "runtime-only",
    reason: "Category urgency floors and stable age/ID ordering are advisory read behavior shared by board, watch, and fleet surfaces, not portable policy."
  }
} as const;

/** Orvant N2: owner-level reviewer independence is an opt-in on the runtime-only C2 contract. */
export const ACCEPTANCE_OWNER_INDEPENDENCE_SDK_IMPACT = {
  ownerCapabilities: ["workflowTasks", "delegation"] as const satisfies readonly SdkCapabilityKey[],
  distinctOwner: {
    disposition: "runtime-only",
    reason: "requireDistinctOwner is an optional field of the runtime acceptance snapshot, bound into its digest only when set. Reviewer and executor owners are resolved from the scoped actor directory, never from the review payload; an unresolved owner refuses. Fleet join reports the same-actor, same-owner and unresolved-owner cases as advisory independence diagnostics without changing readiness. No resource kind, store method, manifest piece or installer lifecycle action is added, and the actor-level default is unchanged."
  }
} as const;

/** Orvant N3: downstream staleness is a pure read projection over facts the caller already holds. */
export const STALE_DEPENDENTS_SDK_IMPACT = {
  ownerCapabilities: ["workflowTasks", "recipes"] as const satisfies readonly SdkCapabilityKey[],
  staleDependentsProjection: {
    disposition: "runtime-only",
    reason: "staleDependents compares each accepted task's recorded producer generation and result digest with the producer's current state and explains every finding with a shortest declared-dependency path. It never clears an acceptance, writes or mutates its input; uncomparable edges report partial coverage instead of fresh. No resource kind, store method, manifest piece or installer lifecycle action is added, and no surface calls it yet."
  }
} as const;

/** Orvant N1: the string size cap on stored task input/result is named, not only suffixed. */
export const SAFE_ENVELOPE_TRUNCATION_SDK_IMPACT = {
  ownerCapabilities: ["workflowTasks", "delegation"] as const satisfies readonly SdkCapabilityKey[],
  truncationMarker: {
    disposition: "runtime-only",
    reason: "Workflow task safeInput and safeResult envelopes record truncatedFields (path, original length, kept length; never content) when the diagnostics size cap cuts a string, and readSafeEnvelopeTruncation reads it back. Redaction, the cap, stored string values and the full instructions copy the delegate brief reads are unchanged. The CLI delegate, delegate-batch, task-complete and lane done verbs and the MCP delegate-task, delegate-batch and complete-workflow-task tools report that marker as a truncation field (a stderr note in CLI human mode) on the call that wrote the envelope, and the three MCP tools repeat it on an idempotent replay from the task already in the server snapshot; that is output of an existing call, with no new flag, tool, input schema or exit status. No resource kind, store method, column, manifest piece or installer lifecycle action is added."
  }
} as const;

/** N1-FU1b: an opt-in CLI refusal reuses the existing safe-envelope projection. */
export const STRICT_DELEGATION_PREFLIGHT_SDK_IMPACT = {
  ownerCapabilities: ["workflowTasks", "delegation"] as const satisfies readonly SdkCapabilityKey[],
  disposition: "runtime-only",
  reason: "The CLI --strict flag for delegate, delegate-batch, task-complete and lane done builds the existing marked safe envelope in memory and refuses before invoking any store method when a string would be shortened. It adds no store contract, durable field, resource kind, manifest piece, MCP tool or installer lifecycle action; default write and truncation behavior is unchanged."
} as const;

/** An opt-in CLI view over existing vault/document state is not template content. */
export const VAULT_STATUS_HEALTH_SDK_IMPACT = {
  ownerCapabilities: ["documents"] as const satisfies readonly SdkCapabilityKey[],
  disposition: "runtime-only",
  reason: "vault status --health projects actor-visible document lifecycle counts and fixed skip-reason counts from the last synced vault snapshot. It adds no durable resource, store method, manifest field, installer action or persisted receipt."
} as const;

/** Wave 11: a viewer hint on the skill ANN read and a host home on the hint pointer are runtime. */
export const SKILL_VIEWER_AND_LOAD_POINTER_SDK_IMPACT = {
  ownerCapabilities: ["skills"] as const satisfies readonly SdkCapabilityKey[],
  disposition: "runtime-only",
  reason: "SearchSkillsByEmbeddingInput gains an optional viewerActorId that a windowed store uses to point-read that one identity inside the search's own workspace/project scope; it never filters or widens the result, and complete stores ignore it. The skill-hint materialization gains an optional homeDir string, and an absolute install location outside the caller's home is rendered as the governed hub skill-get pointer instead of a host path. hub skill doctor and hub skill rate resolve their default session inside the bound project, and the SessionStart prewarm pointer goes through the same home-relative or governed rule via resolveMaterializedSkillLoadPath on the hook subpath. No resource kind, store method, column, manifest piece, CLI flag, MCP tool or installer lifecycle action is added."
} as const;

/** PR #523: `hub store-backup` is a local operator utility over a SQLite file, not an SDK surface. */
export const SQLITE_STORE_BACKUP_SDK_IMPACT = {
  ownerCapabilities: ["backend"] as const satisfies readonly SdkCapabilityKey[],
  disposition: "runtime-only",
  reason: "hub store-backup copies one local SQLite store file to a new private file through the SQLite online backup API, between two paths the operator names. It reads no repository binding, identity or hub token, opens no HubStore, and writes no receipt or store row, so it is bounded by the caller's filesystem access and grants no hub authority. A snapshot is a copy of one installation's runtime state and never template content. No store method, table, resource kind, manifest piece, MCP tool or installer lifecycle action is added."
} as const;

/** Local-file recovery composes existing store invariants; no portable SDK resource is added. */
export const SQLITE_LOCAL_RECOVERY_SDK_IMPACT = {
  ownerCapabilities: ["backend", "diagnosticsReadModel"] as const satisfies readonly SdkCapabilityKey[],
  disposition: "runtime-only",
  reason: "Explicit-path SQLite inspection, trusted identity capture, isolated restore rehearsal and owned backup generations are local operator utilities. They never select a runtime backend, grant hub authority, install a schedule or migrate the source. Candidate-only runtime verification and disposable approval/task/receipt drills reuse existing store contracts; evidence manifests and custody declarations remain private installation recovery records. No HubStore method, schema migration, resource kind, manifest piece, MCP tool or installer lifecycle surface is added."
} as const;

/** PR #540: `hub store-migrate` is a local operator utility over two files, not an SDK surface. */
export const JSONL_STORE_MIGRATE_SDK_IMPACT = {
  ownerCapabilities: ["backend"] as const satisfies readonly SdkCapabilityKey[],
  disposition: "runtime-only",
  reason: "hub store-migrate runs the existing JSONL to SQLite migration library between two paths the operator names, for a source declared to use the empty seed. It reads no repository binding, identity or hub token, opens no runtime HubStore, and writes no receipt, so it is bounded by the caller's filesystem access and grants no hub authority. The source files are archived and never modified, the destination is refused when it exists, and the target is promoted only after counts, receipt chain and snapshot hash match. A migrated store is one installation's runtime state and never template content. No store method, table, resource kind, manifest piece, MCP tool or installer lifecycle action is added."
} as const;

/** DO-813: bounded hook-ledger counts are a read-only runtime projection. */
export const HOOK_EVENT_COUNT_MCP_SDK_IMPACT = {
  ownerCapabilities: ["harness", "kernel"] as const satisfies readonly SdkCapabilityKey[],
  disposition: "runtime-only",
  reason: "hub_count_hook_events exposes the existing scoped countLedgerWindow read through MCP. It returns aggregate counts only, adds no store method, resource kind, manifest piece, portable field or installer lifecycle action, and grants no authority."
} as const;

/** DO-3409: the CLI owner-elevation verbs run the existing governed tools instead of writing directly. */
export const OWNER_ELEVATION_CLI_GOVERNED_SDK_IMPACT = {
  ownerCapabilities: ["kernel"] as const satisfies readonly SdkCapabilityKey[],
  disposition: "runtime-only",
  reason: "hub elevation-grant and hub elevation-revoke now invoke hub.grant_owner_elevation / hub.revoke_owner_elevation through the governed router (receipts, policy and the catalog's approval requirement) instead of calling the store directly. The grant itself is installation runtime state; no store contract, resource kind, manifest piece, MCP schema or installer lifecycle action changes."
} as const;

/** Lifecycle hydration degradation telemetry augments an existing doctor readout only. */
export const HOOK_HYDRATION_DEGRADATION_SDK_IMPACT = {
  ownerCapabilities: ["benchTrace"] as const satisfies readonly SdkCapabilityKey[],
  disposition: "runtime-only",
  reason: "A bounded owner-local ledger records fail-open lifecycle hydration degradations, and the existing doctor hook-latency rows count them per event beside deadline hits. It adds no resource kind, store contract, manifest piece, lifecycle action, CLI flag, MCP tool or installer action."
} as const;

/** Failure-search quarantine and diagnostics describe one host's runtime queue state. */
export const FAILURE_SEARCH_DIAGNOSTICS_SDK_IMPACT = {
  ownerCapabilities: ["backend"] as const satisfies readonly SdkCapabilityKey[],
  disposition: "runtime-only",
  reason: "Unclassifiable failure-search outbox lines move into a bounded host-local quarantine, while sync-status and doctor expose only quarantine counts and dead-letter counts grouped by fixed error kind. These files are local runtime recovery evidence, not a durable resource or portable template. No HubStore method, manifest piece, installer action, CLI flag, verb or MCP tool is added."
} as const;

/** DO-4218 / DO-3473: doctor operator notices are read-only local projections; hooks stay silent. */
export const DOCTOR_OPERATOR_NOTICES_SDK_IMPACT = {
  ownerCapabilities: ["harness", "hostHooks"] as const satisfies readonly SdkCapabilityKey[],
  doctorNativeAskBypassNotice: {
    disposition: "runtime-only",
    reason: "hub doctor reports a recent actor/workspace/project-scoped Claude Code PreToolUse receipt carrying bypassPermissions. It reads existing hook provenance and harness metadata without changing native or governed policy enforcement, store contracts, portable fields, hooks, or installer actions."
  },
  doctorMirrorFallbackNotice: {
    disposition: "runtime-only",
    reason: "hub doctor reports when this process explicitly selects mirror mode but its repository cache directory cannot resolve. This is a read-only projection of process environment and host-local binding state; hooks remain silent and no durable resource, store contract, manifest piece or installer action is added."
  },
  doctorHarnessConfigWriteNotice: {
    disposition: "runtime-only",
    reason: "hub doctor reports the presence of a scoped, actor-owned Claude Code Stop harnessConfigWriteNotice from the last 7 days without replaying its stored text. It reads existing hook-event audit metadata and adds no event field, store contract, resource kind, manifest piece or installer action."
  }
} as const;

/** DO-858: `hub doctor --reap` signals a proven-orphan local bench daemon; host process hygiene only. */
export const DOCTOR_REAP_SDK_IMPACT = {
  ownerCapabilities: ["harness"] as const satisfies readonly SdkCapabilityKey[],
  disposition: "runtime-only",
  reason: "hub doctor --reap sends SIGTERM to a local bench sync daemon only when the doctor census, its pidfile and its command line all name the same bench home. It acts on this host's processes, writes no store row, receipt, resource or manifest piece, and adds no MCP tool or installer lifecycle action."
} as const;
/** PRR1-1: a schedule creation key is bound to the target it created. */
export const SCHEDULE_TARGET_KEY_BINDING_SDK_IMPACT = {
  ownerCapabilities: ["schedules"] as const satisfies readonly SdkCapabilityKey[],
  disposition: "runtime-only",
  reason: "A schedule creation key is bound to its original target: a keyed replay naming a different target kind or reference is refused with a static conflict and writes nothing, while actor-independent same-target replay remains supported. This tightens replay behavior over existing fields and methods; it adds no resource kind, column, manifest piece, installer action, CLI flag or MCP tool."
} as const;

/** PRR1-4: delegation lineage is on the workflow task from its first durable write. */
export const DELEGATION_FIRST_WRITE_LINEAGE_SDK_IMPACT = {
  ownerCapabilities: ["workflowTasks", "delegation"] as const satisfies readonly SdkCapabilityKey[],
  disposition: "runtime-only",
  reason: "Delegation parentTaskId and fanOutGroupId are copied onto the workflow task in its first durable write so an interrupted lineage repair can authenticate the retry against stored values. It uses existing task fields and store methods; it adds no resource kind, column, manifest piece, installer action, CLI flag or MCP tool."
} as const;

/** Offline system measurement is host-local evaluation, not installed agent behavior. */
export const SYSTEM_MEASURE_SDK_IMPACT = {
  ownerCapabilities: ["benchTrace"] as const satisfies readonly SdkCapabilityKey[],
  disposition: "runtime-only",
  reason: "pnpm measure:system composes existing golden scorers, retrieval arm contrasts, policy decisions, receipt integrity and explicit JSONL/SQLite fixture stores into a versioned offline report and baseline comparison. It creates no schedule, changes no runtime store selection or agent context, and adds no HubStore method, resource kind, manifest piece, MCP tool or installer action. Optional bounded fresh-process waves retain raw failures and descriptive tails; separately requested conservative tail inference changes no frozen score or functional timing gate. Optional executed DAO fixtures share the web read functions and measure disposable PostgreSQL requests, responses and concurrency independently of structural proxies; measured candidate inputs have a separate source identity. Optional store-load fixtures execute mature/skewed multi-process workloads with replayed observation contracts and storage/resource accounting; store engines and scheduling remain unchanged."
} as const;

/** V2 hash recipes preserve v1 bytes and version filesystem evidence, not portable state. */
export const MEASUREMENT_CANONICALIZATION_V2_SDK_IMPACT = {
  ownerCapabilities: ["benchTrace"] as const satisfies readonly SdkCapabilityKey[],
  disposition: "runtime-only",
  reason: "Measurement input, producer evidence, interpretation, attribution and workload recipes use explicitly versioned locale-independent UTF-16 canonicalization with a domain-separated v2 digest. Readers retain v1 verification/replay under the original locale-dependent recipe and refuse cross-version continuity. Frozen rewards, estimators, same-version numeric arithmetic and frontend file hashing remain unchanged. These are filesystem evaluation artifact schemas; no HubStore method, database migration or portable manifest capability is added."
} as const;

/** Measurement identity and history qualify evidence without changing the optimization reward. */
export const MEASUREMENT_EVIDENCE_SDK_IMPACT = {
  ownerCapabilities: ["benchTrace"] as const satisfies readonly SdkCapabilityKey[],
  disposition: "runtime-only",
  reason: "Versioned source/build and estimator/cohort identities, fixed release-source obligations, the diagnostic --system-measure bridge, read-only measure:history replay/compare, and no-clobber attribution lineage qualify filesystem evaluation artifacts. They add no HubStore method, durable schema, resource kind, portable manifest field, MCP tool or installer action. SystemEval weights and baselines, numeric comparators and L2 statistics are unchanged."
} as const;

/** Independent source completeness is deployment evidence over the existing import path. */
export const SQLITE_SOURCE_MANIFEST_SDK_IMPACT = {
  ownerCapabilities: ["backend", "kernel"] as const satisfies readonly SdkCapabilityKey[],
  disposition: "runtime-only",
  reason: "An optional independent frozen-source manifest binds the existing staging identity and validates shared count/hash scans and source exhaustion. Complete declarations and their summaries remain verifiable offline; REST-only and live-source imports keep their distinct proof limits. The local JSONL manifest command reads operator exports. No capture coordinator, HubStore method, schema migration, portable resource or installer manifest piece is added."
} as const;

/** Offline context evidence must retain both its diagnostic coverage and its limits. */
export const OFFLINE_CONTEXT_DIAGNOSTICS_SDK_IMPACT = {
  ownerCapabilities: ["benchTrace", "harness"] as const satisfies readonly SdkCapabilityKey[],
  disposition: "runtime-only",
  reason: "Versioned L0 diagnostic coverage, independent-source corpus audits and mechanism-strength sweeps extend existing offline bench and release report projections. They add no HubStore method, portable resource, manifest piece, MCP tool or installer action. Labels and source lineage are evaluation inputs, never compiler inputs; production tuning, frozen score weights and L2 inference remain unchanged."
} as const;

/** SQLite authority and one-time read-only migration compose existing store domains. */
export const SQLITE_PRIMARY_STORE_SDK_IMPACT = {
  ownerCapabilities: ["backend", "kernel", "harness"] as const satisfies readonly SdkCapabilityKey[],
  disposition: "runtime-only",
  reason: "Local store authority, fresh-connect SQLite defaults, checkpoint acceleration, read-only Supabase import/verification, and doctor diagnostics are deployment persistence operations. Imported genesis/archive tables and manifests remain local metadata; no portable resource, repository contract or installer manifest piece is added."
} as const;

/** Import transport and completeness checks remain host-local persistence operations. */
export const SUPABASE_IMPORT_RESILIENCE_SDK_IMPACT = {
  ownerCapabilities: ["backend", "kernel"] as const satisfies readonly SdkCapabilityKey[],
  disposition: "runtime-only",
  reason: "Read-only Supabase import walks advertised primary keys without exact counts, compares exhausted count/hash walks twice, retains destination/source-bound page checkpoints across restarts, rechecks interrupted verification prefixes, retries transient failures with minutes of bounded jittered backoff and adaptive pages, and reports per-request latency and throughput. Typed safe refusals expose relation/pass/count drift and frozen-source recovery guidance; terminal mismatches never checkpoint invalid verification, and offline verification refuses incomplete staging. These are local persistence operations over existing domain and receipt mappings; no HubStore method, portable resource, manifest piece or installer lifecycle is added."
} as const;

/** Retained SQLite row images are a process-local allocation optimization. */
export const SQLITE_RUNTIME_IMAGE_REUSE_SDK_IMPACT = {
  ownerCapabilities: ["backend", "kernel"] as const satisfies readonly SdkCapabilityKey[],
  disposition: "runtime-only",
  reason: "Mutation and peer-refresh boundaries reuse detached committed rows and cached JSON identities for unchanged retained state. The cache exists only in process memory; mutable snapshot behavior, journal validation, rollback, durable schema, store methods and capability guarantees are unchanged. No resource kind, manifest piece, CLI flag, MCP tool or installer action is added."
} as const;

/** SQLite checkpoint lineage and crash recovery preserve existing local-store semantics. */
export const SQLITE_CHECKPOINT_LINEAGE_SDK_IMPACT = {
  ownerCapabilities: ["backend", "kernel"] as const satisfies readonly SdkCapabilityKey[],
  disposition: "runtime-only",
  reason: "Disposable SQLite projection checkpoints bind verified imported genesis and the entire canonical prefix, and rebuild latency spans from this file's verified sidecar history. Real process-death tests cover non-hot domain commits, peer catch-up and corruption refusal. Existing store methods, single-host capability guarantees, canonical schema, portable resources and installer content are unchanged."
} as const;

/** Opt-in live capture retains strict checks as the default. */
export const SUPABASE_LIVE_IMPORT_SDK_IMPACT = {
  ownerCapabilities: ["backend", "kernel"] as const satisfies readonly SdkCapabilityKey[],
  disposition: "runtime-only",
  reason: "Read-only live-source migration proves bounded per-relation cuts, immutable earlier WORM rows and ledger chains, records accepted operational timestamp drift behind a second flag, and reuses valid pass-1 staging. Capture evidence is local migration metadata over existing domains; no HubStore method, portable resource, permission, or installer manifest piece is added."
} as const;

/** Historical integrity exceptions are explicit local migration declarations. */
export const SUPABASE_IMPORT_QUARANTINE_SDK_IMPACT = {
  ownerCapabilities: ["backend", "kernel"] as const satisfies readonly SdkCapabilityKey[],
  disposition: "runtime-only",
  reason: "Live import's optional source-bound attestation names exact resource-version content mismatches and raw/stored/computed digests. Full contaminated lineages and dependent checkpoint closures are withheld from runtime, retained losslessly in the archive and reported by offline verification. Default refusal, source chain checks and all retained ledger verification remain strict; bounded legacy checkpoint verification reports its codec separately. Trust-preset producers hash the final snapshot before persistence, preserving historical rows. This is local import metadata, not a portable integrity exception, permission, HubStore method, resource kind or installer manifest piece."
} as const;

/** Intentional decision refusals remain distinguishable from durable backend failures. */
export const DECISION_REFUSAL_SDK_IMPACT = {
  ownerCapabilities: ["kernel", "delegation"] as const satisfies readonly SdkCapabilityKey[],
  disposition: "runtime-only",
  reason: "DecisionRefusalError classifies deliberate approval/delegation validation refusals so web mutations can sanitize synchronous backend failures without reflecting them or losing intentional refusal messages. No store method, durable resource, manifest piece or template content is added."
} as const;

/** Optional local vector search consumes existing document lineage without generating embeddings. */
export const SQLITE_LOCAL_DOCUMENT_INDEX_SDK_IMPACT = {
  ownerCapabilities: ["documents", "retrieval", "backend"] as const satisfies readonly SdkCapabilityKey[],
  disposition: "runtime-only",
  reason: "DocumentSemanticSearchInput accepts an optional precomputed queryEmbedding with exact provider/model/dimensions/inputVersion. SQLite-only configure/update/archive-import/refresh/prune methods maintain a rebuildable owner-local ANN sidecar; document-search and document-reindex expose those explicit local paths and bounded vector files. CLI maintenance inherits workspace/project/actor audience and binds resumable cursors to its source and scope. Supplied vectors require document mutation authority in the document's owning scope because lineage hashes do not authenticate vector contents; archive rebuilds consume only integrity-checked stored vectors under existing read authority. Unscoped maintenance is an explicit trusted operator API. The sidecar is bound to one actual source file and imported genesis, rechecks current document lineage and existing audience rules, and grants no read or write authority. It adds no canonical store table, schema migration, provider generation, hosted credential requirement, portable resource, manifest piece or installer lifecycle action; general retrieval ranking is unchanged."
} as const;

/** Hash the identities the hosted ledger persists, including derived session UUIDs. */
export const RECEIPT_DURABLE_IDENTITY_SDK_IMPACT = {
  ownerCapabilities: ["backend", "kernel"] as const satisfies readonly SdkCapabilityKey[],
  disposition: "runtime-only",
  reason: "Hosted receipt writes sign the resolved durable receipt, workspace, project, actor, session and approval references on both append paths. This repairs hash parity without changing historical rows, the receipt shape, HubStore methods, permissions or portable installer content."
} as const;

/** Historical digest verification is bounded to immutable imported genesis. */
export const IMPORT_RECEIPT_COMPATIBILITY_SDK_IMPACT = {
  ownerCapabilities: ["backend", "kernel"] as const satisfies readonly SdkCapabilityKey[],
  disposition: "runtime-only",
  reason: "Import and offline verify reproduce fixed, cut-off-bounded receipt encodings for omitted undefined fields, attested deterministic session-alias bindings and the empty metadata default. Original hashes and exact chain links are preserved; output reports per-rule counts. SQLite grants compatibility only to exact immutable import-genesis receipts. Unknown digests still refuse; no schema, permission, portable exception, HubStore method or installer manifest piece is added."
} as const;

/** Shared principal admission and refresh-observed identity changes are runtime authority. */
export const PRINCIPAL_SCOPE_CONTRACT_SDK_IMPACT = {
  ownerCapabilities: ["agentTenancy", "kernel", "sharing"] as const satisfies readonly SdkCapabilityKey[],
  disposition: "runtime-only",
  reason: "CLI/hooks and MCP share claimed-JWT enrollment, scope-envelope and refreshed actor-binding checks; agent and verified-human viewers share current workspace membership. Web principal admission uses a request-owned kernel/audience store instead of cached content, and attribution excludes retired implicit seats. These checks use existing credentials, actor/member/crew fields and repository methods. They add no store method, resource kind, schema, manifest piece, CLI flag, MCP tool or installer action, and do not change local-token repository scope or effect atomicity."
} as const;

/** Accepted trigger inputs and their dispatch evidence belong to one installation's runtime history. */
export const TRIGGER_OUTCOME_TRAIL_SDK_IMPACT = {
  ownerCapabilities: ["triggers", "workflowTasks", "kernel"] as const satisfies readonly SdkCapabilityKey[],
  disposition: "runtime-only",
  reason: "Trigger ingress binds original safe input, target and dispatch key in existing receipts, rejects replacement bytes while recovering original work, and exposes pending/dispatched/rejected/unresolved outcomes across CLI, MCP and web. Hosted dispatch and record-only admission first key-load accepted input and bound work using SQL uniqueness, refusing observed cross-registration collisions. The optional async record adapter is shared by CLI, web and native callers; persistence never replaces accepted input on an ignored insert conflict. Hub-owned metadata references enable keyed receipt preload on execution-only cold reads, including at most 256 diagnostic receipts per refresh; metadata IDs are UUID-validated and their reads are workspace/project-scoped. Pointers never replace scoped hash/content/tool/status validation. Missing or invalid retained diagnostic references expose incomplete coverage and refuse unmaterialized dispatch; truncation alone limits coverage without revoking accepted input. Hosted RPC failures retain the accepted received row and interruption evidence before rethrowing. Public trail listings redact task details and observed IDs unless the authenticated viewer may read those tasks. Task status and incomplete snapshot coverage remain explicit. This changes runtime lifecycle semantics and additive read fields; it adds no required store capability, resource kind, column, manifest piece, portable field, installer action or SQL maintenance authority."
} as const;

/** Observed routing and receipt usage retain explicit population and comparison boundaries. */
export const ROI_EVIDENCE_INTERPRETATION_SDK_IMPACT = {
  ownerCapabilities: ["harness", "metricSnapshots", "diagnosticsReadModel"] as const satisfies readonly SdkCapabilityKey[],
  disposition: "runtime-only",
  reason: "Adoption readouts expose versioned denominator, catalog, cohort and observation identities; equal-window comparisons refuse changed or incomplete evidence. hub adoption compares the preceding window through existing scoped count reads. Receipt ROI distinguishes field-specific captured usage, receipt elapsed time and recorded refusals from unknown overhead, savings and task benefit; captured-USD snapshots carry reporting coverage. Stored hub.routed_rate and hub.bypass_rate rows are the readout's own figures, with interpretation, ratio-basis and coverage dimensions that separate them from earlier unqualified rows. These are read-only runtime projections over existing hooks and receipts, with no new store method, durable resource, schema, permission, manifest piece or installer lifecycle action."
} as const;

// CLI_DELEGATION_REFUSAL_SDK_IMPACT (runtime-only):
// Delegation scope/read refusals move caller identifiers into legacy fields with fixed prose; unknown --only lanes use INVALID_TOOL_INPUT, including ordinary values. Legacy codes intentionally change. This is runtime-only CLI failure projection; durable rows, repository methods and portable capabilities are unchanged.

// CLI_FLEET_INPUT_REFUSAL_SDK_IMPACT (runtime-only):
// Fleet program JSON and commit-reference refusals use INVALID_TOOL_INPUT for ordinary and outage-shaped values, preserving message text. This is runtime-only CLI failure projection; no durable schema, repository method, portable capability or daemon authority changes.

// CLI_METRICS_WORKLOG_REFUSAL_SDK_IMPACT (runtime-only):
// Metrics dimension/threshold and all worklog-ref validation branches use INVALID_TOOL_INPUT for ordinary and outage-shaped values, preserving text and valid input behavior. This is runtime-only CLI failure projection; no durable schema, repository method or portable capability changes.

/** Explicit host-local fleet coordination does not confer hub or repository authority. */
export const FLEET_OWNER_LEASE_SDK_IMPACT = {
  ownerCapabilities: ["workflowTasks", "diagnosticsReadModel"] as const satisfies readonly SdkCapabilityKey[],
  disposition: "runtime-only",
  reason: "Optional local fleet manifest owner claims add explicit 1–60 minute TTL, session owner, generation UUID, renewal timestamp and declared absolute worktree/full base/head SHA metadata. Claim, renew and release use the manifest mutation lock; status and doctor expose freshness and uncovered worktrees. Strict shared ISO validation and nanosecond comparison preserve fractional TTLs. External terminal cleanup requires established expiry under that lock; a backward clock never authorizes cleanup, even though it is not fresh. Launch/program reservations are create-only and refuse changed lanes or idempotent group mismatches; a launch resolves its idempotency key's stored fan-out group before reserving, an untouched reservation is released after any failure before finalization so a retryable error stays retryable, and program batches fence and roll back only their own reserved lanes. Metadata proves neither live ancestry nor authorization, daemon liveness does not renew ownership, and no canonical HubStore capability, portable resource, database schema or installer manifest piece is added."
} as const;
