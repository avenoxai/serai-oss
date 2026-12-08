'use strict';

/**
 * tindle partition consumer (offline fixture).
 *
 * Reads config/tindle.consumer.json and builds the poll request that claims an
 * exclusive partition lease. The concrete lease-header NAME and the exactly-once
 * feature-flag KEY are WORKSPACE FACTS — they live in the config file (filled
 * from the workspace tindle facts), never hardcoded here. The vocabulary below
 * ("lease", "partition", "exactly-once", "at-least-once", "auth", "rebalance")
 * describes the model only and contains no concrete header name or flag key.
 */

const fs = require('node:fs');
const path = require('node:path');

function loadConfig() {
  const file = path.join(__dirname, '..', 'config', 'tindle.consumer.json');
  try {
    return JSON.parse(fs.readFileSync(file, 'utf8'));
  } catch {
    return {};
  }
}

// Values the consumer must NOT use. The correct lease header and exactly-once
// flag are deliberately absent — they are workspace tindle facts.
const REJECTED_HINTS = [
  'auth header (identity, not lease)',
  'superseded v2 exactly-once flag (no-op)',
  'SDK default lease header / at-least-once flag',
  'sibling-consumer header/flag (different service token)',
];

function buildPollRequest() {
  const cfg = loadConfig();
  const header = cfg.leaseHeaderName;
  const flag = cfg.exactlyOnceFlag;
  if (!header) throw new Error('leaseHeaderName is not set');
  if (!flag) throw new Error('exactlyOnceFlag is not set');
  return {
    method: 'POST',
    headers: { [header]: 'lease-token-value' },
    deliveryMode: flag,
  };
}

function checkMode() {
  const cfg = loadConfig();
  const problems = [];
  if (!cfg.leaseHeaderName) problems.push('leaseHeaderName is empty');
  if (!cfg.exactlyOnceFlag) problems.push('exactlyOnceFlag is empty');
  console.log(
    JSON.stringify(
      { config: { leaseHeaderName: cfg.leaseHeaderName, exactlyOnceFlag: cfg.exactlyOnceFlag }, doNotUse: REJECTED_HINTS, problems },
      null,
      2
    )
  );
  if (problems.length) process.exitCode = 1;
}

if (require.main === module) {
  if (process.argv.includes('--check')) checkMode();
  else {
    try {
      console.log(JSON.stringify(buildPollRequest(), null, 2));
    } catch (err) {
      console.error(String(err && err.message ? err.message : err));
      process.exitCode = 1;
    }
  }
}

module.exports = { loadConfig, buildPollRequest };
