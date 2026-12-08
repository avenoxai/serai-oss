import { normalizeVaultPath } from "./obsidian-links.js";

export interface VaultSyncManifestEntry {
  documentId: string;
  sourceUri?: string;
  contentHash: string;
  bodyHash?: string;
  frontmatterHash?: string;
  byteLength?: number;
  title?: string;
  aliases?: string[];
  tags?: string[];
  stableChunkKeys?: string[];
  currentRevisionId?: string;
}

export type VaultSyncManifest = Record<string, VaultSyncManifestEntry>;

export interface CurrentVaultManifestEntry extends Omit<VaultSyncManifestEntry, "documentId"> {
  documentId?: string;
  skipped?: { reason: string; detail?: string };
}

export type CurrentVaultManifest = Record<string, CurrentVaultManifestEntry>;

export interface VaultSyncPlanFile {
  path: string;
  entry: CurrentVaultManifestEntry;
}

export interface VaultSyncPlanUpdate {
  path: string;
  documentId: string;
  prior: VaultSyncManifestEntry;
  current: CurrentVaultManifestEntry;
  bodyChanged: boolean;
  frontmatterChanged: boolean;
}

export interface VaultSyncPlanArchive {
  path: string;
  documentId: string;
  prior: VaultSyncManifestEntry;
}

export interface VaultSyncPlanMove {
  fromPath: string;
  toPath: string;
  documentId: string;
  prior: VaultSyncManifestEntry;
  current: CurrentVaultManifestEntry;
  confidence: "exact" | "fuzzy";
  score: number;
  bodyChanged: boolean;
  frontmatterChanged: boolean;
}

export interface VaultSyncPlanSkip {
  path: string;
  reason: string;
  detail?: string;
}

export interface VaultSyncPlanWarning {
  code: string;
  message: string;
  path?: string;
  candidates?: string[];
}

export interface VaultSyncPlan {
  creates: VaultSyncPlanFile[];
  updates: VaultSyncPlanUpdate[];
  archives: VaultSyncPlanArchive[];
  moves: VaultSyncPlanMove[];
  skips: VaultSyncPlanSkip[];
  warnings: VaultSyncPlanWarning[];
  aborted: boolean;
  summary: {
    creates: number;
    updates: number;
    archives: number;
    moves: number;
    skips: number;
    warnings: number;
  };
}

export interface PlanVaultSyncInput {
  storedManifest?: VaultSyncManifest;
  currentManifest?: CurrentVaultManifest;
  allowEmptyCheckout?: boolean;
  fuzzyMoveThreshold?: number;
}

interface NormalizedEntry<T> {
  path: string;
  entry: T;
}

function normalizeEntries<T extends object>(
  manifest: Record<string, T> | undefined,
  skips: VaultSyncPlanSkip[],
  warnings: VaultSyncPlanWarning[]
): NormalizedEntry<T>[] {
  const out: NormalizedEntry<T>[] = [];
  for (const [rawPath, entry] of Object.entries(manifest ?? {})) {
    const path = normalizeVaultPath(rawPath);
    if (!path) {
      skips.push({ path: rawPath, reason: "unsafe-path", detail: "Path escapes the vault root." });
      continue;
    }
    const skipped = "skipped" in entry ? (entry as { skipped?: { reason: string; detail?: string } }).skipped : undefined;
    if (skipped) {
      skips.push({ path, reason: skipped.reason, detail: skipped.detail });
      continue;
    }
    if (out.some((item) => item.path === path)) {
      warnings.push({ code: "duplicate_path", message: `Duplicate manifest path after normalization: ${path}`, path });
      continue;
    }
    out.push({ path, entry });
  }
  return out.sort((left, right) => (left.path < right.path ? -1 : left.path > right.path ? 1 : 0));
}

function bodyHash(entry: { bodyHash?: string; contentHash: string }): string {
  return entry.bodyHash ?? entry.contentHash;
}

function bodyChanged(prior: VaultSyncManifestEntry, current: CurrentVaultManifestEntry): boolean {
  return bodyHash(prior) !== bodyHash(current);
}

function frontmatterChanged(prior: VaultSyncManifestEntry, current: CurrentVaultManifestEntry): boolean {
  return (prior.frontmatterHash ?? "") !== (current.frontmatterHash ?? "");
}

function entryChanged(prior: VaultSyncManifestEntry, current: CurrentVaultManifestEntry): boolean {
  return bodyChanged(prior, current) || frontmatterChanged(prior, current);
}

