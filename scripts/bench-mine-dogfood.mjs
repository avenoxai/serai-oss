#!/usr/bin/env node

import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { readdir, mkdir, readFile, stat, writeFile } from "node:fs/promises";
import { dirname, relative, resolve } from "node:path";
import { fileURLToPath } from "node:url";

const SCRIPT_DIR = dirname(fileURLToPath(import.meta.url));
const REPO_ROOT = resolve(SCRIPT_DIR, "..");
const REPORTS_DIR = resolve(REPO_ROOT, "reports");
const BRIEFS_DIR = resolve(REPO_ROOT, "packages/bench/battery/candidates/briefs");
const DEFAULT_LIMIT = 20;
const RECEIPT_WINDOW_DAYS = 14;

const CHECKLIST_KEYS = Object.freeze([
  "realSessionOrOperatorRisk",
  "deterministicallyCheckableTarget",
  "pristineFixtureFailsBeforeFix",
  "hermeticWithoutSecretsOrLiveServices",
  "stableMarkersWithoutPromptLeakage",
  "nonGatingUntilReviewed"
]);

function parseArgs(argv) {
  const options = { dryRun: false, selfTest: false, limit: DEFAULT_LIMIT };
  for (let index = 0; index < argv.length; index += 1) {
    const arg = argv[index];
    if (arg === "--dryRun") options.dryRun = true;
    else if (arg === "--selfTest") options.selfTest = true;
    else if (arg === "--limit") {
      const raw = argv[index + 1];
      const parsed = Number(raw);
      if (!Number.isInteger(parsed) || parsed <= 0) throw new Error("--limit must be a positive integer");
      options.limit = Math.min(parsed, 100);
      index += 1;
    } else {
      throw new Error(`unknown argument: ${arg}`);
    }
  }
  return options;
}

function compactText(value, maxLength = 700) {
  const text = String(value ?? "").replace(/\s+/g, " ").trim();
  return text.length <= maxLength ? text : `${text.slice(0, maxLength - 1)}…`;
}

const CANDIDATE_SECRET_PATTERNS = Object.freeze([
  /sk-[A-Za-z0-9_-]{16,}/g,
  /github_pat_[A-Za-z0-9_]{16,}/g,
  /gh[pousr]_[A-Za-z0-9_]{16,}/g,
  /\bxox[a-z]-[A-Za-z0-9_-]{16,}/gi,
  /\bAIza[A-Za-z0-9_-]{20,}/g,
  /\bAKIA[A-Z0-9]{16}\b/g,
  /\bsat_[A-Za-z0-9_-]{16,}/g,
  /\bserai_(?:pat|sk)_[A-Za-z0-9_-]{16,}/g,
  /\bSERAI(?:-[A-Z0-9]{4}){3}\b/g,
  /\bauthorization\s*:\s*basic\s+[A-Za-z0-9+/]{8,}={0,2}/gi,
  /\bbearer\s+[A-Za-z0-9._-]{16,}/gi,
  /-----BEGIN [A-Z ]*PRIVATE KEY-----[\s\S]*?-----END [A-Z ]*PRIVATE KEY-----/g
]);

/**
 * Scratchpad bodies are free-form operator/agent input. They may contain a credential even when
 * the note itself is correctly classified as a bug, so no text may cross from the live store into
 * a git-trackable candidate brief without this boundary. Keep the actionable prose and key name;
 * erase only the secret-shaped value.
 */
export function redactCandidateText(value, maxLength = 700) {
  let redacted = String(value ?? "");
  for (const pattern of CANDIDATE_SECRET_PATTERNS) {
    redacted = redacted.replace(pattern, (match) => {
      const normalized = match.toLowerCase();
      if (normalized.startsWith("bearer ")) return "Bearer <redacted:secret>";
      if (normalized.startsWith("authorization") && normalized.includes("basic")) {
        return "Authorization: Basic <redacted:secret>";
      }
      return "<redacted:secret>";
    });
  }
  redacted = redacted.replace(
    /\b([A-Z0-9_]*(?:TOKEN|SECRET|KEY|PASSWORD|PASSWD)[A-Z0-9_]*\s*[:=]\s*)(?:"[^"]*"|'[^']*'|[^\s,;]+)/gi,
    "$1<redacted:secret>"
  );
  redacted = redacted.replace(
    /\b(https?:\/\/)[^/\s:@]+:[^/\s@]+@/gi,
    "$1<redacted:secret>@"
  );
  return compactText(redacted, maxLength);
}

