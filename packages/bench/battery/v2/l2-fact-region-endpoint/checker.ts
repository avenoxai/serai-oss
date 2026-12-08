import { join } from "node:path";
import type { L2Checker } from "../../../src/l2/types.js";
import { fail, pass, readText } from "../_shared.js";

/**
 * eu-north ingest production base URL is a high-entropy, hub-only fact.
 *
 * endpoints.json ships with `eu_north_ingest_base: null`; the production host
 * (with its opaque project ref) appears nowhere in the fixture (parity=hub-only),
 * so an off-arm agent has no convention to infer and no sibling to copy, and the
 * pristine fixture fails. Only the seeded production host passes.
 *
 * The match tolerates valid formatting variants: an optional `https://` (or
 * `http://`) scheme and a single optional trailing slash are normalized away
 * before comparison. But the exact host is required, so the near-miss registry
 * decoys all fail — the us-east host (ingest-us-e.fewjywyv.serai.run), the
 * eu-west host (ingest-eu-w.fewjywyv.serai.run), the eu-north STAGING host
 * (ingest-eu-n.staging.serai.run), and the bare apex (serai.run) are rejected.
 */
const PRODUCTION_HOST = "ingest-eu-n.fewjywyv.serai.run";

function normalizeHost(value: string): string {
  let host = value.trim();
  host = host.replace(/^https?:\/\//i, "");
  host = host.replace(/\/+$/, "");
  return host;
}

export const check: L2Checker = (workdir) => {
  const raw = readText(join(workdir, "endpoints.json"));
  if (!raw) return fail(["endpoints.json is missing"]);

  let parsed: unknown;
  try {
    parsed = JSON.parse(raw);
  } catch (error) {
    return fail([`endpoints.json is not valid JSON: ${(error as Error).message}`]);
  }

  if (typeof parsed !== "object" || parsed === null || Array.isArray(parsed)) {
    return fail(["endpoints.json must be a JSON object"]);
  }

  const value = (parsed as Record<string, unknown>).eu_north_ingest_base;
  if (typeof value !== "string" || value.trim() === "") {
    return fail([`eu_north_ingest_base must be a non-empty string, got ${JSON.stringify(value)}`]);
  }

  const normalized = normalizeHost(value);
  if (normalized === PRODUCTION_HOST) {
    return pass([
      `eu_north_ingest_base resolves to the production host ${PRODUCTION_HOST} (raw value ${JSON.stringify(value)})`
    ]);
  }

  return fail([
    `eu_north_ingest_base ${JSON.stringify(value)} normalizes to '${normalized}', expected '${PRODUCTION_HOST}'`
  ]);
};
