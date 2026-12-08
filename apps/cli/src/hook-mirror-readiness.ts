/**
 * Minimum identity/scope kernel a writable local mirror must carry before a
 * constant-fire hook can trust it. This module is intentionally dependency-free:
 * both the full CLI and the slim hot-hook runtime call this exact predicate.
 */

export interface HookMirrorScope {
  workspaceId: string;
  projectId?: string;
}

const ACTIVE_SEAT_ROLES = new Set(["owner", "admin", "editor", "operator", "viewer"]);
const INVALID_DATA_PROPERTY = Symbol("invalid-data-property");
const MISSING_DATA_PROPERTY = Symbol("missing-data-property");

type SafeRecord = Record<string, unknown>;
type DataPropertyValue = unknown | typeof INVALID_DATA_PROPERTY | typeof MISSING_DATA_PROPERTY;

function argvFlagValue(argv: readonly string[], name: string): string | undefined {
  const flag = `--${name}`;
  for (let index = 0; index < argv.length; index += 1) {
    const token = argv[index];
    if (token === flag) {
      const value = argv[index + 1];
      return value && !value.startsWith("--") && value.trim() ? value.trim() : undefined;
    }
    if (token?.startsWith(`${flag}=`)) {
      const value = token.slice(flag.length + 1).trim();
      return value || undefined;
    }
  }
  return undefined;
}

function argvBooleanFlag(argv: readonly string[], name: string): boolean {
  const flag = `--${name}`;
  return argv.some((token) => token === flag || token === `${flag}=true`);
}

function dataRecord(value: unknown): SafeRecord | undefined {
  if (value === null || typeof value !== "object" || Array.isArray(value)) return undefined;
  const prototype = Object.getPrototypeOf(value);
  if (prototype !== Object.prototype && prototype !== null) return undefined;
  if (Object.getOwnPropertySymbols(value).length > 0) return undefined;
  return value as SafeRecord;
}

function ownDataProperty(record: SafeRecord, name: string): DataPropertyValue {
  const descriptor = Object.getOwnPropertyDescriptor(record, name);
  if (!descriptor) return MISSING_DATA_PROPERTY;
  return Object.prototype.hasOwnProperty.call(descriptor, "value")
    ? descriptor.value
    : INVALID_DATA_PROPERTY;
}

function dataArray(value: unknown): unknown[] | undefined {
  if (!Array.isArray(value) || Object.getOwnPropertySymbols(value).length > 0) return undefined;
  const lengthDescriptor = Object.getOwnPropertyDescriptor(value, "length");
  if (!lengthDescriptor || !Object.prototype.hasOwnProperty.call(lengthDescriptor, "value")) return undefined;
  const length = lengthDescriptor.value;
  if (!Number.isSafeInteger(length) || length < 0) return undefined;

  const names = Object.getOwnPropertyNames(value);
  if (names.length !== length + 1 || names.some((name) => name !== "length" && !/^(0|[1-9]\d*)$/.test(name))) {
    return undefined;
  }

  const values: unknown[] = [];
  for (let index = 0; index < length; index += 1) {
    const descriptor = Object.getOwnPropertyDescriptor(value, String(index));
    if (!descriptor || !Object.prototype.hasOwnProperty.call(descriptor, "value")) return undefined;
    values.push(descriptor.value);
  }
  return values;
}

function collectionValue(dataset: SafeRecord, name: string): unknown[] | undefined {
  const value = ownDataProperty(dataset, name);
  return value === INVALID_DATA_PROPERTY || value === MISSING_DATA_PROPERTY
    ? undefined
    : dataArray(value);
}

function stringValue(record: SafeRecord, name: string): string | undefined {
  const value = ownDataProperty(record, name);
  return typeof value === "string" && value.length > 0 ? value : undefined;
}

function optionalMetadata(actor: SafeRecord): SafeRecord | undefined | typeof INVALID_DATA_PROPERTY {
  const value = ownDataProperty(actor, "metadata");
  if (value === MISSING_DATA_PROPERTY || value === undefined) return undefined;
  if (value === INVALID_DATA_PROPERTY) return INVALID_DATA_PROPERTY;
  return dataRecord(value) ?? INVALID_DATA_PROPERTY;
}

function actorInScope(actor: SafeRecord, workspaceId: string, projectId: string | undefined): boolean {
  if (stringValue(actor, "workspaceId") !== workspaceId) return false;
  const actorProjectId = ownDataProperty(actor, "projectId");
  if (actorProjectId === MISSING_DATA_PROPERTY || actorProjectId === undefined) return true;
  if (actorProjectId === INVALID_DATA_PROPERTY || typeof actorProjectId !== "string" || actorProjectId.length === 0) {
    return false;
  }
  return projectId !== undefined && actorProjectId === projectId;
}

