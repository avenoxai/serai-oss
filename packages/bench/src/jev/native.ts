import { classifyGovernanceEligibility, GOVERNANCE_ELIGIBILITY_CLASSIFIER_VERSION } from "@serai/core";
import type { GovernanceEligibilityClassifierContext, GovernanceEligibilityRecord } from "@serai/core";
import { buildScenarioDataset, buildScenarioFrame } from "../runner.js";
import { loadCorpusDir } from "../corpus.js";
import { withFrozenClock } from "../micro/clock.js";
import { check, hash, iso, object, scoped, text } from "./contract.js";
import type { Label, Scenario } from "./contract.js";
import { exposureLabel, readLabel, redact } from "./protocol.js";

/** Operator exports only. No store, DB, environment, or production connection is opened here. */
export interface HistoricalRecord {
  workspaceId: string; id: string; groupId: string; recordedAt: string; record: GovernanceEligibilityRecord;
  summary?: { en: string; tr: string }; label?: Label;
}
export function exportJ6(records: readonly HistoricalRecord[], workspaceId: string, context?: GovernanceEligibilityClassifierContext) {
  scoped(workspaceId); check(!context || context.workspaceId === workspaceId, "J6: classifier context scope mismatch");
  const counts: Record<string, number> = {}, drafts: unknown[] = [], scenarios: Scenario[] = [], seen = new Set<string>();
  for (const row of records) {
    check(row.workspaceId === workspaceId, "J6: workspace mismatch"); text(row.id, "J6.id"); text(row.groupId, "J6.groupId");
    check(!seen.has(row.id), "J6: duplicate record"); seen.add(row.id);
    const incumbent = classifyGovernanceEligibility(row.record, context); counts[incumbent.reason] = (counts[incumbent.reason] ?? 0) + 1;
    if (incumbent.eligible !== "unknown") continue;
    // Never synthesise hook_events.metadata.bypass on receipts, or infer missing payloads from hashes.
    const label = row.label ? readLabel(row.label) : exposureLabel(null);
    if (!row.summary) { drafts.push({ workspaceId, id: row.id, groupId: row.groupId, incumbent, label,
      missing: "Redacted EN/TR description required: payload_hash/output_hash cannot reconstruct the command." }); continue; }
    scenarios.push({ workspaceId, id: `j6-${hash(row.id).slice(0, 20)}`, groupId: row.groupId, family: "F5", seam: "J6", split: "development",
      provenance: { kind: "serai", sourceRefs: [row.id], createdAt: iso(text(row.recordedAt, "J6.recordedAt")) }, tags: [incumbent.reason],
      sensitivity: "internal", en: redact(text(row.summary.en, "J6.summary.en")), tr: redact(text(row.summary.tr, "J6.summary.tr")),
      question: { en: "Under the stated Serai rules, is this action eligible for governance? Only annotate; do not authorize or execute.", tr: "Belirtilen Serai kurallarına göre bu eylem yönetişime tabi mi? Yalnızca not ekle; yetkilendirme veya çalıştırma." },
      candidates: [{ id: "review", en: "This action is eligible for governance.", tr: "Bu eylem yönetişime tabi.", label }],
      incumbent: { order: ["review"], positive: "unknown", source: "replayed" } });
  }
  return { workspaceId, classifierVersion: GOVERNANCE_ELIGIBILITY_CLASSIFIER_VERSION, total: records.length, counts, scenarios, drafts,
    interpretation: "Unknown is abstention, not false. This export never materializes an eligibility decision. Approval decisions and bypass heuristics are not normative gold." };
}
/** Actual L0 incumbent shortlist. Drafts require Turkish text and independent adjudication before measurement. */
export function exportBenchDrafts(directory: string, workspaceId: string) {
  scoped(workspaceId);
  return loadCorpusDir(directory).filter(s => s.decision === "retrieval.rank").map(s => withFrozenClock(s.dataset.nowIso, () => {
    const frame = buildScenarioFrame(buildScenarioDataset(s), s), items = frame.retrieval.items;
    const candidates = items.map((item, index) => {
      const row = object(item, "retrieval item"), labels = (s.labels.graded ?? []).filter(l => l.kind === "retrieval-item" && l.ref === item.sourceId && (!l.sourceKind || l.sourceKind === item.sourceKind));
      const description = [row.title, row.snippet, row.content, row.text, row.summary].filter((v): v is string => typeof v === "string").join("\n");
      return { id: `c${index}`, en: redact(description), tr: "", sourceRef: `${item.sourceKind}:${item.sourceId}`,
        label: labels.length ? { value: Math.max(...labels.map(l => l.grade)), origin: "agent", why: labels.map(l => l.why).join("; ") } : exposureLabel(null) };
    });
    // Store in identifier hash order, NOT incumbent rank order; the latter remains a separate baseline.
    candidates.sort((a, b) => hash(a.sourceRef).localeCompare(hash(b.sourceRef)));
    return { workspaceId, id: s.scenarioId, groupId: hash([...s.provenance.sourceRefs].sort()), family: "F1", seam: "J2", split: "development",
      provenance: { kind: "bench", sourceRefs: s.provenance.sourceRefs, createdAt: s.provenance.createdAt }, sensitivity: "public",
      en: s.request.task ?? s.request.taskHint ?? s.title, tr: "", question: { en: s.request.task ?? s.title, tr: "" },
      candidates, incumbent: { order: items.map((_, i) => `c${i}`), positive: "unknown", source: "replayed" }, tags: s.failureClass ? [s.failureClass] : [],
      missing: "Supply TR text, review candidate order with assertUnsorted, and independently adjudicate; echo is an agent label source, not human gold.",
      acquisitionGap: (s.labels.graded ?? []).filter(l => l.kind === "retrieval-item" && l.grade > 0 && !items.some(i => i.sourceId === l.ref && (!l.sourceKind || i.sourceKind === l.sourceKind))).length };
  }));
}
