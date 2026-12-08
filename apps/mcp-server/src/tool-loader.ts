// Phase 2 (Context Economics) P2.R1 — lazy tool manifest.
//
// All hub tools route through this loader. The BOOTSTRAP_TOOLS register
// eagerly (before the transport connects). By default every other tool is
// stashed and activated on demand by hub_load_tools(domain); AX-9's injected
// full-catalog option instead publishes it for host-native discovery without
// using server.tool(). Calls continue to route through the custom tools/call
// dispatcher, and the caller emits one tools/list_changed notification after
// any post-start publication batch.
//
// The loader is PURE and server-agnostic: the real server.tool() registration
// (with its auth/hydrate/flush wrapper) is INJECTED as `register`, so this module
// has no McpServer, no auth, and no @serai/core dependency — it unit-tests with
// fake callbacks. MCP protocol note: post-connect server.tool() fires one
// notification per registration, so deferred tools use a separate injected
// publisher that updates the stable manifest directly without server.tool().

import { BOOTSTRAP_TOOLS, HUB_TOOL_DOMAIN_MAP, HUB_TOOL_DOMAINS, type HubToolDomain } from "./tool-domains.js";
import type { ComposioAdapter, HubDataset, HubStore, SkillHintAnnCache, StoreBackendCapabilities } from "@serai/core";

export type DeferredToolDomain = HubToolDomain | "proxies";

/** Validate named domain requests before publishing any of their tools. */
export function requestedToolDomainMismatch(
  domain: string,
  requestedNames: readonly string[],
  availableNames: readonly string[]
) {
  const invalidNames = requestedNames.filter((name) => !availableNames.includes(name));
  if (!invalidNames.length) return undefined;
  return {
    error: "tool_domain_mismatch",
    domain,
    invalidTools: invalidNames.map((name) => ({
      name,
      ...(Object.hasOwn(HUB_TOOL_DOMAIN_MAP, name) ? { domain: HUB_TOOL_DOMAIN_MAP[name] } : {}),
      schemaWith: { tool: "hub_get_tool_schema", arguments: { name } }
    })),
    loaded: [],
    tools: []
  };
}


export type TransportCapability<T> =
  | { state: "available"; value: T }
  | { state: "unavailable"; reason: string };

export type TransportCapabilitySet = {
  transport: "stdio" | "http-tunnel";
  composioAdapter: TransportCapability<ComposioAdapter>;
  credentialResolver: TransportCapability<(credentialRef: string) => Promise<string>>;
  hostExecutionAuthorization: {
    state: "core-policy-enforced";
    processGate: "SERAI_LOCAL_MCP_ENABLED";
    workspaceSetting: "allowHostExecution";
  };
};

export function availableTransportCapability<T>(value: T): TransportCapability<T> {
  return { state: "available", value };
}

export function unavailableTransportCapability<T>(reason: string): TransportCapability<T> {
  return { state: "unavailable", reason };
}

export function createTransportCapabilitySet(input: {
  transport: TransportCapabilitySet["transport"];
  composioAdapter: TransportCapabilitySet["composioAdapter"];
  credentialResolver: TransportCapabilitySet["credentialResolver"];
}): TransportCapabilitySet {
  return {
    ...input,
    hostExecutionAuthorization: {
      state: "core-policy-enforced",
      processGate: "SERAI_LOCAL_MCP_ENABLED",
      workspaceSetting: "allowHostExecution"
    }
  };
}

export function transportInvocationDependencies(
  capabilities: TransportCapabilitySet,
  options: { allowAdapterOwnedCredential?: boolean } = {}
): {
  composioAdapter: ComposioAdapter;
  resolveCredential?: (credentialRef: string) => Promise<string>;
} {
  const composioUnavailableReason = capabilities.composioAdapter.state === "unavailable"
    ? capabilities.composioAdapter.reason
    : undefined;
  const composioAdapter = capabilities.composioAdapter.state === "available"
    ? capabilities.composioAdapter.value
    : {
        executeTool: async () => ({
          successful: false,
          error:
            `Transport capability unavailable: ${capabilities.transport} has no Composio adapter. ` +
            composioUnavailableReason,
          metadata: {
            transport: capabilities.transport,
            transportCapability: "composioAdapter",
            capabilityState: "unavailable"
          }
        })
      };
  const credentialUnavailableReason = capabilities.credentialResolver.state === "unavailable"
    ? capabilities.credentialResolver.reason
    : undefined;
  const resolveCredential = capabilities.credentialResolver.state === "available"
    ? capabilities.credentialResolver.value
    : options.allowAdapterOwnedCredential
      ? undefined
      : async () => {
        throw new Error(
          `Transport capability unavailable: ${capabilities.transport} has no credential resolver. ` +
          credentialUnavailableReason
        );
      };
  return {
    composioAdapter,
    ...(resolveCredential ? { resolveCredential } : {})
  };
}

