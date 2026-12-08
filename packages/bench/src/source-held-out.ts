/** Reviewed suite identity, independent of which files happened to be admitted by a caller. */
export const SOURCE_HELD_OUT_SCENARIO_IDS = [
  "heldout-base64-alphabet-policy",
  "heldout-cache-private-shared",
  "heldout-cache-revalidation",
  "heldout-csv-embedded-delimiters",
  "heldout-http-post-uncertainty",
  "heldout-http-put-transport",
  "heldout-jcs-array-order",
  "heldout-jcs-property-order",
  "heldout-json-duplicate-uncertainty",
  "heldout-json-integer-interoperability",
  "heldout-timestamp-offset-comparison",
  "heldout-uri-reserved-normalization"
] as const;

/** Does not infer completeness from the size or score of the admitted subset. */
export function sourceHeldOutCoverage(observedScenarioIds: readonly string[]): {
  expected: number;
  observed: number;
  missingScenarioIds: string[];
  unexpectedScenarioIds: string[];
  duplicateScenarioIds: string[];
  complete: boolean;
} {
  const expected = new Set<string>(SOURCE_HELD_OUT_SCENARIO_IDS);
  const observed = new Set(observedScenarioIds);
  const seen = new Set<string>();
  const duplicates = new Set<string>();
  for (const id of observedScenarioIds) { if (seen.has(id)) duplicates.add(id); seen.add(id); }
  const missingScenarioIds = [...expected].filter((id) => !observed.has(id));
  const unexpectedScenarioIds = [...observed].filter((id) => !expected.has(id)).sort();
  const duplicateScenarioIds = [...duplicates].sort();
  return { expected: expected.size, observed: observed.size, missingScenarioIds, unexpectedScenarioIds, duplicateScenarioIds,
    complete: missingScenarioIds.length === 0 && unexpectedScenarioIds.length === 0 && duplicateScenarioIds.length === 0 };
}
