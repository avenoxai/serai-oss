import { existsSync, mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { isAbsolute, join, relative } from "node:path";
import {
  createDemoDataset,
  createEmptyDataset,
  JsonlHubStore,
  MirrorSnapshotStore,
  persistMirrorSnapshot,
  planRuntimeStore,
  SqliteHubStore,
  type HubDataset,
  type RuntimeStoreFacts
} from "@serai/core";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { resolveSeraiCacheDir } from "../src/agent-config.js";
import { mirrorHasGoverningHarnessProfile, mirrorHasRequiredHookKernel, resolveHookMirrorScope } from "../src/hook-mirror-readiness.js";
import {
  resolveHookStoreMode as resolveFullHookStoreMode,
  shouldUseWarmMirrorForSessionStart
} from "../src/runtime-store.js";
import {
  createHookRuntimeStoreExtras,
  resolveHookStoreMode as resolveHotHookStoreMode,
  shouldUseFullRuntimeFallbackForHook
} from "../src/runtime-store-hook.js";

const HOOK_STOP_ARGV = ["node", "hub", "hook-stop", "--surface", "codex", "--json"] as const;
const HOOK_PRETOOL_ARGV = ["node", "hub", "hook-pretool", "--surface", "codex", "--json"] as const;
const HOOK_STOP_WITH_OUTCOMES_ARGV = [
  "node",
  "hub",
  "hook-stop",
  "--surface",
  "codex",
  "--skillOutcomes",
  '[{"slug":"serai-agent-bootstrap","outcome":"helped"}]',
  "--json"
] as const;
const HOOK_STOP_WITH_EXPLICIT_ACTOR_ARGV = [
  "node",
  "hub",
  "hook-stop",
  "--surface",
  "codex",
  "--actor",
  "agent_readonly",
  "--json"
] as const;
const HOOK_STOP_GLOBAL_ARGV = [
  "node",
  "hub",
  "hook-stop",
  "--surface",
  "codex",
  "--global",
  "--json"
] as const;
const HOOK_STOP_CLI_ARGV = ["node", "hub", "hook-stop", "--surface", "cli", "--json"] as const;
const HOOK_STOP_WITHOUT_SURFACE_ARGV = ["node", "hub", "hook-stop", "--json"] as const;
const HOOK_STOP_ACTOR_ONLY_ARGV = ["node", "hub", "hook-stop", "--actor", "agent_codex", "--json"] as const;
const SESSION_START_ARGV = ["session-start", "--surface", "codex", "--json"] as const;

/**
 * STOP-REM-1: harness profiles joined the hook-readiness kernel, so any fixture that needs the
 * mirror to be READY must carry a profile that could govern the hook under test. One shared
 * factory, so no fixture "repairs" itself by weakening an assertion instead of seeding state.
 * Cloned off the demo project profile, so a fixture's rules cannot drift from the real shape.
 */
type HarnessProfileFixture = HubDataset["harnessProfiles"][number];
function governingProfile(overrides: Partial<HarnessProfileFixture> = {}): HarnessProfileFixture {
  const template = createDemoDataset().harnessProfiles.find((profile) => profile.id === "harness_project_agents");
  if (!template) throw new Error("expected the demo project harness profile as the fixture template");
  return { ...template, id: "harness_fixture_governing", ...overrides };
}

function boundRepo(config: { workspace?: string; project: string } = { workspace: "ws_demo", project: "proj_serai" }): string {
  const root = realpathSync(mkdtempSync(join(tmpdir(), "serai-hook-store-selection-")));
  mkdirSync(join(root, ".git"), { recursive: true });
  mkdirSync(join(root, ".serai"), { recursive: true });
  writeFileSync(
    join(root, ".serai", "config.json"),
    `${JSON.stringify({ ...config, schemaVersion: 1 })}\n`
  );
  return root;
}

function persistBoundSnapshot(
  root: string,
  dataset: HubDataset,
  scope: { workspaceId: string; projectId?: string } = { workspaceId: "ws_demo", projectId: "proj_serai" }
): void {
  const mirrorDir = resolveSeraiCacheDir(root);
  if (!mirrorDir) throw new Error("expected bound repo mirror directory");
  persistMirrorSnapshot(mirrorDir, dataset, scope);
}

const selectors = [
  ["full CLI", resolveFullHookStoreMode],
  ["hot hook", resolveHotHookStoreMode]
] as const;

describe("hot-hook runtime backend parity", () => {
  const envKeys = [
    "HOME", "NODE_ENV", "SERAI_RUNTIME_MODE", "SERAI_STORE_MODE", "SERAI_STORE_PATH",
    "SERAI_SQLITE_CREATE_IF_MISSING", "SERAI_CONTEXT_CACHE_PATH", "SERAI_DEPLOYMENT_CONCURRENCY",
    "SUPABASE_URL", "NEXT_PUBLIC_SUPABASE_URL", "SUPABASE_SERVICE_ROLE_KEY"
  ] as const;
  let root: string;
  let originalCwd: string;
  let originalArgv: string[];

  beforeEach(() => {
    root = boundRepo();
    originalCwd = process.cwd();
    originalArgv = process.argv;
    process.chdir(root);
    process.argv = ["node", "hub", "hook-start", "--surface", "codex", "--json"];
    for (const key of envKeys) vi.stubEnv(key, undefined);
    vi.stubEnv("HOME", root);
    vi.stubEnv("NODE_ENV", "test");
  });

  afterEach(() => {
    process.argv = originalArgv;
    process.chdir(originalCwd);
    vi.unstubAllEnvs();
    rmSync(root, { recursive: true, force: true });
  });

  function facts(overrides: Partial<RuntimeStoreFacts> = {}): RuntimeStoreFacts {
    return {
      demoMode: false,
      productionMode: false,
      hasSupabaseRuntime: false,
      sqliteCreateIfMissing: false,
      ...overrides
    };
  }

  function markerDataset(seed: HubDataset = createEmptyDataset()): HubDataset {
    const marker = createDemoDataset().actors[0];
    if (!marker) throw new Error("expected demo actor fixture");
    seed.actors = [...seed.actors, { ...marker, id: "agent_hook_store_parity" }];
    return seed;
  }

  function seedDurablePath(kind: "jsonl" | "sqlite", path: string, seed = createEmptyDataset()): void {
    if (kind === "jsonl") {
      new JsonlHubStore(seed, path).appendActor(markerDataset().actors[0]!);
      return;
    }
    const store = new SqliteHubStore(seed, path, { createIfMissing: true });
    store.appendActor(markerDataset().actors[0]!);
    store.close();
  }

  it.each([
    { name: "development in-memory", expected: "in-memory" },
    { name: "demo in-memory ahead of a mirror", demo: true, mode: "mirror", mirror: true, expected: "in-memory" },
    { name: "JSONL", file: "jsonl", expected: "jsonl" },
    { name: "production JSONL", production: true, file: "jsonl", expected: "jsonl" },
    { name: "production demo JSONL with matching demo seed", demo: true, production: true, file: "demo-jsonl", expected: "jsonl" },
    { name: "warm mirror", mode: "mirror", mirror: true, readback: true, expected: "mirror" },
    { name: "mirror mode without a snapshot", mode: "mirror", expected: "mirror" },
    { name: "pre-existing SQLite", mode: "sqlite", file: "sqlite", expected: "sqlite" },
    { name: "create-if-missing SQLite despite Supabase env", mode: "sqlite", file: "sqlite-new", credentials: true, create: true, expected: "sqlite" }
  ])("drives the real $name store through the same local plan", async ({ demo, production, mode, mirror, readback, file, credentials, create, expected }) => {
    const path = file ? join(root, file.includes("sqlite") ? "hub.sqlite" : "hub.jsonl") : undefined;
    if (file === "jsonl" || file === "sqlite") seedDurablePath(file, path!);
    if (file === "demo-jsonl") seedDurablePath("jsonl", path!, createDemoDataset());
    if (mirror) persistBoundSnapshot(root, markerDataset());
    if (demo) vi.stubEnv("SERAI_RUNTIME_MODE", "demo");
    if (production) vi.stubEnv("NODE_ENV", "production");
    if (mode) vi.stubEnv("SERAI_STORE_MODE", mode);
    if (path) vi.stubEnv("SERAI_STORE_PATH", path);
    if (create) vi.stubEnv("SERAI_SQLITE_CREATE_IF_MISSING", "1");
    if (credentials) {
      vi.stubEnv("SUPABASE_URL", "https://runtime-fixture.invalid");
      vi.stubEnv("SUPABASE_SERVICE_ROLE_KEY", "FAKE_TEST_SERVICE_ROLE");
    }

    const mirrorDir = mode === "mirror" ? resolveSeraiCacheDir(root) : undefined;
    const plan = planRuntimeStore(facts({
      demoMode: Boolean(demo), productionMode: Boolean(production), storeMode: mode,
      storePath: path, mirrorDir, hasSupabaseRuntime: Boolean(credentials), sqliteCreateIfMissing: Boolean(create)
    }));
    const store = await createHookRuntimeStoreExtras();
    try {
      expect(plan.backend).toBe(expected);
      expect(store.capabilities.backendKind).toBe(plan.backend);
      if (file === "jsonl" || file === "sqlite" || file === "demo-jsonl" || readback) {
        expect(store.snapshot().actors.map((actor) => actor.id)).toContain("agent_hook_store_parity");
      }
      if (file === "sqlite-new") {
        const fixtureRelativePath = relative(root, path!);
        expect(fixtureRelativePath.startsWith("..")).toBe(false);
        expect(isAbsolute(fixtureRelativePath)).toBe(false);
        expect(existsSync(path!)).toBe(true);
      }
    } finally {
      if (store instanceof SqliteHubStore) store.close();
    }
  });

  it("rejects production demo mode without a durable path", async () => {
    vi.stubEnv("NODE_ENV", "production");
    vi.stubEnv("SERAI_RUNTIME_MODE", "demo");
    expect(() => planRuntimeStore(facts({ demoMode: true, productionMode: true }))).toThrow(
      /^Serai production demo runtime requires SERAI_STORE_PATH; in-memory production stores are not durable\.$/
    );
    await expect(createHookRuntimeStoreExtras()).rejects.toThrow(
      /^Serai production demo runtime requires SERAI_STORE_PATH; in-memory production stores are not durable\.$/
    );
  });

  it.each([false, true])("rejects explicit SQLite without a path before construction (create=%s)", async (create) => {
    vi.stubEnv("SERAI_STORE_MODE", "sqlite");
    if (create) vi.stubEnv("SERAI_SQLITE_CREATE_IF_MISSING", "1");
    expect(() => planRuntimeStore(facts({ storeMode: "sqlite", sqliteCreateIfMissing: create })))
      .toThrow(/^SERAI_STORE_MODE=sqlite requires SERAI_STORE_PATH\.$/);
    await expect(createHookRuntimeStoreExtras()).rejects
      .toThrow(/^SERAI_STORE_MODE=sqlite requires SERAI_STORE_PATH\.$/);
  });

  it("rejects a missing explicit SQLite database unless creation is enabled", async () => {
    const path = join(root, "missing.sqlite");
    vi.stubEnv("SERAI_STORE_MODE", "sqlite");
    vi.stubEnv("SERAI_STORE_PATH", path);
    await expect(createHookRuntimeStoreExtras()).rejects.toThrow(
      `SQLite store file does not exist: ${path}. Refusing to create a fresh empty governance ledger at runtime ` +
      "(fail-closed). If this is an intentional first-run bootstrap, set SERAI_SQLITE_CREATE_IF_MISSING=1."
    );
    expect(existsSync(path)).toBe(false);
  });

  it("pins JSONL local fallback versus full-core Supabase precedence", async () => {
    const path = join(root, "local.jsonl");
    seedDurablePath("jsonl", path);
    vi.stubEnv("NODE_ENV", "production");
    vi.stubEnv("SERAI_STORE_PATH", path);
    vi.stubEnv("SUPABASE_URL", "https://runtime-fixture.invalid");
    vi.stubEnv("SUPABASE_SERVICE_ROLE_KEY", "FAKE_TEST_SERVICE_ROLE");
    expect(planRuntimeStore(facts({ productionMode: true, storePath: path, hasSupabaseRuntime: true })))
      .toEqual({ backend: "supabase" });
    const store = await createHookRuntimeStoreExtras();
    expect(store.capabilities.backendKind).toBe("jsonl");
    expect(store.snapshot().actors.map((actor) => actor.id)).toContain("agent_hook_store_parity");
  });

  it("pins production refusal instead of direct Supabase hook hydration", async () => {
    vi.stubEnv("NODE_ENV", "production");
    vi.stubEnv("SUPABASE_URL", "https://runtime-fixture.invalid");
    vi.stubEnv("SUPABASE_SERVICE_ROLE_KEY", "FAKE_TEST_SERVICE_ROLE");
    expect(planRuntimeStore(facts({ productionMode: true, hasSupabaseRuntime: true }))).toEqual({ backend: "supabase" });
    await expect(createHookRuntimeStoreExtras()).rejects.toThrow(
      /^Serai production hook runtime requires a local mirror or SERAI_STORE_PATH; constant-fire hooks do not hydrate Supabase directly\.$/
    );
  });
});

describe("hook mirror auto-selection", () => {
  const roots: string[] = [];
  let previousCachePath: string | undefined;

  beforeEach(() => {
    previousCachePath = process.env.SERAI_CONTEXT_CACHE_PATH;
    delete process.env.SERAI_CONTEXT_CACHE_PATH;
  });

  afterEach(() => {
    if (previousCachePath === undefined) delete process.env.SERAI_CONTEXT_CACHE_PATH;
    else process.env.SERAI_CONTEXT_CACHE_PATH = previousCachePath;
    while (roots.length > 0) rmSync(roots.pop()!, { recursive: true, force: true });
  });

  it.each(selectors)("%s falls through to live for an absent lifecycle snapshot", (_name, selectMode) => {
    const root = boundRepo();
    roots.push(root);

    expect(selectMode(HOOK_STOP_ARGV, root)).toBeUndefined();
  });

  it.each(selectors)("%s falls through to live for a scope-mismatched lifecycle snapshot", (_name, selectMode) => {
    const root = boundRepo();
    roots.push(root);
    const mirrorDir = resolveSeraiCacheDir(root);
    if (!mirrorDir) throw new Error("expected bound repo mirror directory");
    persistMirrorSnapshot(mirrorDir, createDemoDataset(), {
      workspaceId: "ws_other",
      projectId: "proj_other"
    });

    expect(selectMode(HOOK_STOP_ARGV, root)).toBeUndefined();
  });

  it.each(selectors)("%s keeps cold PreToolUse local while rejecting foreign snapshot data", (_name, selectMode) => {
    const root = boundRepo();
    roots.push(root);
    const mirrorDir = resolveSeraiCacheDir(root);
    if (!mirrorDir) throw new Error("expected bound repo mirror directory");

    expect(selectMode(HOOK_PRETOOL_ARGV, root)).toBe("mirror");
    persistMirrorSnapshot(mirrorDir, createDemoDataset(), {
      workspaceId: "ws_other",
      projectId: "proj_other"
    });
    expect(selectMode(HOOK_PRETOOL_ARGV, root)).toBe("mirror");
    const store = new MirrorSnapshotStore(createEmptyDataset(), mirrorDir, {
      expectedScope: { workspaceId: "ws_demo", projectId: "proj_serai" }
    });
    expect(store.snapshot().workspaces).toEqual([]);
  });

  it.each(selectors)("%s falls through when the repo binding omits workspace authority", (_name, selectMode) => {
    const root = boundRepo({ project: "proj_serai" });
    roots.push(root);
    persistBoundSnapshot(root, createDemoDataset());
    expect(selectMode(HOOK_STOP_ARGV, root)).toBeUndefined();

    persistBoundSnapshot(root, createDemoDataset(), { workspaceId: "ws_foreign", projectId: "proj_foreign" });
    expect(selectMode(HOOK_STOP_ARGV, root)).toBeUndefined();
  });

  it.each(selectors)("%s falls through for a correct-scope empty lifecycle kernel", (_name, selectMode) => {
    const root = boundRepo();
    roots.push(root);
    persistBoundSnapshot(root, createEmptyDataset());

    expect(selectMode(HOOK_STOP_ARGV, root)).toBeUndefined();
  });

  it.each(selectors)("%s requires the exact bound workspace row", (_name, selectMode) => {
    const root = boundRepo();
    roots.push(root);
    const dataset = createDemoDataset();
    dataset.workspaces = dataset.workspaces.filter((workspace) => workspace.id !== "ws_demo");
    persistBoundSnapshot(root, dataset);

    expect(selectMode(HOOK_STOP_ARGV, root)).toBeUndefined();
  });

  it.each(selectors)("%s requires the exact bound project row", (_name, selectMode) => {
    const root = boundRepo();
    roots.push(root);
    const dataset = createDemoDataset();
    dataset.projects = dataset.projects.filter((project) => project.id !== "proj_serai");
    persistBoundSnapshot(root, dataset);

    expect(selectMode(HOOK_STOP_ARGV, root)).toBeUndefined();
  });

  it.each(selectors)("%s requires a single actor matching the invoked surface", (_name, selectMode) => {
    const root = boundRepo();
    roots.push(root);
    const noActorDataset = createDemoDataset();
    noActorDataset.actors = noActorDataset.actors.filter((actor) => actor.surface !== "codex");
    persistBoundSnapshot(root, noActorDataset);
    expect(selectMode(HOOK_STOP_ARGV, root)).toBeUndefined();

    const ambiguousActorDataset = createDemoDataset();
    const actor = ambiguousActorDataset.actors.find((candidate) => candidate.id === "agent_codex");
    if (!actor) throw new Error("expected demo Codex actor");
    ambiguousActorDataset.actors.push({ ...actor, id: "agent_codex_ambiguous" });
    persistBoundSnapshot(root, ambiguousActorDataset);
    expect(selectMode(HOOK_STOP_ARGV, root)).toBeUndefined();
  });

  it.each(selectors)("%s falls durable when neither actor nor surface is explicit", (_name, selectMode) => {
    const root = boundRepo();
    roots.push(root);
    persistBoundSnapshot(root, createDemoDataset());

    expect(selectMode(HOOK_STOP_WITHOUT_SURFACE_ARGV, root)).toBeUndefined();
  });

  it.each(selectors)("%s excludes retired actors from implicit surface resolution", (_name, selectMode) => {
    const root = boundRepo();
    roots.push(root);
    const dataset = createDemoDataset();
    dataset.actors = dataset.actors.map((actor) =>
      actor.id === "agent_codex" ? { ...actor, metadata: { ...(actor.metadata ?? {}), retired: true } } : actor
    );
    persistBoundSnapshot(root, dataset);

    expect(selectMode(HOOK_STOP_ARGV, root)).toBeUndefined();
  });

  it.each(selectors)("%s treats project and workspace-global surface actors as ambiguous", (_name, selectMode) => {
    const root = boundRepo();
    roots.push(root);
    const dataset = createDemoDataset();
    const actor = dataset.actors.find((candidate) => candidate.id === "agent_codex");
    if (!actor) throw new Error("expected demo Codex actor");
    dataset.actors.push({ ...actor, id: "agent_codex_global", projectId: undefined });
    persistBoundSnapshot(root, dataset);

    expect(selectMode(HOOK_STOP_ARGV, root)).toBeUndefined();
  });

  it.each(selectors)("%s requires the resolved actor to own or hold an active workspace seat", (_name, selectMode) => {
    const root = boundRepo();
    roots.push(root);
    const dataset = createDemoDataset();
    dataset.workspaces = dataset.workspaces.map((workspace) =>
      workspace.id === "ws_demo" ? { ...workspace, ownerId: "user_someone_else" } : workspace
    );
    dataset.members = dataset.members.filter((member) => member.userId !== "user_avenox");
    persistBoundSnapshot(root, dataset);

    expect(selectMode(HOOK_STOP_ARGV, root)).toBeUndefined();
  });

  it.each(selectors)("%s rejects malformed lifecycle kernel shapes without throwing", (_name, selectMode) => {
    const root = boundRepo();
    roots.push(root);
    const malformedDatasets = [
      { ...createDemoDataset(), workspaces: {} },
      { ...createDemoDataset(), projects: null },
      { ...createDemoDataset(), actors: "not-an-array" },
      { ...createDemoDataset(), members: { rows: [] } }
    ] as unknown as HubDataset[];

    for (const dataset of malformedDatasets) {
      expect(() => persistBoundSnapshot(root, dataset)).not.toThrow();
      expect(() => selectMode(HOOK_STOP_ARGV, root)).not.toThrow();
      expect(selectMode(HOOK_STOP_ARGV, root)).toBeUndefined();
    }
  });

  it("shared readiness ignores inherited kernel rows and never invokes accessors", () => {
    const demo = createDemoDataset();
    const inheritedKernel = Object.create({
      workspaces: demo.workspaces,
      projects: demo.projects,
      actors: demo.actors,
      members: demo.members
    }) as unknown;
    expect(mirrorHasRequiredHookKernel(inheritedKernel, { workspaceId: "ws_demo", projectId: "proj_serai" }, HOOK_STOP_ARGV)).toBe(false);

    let getterCalls = 0;
    const accessorKernel = { ...createDemoDataset() } as Record<string, unknown>;
    Object.defineProperty(accessorKernel, "actors", {
      enumerable: true,
      configurable: true,
      get() {
        getterCalls += 1;
        return demo.actors;
      }
    });
    expect(mirrorHasRequiredHookKernel(accessorKernel, { workspaceId: "ws_demo", projectId: "proj_serai" }, HOOK_STOP_ARGV)).toBe(false);
    expect(getterCalls).toBe(0);
  });

  // G089 (triage-0821): the implicit `--surface` candidate filter checked only surface
  // support, and the final gate keys on `ownerId` — so an actor row with no usable own
  // id still qualified as the sole candidate and the mirror was trusted.
  describe("implicit --surface candidates require a usable own-data actor id (G089)", () => {
    const scope = { workspaceId: "ws_demo", projectId: "proj_serai" };

    function datasetWithActorIds(mutate: (actor: Record<string, unknown>) => void): unknown {
      const demo = createDemoDataset();
      const actors = demo.actors.map((actor) => {
        const clone: Record<string, unknown> = { ...actor };
        mutate(clone);
        return clone;
      });
      return { ...demo, actors };
    }

    it("accepts the unmutated demo kernel as the control", () => {
      expect(mirrorHasRequiredHookKernel(createDemoDataset(), scope, HOOK_STOP_ARGV)).toBe(true);
    });

    it.each([
      ["missing", (actor: Record<string, unknown>) => { delete actor.id; }],
      ["empty", (actor: Record<string, unknown>) => { actor.id = ""; }],
      ["whitespace", (actor: Record<string, unknown>) => { actor.id = "   "; }],
      ["numeric", (actor: Record<string, unknown>) => { actor.id = 42; }],
      ["null", (actor: Record<string, unknown>) => { actor.id = null; }],
      ["accessor", (actor: Record<string, unknown>) => {
        Object.defineProperty(actor, "id", { enumerable: true, configurable: true, get: () => "agent_codex" });
      }]
    ])("degrades to the durable store when the actor id is %s", (_label, mutate) => {
      expect(mirrorHasRequiredHookKernel(datasetWithActorIds(mutate), scope, HOOK_STOP_ARGV)).toBe(false);
    });
  });

  /**
   * STOP-REM-1 (root cause §A.3, live 2026-09-13→18): the readiness predicate validated the
   * identity kernel only and documented harness profiles as "legal empty optional state". A
   * snapshot that hydrated actors but not profiles was therefore trusted, `evaluateHookEvent`
   * answered it on the ungoverned `!profile` branch — which stamps no closeout marker — and
   * 77/77 claude-code Stops ran ungoverned for five days while the advisory reminder looped.
   */
  describe("the governance kernel: a snapshot with no usable harness profile is not hook-ready", () => {
    const scope = { workspaceId: "ws_demo", projectId: "proj_serai" };
    const globalScope = { workspaceId: "ws_demo" };

    function withProfiles(profiles: unknown): unknown {
      return { ...createDemoDataset(), harnessProfiles: profiles };
    }

    it("accepts the unmutated demo kernel as the control", () => {
      expect(mirrorHasGoverningHarnessProfile(createDemoDataset(), scope, "codex")).toBe(true);
    });

    it.each([
      ["the harnessProfiles key is absent", () => {
        const dataset = { ...createDemoDataset() } as Record<string, unknown>;
        delete dataset.harnessProfiles;
        return dataset;
      }],
      ["harnessProfiles is an empty array", () => withProfiles([])],
      ["harnessProfiles is not an array", () => withProfiles({ rows: [governingProfile()] })],
      ["harnessProfiles is null", () => withProfiles(null)],
      ["every profile is disabled", () => withProfiles([governingProfile({ enabled: false })])],
      ["enabled is a truthy non-boolean", () => withProfiles([{ ...governingProfile(), enabled: "true" }])],
      ["the only profile belongs to another workspace", () => withProfiles([governingProfile({ workspaceId: "ws_other" })])],
      ["the only profile belongs to another project", () => withProfiles([governingProfile({ projectId: "proj_other" })])],
      ["the only profile serves a different surface", () => withProfiles([governingProfile({ surface: "mcp" })])],
      ["a project-scoped profile carries no projectId", () => withProfiles([governingProfile({ projectId: undefined })])]
    ])("degrades to the durable store when %s", (_label, build) => {
      expect(mirrorHasGoverningHarnessProfile(build(), scope, "codex")).toBe(false);
    });

    it.each([
      ["a project-scoped profile for the exact surface", governingProfile({ surface: "codex" })],
      ["a project-scoped profile whose surface is all", governingProfile({ surface: "all" })],
      ["a workspace-global profile", governingProfile({ id: "harness_fixture_global", scope: "global", projectId: undefined, surface: "codex" })]
    ])("stays local-first on %s", (_label, profile) => {
      expect(mirrorHasGoverningHarnessProfile(withProfiles([profile]), scope, "codex")).toBe(true);
    });

    // A workspace-global hook resolves no project, so `isResourceInScope`'s rule — the one
    // `resolveHarnessProfiles` applies — admits only `scope: "global"` rows. The two predicates
    // must not disagree about which profile the hook would resolve. The actor is made
    // workspace-global too, because a project actor fails the IDENTITY gate under this scope
    // (covered above) and would mask which gate the profile fixture is actually exercising.
    function globalReadyDataset(profiles: unknown): unknown {
      const dataset = createDemoDataset();
      dataset.projects = [];
      dataset.actors = dataset.actors.map((actor) =>
        actor.id === "agent_codex" ? { ...actor, projectId: undefined } : actor
      );
      return { ...dataset, harnessProfiles: profiles };
    }

    it.each([
      ["a global profile", governingProfile({ id: "harness_fixture_global", scope: "global", projectId: undefined, surface: "codex" }), true],
      ["a project profile", governingProfile({ surface: "codex" }), false]
    ])("resolves a workspace-global hook with %s", (_label, profile, expected) => {
      expect(mirrorHasGoverningHarnessProfile(globalReadyDataset([profile]), globalScope, "codex")).toBe(expected);
    });

    // The `events` list is deliberately NOT part of readiness: a profile that does not subscribe
    // to this event is a real configuration whose answer is "no extra gating". Only the empty
    // profile set is indistinguishable from a failed hydration.
    it("accepts a profile that does not subscribe to the invoked event", () => {
      expect(mirrorHasGoverningHarnessProfile(
        withProfiles([governingProfile({ surface: "codex", events: ["PreToolUse"] })]),
        scope,
        "codex"
      )).toBe(true);
    });

    // `--actor` with no `--surface` mirrors `resolveHarnessProfiles`' rule for an undefined
    // surface: every enabled in-scope profile qualifies, whatever surface it names.
    it("accepts any surface when only --actor was supplied", () => {
      expect(mirrorHasGoverningHarnessProfile(
        withProfiles([governingProfile({ surface: "mcp" })]),
        scope,
        undefined
      )).toBe(true);
    });

    it.each([
      ["a null row", [null]],
      ["an array row", [[governingProfile()]]],
      ["a string row", ["harness_project_agents"]],
      ["a JSON __proto__ row", [JSON.parse('{"__proto__":{"enabled":true}}')]],
      ["a row carrying a symbol key", [Object.assign({ ...governingProfile() }, { [Symbol("x")]: 1 })]]
    ])("rejects %s without throwing", (_label, profiles) => {
      expect(() => mirrorHasGoverningHarnessProfile(withProfiles(profiles), scope, "codex")).not.toThrow();
      expect(mirrorHasGoverningHarnessProfile(withProfiles(profiles), scope, "codex")).toBe(false);
    });

    it("rejects a throwing accessor on a profile row and never invokes it", () => {
      let getterCalls = 0;
      const row = { ...governingProfile() } as Record<string, unknown>;
      Object.defineProperty(row, "enabled", {
        enumerable: true,
        configurable: true,
        get() {
          getterCalls += 1;
          throw new Error("profile accessor must never run");
        }
      });

      expect(mirrorHasGoverningHarnessProfile(withProfiles([row]), scope, "codex")).toBe(false);
      expect(getterCalls).toBe(0);
    });

    it("rejects a throwing accessor at a profile array index and never invokes it", () => {
      let getterCalls = 0;
      const profiles: unknown[] = [];
      // Defining an index key updates the array's own `length` to 1 for free; `length` itself
      // is non-configurable on an array and must not be redefined.
      Object.defineProperty(profiles, "0", {
        enumerable: true,
        configurable: true,
        get() {
          getterCalls += 1;
          throw new Error("profile index accessor must never run");
        }
      });
      expect(profiles).toHaveLength(1);

      expect(mirrorHasGoverningHarnessProfile(withProfiles(profiles), scope, "codex")).toBe(false);
      expect(getterCalls).toBe(0);
    });

    // `dataRecord` deliberately admits a null-prototype plain object: it carries no inherited
    // surface at all, so it is SAFER than a normal literal, not hostile. Pinned so a future
    // hardening pass cannot silently start rejecting well-formed rows the mirror may hold.
    it("accepts a well-formed row with a null prototype", () => {
      const row = Object.assign(Object.create(null) as Record<string, unknown>, governingProfile({ surface: "codex" }));
      expect(mirrorHasGoverningHarnessProfile(withProfiles([row]), scope, "codex")).toBe(true);
    });

    it.each(["missing", "different surface"] as const)(
      "keeps the identity-ready snapshot cold for hooks and SessionStart when its governing profile is %s",
      (profileState) => {
        const root = boundRepo();
        roots.push(root);
        const dataset = createDemoDataset();
        dataset.harnessProfiles = profileState === "missing"
          ? []
          : dataset.harnessProfiles.map((profile) => ({ ...profile, surface: "mcp" }));
        persistBoundSnapshot(root, dataset);

        expect(mirrorHasRequiredHookKernel(dataset, scope, HOOK_STOP_ARGV)).toBe(true);
        expect(mirrorHasGoverningHarnessProfile(dataset, scope, "codex")).toBe(false);
        for (const [, selectMode] of selectors) {
          expect(selectMode(HOOK_STOP_ARGV, root)).toBeUndefined();
          expect(selectMode(["hook-stop", "--surface=codex"], root)).toBeUndefined();
        }
        expect(shouldUseWarmMirrorForSessionStart(SESSION_START_ARGV, root)).toBe(false);
        expect(shouldUseWarmMirrorForSessionStart(["session-start", "--surface=codex"], root)).toBe(false);

        dataset.harnessProfiles = [governingProfile({ surface: "codex" })];
        persistBoundSnapshot(root, dataset);
        for (const [, selectMode] of selectors) {
          expect(selectMode(HOOK_STOP_ARGV, root)).toBe("mirror");
          expect(selectMode(["hook-stop", "--surface=codex"], root)).toBe("mirror");
        }
        expect(shouldUseWarmMirrorForSessionStart(SESSION_START_ARGV, root)).toBe(true);
        expect(shouldUseWarmMirrorForSessionStart(["session-start", "--surface=codex"], root)).toBe(true);
      }
    );

    // The end-to-end consequence, on the real selector both hook entrypoints use: a lifecycle
    // hook leaves the mirror for the durable store, while the two cold DECISION hooks keep their
    // fail-closed local classification (they never depended on a profile being present).
    it.each(selectors)("%s sends a profile-less lifecycle hook to the durable store", (_name, selectMode) => {
      const root = boundRepo();
      roots.push(root);
      const dataset = createDemoDataset();
      dataset.harnessProfiles = [];
      persistBoundSnapshot(root, dataset);

      expect(selectMode(HOOK_STOP_ARGV, root)).toBeUndefined();
      expect(selectMode(HOOK_PRETOOL_ARGV, root)).toBe("mirror");
    });

    it("stops serving SessionStart warm from a profile-less snapshot", () => {
      const root = boundRepo();
      roots.push(root);
      const dataset = createDemoDataset();
      dataset.harnessProfiles = [];
      persistBoundSnapshot(root, dataset);

      expect(shouldUseWarmMirrorForSessionStart(SESSION_START_ARGV, root)).toBe(false);

      // Control: the identical snapshot WITH a governing profile still boots warm, so the
      // rejection above is the profile gap and not some other kernel drift in the fixture.
      dataset.harnessProfiles = [governingProfile()];
      persistBoundSnapshot(root, dataset);
      expect(shouldUseWarmMirrorForSessionStart(SESSION_START_ARGV, root)).toBe(true);
    });
  });

  // A snapshot can carry a complete, governing kernel and still be corrupt elsewhere. The store
  // refuses to adopt such a file and boots cold, so the selector has to reach the same verdict:
  // a lifecycle hook routed to a mirror that then turns out empty would close out a session
  // against no rows at all.
  describe("a kernel-ready snapshot with a malformed collection is a cold mirror", () => {
    const corrupt = (value: unknown) => ({ ...createDemoDataset(), warRoomEvents: value }) as unknown as HubDataset;

    it.each(selectors)("%s accepts the unmutated snapshot as the control", (_name, selectMode) => {
      const root = boundRepo();
      roots.push(root);
      persistBoundSnapshot(root, createDemoDataset());

      expect(selectMode(HOOK_STOP_ARGV, root)).toBe("mirror");
    });

    it.each(selectors.flatMap(([name, selectMode]) => [
      [name, "null", null, selectMode],
      [name, "an object", { rows: [] }, selectMode],
      [name, "a string", "rows", selectMode]
    ] as const))("%s sends a lifecycle hook to the durable store when a collection is %s", (_name, _label, value, selectMode) => {
      const root = boundRepo();
      roots.push(root);
      persistBoundSnapshot(root, corrupt(value));

      expect(selectMode(HOOK_STOP_ARGV, root)).toBeUndefined();
      expect(shouldUseFullRuntimeFallbackForHook(HOOK_STOP_ARGV, root, {})).toBe(true);
      // The two decision hooks keep their offline classification, as on any cold mirror.
      expect(selectMode(HOOK_PRETOOL_ARGV, root)).toBe("mirror");
      expect(shouldUseFullRuntimeFallbackForHook(HOOK_PRETOOL_ARGV, root, {})).toBe(false);
    });

    it("stops serving SessionStart warm from it", () => {
      const root = boundRepo();
      roots.push(root);
      persistBoundSnapshot(root, corrupt(null));

      expect(shouldUseWarmMirrorForSessionStart(SESSION_START_ARGV, root)).toBe(false);
    });

    it("never hands a lifecycle hook an empty mirror store", async () => {
      const root = boundRepo();
      roots.push(root);
      persistBoundSnapshot(root, corrupt(null));
      const mirrorDir = resolveSeraiCacheDir(root);
      if (!mirrorDir) throw new Error("expected bound repo mirror directory");

      // What the store itself does with this file: cold, with none of the snapshot's rows.
      const store = new MirrorSnapshotStore(createEmptyDataset(), mirrorDir, {
        expectedScope: { workspaceId: "ws_demo", projectId: "proj_serai" }
      });
      expect(store.mirrorSyncedAt).toBeUndefined();
      expect(store.snapshot().workspaces).toEqual([]);
      // So the selector must not pick it for a hook whose answer depends on those rows.
      for (const [, selectMode] of selectors) expect(selectMode(HOOK_STOP_ARGV, root)).not.toBe("mirror");
    });
  });

  it.each(selectors)("%s keeps a valid scope-matching snapshot local-first", (_name, selectMode) => {
    const root = boundRepo();
    roots.push(root);
    const mirrorDir = resolveSeraiCacheDir(root);
    if (!mirrorDir) throw new Error("expected bound repo mirror directory");
    persistMirrorSnapshot(mirrorDir, createDemoDataset(), {
      workspaceId: "ws_demo",
      projectId: "proj_serai"
    });

    expect(selectMode(HOOK_STOP_ARGV, root)).toBe("mirror");
  });

  // STOP-REM-1: `harnessProfiles` used to be emptied here alongside the other optional facets,
  // which is precisely the state that ungoverned every Stop for five days. It is now part of the
  // kernel, so the fixture seeds one (see `governingProfile`) — the assertion is unchanged, and
  // the negative it used to cover is asserted directly in the STOP-REM-1 suite below.
  it.each(selectors)("%s keeps workspace-global actors and optional closeout facets local", (_name, selectMode) => {
    const root = boundRepo();
    roots.push(root);
    const dataset = createDemoDataset();
    dataset.actors = dataset.actors.map((actor) =>
      actor.id === "agent_codex" ? { ...actor, projectId: undefined } : actor
    );
    dataset.sessions = [];
    dataset.harnessProfiles = [governingProfile()];
    dataset.resourcePermissions = [];
    dataset.toolTrustPresets = [];
    persistBoundSnapshot(root, dataset);

    expect(selectMode(HOOK_STOP_ARGV, root)).toBe("mirror");
  });

  it.each(selectors)("%s accepts an actor's registered secondary surface", (_name, selectMode) => {
    const root = boundRepo();
    roots.push(root);
    const dataset = createDemoDataset();
    dataset.actors = dataset.actors.map((actor) =>
      actor.id === "agent_codex"
        ? { ...actor, surface: "cli", metadata: { ...(actor.metadata ?? {}), surfaces: ["cli", "codex"] } }
        : actor
    );
    persistBoundSnapshot(root, dataset);

    expect(selectMode(HOOK_STOP_ARGV, root)).toBe("mirror");
  });

  it.each(selectors)("%s accepts an active non-owner workspace member", (_name, selectMode) => {
    const root = boundRepo();
    roots.push(root);
    persistBoundSnapshot(root, createDemoDataset());

    expect(selectMode(HOOK_STOP_CLI_ARGV, root)).toBe("mirror");
  });

  it.each(selectors)("%s supports a workspace-global hook without a project row", (_name, selectMode) => {
    const root = boundRepo();
    roots.push(root);
    const dataset = createDemoDataset();
    dataset.projects = [];
    dataset.actors = dataset.actors.map((actor) =>
      actor.id === "agent_codex" ? { ...actor, projectId: undefined } : actor
    );
    // STOP-REM-1: a workspace-global hook resolves no project, so only a `scope: "global"`
    // profile can govern it — the demo project profile is out of scope here by the same rule
    // `resolveHarnessProfiles` applies, and the demo global profile serves `mcp`, not `codex`.
    dataset.harnessProfiles = [...dataset.harnessProfiles, governingProfile({
      id: "harness_fixture_global",
      scope: "global",
      projectId: undefined,
      surface: "all"
    })];
    persistBoundSnapshot(root, dataset, { workspaceId: "ws_demo" });

    expect(selectMode(HOOK_STOP_GLOBAL_ARGV, root)).toBe("mirror");
  });

  it("resolves --global to the bound workspace without requiring --workspace", () => {
    expect(resolveHookMirrorScope(HOOK_STOP_GLOBAL_ARGV, {
      workspace: "ws_demo",
      project: "proj_serai",
      schemaVersion: 1
    })).toEqual({ workspaceId: "ws_demo" });
  });

  it.each(selectors)("%s rejects project actors for a workspace-global lifecycle hook", (_name, selectMode) => {
    const root = boundRepo();
    roots.push(root);
    persistBoundSnapshot(root, createDemoDataset(), { workspaceId: "ws_demo" });

    expect(selectMode(HOOK_STOP_GLOBAL_ARGV, root)).toBeUndefined();
  });

  it.each(selectors)("%s accepts an explicitly selected active actor", (_name, selectMode) => {
    const root = boundRepo();
    roots.push(root);
    persistBoundSnapshot(root, createDemoDataset());

    expect(selectMode(HOOK_STOP_WITH_EXPLICIT_ACTOR_ARGV, root)).toBe("mirror");
  });

  it.each(selectors)("%s preserves explicit cache-off as a live fallback", (_name, selectMode) => {
    const root = boundRepo();
    roots.push(root);
    process.env.SERAI_CONTEXT_CACHE_PATH = "off";

    expect(selectMode(HOOK_STOP_ARGV, root)).toBeUndefined();
  });

  it.each(selectors)("%s preserves an explicit mirror override", (_name, selectMode) => {
    const root = boundRepo();
    roots.push(root);

    expect(selectMode(HOOK_STOP_ARGV, root, { SERAI_STORE_MODE: "mirror" })).toBe("mirror");
  });

  it("keeps hot-hook explicit closeout skill outcomes on a valid bounded mirror", () => {
    const root = boundRepo();
    roots.push(root);
    const mirrorDir = resolveSeraiCacheDir(root);
    if (!mirrorDir) throw new Error("expected bound repo mirror directory");
    persistMirrorSnapshot(mirrorDir, createDemoDataset(), {
      workspaceId: "ws_demo",
      projectId: "proj_serai"
    });

    expect(resolveHotHookStoreMode(HOOK_STOP_WITH_OUTCOMES_ARGV, root)).toBe("mirror");
  });

  it("uses the full runtime for cold lifecycle hooks but not cold decision hooks", () => {
    const root = boundRepo();
    roots.push(root);

    expect(shouldUseFullRuntimeFallbackForHook(HOOK_STOP_ARGV, root, {})).toBe(true);
    expect(shouldUseFullRuntimeFallbackForHook(HOOK_PRETOOL_ARGV, root, {})).toBe(false);
    expect(shouldUseFullRuntimeFallbackForHook(HOOK_STOP_ARGV, root, { SERAI_RUNTIME_MODE: "demo" })).toBe(false);
    expect(shouldUseFullRuntimeFallbackForHook(HOOK_STOP_ARGV, root, { SERAI_STORE_PATH: join(root, "store.jsonl") })).toBe(false);
    expect(shouldUseFullRuntimeFallbackForHook(HOOK_STOP_ARGV, root, { SERAI_STORE_MODE: "sqlite" })).toBe(false);
    expect(shouldUseFullRuntimeFallbackForHook(HOOK_STOP_ARGV, root, { SERAI_STORE_MODE: "mirror" })).toBe(false);

    const unboundRoot = mkdtempSync(join(tmpdir(), "serai-hook-store-unbound-"));
    roots.push(unboundRoot);
    mkdirSync(join(unboundRoot, ".git"), { recursive: true });
    expect(shouldUseFullRuntimeFallbackForHook(HOOK_PRETOOL_ARGV, unboundRoot, {})).toBe(true);
  });

  it("uses the full runtime for an empty lifecycle mirror but keeps PreToolUse offline", () => {
    const root = boundRepo();
    roots.push(root);
    persistBoundSnapshot(root, createEmptyDataset());

    expect(shouldUseFullRuntimeFallbackForHook(HOOK_STOP_ARGV, root, {})).toBe(true);
    expect(shouldUseFullRuntimeFallbackForHook(HOOK_PRETOOL_ARGV, root, {})).toBe(false);
  });

  it("keeps SessionStart warm only for a semantically ready identity kernel", () => {
    const root = boundRepo();
    roots.push(root);
    persistBoundSnapshot(root, createDemoDataset());
    expect(shouldUseWarmMirrorForSessionStart(SESSION_START_ARGV, root)).toBe(true);

    persistBoundSnapshot(root, createEmptyDataset());
    expect(shouldUseWarmMirrorForSessionStart(SESSION_START_ARGV, root)).toBe(false);

    const malformed = { ...createDemoDataset(), actors: { rows: [] } } as unknown as HubDataset;
    expect(() => persistBoundSnapshot(root, malformed)).not.toThrow();
    expect(shouldUseWarmMirrorForSessionStart(SESSION_START_ARGV, root)).toBe(false);
  });

  it("probes a warm mirror only when start is the parsed command", () => {
    const root = boundRepo();
    roots.push(root);
    persistBoundSnapshot(root, createDemoDataset());

    const classifications = [
      shouldUseWarmMirrorForSessionStart(["start", "--surface", "codex", "--json"], root),
      shouldUseWarmMirrorForSessionStart(["session-start", "--surface", "codex", "--json"], root),
      shouldUseWarmMirrorForSessionStart(["memory", "add", "--surface", "codex", "--text", "start"], root),
      shouldUseWarmMirrorForSessionStart(["fleet", "remote", "--surface", "codex", "--", "start"], root)
    ];

    expect(classifications).toEqual([true, true, false, false]);
    expect(classifications.filter(Boolean)).toHaveLength(2);
  });
});
