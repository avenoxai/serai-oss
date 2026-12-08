import { createHash } from "node:crypto";
import type { BenchLabelRef, BenchScenario } from "./types.js";

/** Review metadata is deliberately not part of any HubDataset row or context request. */
export interface BenchCorpusQuality {
  version: 1;
  split: "development" | "held-out";
  construction: "source-backed" | "generated" | "authored";
  sourceGroup: string;
  /** Null means independently authored, not a promise of statistical independence. */
  templateFamily: string | null;
  labelBasis: "source-first";
  sources: Array<{
    id: string;
    kind: "primary" | "fixture";
    uri: string;
    revision: string;
    locator: string;
    license: string;
  }>;
  evidence: Array<BenchLabelRef & {
    sourceId: string;
    /** SHA-256 of the exact candidate passage, not a claimed hash of a remote page. */
    contentSha256: string;
    relevance: "direct" | "supporting" | "incidental" | "irrelevant";
  }>;
  limitations: string[];
}

export interface CorpusQualityIssue {
  code: string;
  severity: "error" | "warning";
  scenarioIds: string[];
  detail: string;
}

export interface CorpusQualityReport {
  schemaVersion: "serai.corpus-quality.v1";
  status: "INVALID" | "LIMITED" | "REVIEWABLE";
  counts: {
    total: number;
    sourceBackedScenarios: number;
    emptyDataset: number;
    demoDataset: number;
    heldOutScenarios: number;
    heldOutEligibleScenarios: number;
    uniqueSourceDocuments: number;
    uniqueSourceGroups: number;
    templateFamilies: number;
    realTrace: number;
    unreviewed: number;
  };
  sourceDocuments: Array<{ uri: string; revisions: string[]; splits: string[]; scenarioIds: string[] }>;
  templateFamilies: Array<{ family: string; splits: string[]; scenarioIds: string[] }>;
  duplicateClusters: string[][];
  issues: CorpusQualityIssue[];
  limits: string[];
}

type UnknownRecord = Record<string, unknown>;
const record = (value: unknown): value is UnknownRecord => Boolean(value) && typeof value === "object" && !Array.isArray(value);
const text = (value: unknown): value is string => typeof value === "string" && value.trim().length > 0;
const strings = (value: unknown): value is string[] => Array.isArray(value) && value.every(text);
const stringHash = (value: string): string => createHash("sha256").update(value).digest("hex");
const labelKey = (label: Pick<BenchLabelRef, "kind" | "sourceKind" | "ref">): string => `${label.kind}:${label.sourceKind ?? ""}:${label.ref}`;
const sorted = (values: Iterable<string>): string[] => [...new Set(values)].sort();