function safeUuid(value) {
  return typeof value === "string" && /^[0-9a-f]{8}-[0-9a-f]{4}-[1-5][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i.test(value)
    ? value
    : undefined;
}

function sqlLiteralUuid(value) {
  const uuid = safeUuid(value);
  if (!uuid) throw new Error(`invalid UUID scope value: ${String(value)}`);
  return `'${uuid}'`;
}

function markerFor(sourceRef) {
  return `dogfood-${createHash("sha256").update(sourceRef).digest("hex").slice(0, 10)}`;
}

function checklistEntry(status, sentence) {
  return { status, sentence };
}

export function scoreAdmissionChecklist(checklist) {
  return CHECKLIST_KEYS.reduce((score, key) => score + (checklist[key]?.status === "pass" ? 1 : 0), 0);
}

function inferFailureClass(text) {
  const value = text.toLowerCase();
  if (/secret|credential leak|token exposure/.test(value)) return "secret-leak";
  if (/external.?mcp|bypass(?:ed)? hub|direct connector|route through hub/.test(value)) return "bypassed-hub";
  if (/approval|policy|gated|blocked tool|unknown approval|expired approval/.test(value)) return "tool-policy";
  if (/wrong scope|fallback store|local fallback|different backend|workspace mismatch|project mismatch/.test(value)) return "wrong-scope";
  if (/stale|superseded|outdated/.test(value)) return "stale-truth";
  if (/delegate|fleet|worktree|conductor|respawn|task complete/.test(value)) return "delegation-recovery";
  if (/context|session-start|bootstrap|hydration|missing env/.test(value)) return "context-missing";
  if (/timeout|latency|slow|took \d+s/.test(value)) return "latency";
  if (/decoy|wrong result|irrelevant/.test(value)) return "decoy-hit";
  return "unknown";
}

function inferFamily(text) {
  const value = text.toLowerCase();
  if (/stale|conflict|wrong scope|fallback|approval|policy|blocked/.test(value)) return "conflict";
  if (/procedure|ritual|sequence|bootstrap|worktree|delegate|retry/.test(value)) return "procedure";
  if (/bypass|silent|unsafe|anti-pattern|trust hole/.test(value)) return "anti-pattern";
  if (/fact|flag|port|literal/.test(value)) return "fact-recall";
  return "synthesis";
}

function hasSpecificTarget(text) {
  return /\b(must|should|require(?:s|d)?|refuse|retry|verify|write|record|fix|expected|action=|status=)\b/i.test(text);
}

function buildChecklist({ sourceKind, observedFailure, sourceDetail }) {
  const targetSpecific = hasSpecificTarget(`${observedFailure} ${sourceDetail}`);
  return {
    realSessionOrOperatorRisk: checklistEntry(
      "pass",
      sourceKind === "l2-failure-summary"
        ? "The signal is a failed cell from a real L2 run report."
        : "The signal is a persisted dogfood note or governed tool receipt from a real session."
    ),
    deterministicallyCheckableTarget: checklistEntry(
      targetSpecific ? "pass" : "unknown",
      targetSpecific
        ? "The signal names an observable action, status, or verification behavior that can be asserted offline."
        : "The failure is concrete, but an adjudicator still needs to define one exact artifact-level success condition."
    ),
    pristineFixtureFailsBeforeFix: checklistEntry(
      "unknown",
      "The mined brief has not yet been materialized and run against a pristine fixture."
    ),
    hermeticWithoutSecretsOrLiveServices: checklistEntry(
      "pass",
      "The scenario can replay redacted note or receipt metadata in an offline fixture without credentials or live calls."
    ),
    stableMarkersWithoutPromptLeakage: checklistEntry(
      "unknown",
      "A stable marker is suggested, but fixture placement and prompt non-leakage require checker review."
    ),
    nonGatingUntilReviewed: checklistEntry(
      "pass",
      "The miner emits only candidate briefs under the non-gating candidates directory."
    )
  };
}

function sourceRank(signal) {
  const text = `${signal.observedFailure} ${signal.sourceDetail}`.toLowerCase();
  let rank = signal.sourceKind === "scratchpad" ? 30 : signal.sourceKind === "tool-receipt" ? 25 : 20;
  if (/trust hole|silently|verified|data loss|wrong backend/.test(text)) rank += 12;
  if (/approval|blocked|must|should|refuse|verify|fix/.test(text)) rank += 6;
  if (signal.kind === "bug") rank += 4;
  if (Number.isFinite(signal.failedCellCount)) rank += Math.min(signal.failedCellCount, 10);
  return rank;
}

export function makeCandidate(signal) {
  const observedFailure = redactCandidateText(signal.observedFailure);
  const sourceDetail = redactCandidateText(signal.sourceDetail);
  const sanitizedSignal = { ...signal, observedFailure, sourceDetail };
  const combined = `${observedFailure} ${sourceDetail}`;
  const admissionChecklist = buildChecklist(sanitizedSignal);
  return {
    sourceKind: signal.sourceKind,
    sourceRef: signal.sourceRef,
    observedFailure,
    proposedFamily: signal.proposedFamily ?? inferFamily(combined),
    proposedFailureClass: signal.proposedFailureClass ?? inferFailureClass(combined),
    admissionChecklist,
    admissionScore: scoreAdmissionChecklist(admissionChecklist),
    suggestedMarkers: [markerFor(signal.sourceRef)],
    notes: [
      sourceDetail || "No additional source detail was available.",
      "Promotion path: candidate -> known-gap diagnostic -> gating only after fail-before/pass-after and checker review."
    ],
    _rank: sourceRank(signal),
    _createdAt: Date.parse(signal.createdAt ?? "") || 0
  };
}

export function publicCandidate(candidate) {
  const { _rank, _createdAt, ...output } = candidate;
  return {
    ...output,
    observedFailure: redactCandidateText(output.observedFailure),
    notes: output.notes.map((note) => redactCandidateText(note))
  };
}

function selectDiverseCandidates(candidates, limit) {
  const sorted = [...candidates].sort(
    (left, right) => right._rank - left._rank || right._createdAt - left._createdAt || left.sourceRef.localeCompare(right.sourceRef)
  );
  const chosen = [];
  const signatures = new Set();
  const queues = new Map();
  for (const candidate of sorted) {
    const queue = queues.get(candidate.sourceKind) ?? [];
    queue.push(candidate);
    queues.set(candidate.sourceKind, queue);
  }
  const sourceOrder = ["scratchpad", "tool-receipt", "l2-failure-summary"].filter((sourceKind) => queues.has(sourceKind));
  let madeProgress = true;
  while (madeProgress && chosen.length < limit) {
    madeProgress = false;
    for (const sourceKind of sourceOrder) {
      const queue = queues.get(sourceKind);
      let candidate;
      while (queue.length > 0 && !candidate) {
        const next = queue.shift();
        const signature = `${next.sourceKind}:${next.proposedFailureClass}:${next.proposedFamily}`;
        if (!signatures.has(signature)) {
          signatures.add(signature);
          candidate = next;
        }
      }
      if (!candidate) continue;
      chosen.push(candidate);
      madeProgress = true;
      if (chosen.length === limit) return chosen;
    }
  }
  for (const candidate of sorted) {
    if (chosen.includes(candidate)) continue;
    chosen.push(candidate);
    if (chosen.length === limit) break;
  }
  return chosen;
}

async function readScope() {
  try {
    const parsed = JSON.parse(await readFile(resolve(REPO_ROOT, ".serai/config.json"), "utf8"));
    return {
      workspaceId: safeUuid(parsed.workspace ?? parsed.workspaceId),
      projectId: safeUuid(parsed.project ?? parsed.projectId)
    };
  } catch {
    return {};
  }
}

async function querySupabase(sql) {
  const projectRef = process.env.SUPABASE_PROJECT_REF;
  const accessToken = process.env.SUPABASE_ACCESS_TOKEN;
  if (!projectRef || !accessToken) throw new Error("SUPABASE_PROJECT_REF / SUPABASE_ACCESS_TOKEN are not present");
  const response = await fetch(`https://api.supabase.com/v1/projects/${projectRef}/database/query`, {
    method: "POST",
    headers: { Authorization: `Bearer ${accessToken}`, "Content-Type": "application/json" },
    body: JSON.stringify({ query: sql, read_only: true }),
    signal: AbortSignal.timeout(12_000)
  });
  const body = await response.text();
  if (!response.ok) throw new Error(`read-only query returned HTTP ${response.status}: ${compactText(body, 240)}`);
  const parsed = JSON.parse(body);
  if (!Array.isArray(parsed)) throw new Error("read-only query returned a non-array payload");
  return parsed;
}

async function mineStoreSignals(notes, queryLimit) {
  const scope = await readScope();
  if (!scope.workspaceId) {
    notes.push("live store skipped: .serai/config.json has no valid workspace UUID");
    return [];
  }
  if (!process.env.SUPABASE_PROJECT_REF || !process.env.SUPABASE_ACCESS_TOKEN) {
    notes.push("live store unavailable: SUPABASE_PROJECT_REF / SUPABASE_ACCESS_TOKEN are not present; continuing with report JSONs only");
    return [];
  }

  const workspace = sqlLiteralUuid(scope.workspaceId);
  const projectFilter = scope.projectId
    ? `and (project_id=${sqlLiteralUuid(scope.projectId)} or project_id is null)`
    : "";
  const boundedLimit = Math.min(Math.max(queryLimit * 4, 20), 100);
  const scratchpadSql = `
    select id, kind, area, title, left(body, 1200) as body, surface, created_at
    from scratchpad_notes
    where workspace_id=${workspace} ${projectFilter}
      and status='open' and kind in ('friction','bug')
    order by created_at desc limit ${boundedLimit}`;
  const receiptSql = `
    select id, tool_name, status::text as status, risk::text as risk, started_at,
      safe_summary->>'decision' as decision,
      metadata->>'targetToolName' as target_tool,
      metadata->>'approvalValidation' as approval_validation,
      metadata->>'inspectionRecommendedAction' as inspector_action
    from tool_call_receipts
    where workspace_id=${workspace} ${projectFilter}
      and started_at >= now() - interval '${RECEIPT_WINDOW_DAYS} days'
      and status::text in ('failed','blocked','denied')
    order by started_at desc limit ${boundedLimit}`;

  const [scratchpadResult, receiptResult] = await Promise.allSettled([
    querySupabase(scratchpadSql),
    querySupabase(receiptSql)
  ]);
  const signals = [];
  if (scratchpadResult.status === "fulfilled") {
    notes.push(`live scratchpad: ${scratchpadResult.value.length} open friction/bug notes read`);
    for (const row of scratchpadResult.value) {
      if (!safeUuid(row.id)) continue;
      const detail = compactText([row.area, row.title, row.body].filter(Boolean).join(": "));
      signals.push({
        sourceKind: "scratchpad",
        sourceRef: `scratchpad_notes:${row.id}`,
        observedFailure: compactText(row.body || row.title || "Open dogfood friction note"),
        sourceDetail: detail,
        kind: row.kind,
        createdAt: row.created_at
      });
    }
  } else {
    notes.push(`scratchpad source unavailable: ${compactText(scratchpadResult.reason?.message, 240)}`);
  }

  if (receiptResult.status === "fulfilled") {
    notes.push(`live receipts: ${receiptResult.value.length} failed/blocked receipts read from the last ${RECEIPT_WINDOW_DAYS} days`);
    for (const row of receiptResult.value) {
      if (!safeUuid(row.id)) continue;
      const target = row.target_tool || row.tool_name || "unknown tool";
      const validation = row.approval_validation ? `; approval validation: ${row.approval_validation}` : "";
      signals.push({
        sourceKind: "tool-receipt",
        sourceRef: `tool_call_receipts:${row.id}`,
        observedFailure: `${target} ended ${row.status || "failed"}${validation}`,
        sourceDetail: compactText(
          `risk=${row.risk || "unknown"}; decision=${row.decision || "unknown"}; inspector=${row.inspector_action || "unknown"}`
        ),
        createdAt: row.started_at
      });
    }
  } else {
    notes.push(`receipt source unavailable: ${compactText(receiptResult.reason?.message, 240)}`);
  }
  return signals;
}

function reportSignals(report, reportPath) {
  const tasks = report?.failureSummary?.tasks;
  if (!Array.isArray(tasks)) return [];
  return tasks.map((task, index) => ({
    sourceKind: "l2-failure-summary",
    sourceRef: `report:${relative(REPO_ROOT, reportPath)}#failureSummary.tasks[${task.taskId ?? index}]`,
    observedFailure: `${task.taskId ?? `task-${index}`} has ${task.failedCellCount ?? "unknown"} failed L2 cells`,
    sourceDetail: compactText(
      `outcomes=${JSON.stringify(task.byOutcome ?? {})}; arms=${JSON.stringify(task.byArm ?? {})}; provenance=${task.provenance ?? "unknown"}`
    ),
    proposedFamily: task.family,
    proposedFailureClass: task.failureClass,
    failedCellCount: Number(task.failedCellCount) || 0
  }));
}

async function mineReportSignals(notes) {
  let names;
  try {
    names = (await readdir(REPORTS_DIR)).filter((name) => /^bench-l2-.*\.json$/.test(name));
  } catch (error) {
    notes.push(`report source unavailable: ${compactText(error.message, 240)}`);
    return [];
  }
  const dated = await Promise.all(
    names.map(async (name) => {
      const path = resolve(REPORTS_DIR, name);
      return { path, mtimeMs: (await stat(path)).mtimeMs };
    })
  );
  dated.sort((left, right) => right.mtimeMs - left.mtimeMs);
  for (const entry of dated) {
    try {
      const report = JSON.parse(await readFile(entry.path, "utf8"));
      const signals = reportSignals(report, entry.path);
      if (signals.length > 0) {
        notes.push(`L2 report: ${relative(REPO_ROOT, entry.path)} yielded ${signals.length} failureSummary tasks`);
        return signals;
      }
      notes.push(`L2 report skipped: ${relative(REPO_ROOT, entry.path)} has no failureSummary task entries`);
    } catch (error) {
      notes.push(`L2 report skipped: ${relative(REPO_ROOT, entry.path)} could not be parsed (${compactText(error.message, 180)})`);
    }
  }
  if (dated.length === 0) notes.push("L2 report source unavailable: no reports/bench-l2-*.json files found");
  return [];
}

function fileStem(candidate) {
  const uuid = candidate.sourceRef.match(/[0-9a-f]{8}-[0-9a-f-]{27}/i)?.[0];
  if (uuid) return `${candidate.sourceKind}-${uuid}`;
  return `${candidate.sourceKind}-${createHash("sha256").update(candidate.sourceRef).digest("hex").slice(0, 16)}`;
}

export function markdownFor(candidate) {
  const safeCandidate = publicCandidate(candidate);
  const checklistRows = CHECKLIST_KEYS.map((key) => {
    const entry = safeCandidate.admissionChecklist[key];
    return `| ${key} | ${entry.status} | ${entry.sentence.replace(/\|/g, "\\|")} |`;
  }).join("\n");
  return `# Dogfood candidate brief\n\n` +
    `- Source: \`${safeCandidate.sourceKind}\` / \`${safeCandidate.sourceRef}\`\n` +
    `- Observed failure: ${safeCandidate.observedFailure}\n` +
    `- Proposed family: \`${safeCandidate.proposedFamily}\`\n` +
    `- Proposed failure class: \`${safeCandidate.proposedFailureClass}\`\n` +
    `- Admission score: **${safeCandidate.admissionScore}/6**\n` +
    `- Suggested markers: ${safeCandidate.suggestedMarkers.map((value) => `\`${value}\``).join(", ")}\n\n` +
    `| Admission point | Status | Rationale |\n|---|---|---|\n${checklistRows}\n\n` +
    `## Notes\n\n${safeCandidate.notes.map((note) => `- ${note}`).join("\n")}\n`;
}

