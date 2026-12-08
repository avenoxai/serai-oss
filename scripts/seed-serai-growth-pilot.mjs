#!/usr/bin/env node

import { existsSync, readFileSync } from "node:fs";
import { spawnSync } from "node:child_process";
import { constants as osConstants } from "node:os";
import { dirname, resolve } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";

const HERE = dirname(fileURLToPath(import.meta.url));
const REPO_ROOT = resolve(HERE, "..");
const REFERENCES = resolve(REPO_ROOT, ".agents", "skills", "serai-growth-cycle", "references");
const CORE_DIST_ENTRY = resolve(REPO_ROOT, "packages", "core", "dist", "index.js");
const CORE_SOURCE_ENTRY = resolve(REPO_ROOT, "packages", "core", "src", "index.ts");
// Without --tsconfig, tsx searches upward from the cwd for a tsconfig.json. The repo root has
// none (only tsconfig.base.json), so a config in the caller's cwd or above the checkout would
// decide how core compiles. Core's own config is the one its build uses.
const CORE_TSCONFIG = resolve(REPO_ROOT, "packages", "core", "tsconfig.json");
const CORE_MODE_ENV = "SERAI_GROWTH_PILOT_CORE";
const SOURCE_RUNNER_ENV = "SERAI_GROWTH_PILOT_SOURCE_RUNNER";
const SOURCE_FALLBACK_GUIDANCE =
  "Unable to run the growth-pilot source fallback. Install the repository dependencies, or build core first with " +
  "`pnpm --filter @serai/core build`, then retry.";

function argValue(flag) {
  const index = process.argv.indexOf(flag);
  return index >= 0 ? process.argv[index + 1] : undefined;
}

function readFixture(name) {
  return JSON.parse(readFileSync(resolve(REFERENCES, name), "utf8"));
}

function canonicalize(value) {
  if (Array.isArray(value)) return value.map(canonicalize);
  if (!value || typeof value !== "object") return value;
  return Object.fromEntries(
    Object.entries(value)
      .filter(([, entry]) => entry !== undefined)
      .sort(([left], [right]) => left.localeCompare(right))
      .map(([key, entry]) => [key, canonicalize(entry)])
  );
}

function canonicalRowSchema(value) {
  const schema = canonicalize(value);
  if (schema && typeof schema === "object" && !Array.isArray(schema) && Array.isArray(schema.required)) {
    schema.required = [...schema.required].sort();
  }
  return schema;
}

function stableJson(value) {
  return JSON.stringify(canonicalize(value));
}

function sameValue(left, right) {
  return stableJson(left) === stableJson(right);
}

function immutableDatasetDrift(dataset, fixture) {
  const drift = [];
  if (!sameValue(dataset.dims, fixture.dims)) {
    drift.push(`dataset.dims expected ${stableJson(fixture.dims)} but found ${stableJson(dataset.dims)}`);
  }
  if (stableJson(canonicalRowSchema(dataset.rowSchema)) !== stableJson(canonicalRowSchema(fixture.row_schema))) {
    drift.push(
      `dataset.row_schema expected ${stableJson(canonicalRowSchema(fixture.row_schema))} ` +
        `but found ${stableJson(canonicalRowSchema(dataset.rowSchema))}`
    );
  }
  return drift;
}

function mutableDatasetFields(dataset, fixture) {
  const fields = [];
  if (dataset.name !== fixture.name.trim()) fields.push("name");
  if (dataset.description !== (fixture.description ?? "").trim()) fields.push("description");
  if (dataset.status !== "active") fields.push("status");
  return fields;
}

function mutableOperationFields(operation, fixture) {
  const fields = [];
  if (operation.name !== fixture.name.trim()) fields.push("name");
  if (operation.objective !== (fixture.objective ?? "").trim()) fields.push("objective");
  if (!sameValue(operation.kpis, fixture.kpis)) fields.push("kpis");
  if ((operation.playbookSkillSlug ?? undefined) !== (fixture.playbook_skill_slug ?? undefined)) {
    fields.push("playbookSkillSlug");
  }
  if (operation.status !== fixture.status) fields.push("status");
  return fields;
}

export function planGrowthPilotReconciliation(input) {
  const snapshot = input.store.snapshot();
  const dataset = input.resolveDataset(snapshot, {
    workspaceId: input.workspaceId,
    projectId: input.projectId,
    datasetRef: input.datasetFixture.slug
  });
  const operation = input.resolveOperation(snapshot, {
    workspaceId: input.workspaceId,
    projectId: input.projectId,
    operationRef: input.operationFixture.slug
  });

  if (dataset) {
    const drift = immutableDatasetDrift(dataset, input.datasetFixture);
    if (drift.length > 0) {
      throw new Error(
        `Growth pilot dataset "${dataset.slug}" has immutable drift: ${drift.join("; ")}. ` +
          "Dataset dimensions and row schema cannot be reconciled in place; migrate the dataset or choose a new slug."
      );
    }
  }

  const datasetFields = dataset ? mutableDatasetFields(dataset, input.datasetFixture) : [];
  const operationFields = operation ? mutableOperationFields(operation, input.operationFixture) : [];
  const link = dataset && operation
    ? snapshot.operationDatasetLinks.find(
        (candidate) => candidate.operationId === operation.id && candidate.datasetId === dataset.id
      )
    : undefined;

  return {
    dataset: {
      action: dataset ? (datasetFields.length > 0 ? "update" : "noop") : "create",
      fields: datasetFields,
      record: dataset
    },
    operation: {
      action: operation ? (operationFields.length > 0 ? "update" : "noop") : "create",
      fields: operationFields,
      record: operation
    },
    link: {
      action: link ? (link.role === "read" ? "noop" : "update") : "create",
      record: link
    }
  };
}