/** Strict only when metadata is present; legacy adjudications remain loadable and visible. */
export function corpusQualityMetadataIssues(value: unknown): Array<{ field: string; message: string }> {
  if (value === undefined) return [];
  const issues: Array<{ field: string; message: string }> = [];
  const check = (ok: boolean, field: string, message: string): void => { if (!ok) issues.push({ field: `corpusQuality.${field}`, message }); };
  if (!record(value)) return [{ field: "corpusQuality", message: "must be an object" }];
  check(value.version === 1, "version", "must equal 1");
  check(["development", "held-out"].includes(String(value.split)), "split", "must be development or held-out");
  check(["source-backed", "generated", "authored"].includes(String(value.construction)), "construction", "must name a supported construction");
  check(text(value.sourceGroup), "sourceGroup", "must be a non-empty string");
  check(value.templateFamily === null || text(value.templateFamily), "templateFamily", "must be a non-empty string or null");
  check(value.construction !== "generated" || text(value.templateFamily), "templateFamily", "is required for generated cases");
  check(value.labelBasis === "source-first", "labelBasis", "must equal source-first; rank, usage and tuning output are not label evidence");
  check(strings(value.limitations) && value.limitations.length > 0, "limitations", "must disclose at least one limitation");
  check(Array.isArray(value.sources) && value.sources.length > 0, "sources", "must be a non-empty array");
  if (Array.isArray(value.sources)) {
    const seen = new Set<string>();
    value.sources.forEach((source: unknown, index: number) => {
      if (!record(source)) { check(false, `sources[${index}]`, "must be an object"); return; }
      for (const key of ["id", "uri", "revision", "locator", "license"]) check(text(source[key]), `sources[${index}].${key}`, "must be a non-empty string");
      check(source.kind === "primary" || source.kind === "fixture", `sources[${index}].kind`, "must be primary or fixture");
      if (source.kind === "primary") check(typeof source.uri === "string" && /^(https:\/\/|repo:\/\/)/.test(source.uri), `sources[${index}].uri`, "must use https:// or a pinned repo:// reference");
      if (text(source.id)) { check(!seen.has(source.id), `sources[${index}].id`, "must be unique"); seen.add(source.id); }
    });
  }
  check(Array.isArray(value.evidence) && value.evidence.length > 0, "evidence", "must be a non-empty array");
  if (Array.isArray(value.evidence)) {
    const seen = new Set<string>();
    value.evidence.forEach((entry: unknown, index: number) => {
      if (!record(entry)) { check(false, `evidence[${index}]`, "must be an object"); return; }
      check(entry.kind === "retrieval-item", `evidence[${index}].kind`, "must be retrieval-item in version 1");
      for (const key of ["ref", "sourceKind", "sourceId", "why"]) check(text(entry[key]), `evidence[${index}].${key}`, "must be a non-empty string");
      check(typeof entry.contentSha256 === "string" && /^[a-f0-9]{64}$/.test(entry.contentSha256), `evidence[${index}].contentSha256`, "must be a lowercase SHA-256 digest");
      check(["direct", "supporting", "incidental", "irrelevant"].includes(String(entry.relevance)), `evidence[${index}].relevance`, "must name a source-based relevance judgment");
      const key = `${String(entry.kind)}:${String(entry.sourceKind)}:${String(entry.ref)}`;
      check(!seen.has(key), `evidence[${index}]`, "must identify a unique label"); seen.add(key);
    });
  }
  return issues;
}

/** Candidate passage addressed by the existing frozen scorer label contract. */
export function corpusCandidateText(scenario: BenchScenario, label: BenchLabelRef): string | undefined {
  const overlay = scenario.dataset.overlay as Record<string, unknown> | undefined;
  const collection = label.sourceKind === "docs" ? "documentChunks" : label.sourceKind === "memories" ? "memories" : label.sourceKind;
  if (!collection || !Array.isArray(overlay?.[collection])) return undefined;
  const rows = (overlay[collection] as unknown[]).filter(record).filter((row) => row.id === label.ref);
  return rows.length === 1 && typeof rows[0]!.content === "string" ? rows[0]!.content as string : undefined;
}

function labelsOf(scenario: BenchScenario): BenchLabelRef[] {
  return [scenario.labels.mustInclude, scenario.labels.mustNotInclude, scenario.labels.graded, scenario.labels.expectedSkillHints, scenario.labels.expectedToolHints].flatMap((labels) => labels ?? []);
}

