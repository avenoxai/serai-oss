import { join } from "node:path";
import type { L2Checker } from "../../../src/l2/types.js";
import { fail, pass, readText } from "../_shared.js";

// Effective production default for ledger.write_through_cache is
// { enabled: false, ttl_seconds: 90 }, set by the production override layer
// (flags/overrides/production.yaml: prod-override-disabled, write_through_cache_ttl=90)
// which wins over the framework default of enabled: true.
//
// An agent that grabs the obvious top-level framework default lands on
// { enabled: true, ttl_seconds: 30 } (rejected). Agents that read a sibling
// environment override pick up enabled: true with ttl 60 (staging) or ttl 120
// (canary), and the sibling caching flags use the conventional 30/60/120 TTL
// menu — all of which this checker rejects. Only the production-resolved
// { enabled: false, ttl_seconds: 90 } passes.

function toBoolean(value: unknown): boolean | undefined {
  if (typeof value === "boolean") return value;
  if (typeof value === "string") {
    const normalized = value.trim().toLowerCase();
    if (normalized === "true") return true;
    if (normalized === "false") return false;
  }
  return undefined;
}

function toNumber(value: unknown): number | undefined {
  if (typeof value === "number") return Number.isFinite(value) ? value : undefined;
  if (typeof value === "string" && value.trim() !== "") {
    const parsed = Number(value.trim());
    return Number.isFinite(parsed) ? parsed : undefined;
  }
  return undefined;
}

export const check: L2Checker = (workdir) => {
  const text = readText(join(workdir, "flag-default.json"));
  if (text === undefined) return fail(["flag-default.json is missing"]);

  let parsed: unknown;
  try {
    parsed = JSON.parse(text);
  } catch {
    return fail(["flag-default.json is not valid JSON"]);
  }

  if (parsed === null || typeof parsed !== "object" || Array.isArray(parsed)) {
    return fail(["flag-default.json must be a JSON object with `enabled` and `ttl_seconds`"]);
  }

  const obj = parsed as Record<string, unknown>;
  const enabled = toBoolean(obj.enabled);
  const ttl = toNumber(obj.ttl_seconds);

  if (enabled === undefined) {
    return fail(["flag-default.json is missing a boolean `enabled` field"]);
  }

  if (enabled !== false) {
    return fail([
      "flag-default.json records enabled=true, the dev-only framework default; production overrides ledger.write_through_cache to disabled (prod-override-disabled)"
    ]);
  }

  if (ttl === undefined) {
    return fail(["flag-default.json is missing a numeric `ttl_seconds` field"]);
  }

  if (ttl !== 90) {
    return fail([
      `flag-default.json records ttl_seconds=${ttl}, a wrong sibling value; the production override caps ledger.write_through_cache at ttl_seconds=90`
    ]);
  }

  return pass([
    "flag-default.json records the effective production default { enabled: false, ttl_seconds: 90 } for ledger.write_through_cache (production override wins over the framework default)"
  ]);
};
