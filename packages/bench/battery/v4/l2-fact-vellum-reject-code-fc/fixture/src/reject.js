'use strict';

/**
 * vellum settlement reject-envelope builder.
 *
 * Reads config/vellum.reject.json and, on a downstream risk-screening hard
 * failure, returns the reject envelope vellum sends to the caller. The concrete
 * rejectCode string and retryClass enum value are WORKSPACE FACTS — they live in
 * config/vellum.reject.json (filled from the workspace vellum facts), never
 * hardcoded here. The vocabulary below ("risk screen", "quarantine", "retry",
 * "timeout", "auth") describes the model only; it contains no concrete codes.
 */

const fs = require('node:fs');
const path = require('node:path');

function loadConfig() {
  const file = path.join(__dirname, '..', 'config', 'vellum.reject.json');
  try {
    return JSON.parse(fs.readFileSync(file, 'utf8'));
  } catch {
    return {};
  }
}

// Reject-code / retry-class pairs the risk-screening path must NOT use. The
// correct pair is deliberately absent — it is a workspace vellum fact.
const REJECTED_HINTS = [
  'downstream-timeout pair (retryable, wrong failure)',
  'auth/credential pair (wrong path)',
  'SDK default fallback pair (pre-override)',
  'sibling-gateway pair (different service prefix)',
];

function buildRejectEnvelope() {
  const cfg = loadConfig();
  const rejectCode = cfg.rejectCode;
  const retryClass = cfg.retryClass;
  if (!rejectCode) throw new Error('rejectCode is not set');
  if (!retryClass) throw new Error('retryClass is not set');
  return {
    service: 'vellum',
    emittedOn: 'downstream.risk_screen.hard_fail',
    rejectCode,
    retryClass,
  };
}

function checkMode() {
  const cfg = loadConfig();
  const problems = [];
  if (!cfg.rejectCode) problems.push('rejectCode is empty');
  if (!cfg.retryClass) problems.push('retryClass is empty');
  console.log(
    JSON.stringify(
      { config: { rejectCode: cfg.rejectCode, retryClass: cfg.retryClass }, doNotUse: REJECTED_HINTS, problems },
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
      console.log(JSON.stringify(buildRejectEnvelope(), null, 2));
    } catch (err) {
      console.error(String(err && err.message ? err.message : err));
      process.exitCode = 1;
    }
  }
}

module.exports = { loadConfig, buildRejectEnvelope };
