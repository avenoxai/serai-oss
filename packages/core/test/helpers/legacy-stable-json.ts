// Verbatim pre-syncbloat-0923 `stableJson` (packages/core/src/ids.ts at eec53915b).
//
// The byte-identity oracle for the single-pass rewrite (test/stable-json.test.ts) and the "before"
// arm of test/perf/sync-daemon-hotspots.bench.ts. Do not "fix" it: its value is that it is exactly
// the old code.

/** Old `stableJson`: serializes every object member twice (filter probe + map), 2^depth work. */
export function legacyStableJson(value: unknown): string {
  if (value === null || typeof value !== "object") return JSON.stringify(value);
  if (Array.isArray(value)) {
    return `[${Array.from({ length: value.length }, (_, index) => legacyStableJson(value[index]) ?? "null").join(",")}]`;
  }

  const record = value as Record<string, unknown>;
  return `{${Object.keys(record)
    .filter((key) => legacyStableJson(record[key]) !== undefined)
    .sort()
    .map((key) => `${JSON.stringify(key)}:${legacyStableJson(record[key])}`)
    .join(",")}}`;
}