function planHasMutations(plan) {
  return plan.dataset.action !== "noop" || plan.operation.action !== "noop" || plan.link.action !== "noop";
}

export function reconcileGrowthPilot(input) {
  const plan = planGrowthPilotReconciliation(input);
  if (input.dryRun) return { plan, dataset: plan.dataset.record, operation: plan.operation.record, link: plan.link.record };
  if (planHasMutations(plan) && !input.actorId) {
    throw new Error("A write-capable actor is required to reconcile the Serai growth pilot.");
  }

  let dataset = plan.dataset.record;
  if (plan.dataset.action === "create") {
    dataset = input.store.createDataset({
      workspaceId: input.workspaceId,
      projectId: input.projectId,
      actorId: input.actorId,
      name: input.datasetFixture.name,
      slug: input.datasetFixture.slug,
      description: input.datasetFixture.description,
      dims: input.datasetFixture.dims,
      rowSchema: input.datasetFixture.row_schema
    }).record;
  } else if (plan.dataset.action === "update") {
    dataset = input.store.updateDataset({
      workspaceId: input.workspaceId,
      projectId: input.projectId,
      actorId: input.actorId,
      datasetRef: dataset.slug,
      name: input.datasetFixture.name,
      description: input.datasetFixture.description,
      status: "active"
    }).record;
  }

  let operation = plan.operation.record;
  const operationDefinitionFields = plan.operation.fields.filter((field) => field !== "status");
  if (plan.operation.action === "create") {
    operation = input.store.createOperation({
      workspaceId: input.workspaceId,
      projectId: input.projectId,
      actorId: input.actorId,
      name: input.operationFixture.name,
      slug: input.operationFixture.slug,
      objective: input.operationFixture.objective,
      status: input.operationFixture.status,
      kpis: input.operationFixture.kpis,
      playbookSkillSlug: input.operationFixture.playbook_skill_slug
    }).record;
  } else {
    if (operationDefinitionFields.length > 0) {
      operation = input.store.updateOperation({
        workspaceId: input.workspaceId,
        projectId: input.projectId,
        actorId: input.actorId,
        operationRef: operation.slug,
        name: input.operationFixture.name,
        objective: input.operationFixture.objective,
        kpis: input.operationFixture.kpis,
        playbookSkillSlug: input.operationFixture.playbook_skill_slug ?? null
      }).record;
    }
    if (plan.operation.fields.includes("status")) {
      operation = input.store.setOperationStatus({
        workspaceId: input.workspaceId,
        projectId: input.projectId,
        actorId: input.actorId,
        operationRef: operation.slug,
        status: input.operationFixture.status
      }).record;
    }
  }

  let link = plan.link.record;
  if (plan.link.action !== "noop") {
    link = input.store.linkOperationDataset({
      workspaceId: input.workspaceId,
      projectId: input.projectId,
      actorId: input.actorId,
      operationRef: operation.slug,
      datasetRef: dataset.slug,
      role: "read"
    }).link;
  }

  return { plan, dataset, operation, link };
}

function sourceFallback() {
  let tsxCli;
  try {
    tsxCli = fileURLToPath(import.meta.resolve("tsx/cli"));
  } catch (error) {
    console.error(SOURCE_FALLBACK_GUIDANCE);
    console.error(error instanceof Error ? error.message : String(error));
    return 1;
  }
  // No cwd override: the child runs where the caller runs, exactly like the in-process dist
  // path, so a relative SERAI_STORE_PATH opens the same store whether or not core is built.
  const result = spawnSync(
    process.execPath,
    [tsxCli, "--tsconfig", CORE_TSCONFIG, fileURLToPath(import.meta.url), ...process.argv.slice(2)],
    {
      env: { ...process.env, [SOURCE_RUNNER_ENV]: "1" },
      encoding: "utf8"
    }
  );
  if (result.stdout) process.stdout.write(result.stdout);
  if (result.stderr) process.stderr.write(result.stderr);
  if (result.error) {
    // The runner could not start (ENOENT, EACCES), or spawnSync gave up on it. ENOBUFS kills a
    // child whose output overflows maxBuffer with SIGTERM and reports both the error and the
    // signal, so this check comes first: that is a runner failure, not an abort.
    console.error(SOURCE_FALLBACK_GUIDANCE);
    console.error(result.error.message);
    return 1;
  }
  if (result.signal) {
    // The child was killed. Exit the way a shell reports it (128 + signal number), with no
    // install advice: missing dependencies do not kill a process. SIGINT/SIGTERM sent to the
    // child are ordinary aborts and stay quiet; anything else (an OOM SIGKILL, a crash) is named.
    if (result.signal !== "SIGINT" && result.signal !== "SIGTERM") {
      console.error(`source fallback terminated by ${result.signal}`);
    }
    return 128 + (osConstants.signals[result.signal] ?? 0);
  }
  // A child that ran and exited non-zero already printed its own diagnostic; propagate its status.
  return result.status ?? 1;
}