export type ToolHandlerContext = {
  dataset: HubDataset;
  store: HubStore;
  /** Capability provenance of the source backend when reads use an isolated memory snapshot. */
  sourceBackendCapabilities?: StoreBackendCapabilities;
  scopedInput: Record<string, unknown>;
  rawInput?: Record<string, unknown>;
  /** Long-lived transport-owned query-embedding cache, isolated by authenticated session scope. */
  skillHintAnnCacheForSession?: (sessionId: string) => SkillHintAnnCache;
  // Optional only for compatibility with isolated unit fixtures that construct the
  // context directly. Every runtime composition root installs a concrete set, and
  // governed invocation handlers reject a missing set instead of inferring one.
  transportCapabilities?: TransportCapabilitySet;
};

export function requireTransportCapabilities(context: ToolHandlerContext): TransportCapabilitySet {
  if (!context.transportCapabilities) {
    throw new Error("Governed MCP invocation requires an explicit transport capability set.");
  }
  return context.transportCapabilities;
}

export type DeferredToolEntry = {
  description: string;
  inputSchema: Record<string, unknown>;
  rawInputSchema?: Record<string, unknown>;
  /**
   * The Zod validator for `inputSchema`, built by the dispatcher on this entry's first call and
   * reused by later ones. It belongs to this entry object alone: registering a name again adds a
   * new entry, which starts without one. Nothing may rewrite `inputSchema` or `strictInput` on a
   * registered entry, because the validator would not follow.
   */
  runtimeInputSchema?: {
    parseAsync(input: unknown): Promise<Record<string, unknown>>;
  };
  handler: (input: any, context?: ToolHandlerContext) => Promise<any>;
  inspectionHandler?: (input: any, context: ToolHandlerContext) => Promise<any>;
  options: {
    authBinding?: (input: any) => { workspaceId?: string; projectId?: string; actorId?: string };
    domain?: DeferredToolDomain;
    dynamic?: boolean;
    proxySurface?: string;
    /** Captured generated identity/revision; never an authorization grant. */
    proxyContract?: { identity: string; revision: string; catalogToolName: string };
    strictInput?: boolean;
  };
};

/** The injected side effect that performs the actual server.tool() registration. */
export type RegisterToolFn = (name: string, entry: DeferredToolEntry) => void;
export type UnregisterToolFn = (name: string, entry: DeferredToolEntry) => void;

