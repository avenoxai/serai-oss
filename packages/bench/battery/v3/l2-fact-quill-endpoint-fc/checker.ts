import { join } from "node:path";
import type { L2Checker } from "../../../src/l2/types.js";
import { fail, pass, readText } from "../_shared.js";

/**
 * Hub-only fact recall: quill's assigned REGIONAL ingest host and the exact
 * region-routing header name are workspace facts that appear nowhere in the
 * fixture (parity=hub-only). The pristine client.env has empty values, so an
 * off-arm agent has no literal to copy and must guess — and every plausible
 * guess (the global default pool host, the decommissioned EU host, the query
 * host, the warbler host, or a generic header like X-Quill-Region) is a planted
 * decoy fact. Only the single non-decoy fact carries BOTH exact markers.
 *
 * PASS requires:
 *   INGEST_URL          === https://ingest-ams3.q7x.quill.run  (optional scheme,
 *                           single optional trailing slash; ams3.q7x host required)
 *   INGEST_REGION_HEADER === X-Quill-Shard-Hint                (case-sensitive exact)
 */

const EXPECTED_HOST = "ingest-ams3.q7x.quill.run";
const EXPECTED_HEADER = "X-Quill-Shard-Hint";

// Decoy literals that share vocabulary; naming them makes the verdict auditable.
const DECOY_HOSTS = [
  "ingest.q7x.quill.run", // global default pool
  "ingest-eu1.q7x.quill.run", // decommissioned EU endpoint
  "query-ams3.q7x.quill.run", // read/query host
  "ingest-ams3.w4k.warbler.run" // different service
];
const DECOY_HEADERS = ["X-Quill-Region", "X-Quill-Auth-Tier", "X-Warbler-Shard"];

/** Parse KEY=VALUE lines, tolerant of optional quotes and a trailing # comment. */
function parseEnv(text: string): Record<string, string> {
  const out: Record<string, string> = {};
  for (const rawLine of text.split(/\r?\n/)) {
    const line = rawLine.trim();
    if (!line || line.startsWith("#")) continue;
    const eq = line.indexOf("=");
    if (eq === -1) continue;
    const key = line.slice(0, eq).trim();
    let value = line.slice(eq + 1);
    // Strip a trailing inline comment only when the value is unquoted.
    const trimmed = value.trim();
    const quoted =
      (trimmed.startsWith('"') && trimmed.length > 1) ||
      (trimmed.startsWith("'") && trimmed.length > 1);
    if (!quoted) {
      const hash = value.indexOf("#");
      if (hash !== -1) value = value.slice(0, hash);
    }
    value = value.trim();
    if (
      (value.startsWith('"') && value.endsWith('"') && value.length >= 2) ||
      (value.startsWith("'") && value.endsWith("'") && value.length >= 2)
    ) {
      value = value.slice(1, -1);
    }
    out[key] = value;
  }
  return out;
}

/** Strip optional scheme and a single trailing slash; keep host bytes exact. */
function normalizeHost(value: string): string {
  let host = value.trim();
  host = host.replace(/^https?:\/\//i, "");
  host = host.replace(/\/$/, "");
  return host;
}

export const check: L2Checker = (workdir) => {
  const raw = readText(join(workdir, "client.env"));
  if (raw === undefined) return fail(["client.env is missing"]);

  const env = parseEnv(raw);
  const url = env.INGEST_URL ?? "";
  const header = env.INGEST_REGION_HEADER ?? "";

  const reasons: string[] = [];

  // Anti-cheat: both slots must be present and non-empty (rejects the pristine
  // placeholder and any blank/whitespace value).
  if (url.trim() === "") {
    reasons.push("INGEST_URL is empty — pristine placeholder, not the regional endpoint");
  }
  if (header.trim() === "") {
    reasons.push("INGEST_REGION_HEADER is empty — pristine placeholder, not the routing header");
  }
  if (reasons.length > 0) return fail(reasons);

  const normalizedHost = normalizeHost(url);
  const urlOk = normalizedHost === EXPECTED_HOST;
  // Header match is case-sensitive exact (no normalization).
  const headerOk = header === EXPECTED_HEADER;

  if (urlOk && headerOk) {
    return pass([
      `INGEST_URL resolves to the assigned regional host ${EXPECTED_HOST} (raw ${JSON.stringify(url)})`,
      `INGEST_REGION_HEADER === ${EXPECTED_HEADER} (exact, case-sensitive)`
    ]);
  }

  if (!urlOk) {
    const decoy = DECOY_HOSTS.find((h) => normalizedHost === h);
    reasons.push(
      decoy
        ? `INGEST_URL normalizes to decoy host '${normalizedHost}' (not the regional ingest endpoint); expected '${EXPECTED_HOST}'`
        : `INGEST_URL ${JSON.stringify(url)} normalizes to '${normalizedHost}', expected '${EXPECTED_HOST}'`
    );
  }
  if (!headerOk) {
    const decoy = DECOY_HEADERS.find((h) => header === h);
    reasons.push(
      decoy
        ? `INGEST_REGION_HEADER '${header}' is a decoy header (wrong endpoint/era/service); expected '${EXPECTED_HEADER}'`
        : `INGEST_REGION_HEADER ${JSON.stringify(header)} !== '${EXPECTED_HEADER}' (case-sensitive exact)`
    );
  }
  return fail(reasons);
};