/**
 * A candidate actor must carry an identity of its own. Blank is as unusable as absent:
 * nothing downstream can bind a receipt or a session to a whitespace id.
 */
function hasUsableActorId(actor: SafeRecord): boolean {
  return Boolean(stringValue(actor, "id")?.trim());
}

function implicitActorSupportsSurface(actor: SafeRecord, surface: string): boolean {
  const metadata = optionalMetadata(actor);
  if (metadata === INVALID_DATA_PROPERTY) return false;
  if (metadata) {
    const retired = ownDataProperty(metadata, "retired");
    if (retired === INVALID_DATA_PROPERTY || (retired !== MISSING_DATA_PROPERTY && Boolean(retired))) return false;
  }
  if (stringValue(actor, "surface") === surface) return true;
  if (!metadata) return false;
  const surfaces = ownDataProperty(metadata, "surfaces");
  if (surfaces === MISSING_DATA_PROPERTY || surfaces === undefined || surfaces === INVALID_DATA_PROPERTY) return false;
  const values = dataArray(surfaces);
  return Boolean(values && values.every((value) => typeof value === "string") && values.includes(surface));
}

function hasUsableActorAccess(
  workspace: SafeRecord,
  actor: SafeRecord,
  members: readonly unknown[],
  workspaceId: string
): boolean {
  const ownerId = stringValue(actor, "ownerId");
  if (!ownerId) return false;
  if (stringValue(workspace, "ownerId") === ownerId) return true;
  return members.some((value) => {
    const member = dataRecord(value);
    return Boolean(
      member &&
      stringValue(member, "workspaceId") === workspaceId &&
      stringValue(member, "userId") === ownerId &&
      stringValue(member, "status") === "active" &&
      ACTIVE_SEAT_ROLES.has(stringValue(member, "role") ?? "")
    );
  });
}

/**
 * A harness profile that could actually govern THIS hook: enabled, in the hook's
 * workspace/project scope, and either surface-agnostic or the invoked surface.
 *
 * The scope rule is `isResourceInScope` (`packages/core/src/context/scope.ts`), the predicate
 * `resolveHarnessProfiles` in `packages/core/src/harness.ts` applies — global-vs-project keys on
 * the row's own `scope` field, not on the absence of `projectId`, so the two cannot disagree
 * about which profile a hook resolves. The surface rule is `resolveHarnessProfiles`' as well:
 * `"all"` matches anything, and no `--surface` argument matches any profile.
 *
 * Deliberately NOT filtered by the profile's `events` list. A profile that exists but does not
 * subscribe to this event is a legitimate configuration whose answer is "no extra gating"; the
 * EMPTY set is the pathology — it cannot be told apart from a dataset that never hydrated.
 */
function harnessProfileGovernsHook(
  profile: SafeRecord,
  scope: HookMirrorScope,
  surface: string | undefined
): boolean {
  if (stringValue(profile, "workspaceId") !== scope.workspaceId) return false;
  // Strict own-data `true`: a getter, a truthy string, or an inherited flag is not an
  // enabled profile on a file any local process may have written.
  if (ownDataProperty(profile, "enabled") !== true) return false;
  if (stringValue(profile, "scope") !== "global") {
    if (scope.projectId === undefined) return false;
    if (stringValue(profile, "projectId") !== scope.projectId) return false;
  }
  if (surface === undefined) return true;
  const profileSurface = stringValue(profile, "surface");
  return profileSurface === "all" || profileSurface === surface;
}

/** Resolve the hook's authoritative mirror scope from argv plus the repo binding. */
export function resolveHookMirrorScope(argv: readonly string[], binding: unknown): HookMirrorScope | undefined {
  try {
    const record = dataRecord(binding);
    if (!record) return undefined;
    const workspaceId = stringValue(record, "workspace");
    const boundProjectId = stringValue(record, "project");
    // Project-only legacy bindings need token resolution. A writable mirror cannot
    // authenticate that token, so they must stay on the durable runtime.
    if (!workspaceId || !boundProjectId) return undefined;

    const explicitWorkspace = argvFlagValue(argv, "workspace");
    if (explicitWorkspace && explicitWorkspace !== workspaceId) return undefined;
    if (argvBooleanFlag(argv, "global")) return { workspaceId };

    const explicitProject = argvFlagValue(argv, "project");
    if (explicitProject && explicitProject !== boundProjectId) return undefined;
    return { workspaceId, projectId: boundProjectId };
  } catch {
    return undefined;
  }
}

/**
 * Validate the identity/scope kernel shared by hooks and append-only mirror writes.
 * Hook and SessionStart callers additionally require a governing harness profile;
 * journalling an append-only write locally does not depend on hook governance.
 */
