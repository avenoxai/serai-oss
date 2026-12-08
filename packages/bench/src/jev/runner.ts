import { randomUUID } from "node:crypto";
import { appendFileSync, closeSync, fsyncSync, openSync, readFileSync, writeFileSync } from "node:fs";
import { check, freezeJson, hash, integer, iso, object, scoped, VERSION } from "./contract.js";
import type { Draw, Plan, Run, Spec } from "./contract.js";
import { validatePlan } from "./plan.js";
import { measure, validateResponse } from "./transport.js";
import type { Clock, Transport } from "./transport.js";

export interface RunOptions {
  enabled: boolean; mode: "fake" | "live"; plan: Plan; spec: Spec;
  createTransport: () => Transport; clock?: Clock; onDraw?: (draw: Draw) => void;
  runId?: string;
}
export async function run(options: RunOptions): Promise<Run | { disabled: true }> {
  if (!options.enabled) return { disabled: true }; // Before plan access, factories, key reads or persistence.
  const p = freezeJson(structuredClone(validatePlan(options.plan, options.plan.workspaceId)));
  check(hash(options.spec) === p.specHash, "run: preregistration changed");
  const transport = options.createTransport(), draws: Draw[] = [];
  for (let cellIndex = 0; cellIndex < p.cells.length; cellIndex++) for (let repeat = 0; repeat < p.repeats; repeat++) {
    const draw = await measure(p.cells[cellIndex]!.request, transport, { workspaceId: p.workspaceId, cellIndex, repeat,
      hardBudgetMs: p.hardBudgetMs, ...(options.clock ? { clock: options.clock } : {}) });
    freezeJson(draw); options.onDraw?.(draw); draws.push(draw); // Persist each draw; replay never asks again.
  }
  return { version: VERSION, workspaceId: p.workspaceId, runId: options.runId ?? randomUUID(), mode: options.mode,
    plan: p, draws, completed: true, expiresAt: new Date(Date.parse(p.createdAt) + options.spec.localRetentionDays * 86400000).toISOString() };
}
/** Exclusive private file, incremental answers; interruption leaves a readable, incomplete journal. */
export async function runToFile(path: string, options: RunOptions): Promise<Run | { disabled: true }> {
  if (!options.enabled) return { disabled: true };
  validatePlan(options.plan, options.plan.workspaceId);
  check(hash(options.spec) === options.plan.specHash, "run: preregistration changed");
  const runId = options.runId ?? randomUUID(), fd = openSync(path, "wx", 0o600);
  try {
    writeFileSync(fd, JSON.stringify({ kind: "plan", version: VERSION, runId, mode: options.mode, plan: options.plan,
      expiresAt: new Date(Date.parse(options.plan.createdAt) + options.spec.localRetentionDays * 86400000).toISOString() }) + "\n");
    const result = await run({ ...options, runId, onDraw: draw => { appendFileSync(fd, JSON.stringify({ kind: "draw", draw }) + "\n"); fsyncSync(fd); options.onDraw?.(draw); } });
    appendFileSync(fd, JSON.stringify({ kind: "complete", draws: "draws" in result ? result.draws.length : 0 }) + "\n");
    fsyncSync(fd); return result;
  } finally { closeSync(fd); }
}
export function validateRun(raw: unknown, workspaceId: string): Run {
  const r = object(raw, "run") as unknown as Run; scoped(workspaceId);
  check(r.workspaceId === workspaceId && r.version === VERSION, "run: workspace/version mismatch");
  check(["live", "fake", "shadow"].includes(r.mode), "run: invalid mode");
  const p = validatePlan(r.plan, workspaceId, "analysis"), seen = new Set<string>(); iso(r.expiresAt);
  check(Array.isArray(r.draws) && typeof r.completed === "boolean", "run: draws/completion required");
  for (const draw of r.draws) {
    const { hash: recordedHash, ...body } = draw; check(hash(body) === recordedHash, "draw: hash mismatch");
    check(draw.workspaceId === workspaceId, "draw: workspace mismatch");
    integer(draw.cellIndex, "cellIndex", 0, p.cells.length - 1); integer(draw.repeat, "repeat", 0, p.repeats - 1);
    check(["ok", "error", "invalid", "timeout"].includes(draw.status), "draw: invalid status");
    check(Number.isFinite(draw.elapsedMs) && draw.elapsedMs >= 0, "draw: invalid elapsedMs");
    const c = p.cells[draw.cellIndex]!;
    check(draw.requestHash === c.requestHash && draw.requestedModel === p.model, "draw: request/model mismatch");
    const answered = draw.raw && typeof draw.raw === "object" ? (draw.raw as Record<string, unknown>).model : null;
    check(draw.answeredModel === (typeof answered === "string" ? answered : null), "draw: answered model attribution mismatch");
    check(draw.answeredInputHash === (draw.answeredModel ? hash({ ...c.request, model: draw.answeredModel }) : null), "draw: answered input hash mismatch");
    if (draw.status === "ok") validateResponse(c.request, draw.raw);
    const key = `${draw.cellIndex}:${draw.repeat}`; check(!seen.has(key), "draw: duplicate attempt"); seen.add(key);
  }
  if (r.completed) check(r.draws.length === p.cells.length * p.repeats, "run: false completion claim");
  return r;
}
export function readJournal(path: string, workspaceId: string): Run {
  const lines = readFileSync(path, "utf8").split("\n");
  // A torn LAST line is not an answer. Malformed complete/interior lines are corruption.
  let torn = false;
  if (lines.at(-1) === "") lines.pop();
  else { try { JSON.parse(lines.at(-1)!); } catch { lines.pop(); torn = true; } }
  check(lines.length > 0, "journal: missing plan");
  const rows = lines.map(line => object(JSON.parse(line), "journal row")), header = rows.shift()!;
  check(header.kind === "plan", "journal: first row must be plan");
  const plan = validatePlan(header.plan, workspaceId, "analysis"), draws: Draw[] = []; let completed = false;
  for (const row of rows) {
    check(!completed, "journal: rows after completion");
    if (row.kind === "draw") draws.push(row.draw as Draw);
    else { check(row.kind === "complete" && row.draws === draws.length, "journal: malformed completion"); completed = true; }
  }
  check(!(completed && torn), "journal: torn data after completion");
  return validateRun({ version: VERSION, workspaceId, runId: header.runId, mode: header.mode, plan, draws, completed, expiresAt: header.expiresAt }, workspaceId);
}