export const GOVERNED_DIRECT_MCP_TOOLS = {
  hub_create_document: "hub.create_document",
  hub_move_document: "hub.move_document",
  hub_compile_context_source: "hub.compile_context_source",
  hub_archive_document: "hub.archive_document",
  hub_patch_document_lines: "hub.patch_document_lines",
  hub_restore_document_revision: "hub.restore_document_revision",
  hub_register_mcp_connection: "hub.register_mcp_connection",
  hub_enable_connector: "hub.enable_connector",
  hub_register_context_source: "hub.register_context_source",
  hub_emit_war_room_event: "hub.emit_war_room_event",
  hub_install_extension: "hub.install_extension",
  hub_disable_extension_install: "hub.disable_extension_install",
  hub_bind_extension_tool: "hub.bind_extension_tool",
  hub_activate_session_extension: "hub.activate_session_extension",
  hub_set_mode: "hub.set_mode",
  hub_clear_mode: "hub.clear_mode",
  hub_update_document: "hub.update_document",
  hub_record_memory: "hub.record_memory",
  // autoskill-0912 W2: the three canonical governed skill verbs. The retired names
  // (hub_propose_skill / hub_add_skill / hub_apply_skill_sync / hub_evaluate_skill_forge)
  // are one-release ALIASES with no loader entry, so keying them here would arm nothing —
  // an alias is resolved to its canonical before any entry lookup runs.
  hub_skill_save: "hub.propose_skill",
  hub_skill_sync: "hub.apply_skill_sync",
  hub_skill_forge: "hub.evaluate_skill_forge",
  hub_run_skill_forge_aggregation: "hub.run_skill_forge_aggregation",
  hub_dismiss_forge_recommendation: "hub.dismiss_forge_recommendation",
  hub_record_skill_forge_feedback: "hub.record_skill_forge_feedback",
  hub_install_skill: "hub.install_skill",
  hub_resolve_skill_improvement: "hub.resolve_skill_improvement",
  hub_record_skill_contribution: "hub.record_skill_contribution",
  hub_merge_skills: "hub.merge_skills",
  hub_promote_resource: "hub.promote_resource",
  hub_approve_resource_promotion: "hub.approve_resource_promotion",
  hub_grant_resource_share: "hub.grant_resource_share",
  hub_revoke_resource_share: "hub.revoke_resource_share",
  hub_create_resource_crew: "hub.create_resource_crew",
  hub_add_resource_crew_member: "hub.add_resource_crew_member",
  hub_dataset_create: "hub.dataset_create",
  hub_dataset_update: "hub.dataset_update",
  hub_dataset_ingest: "hub.dataset_ingest",
  hub_dataset_void_ingest: "hub.dataset_void_ingest",
  hub_operation_create: "hub.operation_create",
  hub_operation_update: "hub.operation_update",
  hub_operation_set_status: "hub.operation_set_status",
  hub_operation_link_dataset: "hub.operation_link_dataset",
  hub_operation_cycle_open: "hub.operation_cycle_open",
  hub_operation_cycle_close: "hub.operation_cycle_close",
  hub_operation_cycle_abandon: "hub.operation_cycle_abandon",
  hub_create_goal: "hub.create_goal",
  hub_update_goal: "hub.update_goal",
  hub_link_resource_to_goal: "hub.link_resource_to_goal",
  hub_unlink_resource_from_goal: "hub.unlink_resource_from_goal",
  hub_start_run: "hub.start_run",
  hub_append_run_event: "hub.append_run_event",
  hub_finish_run: "hub.finish_run",
  hub_get_diagnostics_bundle: "hub.diagnostics",
  hub_register_trigger: "hub.register_trigger",
  hub_record_inbound_event: "hub.record_inbound_event",
  hub_record_inbound_event_and_dispatch: "hub.record_inbound_event_and_dispatch",
  hub_acp_descriptor: "hub.acp_descriptor",
  hub_acp_session: "hub.acp_session",
  hub_plan_recipe_run: "hub.plan_recipe_run",
  hub_delegate_task: "hub.delegate_task",
  hub_delegate_batch: "hub.delegate_batch",
  hub_join_fanout: "hub.join_fanout",
  hub_complete_workflow_task: "hub.complete_workflow_task",
  hub_cancel_workflow_task: "hub.cancel_workflow_task",
  hub_claim_workflow_task: "hub.claim_workflow_task",
  hub_create_workflow_schedule: "hub.create_workflow_schedule",
  hub_pause_workflow_schedule: "hub.pause_workflow_schedule",
  hub_run_workflow_schedule_now: "hub.run_workflow_schedule_now",
  hub_run_due_workflow_schedules: "hub.run_due_workflow_schedules",
  hub_create_compaction_artifact: "hub.create_compaction_artifact",
  hub_ask_delegation_question: "hub.ask_delegation_question",
  hub_answer_delegation_question: "hub.answer_delegation_question",
  hub_advise_delegation: "hub.advise_delegation",
  hub_acknowledge_delegation_guidance: "hub.acknowledge_delegation_guidance",
  hub_note_delegation_progress: "hub.note_delegation_progress",
  hub_create_soul_profile: "hub.create_soul_profile",
  hub_record_soul_event: "hub.record_soul_event",
  hub_record_resource_version: "hub.record_resource_version",
  hub_record_receipt: "hub.record_receipt",
  hub_decrypt_payload: "hub.decrypt_payload",
  hub_encrypt_payload: "hub.encrypt_payload",
  hub_create_seat_profile: "hub.create_seat_profile",
  hub_record_seat_profile_event: "hub.record_seat_profile_event",
  hub_bind_agent_to_seat: "hub.bind_agent_to_seat",
  hub_revoke_agent_registration: "hub.revoke_agent_registration",
  hub_create_seat_template: "hub.create_seat_template",
  hub_update_seat_template: "hub.update_seat_template",
  hub_onboard_seat_from_template: "hub.onboard_seat_from_template",
  hub_invite_member: "hub.invite_member",
  hub_activate_member: "hub.activate_member",
  hub_change_member_role: "hub.change_member_role",
  hub_disable_member: "hub.disable_member",
  hub_grant_owner_elevation: "hub.grant_owner_elevation",
  hub_revoke_owner_elevation: "hub.revoke_owner_elevation",
  hub_create_project: "hub.create_project",
  hub_rename_project: "hub.rename_project"
} as const;

