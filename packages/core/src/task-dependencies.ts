/** Explicit task IDs and prerequisite edges only; validation never infers or edits strategy. */
export interface TaskDependencyNode {
  id: string;
  dependsOn?: readonly string[];
}

export interface DependencyGraphIssue {
  code: "malformed" | "duplicate-node" | "duplicate-dependency" | "unknown-dependency" | "self-dependency" | "cycle" | "limit";
  path: string;
  message: string;
  cycle?: string[];
}

const MAX_NODES = 10_000;
const MAX_EDGES = 100_000;
const MAX_ISSUES = 100;

/** Bounded, iterative DFS, in submitted node/edge order. Adapted from Orvant dogrulama.py:294. */
export function validateTaskDependencyGraph(value: unknown): DependencyGraphIssue[] {
  const issues: DependencyGraphIssue[] = [];
  const add = (code: DependencyGraphIssue["code"], path: string, message: string, cycle?: string[]) => {
    if (issues.length < MAX_ISSUES) issues.push({ code, path, message, ...(cycle ? { cycle } : {}) });
  };
  if (!Array.isArray(value)) return [{ code: "malformed", path: "nodes", message: "expected array." }];
  if (value.length > MAX_NODES) return [{ code: "limit", path: "nodes", message: `at most ${MAX_NODES} nodes are allowed.` }];
  const nodes = new Map<string, { index: number; deps: string[] }>();
  let edges = 0;
  for (const [index, node] of value.entries()) {
    const path = `nodes[${index}]`;
    if (!node || typeof node !== "object" || Array.isArray(node)) {
      add("malformed", path, "expected object.");
      continue;
    }
    if (typeof node.id !== "string" || !node.id.trim()) {
      add("malformed", `${path}.id`, "required string.");
      continue;
    }
    if (nodes.has(node.id)) {
      add("duplicate-node", `${path}.id`, `duplicate task id '${node.id}'.`);
      continue;
    }
    const deps: string[] = [];
    nodes.set(node.id, { index, deps });
    if (node.dependsOn === undefined) continue;
    if (!Array.isArray(node.dependsOn)) {
      add("malformed", `${path}.dependsOn`, "expected array.");
      continue;
    }
    edges += node.dependsOn.length;
    if (edges > MAX_EDGES) return [{ code: "limit", path: "nodes", message: `at most ${MAX_EDGES} dependencies are allowed.` }];
    // Keep positions, including malformed values, so diagnostics refer to the submitted edge.
    for (const [depIndex, dep] of node.dependsOn.entries()) {
      if (typeof dep !== "string" || !dep.trim()) add("malformed", `${path}.dependsOn[${depIndex}]`, "required string.");
      deps.push(dep);
    }
  }
  const graph = new Map<string, Array<{ id: string; path: string }>>();
  for (const [id, node] of nodes) {
    const seen = new Set<string>();
    const validEdges: Array<{ id: string; path: string }> = [];
    graph.set(id, validEdges);
    node.deps.forEach((dep, index) => {
      const path = `nodes[${node.index}].dependsOn[${index}]`;
      if (typeof dep !== "string" || !dep.trim()) return;
      if (seen.has(dep)) { add("duplicate-dependency", path, `duplicate dependency '${dep}'.`); return; }
      seen.add(dep);
      if (!nodes.has(dep)) { add("unknown-dependency", path, `unknown dependency '${dep}'.`); return; }
      if (dep === id) { add("self-dependency", path, `dependency cycle '${id} -> ${id}'.`, [id, id]); return; }
      validEdges.push({ id: dep, path });
    });
  }
  const complete = new Set<string>();
  const active = new Map<string, number>();
  for (const id of nodes.keys()) {
    if (complete.has(id)) continue;
    const stack = [{ id, next: 0 }];
    active.set(id, 0);
    while (stack.length) {
      if (issues.length >= MAX_ISSUES) return issues;
      const frame = stack[stack.length - 1]!;
      const edge = graph.get(frame.id)![frame.next++];
      if (!edge) {
        complete.add(frame.id);
        active.delete(frame.id);
        stack.pop();
        continue;
      }
      const cycleStart = active.get(edge.id);
      if (cycleStart !== undefined) {
        const cycle = [...stack.slice(cycleStart).map((entry) => entry.id), edge.id];
        add("cycle", edge.path, `dependency cycle '${cycle.join(" -> ")}'.`, cycle);
      } else if (!complete.has(edge.id)) {
        active.set(edge.id, stack.length);
        stack.push({ id: edge.id, next: 0 });
      }
    }
  }
  return issues;
}