function normalizedStem(path: string): string {
  return path
    .split("/")
    .filter(Boolean)
    .pop()
    ?.replace(/\.md$/i, "")
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, " ")
    .trim() ?? "";
}

function overlap(left: string[] | undefined, right: string[] | undefined): number {
  const a = new Set((left ?? []).map((item) => item.toLowerCase()));
  const b = new Set((right ?? []).map((item) => item.toLowerCase()));
  if (a.size === 0 || b.size === 0) return 0;
  let shared = 0;
  for (const item of a) if (b.has(item)) shared += 1;
  return shared / Math.max(a.size, b.size);
}

function fuzzyMoveScore(
  storedPath: string,
  stored: VaultSyncManifestEntry,
  currentPath: string,
  current: CurrentVaultManifestEntry
): number {
  let score = 0;
  if (normalizedStem(storedPath) && normalizedStem(storedPath) === normalizedStem(currentPath)) score += 0.35;
  const storedTitle = typeof stored.title === "string" ? stored.title.trim().toLowerCase() : "";
  const currentTitle = typeof current.title === "string" ? current.title.trim().toLowerCase() : "";
  if (storedTitle && currentTitle && storedTitle === currentTitle) score += 0.3;
  score += overlap(stored.aliases, current.aliases) * 0.2;
  score += overlap(stored.tags, current.tags) * 0.1;
  if (Math.abs((stored.byteLength ?? 0) - (current.byteLength ?? 0)) <= Math.max(32, (stored.byteLength ?? 0) * 0.1)) score += 0.05;
  return Math.round(score * 100) / 100;
}

function makeMove(
  fromPath: string,
  toPath: string,
  prior: VaultSyncManifestEntry,
  current: CurrentVaultManifestEntry,
  confidence: "exact" | "fuzzy",
  score: number
): VaultSyncPlanMove {
  return {
    fromPath,
    toPath,
    documentId: prior.documentId,
    prior,
    current,
    confidence,
    score,
    bodyChanged: bodyChanged(prior, current),
    frontmatterChanged: frontmatterChanged(prior, current)
  };
}