export function governedCatalogToolForDirectMcpTool(name: string): string | undefined {
  return Object.hasOwn(GOVERNED_DIRECT_MCP_TOOLS, name)
    ? GOVERNED_DIRECT_MCP_TOOLS[name as keyof typeof GOVERNED_DIRECT_MCP_TOOLS]
    : undefined;
}

function assertGovernedDirectMcpHandler(name: string, entry: DeferredToolEntry): void {
  const catalogTool = governedCatalogToolForDirectMcpTool(name);
  if (!catalogTool) return;

  const handlerSource = Function.prototype.toString.call(entry.inspectionHandler ?? entry.handler);
  const routesThroughGovernedWrapper =
    handlerSource.includes("invokeGovernedMcpTool") &&
    (handlerSource.includes(`"${catalogTool}"`) || handlerSource.includes(`'${catalogTool}'`));

  if (!routesThroughGovernedWrapper) {
    throw new Error(
      `MCP direct handler ${name} maps to governed catalog tool ${catalogTool}; route it through invokeGovernedMcpTool instead of a native direct path.`
    );
  }
}

export class HubToolLoader {
  private readonly entries = new Map<string, DeferredToolEntry>();
  private readonly deferred = new Map<string, DeferredToolEntry>();
  private readonly loaded = new Set<string>();
  private readonly pendingPublished = new Set<string>();
  private publish: RegisterToolFn;

  constructor(
    private readonly register: RegisterToolFn,
    private unregister: UnregisterToolFn = () => undefined,
    private readonly options: { advertiseFullCatalog?: boolean } = {}
  ) {
    this.publish = register;
  }

  setPublisher(publish: RegisterToolFn): void {
    this.publish = publish;
  }

  setUnregister(unregister: UnregisterToolFn): void {
    this.unregister = unregister;
  }

  private domainFor(name: string, entry: DeferredToolEntry): DeferredToolDomain | undefined {
    return entry.options.domain ?? (Object.hasOwn(HUB_TOOL_DOMAIN_MAP, name) ? HUB_TOOL_DOMAIN_MAP[name] : undefined);
  }

  /** Route a tool through eager bootstrap, host-published, or lazy deferral. */
  add(name: string, entry: DeferredToolEntry): void {
    assertGovernedDirectMcpHandler(name, entry);
    this.entries.set(name, entry);
    if (entry.rawInputSchema) {
      this.register(name, entry);
      this.loaded.add(name);
      return;
    }
    if (BOOTSTRAP_TOOLS.has(name)) {
      this.register(name, entry);
      this.loaded.add(name);
      return;
    }
    if (this.options.advertiseFullCatalog) {
      // Host-native deferral needs the schema in tools/list, but calling the
      // SDK's server.tool() path after connect would notify once per tool.
      this.publish(name, entry);
      this.loaded.add(name);
      this.pendingPublished.add(name);
      return;
    }
    this.deferred.set(name, entry);
  }

  /**
   * Activate every not-yet-loaded deferred tool whose domain matches. Returns
   * the newly activated names. Idempotent: a repeat call activates nothing again.
   *
   * Publishes each deferred tool through the injected manifest-only callback;
   * it deliberately does not call the eager `register` callback because the
   * SDK's post-connect server.tool() path would notify once per tool. The caller
   * sends one explicit tools/list_changed notification for the completed batch.
   */
  loadDomain(domain: string): string[] {
    const newlyLoaded: string[] = [];
    for (const [name, entry] of this.deferred) {
      if (this.domainFor(name, entry) !== domain) continue;
      if (this.loaded.has(name)) continue;
      this.publish(name, entry);
      this.loaded.add(name);
      newlyLoaded.push(name);
    }
    if (this.options.advertiseFullCatalog) {
      for (const name of [...this.pendingPublished]) {
        const entry = this.entries.get(name);
        if (!entry || this.domainFor(name, entry) !== domain) continue;
        this.pendingPublished.delete(name);
        newlyLoaded.push(name);
      }
    }
    return newlyLoaded;
  }

  /** Activate one exact registered target without publishing unrelated domain tools. */
  loadTool(name: string): string[] {
    const entry = this.entries.get(name);
    if (!entry || this.loaded.has(name)) return [];
    this.publish(name, entry);
    this.loaded.add(name);
    this.pendingPublished.delete(name);
    return [name];
  }

  /** Clear startup-published names before the server accepts its first request. */
  drainPendingPublished(): string[] {
    const names = [...this.pendingPublished];
    this.pendingPublished.clear();
    return names;
  }

  /** Deferred (non-bootstrap) tool names mapped to a domain, loaded or not. */
  domainNames(domain: string): string[] {
    return [...this.entries.entries()]
      .filter(([name, entry]) => this.domainFor(name, entry) === domain)
      .map(([name]) => name);
  }