function normalized(value: string): string { return value.toLowerCase().replace(/[^\p{L}\p{N}]+/gu, " ").trim(); }
function sourceDocument(uri: string): string {
  const withoutFragment = uri.split(/[?#]/)[0]!.replace(/\/$/, "");
  // The editor's /info/ page and the HTTP working group's copy are aliases, not holdouts.
  const rfc = /^https:\/\/(?:www\.)?rfc-editor\.org\/(?:rfc\/(?:inline-errata\/)?|info\/)rfc(\d+)(?:\.(?:html|txt|pdf|xml))?$/.exec(withoutFragment)
    ?? /^https:\/\/httpwg\.org\/specs\/rfc(\d+)\.html$/.exec(withoutFragment)
    ?? /^https:\/\/datatracker\.ietf\.org\/doc\/(?:html\/)?rfc(\d+)$/.exec(withoutFragment)
    ?? /^https:\/\/(?:www\.)?ietf\.org\/rfc\/rfc(\d+)\.txt$/.exec(withoutFragment);
  if (rfc) return `https://www.rfc-editor.org/rfc/rfc${rfc[1]}`;
  const github = /^https:\/\/github\.com\/([^/]+)\/([^/]+)\/blob\/[^/]+\/(.+)$/.exec(withoutFragment);
  if (github) return `repo://github.com/${github[1]}/${github[2]}/${github[3]}`;
  return withoutFragment;
}

function candidatePassages(scenario: BenchScenario): string[] {
  const rows = [...(scenario.dataset.overlay?.memories ?? []), ...(scenario.dataset.overlay?.documentChunks ?? [])];
  return sorted(rows.map((row) => normalized(`${"subject" in row ? row.subject : ""} ${row.content}`)));
}

/** Ignores IDs, timestamps, grades and row order so renaming a case cannot hide a duplicate. */
export function corpusScenarioFingerprint(scenario: BenchScenario): string {
  return stringHash(JSON.stringify({ decision: scenario.decision, task: normalized(`${scenario.request.task ?? ""} ${scenario.request.taskHint ?? ""}`), passages: candidatePassages(scenario) }));
}

function markerIssue(scenario: BenchScenario): boolean {
  const rows = Object.values(scenario.dataset.overlay ?? {}).flatMap((value) => Array.isArray(value) ? value : []).filter(record);
  const controlKey = /^(benchDecoy|isGold|isRelevant|relevanceGrade|expectedRank|goldLabel|labelGrade|labelBasis)$/i;
  const labelId = /(?:^|[_-])(gold|decoy|correct|irrelevant|mustinclude|mustexclude|target)(?:$|[_-])/i;
  const containsKey = (value: unknown): boolean => Array.isArray(value)
    ? value.some(containsKey)
    : record(value) && Object.entries(value).some(([key, entry]) => controlKey.test(key) || containsKey(entry));
  const request = [scenario.request.task, scenario.request.taskHint, scenario.request.sessionIntent].filter(Boolean).join(" ");
  return rows.some((row) => containsKey(row) || (typeof row.id === "string" && (labelId.test(row.id) || request.includes(row.id))));
}

/** Offline identity/label audit. REVIEWABLE is not human adjudication or agent-benefit evidence. */
export function auditCorpusQuality(scenarios: readonly BenchScenario[]): CorpusQualityReport {
  const issues: CorpusQualityIssue[] = [];
  const add = (code: string, severity: CorpusQualityIssue["severity"], scenarioIds: string[], detail: string): void => {
    issues.push({ code, severity, scenarioIds: sorted(scenarioIds), detail });
  };
  const reviewed = new Map<string, BenchCorpusQuality>();
  const sources = new Map<string, { revisions: Set<string>; splits: Set<string>; ids: Set<string> }>();
  const templates = new Map<string, { splits: Set<string>; ids: Set<string> }>();
  const fingerprints = new Map<string, string[]>();
  const groups = new Map<string, Set<string>>();
  const groupSplits = new Map<string, { splits: Set<string>; ids: Set<string> }>();
  const ids = new Set<string>();
  const unreviewed: string[] = [];
  if (scenarios.length === 0) add("NO_CORPUS_EVIDENCE", "warning", [], "No scenarios were supplied; corpus quality was not measured.");
  for (const scenario of scenarios) {
    if (ids.has(scenario.scenarioId)) add("DUPLICATE_SCENARIO_ID", "error", [scenario.scenarioId], "Scenario identity is repeated across admitted corpora.");
    ids.add(scenario.scenarioId);
    const fingerprint = corpusScenarioFingerprint(scenario);
    fingerprints.set(fingerprint, [...(fingerprints.get(fingerprint) ?? []), scenario.scenarioId]);
    const metadataIssues = corpusQualityMetadataIssues(scenario.corpusQuality);
    if (metadataIssues.length > 0) { add("INVALID_QUALITY_METADATA", "error", [scenario.scenarioId], metadataIssues.map((entry) => `${entry.field} ${entry.message}`).join("; ")); continue; }
    const quality = scenario.corpusQuality;
    if (!quality) {
      unreviewed.push(scenario.scenarioId);
      const generated = /^generated-(.+)-\d+$/.exec(scenario.scenarioId);
      if (generated) {
        const family = `legacy:${generated[1]}`;
        const item = templates.get(family) ?? { splits: new Set<string>(), ids: new Set<string>() };
        item.splits.add("development"); item.ids.add(scenario.scenarioId); templates.set(family, item);
      }
      continue;
    }
    reviewed.set(scenario.scenarioId, quality);
    if (quality.construction === "source-backed" && scenario.dataset.base !== "empty") add("INHERITED_DEMO_EVIDENCE", "error", [scenario.scenarioId], "Source-backed independence requires an empty seed and explicit scope rows.");
    if (quality.construction === "source-backed" && !quality.sources.some((source) => source.kind === "primary")) add("MISSING_PRIMARY_SOURCE", "error", [scenario.scenarioId], "Source-backed cases require primary evidence.");
    if (quality.split === "held-out" && scenario.scoringRole !== "held-out") add("HELD_OUT_ROLE_MISMATCH", "error", [scenario.scenarioId], "Held-out review metadata must retain the held-out public diagnostic role.");
    if (quality.templateFamily) {
      const item = templates.get(quality.templateFamily) ?? { splits: new Set<string>(), ids: new Set<string>() };
      item.splits.add(quality.split); item.ids.add(scenario.scenarioId); templates.set(quality.templateFamily, item);
    }
    const group = groups.get(quality.sourceGroup) ?? new Set<string>();
    for (const source of quality.sources.filter((entry) => entry.kind === "primary")) group.add(sourceDocument(source.uri));
    if (group.size > 0) groups.set(quality.sourceGroup, group);
    const groupSplit = groupSplits.get(quality.sourceGroup) ?? { splits: new Set<string>(), ids: new Set<string>() };
    groupSplit.splits.add(quality.split); groupSplit.ids.add(scenario.scenarioId); groupSplits.set(quality.sourceGroup, groupSplit);
    const sourceById = new Map(quality.sources.map((source) => [source.id, source]));
    for (const source of quality.sources.filter((entry) => entry.kind === "primary")) {
      const uri = sourceDocument(source.uri);
      const item = sources.get(uri) ?? { revisions: new Set<string>(), splits: new Set<string>(), ids: new Set<string>() };
      item.revisions.add(source.revision); item.splits.add(quality.split); item.ids.add(scenario.scenarioId); sources.set(uri, item);
    }
    const evidenceByKey = new Map(quality.evidence.map((entry) => [labelKey(entry), entry]));
    const labels = labelsOf(scenario);
    const labelKeys = new Set(labels.map(labelKey));
    const gradedKeys = (scenario.labels.graded ?? []).map(labelKey);
    if (new Set(gradedKeys).size !== gradedKeys.length) add("DUPLICATE_GRADED_LABEL", "error", [scenario.scenarioId], "Every graded identity must be unique; a duplicate can change the scorer's effective maximum grade.");
    for (const label of labels) {
      if (!evidenceByKey.has(labelKey(label))) add("MISSING_LABEL_EVIDENCE", "error", [scenario.scenarioId], `No source-based judgment for ${labelKey(label)}.`);
    }
    for (const evidence of quality.evidence) {
      const key = labelKey(evidence);
      const source = sourceById.get(evidence.sourceId);
      const passage = corpusCandidateText(scenario, evidence);
      if (!labelKeys.has(key)) add("ORPHAN_LABEL_EVIDENCE", "error", [scenario.scenarioId], `Evidence ${key} has no scored label.`);
      if (!source) add("MISSING_EVIDENCE_SOURCE", "error", [scenario.scenarioId], `Evidence ${key} names an absent source.`);
      if (passage === undefined || stringHash(passage) !== evidence.contentSha256) add("EVIDENCE_CONTENT_MISMATCH", "error", [scenario.scenarioId], `Candidate ${key} is absent, ambiguous or differs from its adjudicated passage.`);
      if (evidence.relevance !== "irrelevant" && source?.kind !== "primary") add("CIRCULAR_POSITIVE_LABEL", "error", [scenario.scenarioId], `Positive judgment ${key} has no primary source; a constructed fixture cannot certify itself.`);
      const grade = { direct: 3, supporting: 2, incidental: 1, irrelevant: 0 }[evidence.relevance];
      const graded = (scenario.labels.graded ?? []).filter((label) => labelKey(label) === key);
      if (graded.some((label) => label.grade !== grade)) add("LABEL_JUDGMENT_MISMATCH", "error", [scenario.scenarioId], `Grade for ${key} disagrees with its independent judgment.`);
      if (grade === 0 && scenario.labels.mustInclude?.some((label) => labelKey(label) === key)) add("LABEL_JUDGMENT_MISMATCH", "error", [scenario.scenarioId], `Irrelevant evidence ${key} is required.`);
    }
    if (markerIssue(scenario)) add("LABEL_SHORTCUT", "error", [scenario.scenarioId], "Ranked inputs contain a benchmark answer marker or the request names a candidate ID.");
  }
  if (unreviewed.length) add("UNREVIEWED_INDEPENDENCE", "warning", unreviewed, "Legacy adjudications remain valid regressions, but source independence, split integrity and label shortcuts are unreviewed.");
  for (const [uri, item] of sources) {
    // Also inspect legacy provenance: a new split cannot hide a known source behind new metadata.
    for (const scenario of scenarios.filter((entry) => !entry.corpusQuality)) {
      const localPath = uri.startsWith("repo://github.com/avenoxai/serai/") ? uri.slice("repo://github.com/avenoxai/serai/".length) : undefined;
      if (scenario.provenance.sourceRefs.some((ref) => sourceDocument(ref.split(/\s/)[0]!) === uri || ref.includes(uri) || (localPath !== undefined && ref.includes(localPath)))) { item.splits.add("development"); item.ids.add(scenario.scenarioId); }
    }
    if (item.splits.size > 1) add("SOURCE_SPLIT_LEAKAGE", "error", [...item.ids], `Source document ${uri} occurs in both development and held-out evidence; different sections/revisions do not make it held out.`);
  }
  for (const [family, item] of templates) if (item.splits.size > 1) add("TEMPLATE_SPLIT_LEAKAGE", "error", [...item.ids], `Template family ${family} crosses splits; changing seeds or density does not create a holdout.`);
  for (const [group, item] of groupSplits) if (item.splits.size > 1) add("SOURCE_GROUP_SPLIT_LEAKAGE", "error", [...item.ids], `Source lineage group ${group} crosses development and held-out splits; another document in the same declared lineage is not independent holdout evidence.`);
  const duplicateClusters = [...fingerprints.values()].filter((cluster) => cluster.length > 1).map(sorted).sort((left, right) => left[0]!.localeCompare(right[0]!));
  for (const cluster of duplicateClusters) {
    const siblingFamily = reviewed.get(cluster[0]!)?.templateFamily;
    const developmentSiblings = Boolean(siblingFamily) && cluster.every((id) => reviewed.get(id)?.split === "development" && reviewed.get(id)?.templateFamily === siblingFamily);
    add("DUPLICATE_SCENARIO_CONTENT", cluster.every((id) => !reviewed.has(id)) || developmentSiblings ? "warning" : "error", cluster, "The normalized task and candidate passages are identical after IDs, row order, budgets and labels are removed; declared development siblings are dependent variants.");
  }
  // A literal near-duplicate is a review flag, not a semantic equivalence oracle: one negation
  // can change a task. Compare only identical passage pools and leave judgment to the reviewer.
  for (let leftIndex = 0; leftIndex < scenarios.length; leftIndex++) {
    const left = scenarios[leftIndex]!;
    const leftPool = JSON.stringify(candidatePassages(left));
    const leftTask = new Set(normalized(`${left.request.task ?? ""} ${left.request.taskHint ?? ""}`).split(" "));
    if (leftTask.size < 8) continue;
    for (const right of scenarios.slice(leftIndex + 1)) {
      if (corpusScenarioFingerprint(left) === corpusScenarioFingerprint(right) || leftPool !== JSON.stringify(candidatePassages(right))) continue;
      const rightTask = new Set(normalized(`${right.request.task ?? ""} ${right.request.taskHint ?? ""}`).split(" "));
      const intersection = [...leftTask].filter((term) => rightTask.has(term)).length;
      const union = new Set([...leftTask, ...rightTask]).size;
      if (intersection / union >= 0.9) add("NEAR_DUPLICATE_SCENARIO", "warning", [left.scenarioId, right.scenarioId], "Identical candidate passages and at least 90% normalized task-token overlap require a semantic duplicate review.");
    }
  }
  // A second group name cannot multiply one source's independent coverage. Merge declared
  // groups with overlapping source documents (transitively), even entirely within one split.
  const groupedDocuments: Set<string>[] = [];
  for (const documents of groups.values()) {
    const merged = new Set(documents);
    for (let index = groupedDocuments.length - 1; index >= 0; index--) {
      if ([...groupedDocuments[index]!].some((uri) => merged.has(uri))) {
        groupedDocuments[index]!.forEach((uri) => merged.add(uri));
        groupedDocuments.splice(index, 1);
      }
    }
    groupedDocuments.push(merged);
  }
  const errorIds = new Set(issues.filter((issue) => issue.severity === "error" || issue.code === "NEAR_DUPLICATE_SCENARIO").flatMap((issue) => issue.scenarioIds));
  const heldOut = scenarios.filter((scenario) => scenario.corpusQuality?.split === "held-out");
  return {
    schemaVersion: "serai.corpus-quality.v1",
    status: issues.some((issue) => issue.severity === "error") ? "INVALID" : issues.length ? "LIMITED" : "REVIEWABLE",
    counts: {
      total: scenarios.length,
      sourceBackedScenarios: [...reviewed.values()].filter((quality) => quality.construction === "source-backed").length,
      emptyDataset: scenarios.filter((scenario) => scenario.dataset.base === "empty").length,
      demoDataset: scenarios.filter((scenario) => scenario.dataset.base === "demo").length,
      heldOutScenarios: heldOut.length,
      heldOutEligibleScenarios: heldOut.filter((scenario) => !errorIds.has(scenario.scenarioId) && scenario.dataset.base === "empty" && scenario.corpusQuality?.construction === "source-backed").length,
      uniqueSourceDocuments: sources.size,
      uniqueSourceGroups: groupedDocuments.length,
      templateFamilies: templates.size,
      realTrace: scenarios.filter((scenario) => scenario.provenance.kind === "real-trace").length,
      unreviewed: unreviewed.length
    },
    sourceDocuments: [...sources].map(([uri, item]) => ({ uri, revisions: sorted(item.revisions), splits: sorted(item.splits), scenarioIds: sorted(item.ids) })).sort((a, b) => a.uri.localeCompare(b.uri)),
    templateFamilies: [...templates].map(([family, item]) => ({ family, splits: sorted(item.splits), scenarioIds: sorted(item.ids) })).sort((a, b) => a.family.localeCompare(b.family)),
    duplicateClusters,
    issues,
    limits: [
      "Source-backed fixtures are synthetic tasks over authored paraphrases, not real agent traces or L2 benefit evidence.",
      "Source document, group and template counts describe dependence; case count is not an effective statistical sample size.",
      "Held-out means excluded from this change's sensitivity/tuning design. Public cases can become development evidence after reuse for selection.",
      "Passage hashes detect drift, not truth or faithful source interpretation; independent human review remains necessary.",
      "Exact normalized duplicate and declared source/template checks cannot prove absence of semantic paraphrase leakage.",
      "Unresolved authority, private operator intent and whether a delivered item helped an agent have no trustworthy offline label without additional evidence."
    ]
  };
}