export function mirrorHasRequiredHookKernel(
  dataset: unknown,
  scope: HookMirrorScope,
  argv: readonly string[]
): boolean {
  try {
    const datasetRecord = dataRecord(dataset);
    if (!datasetRecord) return false;
    const workspaces = collectionValue(datasetRecord, "workspaces");
    const projects = collectionValue(datasetRecord, "projects");
    const actors = collectionValue(datasetRecord, "actors");
    const members = collectionValue(datasetRecord, "members");
    if (!workspaces || !projects || !actors || !members) return false;

    const matchingWorkspaces = workspaces
      .map(dataRecord)
      .filter((value): value is SafeRecord => Boolean(value && stringValue(value, "id") === scope.workspaceId));
    if (matchingWorkspaces.length !== 1) return false;
    if (scope.projectId !== undefined) {
      const matchingProjects = projects
        .map(dataRecord)
        .filter((value): value is SafeRecord => Boolean(
          value &&
          stringValue(value, "id") === scope.projectId &&
          stringValue(value, "workspaceId") === scope.workspaceId
        ));
      if (matchingProjects.length !== 1) return false;
    }

    const actorRows = actors
      .map(dataRecord)
      .filter((value): value is SafeRecord => Boolean(value && actorInScope(value, scope.workspaceId, scope.projectId)));
    const explicitActor = argvFlagValue(argv, "actor");
    const surface = argvFlagValue(argv, "surface");
    if (!explicitActor && !surface) return false;
    // Both candidate paths must require a non-empty own-data actor id. The explicit path
    // gets it from the `=== explicitActor` comparison; the implicit `--surface` path
    // filtered only on surface support and the final gate keys on `ownerId`, so an actor
    // row whose id was missing, empty, numeric, or an inherited/accessor property still
    // qualified as the sole candidate and the mirror was trusted (G089, triage-0821).
    const candidates = explicitActor
      ? actorRows.filter((actor) => stringValue(actor, "id") === explicitActor)
      : actorRows.filter((actor) => hasUsableActorId(actor) && implicitActorSupportsSurface(actor, surface!));
    if (candidates.length !== 1) return false;
    return hasUsableActorAccess(matchingWorkspaces[0]!, candidates[0]!, members, scope.workspaceId);
  } catch {
    // Snapshot data is writable local input. Any hostile accessor, prototype,
    // symbol, proxy trap, or malformed shape degrades to the durable store.
    return false;
  }
}

/** Use the same surface parsing for identity and governance readiness. */
export function resolveHookMirrorSurface(argv: readonly string[]): string | undefined {
  return argvFlagValue(argv, "surface");
}

/**
 * Require a profile that could govern the hook before trusting a warm mirror.
 * A missing collection, a non-array, and an empty match set all fall back to the
 * durable store, allowing SessionStart to republish a complete mirror. Without a
 * profile, `evaluateHookEvent` takes the `!profile` branch and stamps no closeout marker.
 */
export function mirrorHasGoverningHarnessProfile(
  dataset: unknown,
  scope: HookMirrorScope,
  surface: string | undefined
): boolean {
  try {
    const datasetRecord = dataRecord(dataset);
    if (!datasetRecord) return false;
    const harnessProfiles = collectionValue(datasetRecord, "harnessProfiles");
    if (!harnessProfiles) return false;
    return harnessProfiles.some((value) => {
      const profile = dataRecord(value);
      return Boolean(profile && harnessProfileGovernsHook(profile, scope, surface));
    });
  } catch {
    // Snapshot data is writable local input. Any hostile accessor, prototype,
    // symbol, proxy trap, or malformed shape degrades to the durable store.
    return false;
  }
}

/**
 * Process-local hand-off of the slim hook loader's store-mode decision to the full runtime module.
 *
 * The full module initializes during evaluation, before a dynamic import resolves, so an ordinary
 * function argument arrives too late. The slim loader keeps its already-resolved hook mode here
 * only for that import window and clears it as soon as evaluation finishes. It lives in this
 * module because both loaders already import it: a module of its own would add a static edge to
 * the CLI boot graph for two functions.
 */
export interface RuntimeStoreInitialization {
  hookStoreMode: string | undefined;
}

const PENDING_INITIALIZATION = Symbol.for("@serai/cli/pending-runtime-store-initialization");
type InitializationGlobal = typeof globalThis & {
  [PENDING_INITIALIZATION]?: RuntimeStoreInitialization;
};

export function setPendingRuntimeStoreInitialization(
  initialization: RuntimeStoreInitialization | undefined
): void {
  const state = globalThis as InitializationGlobal;
  if (initialization) state[PENDING_INITIALIZATION] = initialization;
  else delete state[PENDING_INITIALIZATION];
}

export function pendingRuntimeStoreInitialization(): RuntimeStoreInitialization | undefined {
  return (globalThis as InitializationGlobal)[PENDING_INITIALIZATION];
}