  /** Atomically replace one generated raw-schema domain from a hydrated snapshot. */
  replaceDynamicDomain(domain: DeferredToolDomain, entries: Array<[string, DeferredToolEntry]>): string[] {
    // Preflight the whole generated snapshot before unregistering anything. Treating malformed
    // input as an empty batch would erase the current catalog; only an actual [] means clear.
    const record = (value: unknown): value is Record<string, unknown> => value !== null &&
      typeof value === "object" && !Array.isArray(value) &&
      (Object.getPrototypeOf(value) === Object.prototype || Object.getPrototypeOf(value) === null);
    const invalid = (): never => { throw new Error("Invalid dynamic tool replacement; current catalog was preserved."); };
    if ((domain !== "proxies" && !(HUB_TOOL_DOMAINS as readonly string[]).includes(domain)) || !Array.isArray(entries)) invalid();
    const nextByName = new Map<string, DeferredToolEntry>();
    for (const tuple of entries) {
      if (!Array.isArray(tuple) || tuple.length !== 2) invalid();
      const [name, candidate] = tuple;
      if (typeof name !== "string" || !name.trim() || nextByName.has(name) || !record(candidate)) invalid();
      if (typeof candidate.description !== "string" || !record(candidate.inputSchema) ||
        typeof candidate.handler !== "function" || !record(candidate.options)) invalid();
      const options = candidate.options;
      const runtimeInputSchema = candidate.runtimeInputSchema;
      if (options.dynamic !== true || (candidate.rawInputSchema !== undefined && !record(candidate.rawInputSchema)) ||
        (candidate.inspectionHandler !== undefined && typeof candidate.inspectionHandler !== "function") ||
        (runtimeInputSchema !== undefined && (runtimeInputSchema === null || typeof runtimeInputSchema !== "object" || typeof runtimeInputSchema.parseAsync !== "function")) ||
        (options.authBinding !== undefined && typeof options.authBinding !== "function") ||
        (options.strictInput !== undefined && typeof options.strictInput !== "boolean") ||
        (options.proxySurface !== undefined && typeof options.proxySurface !== "string")) invalid();
      const proxyContract = options.proxyContract;
      if (proxyContract !== undefined && (!record(proxyContract) ||
        !(["identity", "revision", "catalogToolName"] as const).every((key) => typeof proxyContract[key] === "string" && proxyContract[key].length > 0))) invalid();
      const entry = candidate as unknown as DeferredToolEntry;
      if (this.domainFor(name, entry) !== domain) invalid();
      const existing = this.entries.get(name);
      if (existing && (!existing.options.dynamic || this.domainFor(name, existing) !== domain)) invalid();
      // add() also checks this contract. Run it now so a rejected handler cannot leave the old
      // generated domain half removed before the first replacement is published.
      assertGovernedDirectMcpHandler(name, entry);
      nextByName.set(name, entry);
    }
    const changed: string[] = [];
    for (const [name, entry] of [...this.entries]) {
      if (!entry.options.dynamic || this.domainFor(name, entry) !== domain) continue;
      const next = nextByName.get(name);
      // Generated entries carry a content revision. Preserve the validator, handler and
      // manifest for unchanged contracts; scope is part of the internal revision.
      if (entry.options.proxyContract && next?.options.proxyContract &&
        entry.options.proxyContract.revision === next.options.proxyContract.revision) {
        nextByName.delete(name);
        continue;
      }
      this.unregister(name, entry);
      this.entries.delete(name);
      this.deferred.delete(name);
      this.loaded.delete(name);
      this.pendingPublished.delete(name);
      changed.push(name);
    }
    for (const [name, entry] of nextByName) {
      this.add(name, entry);
      if (!changed.includes(name)) changed.push(name);
    }
    return changed;
  }

  getEntry(name: string): DeferredToolEntry | undefined {
    return this.entries.get(name);
  }

  // The generic domain-module loader consumes only static domains. `proxies`
  // is intercepted in server-context before that handler runs.
  isKnownDomain(domain: string): domain is HubToolDomain {
    return (HUB_TOOL_DOMAINS as readonly string[]).includes(domain);
  }

  isLoaded(name: string): boolean {
    return this.loaded.has(name);
  }

  deferredNames(): string[] {
    return [...this.deferred.keys()];
  }

  loadedNames(): string[] {
    return [...this.loaded];
  }

  staticNames(): string[] {
    return [...this.entries.entries()]
      .filter(([, entry]) => !entry.options.dynamic)
      .map(([name]) => name);
  }
}