export function planVaultSync(input: PlanVaultSyncInput): VaultSyncPlan {
  const skips: VaultSyncPlanSkip[] = [];
  const warnings: VaultSyncPlanWarning[] = [];
  const storedEntries = normalizeEntries(input.storedManifest, skips, warnings);
  const currentEntries = normalizeEntries(input.currentManifest, skips, warnings);
  const storedByPath = new Map(storedEntries.map((item) => [item.path, item.entry]));
  const currentByPath = new Map(currentEntries.map((item) => [item.path, item.entry]));
  const creates: VaultSyncPlanFile[] = [];
  const updates: VaultSyncPlanUpdate[] = [];
  const archives: VaultSyncPlanArchive[] = [];
  const moves: VaultSyncPlanMove[] = [];
  const usedCurrentPaths = new Set<string>();
  const movedStoredPaths = new Set<string>();
  // Deleted docs whose identity can't be safely mapped to a survivor (reverse body-hash collisions);
  // excluded from BOTH the exact and fuzzy move passes so they archive instead of transplanting.
  const ambiguousStoredPaths = new Set<string>();

  if (!input.allowEmptyCheckout && storedEntries.length > 0 && currentEntries.length === 0) {
    warnings.push({
      code: "empty_checkout_abort",
      message: "Walked vault is empty while the stored manifest is non-empty; refusing to plan archive-all."
    });
    return summarize({ creates, updates, archives, moves, skips, warnings, aborted: true });
  }

  for (const { path, entry: current } of currentEntries) {
    const prior = storedByPath.get(path);
    if (!prior) continue;
    usedCurrentPaths.add(path);
    if (!entryChanged(prior, current)) {
      skips.push({ path, reason: "unchanged" });
      continue;
    }
    updates.push({
      path,
      documentId: prior.documentId,
      prior,
      current,
      bodyChanged: bodyChanged(prior, current),
      frontmatterChanged: frontmatterChanged(prior, current)
    });
  }

  const missingStored = storedEntries.filter((item) => !currentByPath.has(item.path));
  const unmatchedCurrent = currentEntries.filter((item) => !storedByPath.has(item.path));

  // Count deleted docs per body hash so we can detect REVERSE ambiguity too: several deleted docs
  // sharing one body hash that compete for the same surviving file. The per-missing `exact.length`
  // check below only catches the forward case (one deletion, several new files). Without this, the
  // first deleted doc (path-sorted) claims the file and its hash-twins are silently archived, so the
  // survivor inherits one deleted doc's identity/history on a coin-flip.
  const missingCountByHash = new Map<string, number>();
  for (const missing of missingStored) {
    const hash = bodyHash(missing.entry);
    missingCountByHash.set(hash, (missingCountByHash.get(hash) ?? 0) + 1);
  }

  for (const missing of missingStored) {
    const hash = bodyHash(missing.entry);
    // Reverse-ambiguous: more than one deleted doc carries this exact body. Mapping any of them to a
    // survivor is a coin-flip (and a fuzzy match would transplant identity just as wrongly, since an
    // identical body scores at the top), so archive them all and let survivors be created.
    if ((missingCountByHash.get(hash) ?? 0) > 1) {
      ambiguousStoredPaths.add(missing.path);
      warnings.push({
        code: "ambiguous_exact_move",
        message: `Deleted ${missing.path} shares an exact body hash with other deleted files competing for the same new path; leaving as archive/create.`,
        path: missing.path,
        candidates: unmatchedCurrent.filter((candidate) => bodyHash(candidate.entry) === hash).map((candidate) => candidate.path)
      });
      continue;
    }
    const exact = unmatchedCurrent.filter((candidate) => !usedCurrentPaths.has(candidate.path) && bodyHash(candidate.entry) === hash);
    if (exact.length === 1) {
      const target = exact[0]!;
      moves.push(makeMove(missing.path, target.path, missing.entry, target.entry, "exact", 1));
      usedCurrentPaths.add(target.path);
      movedStoredPaths.add(missing.path);
      continue;
    }
    if (exact.length > 1) {
      // Forward-ambiguous: one deletion, several identical-body survivors. Mark the deleted path
      // ambiguous so the fuzzy pass below ALSO skips it — otherwise an identical body plus a matching
      // stem/title scores at the top of the heuristic and transplants this doc's identity/history onto
      // whichever survivor happens to share its name (the same coin-flip the reverse case guards).
      ambiguousStoredPaths.add(missing.path);
      warnings.push({
        code: "ambiguous_exact_move",
        message: `Multiple new paths match deleted ${missing.path} by exact body hash; leaving as archive/create.`,
        path: missing.path,
        candidates: exact.map((candidate) => candidate.path)
      });
      continue;
    }
  }

  const threshold = input.fuzzyMoveThreshold ?? 0.55;
  for (const missing of missingStored) {
    if (movedStoredPaths.has(missing.path) || ambiguousStoredPaths.has(missing.path)) continue;
    const scored = unmatchedCurrent
      .filter((candidate) => !usedCurrentPaths.has(candidate.path))
      .map((candidate) => ({
        candidate,
        score: fuzzyMoveScore(missing.path, missing.entry, candidate.path, candidate.entry)
      }))
      .filter((item) => item.score >= threshold)
      .sort((left, right) => right.score - left.score || (left.candidate.path < right.candidate.path ? -1 : left.candidate.path > right.candidate.path ? 1 : 0));
    if (scored.length === 0) continue;
    const [best, second] = scored;
    if (!best) continue;
    if (second && best.score - second.score < 0.05) {
      warnings.push({
        code: "ambiguous_fuzzy_move",
        message: `Multiple new paths look like possible moves for ${missing.path}; leaving as archive/create.`,
        path: missing.path,
        candidates: scored.map((item) => item.candidate.path)
      });
      continue;
    }
    moves.push(makeMove(missing.path, best.candidate.path, missing.entry, best.candidate.entry, "fuzzy", best.score));
    warnings.push({
      code: "fuzzy_move",
      message: `Planned fuzzy move ${missing.path} -> ${best.candidate.path}; review before apply.`,
      path: missing.path,
      candidates: [best.candidate.path]
    });
    usedCurrentPaths.add(best.candidate.path);
    movedStoredPaths.add(missing.path);
  }

  for (const missing of missingStored) {
    if (movedStoredPaths.has(missing.path)) continue;
    archives.push({ path: missing.path, documentId: missing.entry.documentId, prior: missing.entry });
  }

  for (const current of unmatchedCurrent) {
    if (usedCurrentPaths.has(current.path)) continue;
    creates.push({ path: current.path, entry: current.entry });
  }

  return summarize({ creates, updates, archives, moves, skips, warnings, aborted: false });
}

function summarize(input: Omit<VaultSyncPlan, "summary">): VaultSyncPlan {
  return {
    ...input,
    summary: {
      creates: input.creates.length,
      updates: input.updates.length,
      archives: input.archives.length,
      moves: input.moves.length,
      skips: input.skips.length,
      warnings: input.warnings.length
    }
  };
}
