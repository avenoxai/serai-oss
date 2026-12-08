import { copyFileSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { spawnSync } from "node:child_process";
import { createRequire } from "node:module";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { tmpdir } from "node:os";
import { describe, expect, it } from "vitest";
import { resolveDataset } from "../src/datasets.js";
import { createDemoDataset } from "../src/fixtures.js";
import { resolveOperation } from "../src/operations.js";
import { InMemoryHubStore } from "../src/store.js";
import { JsonlHubStore } from "../src/store/jsonl.js";
import { reconcileGrowthPilot } from "../../../scripts/seed-serai-growth-pilot.mjs";
import { absentFromPublicExport } from "./helpers/public-export-absent.js";

const here = dirname(fileURLToPath(import.meta.url));
const repoRoot = resolve(here, "..", "..", "..");
const referencesRoot = join(repoRoot, ".agents", "skills", "serai-growth-cycle", "references");
const growthPilotScript = join(repoRoot, "scripts", "seed-serai-growth-pilot.mjs");

// Env for a run forced onto the source fallback, with nothing from the caller's shell choosing the store.
function sourceFallbackEnv(overrides: NodeJS.ProcessEnv = {}): NodeJS.ProcessEnv {
  const env: NodeJS.ProcessEnv = {
    ...process.env,
    SERAI_GROWTH_PILOT_CORE: "source",
    SERAI_RUNTIME_MODE: "demo",
    NODE_ENV: "test"
  };
  delete env.SERAI_STORE_PATH;
  delete env.SERAI_STORE_MODE;
  delete env.SERAI_GROWTH_PILOT_SOURCE_RUNNER;
  return { ...env, ...overrides };
}

interface StagedCore {
  tsconfig: unknown;
  files: Record<string, string>;
}

// NODE_OPTIONS preloads this into every node process of the run. It acts only in the fallback's
// runner (the tsx process the script spawns), so what the test observes is the script's own
// handling of that runner's fate. NODE_OPTIONS is replaced, not extended, to keep stderr exact.
function runnerFaultEnv(dir: string, body: string): NodeJS.ProcessEnv {
  const preload = join(dir, "runner-fault.mjs");
  writeFileSync(preload, `if (process.env.SERAI_GROWTH_PILOT_SOURCE_RUNNER === "1") {\n${body}\n}\n`);
  return { NODE_OPTIONS: `--import=${pathToFileURL(preload).href}` };
}

// The script only runs main() when argv[1] equals its own realpath, and macOS tmpdir() is a
// symlink (/var -> /private/var), so a staged copy must live under a realpath.
function stagingRoot(prefix: string): string {
  return realpathSync(mkdtempSync(join(tmpdir(), prefix)));
}

// Copies the script into a scratch checkout so a test controls what surrounds it: whether tsx
// is installed and what packages/core holds. No core dist is staged, so the copy always takes
// the source fallback.
function stageScriptCheckout(root: string, options: { tsx?: boolean; core?: StagedCore } = {}): string {
  const scriptCopy = join(root, "scripts", "seed-serai-growth-pilot.mjs");
  mkdirSync(dirname(scriptCopy), { recursive: true });
  copyFileSync(growthPilotScript, scriptCopy);
  if (options.tsx) {
    const tsxPackage = dirname(createRequire(join(repoRoot, "package.json")).resolve("tsx/package.json"));
    mkdirSync(join(root, "node_modules"), { recursive: true });
    symlinkSync(tsxPackage, join(root, "node_modules", "tsx"), "dir");
  }
  if (options.core) {
    const coreRoot = join(root, "packages", "core");
    mkdirSync(coreRoot, { recursive: true });
    writeFileSync(join(coreRoot, "package.json"), JSON.stringify({ type: "module" }));
    writeFileSync(join(coreRoot, "tsconfig.json"), JSON.stringify(options.core.tsconfig));
    for (const [relativePath, contents] of Object.entries(options.core.files)) {
      mkdirSync(dirname(join(coreRoot, relativePath)), { recursive: true });
      writeFileSync(join(coreRoot, relativePath), contents);
    }
  }
  return scriptCopy;
}

interface DatasetFixture {
  name: string;
  slug: string;
  description: string;
  dims: string[];
  row_schema: unknown;
}

interface OperationFixture {
  name: string;
  slug: string;
  objective: string;
  status: "draft" | "active" | "paused" | "archived";
  kpis: unknown[];
  playbook_skill_slug: string;
}

function readFixture<T>(name: string): T {
  return JSON.parse(readFileSync(join(referencesRoot, name), "utf8")) as T;
}

// The pilot fixtures live in the serai-growth-cycle skill, which only the private repository carries.
// Read them only when present; every test that needs them calls requireGrowthReferences(context) first.
const growthReferencesAbsent = absentFromPublicExport(
  ".agents/skills/serai-growth-cycle/references/dataset-serai-growth-metrics.json",
  ".agents/skills/serai-growth-cycle/references/operation-serai-growth-weekly.json"
);
const datasetFixture = (growthReferencesAbsent ? undefined : readFixture<DatasetFixture>("dataset-serai-growth-metrics.json")) as DatasetFixture;
const operationFixture = (growthReferencesAbsent ? undefined : readFixture<OperationFixture>("operation-serai-growth-weekly.json")) as OperationFixture;

function requireGrowthReferences(context: { skip: (note?: string) => void }): void {
  if (growthReferencesAbsent) context.skip(growthReferencesAbsent);
}

const workspaceId = "ws_demo";
const projectId = "proj_serai";
const actorId = "agent_codex";

function reconcile(store: InMemoryHubStore) {
  return reconcileGrowthPilot({
    store,
    workspaceId,
    projectId,
    actorId,
    datasetFixture,
    operationFixture,
    resolveDataset,
    resolveOperation
  });
}

describe("serai growth pilot fixtures", () => {
  it("instantiates the dataset, operation, and link end to end on the demo store", (context) => {
    requireGrowthReferences(context);
    const store = new InMemoryHubStore(createDemoDataset());

    const dataset = store.createDataset({
      workspaceId,
      projectId,
      actorId,
      name: datasetFixture.name,
      slug: datasetFixture.slug,
      description: datasetFixture.description,
      dims: datasetFixture.dims,
      rowSchema: datasetFixture.row_schema
    }).record;
    const operation = store.createOperation({
      workspaceId,
      projectId,
      actorId,
      name: operationFixture.name,
      slug: operationFixture.slug,
      objective: operationFixture.objective,
      status: operationFixture.status,
      kpis: operationFixture.kpis,
      playbookSkillSlug: operationFixture.playbook_skill_slug
    }).record;
    const link = store.linkOperationDataset({
      workspaceId,
      projectId,
      actorId,
      operationRef: operation.slug,
      datasetRef: dataset.slug,
      role: "read"
    }).link;

    expect(dataset.rowSchema.required).toEqual(expect.arrayContaining(["impressions", "clicks"]));
    expect(operation.kpis).toHaveLength(operationFixture.kpis.length);
    expect(link).toMatchObject({ operationId: operation.id, datasetId: dataset.id, role: "read" });
    expect(store.snapshot().operationDatasetLinks).toContainEqual(link);
  });

  it("resolves the underscore-form pilot dataset ref to its stored normalized slug", (context) => {
    requireGrowthReferences(context);
    const store = new InMemoryHubStore(createDemoDataset());
    const dataset = store.createDataset({
      workspaceId,
      projectId,
      actorId,
      name: datasetFixture.name,
      slug: datasetFixture.slug,
      description: datasetFixture.description,
      dims: datasetFixture.dims,
      rowSchema: datasetFixture.row_schema
    }).record;

    expect(dataset.slug).toBe("serai-growth-metrics");
    expect(resolveDataset(store.snapshot(), { workspaceId, projectId, datasetRef: "serai_growth_metrics" })?.id).toBe(dataset.id);
  });

  it("rejects drift back to a closed cycle-end KPI window", (context) => {
    requireGrowthReferences(context);
    const store = new InMemoryHubStore(createDemoDataset());
    const kpis = structuredClone(operationFixture.kpis) as Array<Record<string, unknown>>;
    const source = kpis[0]?.source as { where?: Array<Record<string, unknown>> } | undefined;
    const cycleEnd = source?.where?.find((condition) => condition.value === "$cycleEnd");
    if (!cycleEnd) throw new Error("Pilot fixture is missing its $cycleEnd condition.");
    cycleEnd.op = "lte";

    expect(() =>
      store.createOperation({
        workspaceId,
        projectId,
        actorId,
        name: operationFixture.name,
        slug: operationFixture.slug,
        kpis
      })
    ).toThrow(/half-open window/);
  });

  it.for([false, true])("runs the source fallback without generated core dist (empty PATH: %s)", { timeout: 30_000 }, (emptyPath, context) => {
    requireGrowthReferences(context);
    const script = join(repoRoot, "scripts", "seed-serai-growth-pilot.mjs");
    const env: NodeJS.ProcessEnv = {
      ...process.env,
      SERAI_GROWTH_PILOT_CORE: "source",
      SERAI_RUNTIME_MODE: "demo",
      NODE_ENV: "test"
    };
    delete env.SERAI_STORE_PATH;
    delete env.SERAI_GROWTH_PILOT_SOURCE_RUNNER;
    const isolatedPath = emptyPath ? mkdtempSync(join(tmpdir(), "serai-empty-path-")) : undefined;
    if (isolatedPath) env.PATH = isolatedPath;

    let result;
    try {
      result = spawnSync(
        process.execPath,
        [script, "--workspace", workspaceId, "--project", projectId, "--dry-run"],
        { cwd: repoRoot, env, encoding: "utf8", timeout: 20_000 }
      );
    } finally {
      if (isolatedPath) rmSync(isolatedPath, { recursive: true, force: true });
    }

    expect(result.error, result.stderr).toBeUndefined();
    expect(result.status, result.stderr).toBe(0);
    expect(result.stderr).not.toMatch(/ERR_MODULE_NOT_FOUND|packages\/core\/dist/);
    expect(result.stdout).toContain(`Serai growth pilot scope: workspace=${workspaceId} project=${projectId}`);
    expect(result.stdout).toMatch(/dry-run: dataset serai_growth_metrics \(create\)/);
  });

  it("preserves the source child's missing-scope diagnostic and failure status without PATH tools", () => {
    const isolatedPath = mkdtempSync(join(tmpdir(), "serai-empty-path-"));
    try {
      const env: NodeJS.ProcessEnv = {
        ...process.env,
        PATH: isolatedPath,
        SERAI_GROWTH_PILOT_CORE: "source",
        SERAI_RUNTIME_MODE: "demo",
        NODE_ENV: "test"
      };
      delete env.SERAI_GROWTH_PILOT_SOURCE_RUNNER;
      delete env.SERAI_STORE_PATH;
      const result = spawnSync(process.execPath, [join(repoRoot, "scripts", "seed-serai-growth-pilot.mjs"), "--dry-run"], {
        cwd: isolatedPath, env, encoding: "utf8", timeout: 20_000
      });
      expect(result.error, result.stderr).toBeUndefined();
      expect(result.status).toBe(1);
      expect(result.stderr).toContain("Missing scope — pass both --workspace <id> and --project <id>");
      expect(result.stderr).not.toContain("Unable to run the growth-pilot source fallback");
      expect(result.stdout).toBe("");
    } finally {
      rmSync(isolatedPath, { recursive: true, force: true });
    }
  }, 30_000);

  it("opens a relative SERAI_STORE_PATH from the caller's cwd, like the built-core path", (context) => {
    requireGrowthReferences(context);
    const callerDir = mkdtempSync(join(tmpdir(), "serai-growth-pilot-cwd-"));
    const storeName = "growth-pilot-caller-store.jsonl";
    try {
      reconcileGrowthPilot({
        store: new JsonlHubStore(createDemoDataset(), join(callerDir, storeName)),
        workspaceId,
        projectId,
        actorId,
        datasetFixture,
        operationFixture,
        resolveDataset,
        resolveOperation
      });

      const result = spawnSync(
        process.execPath,
        [growthPilotScript, "--workspace", workspaceId, "--project", projectId, "--dry-run"],
        { cwd: callerDir, env: sourceFallbackEnv({ SERAI_STORE_PATH: storeName }), encoding: "utf8", timeout: 20_000 }
      );

      expect(result.error, result.stderr).toBeUndefined();
      expect(result.status, result.stderr).toBe(0);
      expect(result.stdout).toMatch(/dry-run: dataset serai_growth_metrics \(exists\)/);
      expect(result.stdout).toMatch(new RegExp(`dry-run: operation ${operationFixture.slug} \\(exists\\)`));
      expect(result.stdout).toMatch(/dry-run: link .* \(exists\)/);
    } finally {
      rmSync(callerDir, { recursive: true, force: true });
    }
  }, 30_000);

  it("compiles core under packages/core/tsconfig.json, not a tsconfig.json above the checkout", () => {
    const outer = stagingRoot("serai-growth-pilot-tsconfig-");
    try {
      const probeConfig = { compilerOptions: { baseUrl: ".", paths: { "serai-tsconfig-probe": ["./probe.ts"] } } };
      // The checkout root has no tsconfig.json of its own (like this repo), so tsx's upward
      // search from the cwd would land on this one.
      writeFileSync(join(outer, "tsconfig.json"), JSON.stringify(probeConfig));
      writeFileSync(join(outer, "package.json"), JSON.stringify({ type: "module" }));
      writeFileSync(join(outer, "probe.ts"), 'export const origin = "a tsconfig above the checkout";\n');
      const checkout = join(outer, "checkout");
      const scriptCopy = stageScriptCheckout(checkout, {
        tsx: true,
        core: {
          tsconfig: { ...probeConfig, include: ["src/**/*.ts", "probe.ts"] },
          files: {
            "probe.ts": 'export const origin = "packages/core/tsconfig.json";\n',
            "src/index.ts": 'import { origin } from "serai-tsconfig-probe";\nconsole.error(`core compiled under ${origin}`);\n'
          }
        }
      });

      const result = spawnSync(process.execPath, [scriptCopy], {
        cwd: checkout, env: sourceFallbackEnv(), encoding: "utf8", timeout: 20_000
      });

      expect(result.error, result.stderr).toBeUndefined();
      expect(result.stderr).toContain("core compiled under packages/core/tsconfig.json");
      expect(result.stderr).not.toContain("core compiled under a tsconfig above the checkout");
      // The staged core exports nothing, and no scope was passed: the run ends at the scope check.
      expect(result.stderr).toContain("Missing scope — pass both --workspace <id> and --project <id>");
      expect(result.status).toBe(1);
    } finally {
      rmSync(outer, { recursive: true, force: true });
    }
  }, 30_000);

  it("prints install advice and exits 1 when tsx cannot be resolved", () => {
    const checkout = stagingRoot("serai-growth-pilot-no-tsx-");
    try {
      const scriptCopy = stageScriptCheckout(checkout);

      const result = spawnSync(process.execPath, [scriptCopy, "--workspace", workspaceId, "--project", projectId, "--dry-run"], {
        cwd: checkout, env: sourceFallbackEnv(), encoding: "utf8", timeout: 20_000
      });

      expect(result.error, result.stderr).toBeUndefined();
      expect(result.status).toBe(1);
      expect(result.stderr).toContain(
        "Unable to run the growth-pilot source fallback. Install the repository dependencies, or build core first"
      );
      expect(result.stderr).toMatch(/Cannot find package 'tsx'/);
      expect(result.stdout).toBe("");
    } finally {
      rmSync(checkout, { recursive: true, force: true });
    }
  }, 30_000);

  it.each([
    { signal: "SIGKILL", status: 137, stderr: "source fallback terminated by SIGKILL\n" },
    { signal: "SIGTERM", status: 143, stderr: "" },
    { signal: "SIGINT", status: 130, stderr: "" }
  ])("exits $status without install advice when the runner dies of $signal", ({ signal, status, stderr }) => {
    const dir = mkdtempSync(join(tmpdir(), "serai-growth-pilot-signal-"));
    try {
      const result = spawnSync(
        process.execPath,
        [growthPilotScript, "--workspace", workspaceId, "--project", projectId, "--dry-run"],
        {
          cwd: dir,
          env: sourceFallbackEnv(runnerFaultEnv(dir, `process.kill(process.pid, ${JSON.stringify(signal)});`)),
          encoding: "utf8",
          timeout: 20_000
        }
      );

      expect(result.error, result.stderr).toBeUndefined();
      expect(result.signal).toBeNull();
      expect(result.status, result.stderr).toBe(status);
      expect(result.stderr).toBe(stderr);
      expect(result.stdout).toBe("");
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  }, 30_000);

  it("reports a runner whose output overflows spawnSync's buffer as a runner failure, not an abort", () => {
    const dir = mkdtempSync(join(tmpdir(), "serai-growth-pilot-enobufs-"));
    try {
      // spawnSync kills the runner with SIGTERM once its stdout passes the 1 MiB maxBuffer and
      // reports ENOBUFS together with that signal.
      const flood = [
        'process.stdout.write("x".repeat(2 * 1024 * 1024));',
        // Hold the runner until spawnSync kills it, but never past the spawn timeout below, so
        // a regression fails on the exit status instead of orphaning a runner forever.
        "await new Promise((resolve) => setTimeout(resolve, 10_000));",
        "process.exit(0);"
      ].join("\n");
      const result = spawnSync(
        process.execPath,
        [growthPilotScript, "--workspace", workspaceId, "--project", projectId, "--dry-run"],
        {
          cwd: dir,
          env: sourceFallbackEnv(runnerFaultEnv(dir, flood)),
          encoding: "utf8",
          timeout: 20_000,
          maxBuffer: 16 * 1024 * 1024
        }
      );

      expect(result.error, result.stderr).toBeUndefined();
      expect(result.status, result.stderr).toBe(1);
      expect(result.stderr).toContain("Unable to run the growth-pilot source fallback");
      expect(result.stderr).toMatch(/ENOBUFS/);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  }, 30_000);

  it("adds install advice when the source child cannot load core", () => {
    const checkout = stagingRoot("serai-growth-pilot-partial-install-");
    try {
      // tsx is installed but one of core's own dependencies is not: a partial install.
      const scriptCopy = stageScriptCheckout(checkout, {
        tsx: true,
        core: {
          tsconfig: { include: ["src/**/*.ts"] },
          files: { "src/index.ts": 'import "serai-missing-core-dependency";\nexport const loaded = true;\n' }
        }
      });

      const result = spawnSync(process.execPath, [scriptCopy, "--workspace", workspaceId, "--project", projectId, "--dry-run"], {
        cwd: checkout, env: sourceFallbackEnv(), encoding: "utf8", timeout: 20_000
      });

      expect(result.error, result.stderr).toBeUndefined();
      expect(result.status).toBe(1);
      expect(result.stderr).toContain(
        "Unable to run the growth-pilot source fallback. Install the repository dependencies, or build core first"
      );
      expect(result.stderr).toMatch(/Cannot find package 'serai-missing-core-dependency'/);
      expect(result.stdout).toBe("");
    } finally {
      rmSync(checkout, { recursive: true, force: true });
    }
  }, 30_000);

  // A dynamic import() takes a URL specifier, not a filesystem path. A native path is parsed as
  // one: on Windows the drive letter reads as a scheme, and on every platform `#`, `?` and `%` in
  // a directory name are read as a fragment, a query and an escape. The Windows case cannot run
  // here; these characters exercise the same two call sites on POSIX.
  const URL_SPECIAL_CHECKOUT = "check#out 100%";

  it("loads built core from a checkout whose path is not a valid URL as written", () => {
    const outer = stagingRoot("serai-growth-pilot-dist-url-");
    try {
      const checkout = join(outer, URL_SPECIAL_CHECKOUT);
      const scriptCopy = stageScriptCheckout(checkout);
      const dist = join(checkout, "packages", "core", "dist");
      mkdirSync(dist, { recursive: true });
      writeFileSync(join(checkout, "packages", "core", "package.json"), JSON.stringify({ type: "module" }));
      writeFileSync(join(dist, "index.js"), 'console.error("staged dist core loaded");\n');
      const env = sourceFallbackEnv();
      delete env.SERAI_GROWTH_PILOT_CORE;

      const result = spawnSync(process.execPath, [scriptCopy, "--dry-run"], {
        cwd: outer, env, encoding: "utf8", timeout: 20_000
      });

      expect(result.error, result.stderr).toBeUndefined();
      expect(result.stderr).toContain("staged dist core loaded");
      expect(result.stderr).not.toContain("Cannot find module");
      // The staged core exports nothing, and no scope was passed: the run ends at the scope check.
      expect(result.stderr).toContain("Missing scope — pass both --workspace <id> and --project <id>");
      expect(result.status).toBe(1);
      expect(result.stdout).toBe("");
    } finally {
      rmSync(outer, { recursive: true, force: true });
    }
  }, 30_000);

  it("loads source core in the runner child from a checkout whose path is not a valid URL as written", () => {
    const outer = stagingRoot("serai-growth-pilot-source-url-");
    try {
      const checkout = join(outer, URL_SPECIAL_CHECKOUT);
      const scriptCopy = stageScriptCheckout(checkout, {
        tsx: true,
        core: {
          tsconfig: { include: ["src/**/*.ts"] },
          files: { "src/index.ts": 'console.error("staged source core loaded");\n' }
        }
      });

      const result = spawnSync(process.execPath, [scriptCopy, "--dry-run"], {
        cwd: outer, env: sourceFallbackEnv(), encoding: "utf8", timeout: 20_000
      });

      expect(result.error, result.stderr).toBeUndefined();
      expect(result.stderr).toContain("staged source core loaded");
      expect(result.stderr).not.toContain("Unable to run the growth-pilot source fallback");
      expect(result.stderr).toContain("Missing scope — pass both --workspace <id> and --project <id>");
      expect(result.status).toBe(1);
    } finally {
      rmSync(outer, { recursive: true, force: true });
    }
  }, 30_000);

  it("is an exact no-op on a second reconciliation", (context) => {
    requireGrowthReferences(context);
    const store = new InMemoryHubStore(createDemoDataset());
    const first = reconcile(store);
    expect(first.plan).toMatchObject({
      dataset: { action: "create" },
      operation: { action: "create" },
      link: { action: "create" }
    });
    const counts = {
      datasets: store.snapshot().datasets.length,
      operations: store.snapshot().operations.length,
      links: store.snapshot().operationDatasetLinks.length,
      receipts: store.snapshot().receipts.length,
      versions: store.snapshot().resourceVersions.length
    };
    const updatedAt = {
      dataset: first.dataset.updatedAt,
      operation: first.operation.updatedAt
    };

    const second = reconcile(store);

    expect(second.plan).toMatchObject({
      dataset: { action: "noop", fields: [] },
      operation: { action: "noop", fields: [] },
      link: { action: "noop" }
    });
    expect({
      datasets: store.snapshot().datasets.length,
      operations: store.snapshot().operations.length,
      links: store.snapshot().operationDatasetLinks.length,
      receipts: store.snapshot().receipts.length,
      versions: store.snapshot().resourceVersions.length
    }).toEqual(counts);
    expect(second.dataset.updatedAt).toBe(updatedAt.dataset);
    expect(second.operation.updatedAt).toBe(updatedAt.operation);
  });

  it("converges mutable operation definition and status drift", (context) => {
    requireGrowthReferences(context);
    const store = new InMemoryHubStore(createDemoDataset());
    const dataset = store.createDataset({
      workspaceId,
      projectId,
      actorId,
      name: datasetFixture.name,
      slug: datasetFixture.slug,
      description: datasetFixture.description,
      dims: datasetFixture.dims,
      rowSchema: datasetFixture.row_schema
    }).record;
    const operation = store.createOperation({
      workspaceId,
      projectId,
      actorId,
      name: "Stale growth pilot",
      slug: operationFixture.slug,
      objective: "Old objective",
      status: "active",
      kpis: []
    }).record;
    store.linkOperationDataset({
      workspaceId,
      projectId,
      actorId,
      operationRef: operation.slug,
      datasetRef: dataset.slug,
      role: "write"
    });

    const result = reconcile(store);

    expect(result.plan.operation).toMatchObject({
      action: "update",
      fields: expect.arrayContaining(["name", "objective", "kpis", "playbookSkillSlug", "status"])
    });
    expect(result.plan.link).toMatchObject({ action: "update" });
    expect(result.link.role).toBe("read");
    expect(result.operation).toMatchObject({
      name: operationFixture.name,
      objective: operationFixture.objective,
      status: operationFixture.status,
      playbookSkillSlug: operationFixture.playbook_skill_slug,
      kpis: operationFixture.kpis
    });
    expect(reconcile(store).plan).toMatchObject({
      operation: { action: "noop", fields: [] },
      link: { action: "noop" }
    });
  });

  it.for([
    {
      field: "dataset.dims",
      dims: ["wrong_dimension"],
      rowSchema: datasetFixture?.row_schema
    },
    {
      field: "dataset.row_schema",
      dims: datasetFixture?.dims,
      rowSchema: {
        type: "object",
        properties: { impressions: { type: "string" } },
        required: ["impressions"]
      }
    }
  ])("rejects immutable $field drift with a field-specific diagnostic", ({ field, dims, rowSchema }, context) => {
    requireGrowthReferences(context);
    const store = new InMemoryHubStore(createDemoDataset());
    store.createDataset({
      workspaceId,
      projectId,
      actorId,
      name: datasetFixture.name,
      slug: datasetFixture.slug,
      description: datasetFixture.description,
      dims,
      rowSchema
    });
    const receiptCount = store.snapshot().receipts.length;

    expect(() => reconcile(store)).toThrow(new RegExp(field.replace(".", "\\.")));
    expect(store.snapshot().receipts).toHaveLength(receiptCount);
  });
});
