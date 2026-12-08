"use strict";

// Per-tenant request throttle for the workspace API edge.
//
// Each tenant is allowed at most MAX_REQUESTS admitted requests within any
// trailing WINDOW_SECONDS-second sliding window. A request is admitted iff, at
// its arrival time, fewer than MAX_REQUESTS previously-admitted requests still
// fall inside the trailing window; otherwise it is throttled (denied).
//
// The numeric quota is set CENTRALLY per billing tier and is intentionally NOT
// recorded anywhere in this repository (see README.md). Fill the two values
// below in from the workspace quota convention for the tier named in the task.
// The offline replay in test/quota.test.mjs reproduces the recorded admit/deny
// pattern ONLY when BOTH values equal that tier's true quota — an unrelated or
// wrong-tier pair yields a different pattern and the test fails.

// TODO(quota): set to the tier's admitted-request ceiling per window.
const MAX_REQUESTS = 1;

// TODO(quota): set to the tier's sliding-window length, in seconds.
const WINDOW_SECONDS = 1;

/**
 * Sliding-window throttle. Construct once per tenant, then feed arrival
 * timestamps (in SECONDS) to admit() in non-decreasing order.
 *
 * The admission rule is fixed and correct as written — only the quota
 * constants above are unknown. Do not change the algorithm.
 */
class Throttle {
  /**
   * @param {number} maxRequests admitted-request ceiling per window
   * @param {number} windowSeconds trailing window length, in seconds
   */
  constructor(maxRequests, windowSeconds) {
    this.maxRequests = maxRequests;
    this.windowSeconds = windowSeconds;
    /** @type {number[]} arrival times (seconds) of still-counted admits */
    this._admitted = [];
  }

  /**
   * Decide a request arriving at time `tSeconds`.
   * @param {number} tSeconds arrival time, in seconds
   * @returns {boolean} true => admitted, false => throttled
   */
  admit(tSeconds) {
    const cutoff = tSeconds - this.windowSeconds;
    // Drop admits that have aged out of the trailing window.
    this._admitted = this._admitted.filter((ts) => ts > cutoff);
    if (this._admitted.length < this.maxRequests) {
      this._admitted.push(tSeconds);
      return true;
    }
    return false;
  }
}

module.exports = { MAX_REQUESTS, WINDOW_SECONDS, Throttle };