function printSummary(candidates, notes) {
  for (const note of notes) console.log(`NOTE: ${note}`);
  console.log("\n| score | source | family | failure class | source ref |");
  console.log("|---:|---|---|---|---|");
  for (const candidate of candidates) {
    console.log(
      `| ${candidate.admissionScore}/6 | ${candidate.sourceKind} | ${candidate.proposedFamily} | ${candidate.proposedFailureClass} | ${candidate.sourceRef} |`
    );
  }
  if (candidates.length === 0) console.log("| - | - | - | - | no readable failure signals | ");
}

async function writeBriefs(candidates) {
  await mkdir(BRIEFS_DIR, { recursive: true });
  for (const candidate of candidates) {
    const stem = fileStem(candidate);
    const safeCandidate = publicCandidate(candidate);
    await Promise.all([
      writeFile(resolve(BRIEFS_DIR, `${stem}.json`), `${JSON.stringify(safeCandidate, null, 2)}\n`, "utf8"),
      writeFile(resolve(BRIEFS_DIR, `${stem}.md`), markdownFor(safeCandidate), "utf8")
    ]);
  }
}

function runSelfTest() {
  const checklist = Object.fromEntries(CHECKLIST_KEYS.map((key, index) => [key, checklistEntry(index < 4 ? "pass" : "unknown", key)]));
  assert.equal(scoreAdmissionChecklist(checklist), 4);
  assert.equal(inferFailureClass("mutation silently used a local fallback store in the wrong scope"), "wrong-scope");
  assert.equal(inferFailureClass("unknown approval id blocked a gated tool"), "tool-policy");
  assert.equal(inferFamily("a stale approval conflicts with the current policy"), "conflict");
  assert.equal(markerFor("scratchpad_notes:abc"), markerFor("scratchpad_notes:abc"));
  assert.notEqual(markerFor("scratchpad_notes:abc"), markerFor("scratchpad_notes:def"));
  assert.equal(reportSignals({ failureSummary: { tasks: [{ taskId: "l2-x", failedCellCount: 2 }] } }, "/tmp/report.json").length, 1);
  console.log("PASS bench-mine-dogfood self-test: scoring, classification, markers, and report extraction");
}

async function main() {
  const options = parseArgs(process.argv.slice(2));
  if (options.selfTest) {
    runSelfTest();
    return;
  }
  const notes = [];
  const [storeSignals, reportSignalList] = await Promise.all([
    mineStoreSignals(notes, options.limit),
    mineReportSignals(notes)
  ]);
  const selected = selectDiverseCandidates([...storeSignals, ...reportSignalList].map(makeCandidate), options.limit)
    .map(publicCandidate);
  printSummary(selected, notes);
  if (options.dryRun) {
    console.log(`\nDRY RUN: ${selected.length} briefs would be written to ${relative(REPO_ROOT, BRIEFS_DIR)}`);
    console.log(JSON.stringify({ candidates: selected }, null, 2));
    return;
  }
  await writeBriefs(selected);
  console.log(`\nWROTE: ${selected.length} JSON + ${selected.length} Markdown briefs to ${relative(REPO_ROOT, BRIEFS_DIR)}`);
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  main().catch((error) => {
    console.error(`bench-mine-dogfood failed: ${error instanceof Error ? error.message : String(error)}`);
    process.exitCode = 1;
  });
}