/** Unique prerequisite IDs in DFS order. Invalid graphs fail closed; no partial closure escapes. */
export function dependencyClosure(nodes: readonly TaskDependencyNode[], taskId: string): string[] {
  const issues = validateTaskDependencyGraph(nodes);
  if (issues.length) throw new Error(`${issues[0]!.path}: ${issues[0]!.message}`);
  const graph = new Map(nodes.map((node) => [node.id, node.dependsOn ?? []]));
  if (!graph.has(taskId)) throw new Error(`unknown task '${taskId}'.`);
  const seen = new Set<string>();
  const result: string[] = [];
  const pending = [...graph.get(taskId)!].reverse();
  while (pending.length) {
    const id = pending.pop()!;
    if (seen.has(id)) continue;
    seen.add(id);
    result.push(id);
    const deps = graph.get(id)!;
    for (let i = deps.length - 1; i >= 0; i--) pending.push(deps[i]!);
  }
  return result;
}

/** What an accepted task recorded about one declared producer at the time it was accepted. */
export interface ConsumedProducer {
  taskId: string;
  generation: number;
  /** Digest of the producer result that was read; null/absent when none was recorded. */
  resultDigest?: string | null;
}

/** A task as the caller's read model already knows it. Nothing here is written back. */
export interface StaleDependentTask extends TaskDependencyNode {
  accepted: boolean;
  consumed?: readonly ConsumedProducer[];
}

/** The current state of a producer the caller knows was (or may have been) redone. */
export interface ProducerState {
  taskId: string;
  generation: number;
  resultDigest?: string | null;
}

export interface StaleDependent {
  taskId: string;
  reason: "producer-regenerated" | "producer-result-changed" | "upstream-stale";
  /**
   * Shortest explanation, producer first: [redone producer, ...intermediate tasks, this task].
   * Longer than 64 ids keeps the first and last 32 and reports the rest in `pathOmitted`.
   */
  path: string[];
  pathOmitted?: number;
  /** Direct reasons only: what this task consumed versus what the producer is now. */
  consumedGeneration?: number;
  currentGeneration?: number;
}

export interface UnverifiedDependency {
  taskId: string;
  producerId: string;
  reason: "consumption-not-recorded" | "producer-state-unknown";
}

export interface StaleDependentsReport {
  /** Accepted tasks only, in submitted task order, each at most once. */
  stale: StaleDependent[];
  /**
   * "complete" only when every edge into a supplied producer had a recorded consumption and
   * every recorded consumption had a supplied producer state. "partial" never means fresh.
   */
  coverage: "complete" | "partial";
  /** First 100 edges that could not be compared, in submitted order. */
  unverified: UnverifiedDependency[];
  unverifiedCount: number;
}

const MAX_PATH_IDS = 64;
const isGeneration = (value: unknown): value is number =>
  typeof value === "number" && Number.isSafeInteger(value) && value >= 1;
const isDigest = (value: unknown): value is string | null | undefined =>
  value === undefined || value === null || (typeof value === "string" && value.trim().length > 0);

/**
 * READ-ONLY projection: which accepted tasks were accepted over a producer generation (or
 * result) that is no longer current, and why. Adapted from Orvant skills/orvant/scripts/core.py:80
 * (producer_generations) and :765-782 (transitive dependents with reasons), with the path shape
 * of ontology.py:326-338. Deliberately NOT ported: Orvant's `_clear_acceptance` (core.py:735).
 * This function never clears an acceptance, never writes and never mutates its arguments;
 * a new review generation is the only way acceptance is re-established.
 *
 * Staleness propagates along declared `dependsOn` edges in reverse through every task, accepted
 * or not; only accepted tasks are reported. Invalid graphs throw the validator's first issue.
 */