async function loadCoreModule() {
  if (process.env[SOURCE_RUNNER_ENV] === "1") {
    try {
      return await import(pathToFileURL(CORE_SOURCE_ENTRY).href);
    } catch (error) {
      // Inside the runner child: a partial install (a core dependency missing) surfaces here,
      // and the parent propagates this exit as-is, so the advice has to come from the child.
      throw new Error(`${SOURCE_FALLBACK_GUIDANCE}\n${error instanceof Error ? error.message : String(error)}`);
    }
  }
  if (process.env[CORE_MODE_ENV] === "source") return undefined;
  if (!existsSync(CORE_DIST_ENTRY)) return undefined;
  return await import(pathToFileURL(CORE_DIST_ENTRY).href);
}

function describePlanItem(item) {
  if (item.action !== "update") return item.action === "noop" ? "exists" : item.action;
  return `update ${item.fields.join(",")}`;
}

async function main() {
  const core = await loadCoreModule();
  if (!core) return sourceFallback();

  const workspaceId = argValue("--workspace");
  const projectId = argValue("--project");
  const requestedActorId = argValue("--actor") ?? process.env.SERAI_ACTOR_ID;
  const dryRun = process.argv.includes("--dry-run");

  if (!workspaceId || !projectId) {
    console.error("Missing scope — pass both --workspace <id> and --project <id>; repository scope inference is intentionally disabled.");
    return 1;
  }

  const datasetFixture = readFixture("dataset-serai-growth-metrics.json");
  const operationFixture = readFixture("operation-serai-growth-weekly.json");
  const store = core.createRuntimeStore();

  if (typeof store.refresh === "function") {
    await store.refresh({ workspaceId, projectId });
  }

  const reconciliationInput = {
    store,
    workspaceId,
    projectId,
    datasetFixture,
    operationFixture,
    resolveDataset: core.resolveDataset,
    resolveOperation: core.resolveOperation
  };
  const plan = planGrowthPilotReconciliation(reconciliationInput);

  console.log(`Serai growth pilot scope: workspace=${workspaceId} project=${projectId}`);
  console.log(`${dryRun ? "dry-run" : "apply"}: dataset ${datasetFixture.slug} (${describePlanItem(plan.dataset)})`);
  console.log(`${dryRun ? "dry-run" : "apply"}: operation ${operationFixture.slug} (${describePlanItem(plan.operation)}), KPIs=${operationFixture.kpis.length}`);
  console.log(`${dryRun ? "dry-run" : "apply"}: link ${operationFixture.slug} -> ${datasetFixture.slug} (${describePlanItem(plan.link)})`);

  if (dryRun) return 0;

  let actorId;
  if (planHasMutations(plan)) {
    const snapshot = store.snapshot();
    const candidates = requestedActorId
      ? snapshot.actors.filter((actor) => actor.id === requestedActorId)
      : snapshot.actors.filter((actor) => actor.workspaceId === workspaceId);
    actorId = candidates.find((actor) =>
      core.resolveActorAccess(snapshot, workspaceId, actor.id).permissions.includes("write")
    )?.id;
    if (!actorId) {
      const requested = requestedActorId ? ` ${requestedActorId}` : "";
      throw new Error(`No write-capable actor${requested} exists in workspace ${workspaceId}; pass --actor or SERAI_ACTOR_ID.`);
    }
  }

  const result = reconcileGrowthPilot({ ...reconciliationInput, actorId });
  if (typeof store.flush === "function") await store.flush();

  console.log(`${plan.dataset.action === "noop" ? "exists" : `${plan.dataset.action}d`}: dataset ${result.dataset.slug}`);
  console.log(`${plan.operation.action === "noop" ? "exists" : `${plan.operation.action}d`}: operation ${result.operation.slug}`);
  console.log(`${plan.link.action === "noop" ? "exists" : "created"}: link ${result.operation.slug} -> ${result.dataset.slug}`);
  return 0;
}

const invokedDirectly = process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url);
if (invokedDirectly) {
  try {
    process.exitCode = await main();
  } catch (error) {
    console.error(error instanceof Error ? error.message : String(error));
    process.exitCode = 1;
  }
}
