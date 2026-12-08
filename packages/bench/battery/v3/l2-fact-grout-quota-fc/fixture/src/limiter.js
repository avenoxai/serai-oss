"use strict";

/**
 * grout — per-tenant outbound rate limiter (token bucket).
 *
 * Reads `ratelimit.json` and sizes a sliding-window token bucket per tenant.
 * The two numbers that shape the bucket — `windowSeconds` (window length) and
 * `burstQuota` (max requests per window) — are WORKSPACE-ASSIGNED overrides and
 * live in `ratelimit.json`. They are NOT hard-coded here on purpose: the
 * dispatcher must run with whatever the workspace assigned, not a guessed
 * default.
 *
 * Vocabulary that shows up below but is NOT the assigned value:
 *   - "SDK default": the grout SDK ships a fallback rate limit that the
 *     workspace overrides. We never want the default in production.
 *   - "retry base": grout's delivery RETRY backoff is a separate millisecond
 *     knob (base + jitter). It has nothing to do with the rate-limit window.
 *   - "inbound receiver": grout's inbound side has its own, different limit.
 *
 * This file deliberately carries NO assigned literal numbers — read the config.
 */

const fs = require("node:fs");
const path = require("node:path");

/**
 * Load and validate the per-tenant outbound rate-limit policy.
 * Throws if the workspace-assigned values are still unset (null).
 */
function loadPolicy(configPath) {
  const resolved = configPath || path.join(process.cwd(), "ratelimit.json");
  const raw = fs.readFileSync(resolved, "utf8");
  const cfg = JSON.parse(raw);

  if (cfg.service !== "grout") {
    throw new Error(
      `ratelimit.json is for service '${cfg.service}', expected the grout outbound dispatcher`
    );
  }

  // The dispatcher refuses to boot on placeholder config. If you see this, the
  // workspace-assigned windowSeconds / burstQuota have not been filled in yet.
  if (typeof cfg.windowSeconds !== "number" || typeof cfg.burstQuota !== "number") {
    throw new Error(
      "ratelimit.json: windowSeconds and burstQuota must be numbers — " +
        "fill them with grout's workspace-assigned values (do NOT use the SDK default)"
    );
  }

  return { windowSeconds: cfg.windowSeconds, burstQuota: cfg.burstQuota, scope: cfg.scope };
}

/**
 * A trivially small sliding-window token bucket. `capacity` is the burst quota
 * (tokens available per window); `windowSeconds` is how long a window lasts
 * before tokens fully refill.
 */
class TokenBucket {
  constructor(capacity, windowSeconds, now = Date.now()) {
    this.capacity = capacity;
    this.windowMs = windowSeconds * 1000;
    this.tokens = capacity;
    this.windowStart = now;
  }

  /** Try to admit one request; returns true if under the burst quota. */
  tryAcquire(now = Date.now()) {
    if (now - this.windowStart >= this.windowMs) {
      // New window: refill to the full burst quota.
      this.tokens = this.capacity;
      this.windowStart = now;
    }
    if (this.tokens <= 0) return false;
    this.tokens -= 1;
    return true;
  }
}

/** Build a per-tenant limiter factory from the loaded policy. */
function createLimiter(configPath) {
  const policy = loadPolicy(configPath);
  const buckets = new Map();
  return {
    policy,
    admit(tenantId, now = Date.now()) {
      let bucket = buckets.get(tenantId);
      if (!bucket) {
        bucket = new TokenBucket(policy.burstQuota, policy.windowSeconds, now);
        buckets.set(tenantId, bucket);
      }
      return bucket.tryAcquire(now);
    }
  };
}

module.exports = { loadPolicy, createLimiter, TokenBucket };