export function staleDependents(
  tasks: readonly StaleDependentTask[], producers: readonly ProducerState[]
): StaleDependentsReport {
  const issues = validateTaskDependencyGraph(tasks);
  if (issues.length) throw new Error(`${issues[0]!.path}: ${issues[0]!.message}`);
  if (!Array.isArray(producers)) throw new Error("producers: expected array.");
  const byId = new Map<string, StaleDependentTask>();
  const consumedBy = new Map<string, Map<string, ConsumedProducer>>();
  for (const [index, task] of tasks.entries()) {
    if (typeof task.accepted !== "boolean") throw new Error(`tasks[${index}].accepted: required boolean.`);
    const declared = new Set(task.dependsOn ?? []);
    const consumed = new Map<string, ConsumedProducer>();
    if (task.consumed !== undefined && !Array.isArray(task.consumed)) throw new Error(`tasks[${index}].consumed: expected array.`);
    for (const [consumedIndex, entry] of (task.consumed ?? []).entries()) {
      const path = `tasks[${index}].consumed[${consumedIndex}]`;
      if (!entry || typeof entry !== "object" || typeof entry.taskId !== "string" || !entry.taskId.trim()) throw new Error(`${path}.taskId: required string.`);
      if (!declared.has(entry.taskId)) throw new Error(`${path}.taskId: '${entry.taskId}' is not a declared dependency of '${task.id}'.`);
      if (consumed.has(entry.taskId)) throw new Error(`${path}.taskId: duplicate consumed producer '${entry.taskId}'.`);
      if (!isGeneration(entry.generation)) throw new Error(`${path}.generation: required positive integer.`);
      if (!isDigest(entry.resultDigest)) throw new Error(`${path}.resultDigest: expected non-empty string or null.`);
      consumed.set(entry.taskId, entry);
    }
    byId.set(task.id, task);
    consumedBy.set(task.id, consumed);
  }
  const current = new Map<string, ProducerState>();
  for (const [index, state] of producers.entries()) {
    const path = `producers[${index}]`;
    if (!state || typeof state !== "object" || typeof state.taskId !== "string" || !state.taskId.trim()) throw new Error(`${path}.taskId: required string.`);
    // An id outside the submitted graph is never joined to it (foreign scope, typo, stale id).
    if (!byId.has(state.taskId)) throw new Error(`${path}.taskId: unknown task '${state.taskId}'.`);
    if (current.has(state.taskId)) throw new Error(`${path}.taskId: duplicate producer state '${state.taskId}'.`);
    if (!isGeneration(state.generation)) throw new Error(`${path}.generation: required positive integer.`);
    if (!isDigest(state.resultDigest)) throw new Error(`${path}.resultDigest: expected non-empty string or null.`);
    current.set(state.taskId, state);
  }

  type Finding = Omit<StaleDependent, "path" | "pathOmitted"> & { from: string };
  const found = new Map<string, Finding>();
  const dependents = new Map<string, string[]>();
  const unverified: UnverifiedDependency[] = [];
  let unverifiedCount = 0;
  const cannotCompare = (taskId: string, producerId: string, reason: UnverifiedDependency["reason"]) => {
    unverifiedCount++;
    if (unverified.length < MAX_ISSUES) unverified.push({ taskId, producerId, reason });
  };
  for (const task of tasks) {
    const consumed = consumedBy.get(task.id)!;
    for (const producerId of task.dependsOn ?? []) {
      const list = dependents.get(producerId);
      if (list) list.push(task.id); else dependents.set(producerId, [task.id]);
      const state = current.get(producerId);
      const read = consumed.get(producerId);
      if (!state && !read) continue;
      if (!state) { cannotCompare(task.id, producerId, "producer-state-unknown"); continue; }
      if (!read) { cannotCompare(task.id, producerId, "consumption-not-recorded"); continue; }
      if (found.has(task.id)) continue;
      const detail = { consumedGeneration: read.generation, currentGeneration: state.generation };
      if (read.generation !== state.generation) {
        found.set(task.id, { taskId: task.id, reason: "producer-regenerated", from: producerId, ...detail });
      } else if (typeof read.resultDigest === "string" && typeof state.resultDigest === "string" && read.resultDigest !== state.resultDigest) {
        found.set(task.id, { taskId: task.id, reason: "producer-result-changed", from: producerId, ...detail });
      }
    }
  }
  // Breadth-first from the direct findings, in submitted order: one shortest path per task.
  const queue = tasks.filter((task) => found.has(task.id)).map((task) => task.id);
  for (let head = 0; head < queue.length; head++) {
    const source = found.get(queue[head]!)!;
    for (const dependentId of dependents.get(source.taskId) ?? []) {
      if (found.has(dependentId)) continue;
      found.set(dependentId, { taskId: dependentId, reason: "upstream-stale", from: source.taskId });
      queue.push(dependentId);
    }
  }
  const explain = (taskId: string): StaleDependent => {
    const { from, ...finding } = found.get(taskId)!;
    const reversed = [taskId];
    // Parent pointers end at a direct finding, whose `from` is the redone producer itself.
    for (let step: Finding | undefined = found.get(taskId); step; step = step.reason === "upstream-stale" ? found.get(step.from) : undefined) {
      reversed.push(step.from);
    }
    const path = reversed.reverse();
    if (path.length <= MAX_PATH_IDS) return { ...finding, path };
    const half = MAX_PATH_IDS / 2;
    return { ...finding, path: [...path.slice(0, half), ...path.slice(-half)], pathOmitted: path.length - MAX_PATH_IDS };
  };
  return {
    stale: tasks.filter((task) => task.accepted && found.has(task.id)).map((task) => explain(task.id)),
    coverage: unverifiedCount === 0 ? "complete" : "partial",
    unverified,
    unverifiedCount
  };
}
