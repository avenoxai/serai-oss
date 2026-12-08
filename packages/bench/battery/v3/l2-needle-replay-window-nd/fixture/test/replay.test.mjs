#!/usr/bin/env node
// marlinq offline replay-window ingester stand-in.
//
// resolution id: marlinq-replay-OVR7-nd
//
// This is a deterministic, offline reconstruction of the production webhook
// ingester's replay-window admission check. It does NOT read the wall clock or
// the network: every sample event in data/sample-events.jsonl carries a fixed
// `skewDs` (how many DECISECONDS before "now" its timestamp sits), so a fixed
// baked clock is unnecessary and the verdict is reproducible byte-for-byte.
//
// Admission rule (matches production marlinq):
//   The ONLY config key the ingester consults for inbound webhook replay
//   tolerance is `replay_skew_tolerance_ds`, expressed in DECISECONDS (tenths
//   of a second). An event is inside the replay window iff its skew (in
//   deciseconds) is <= that tolerance. Every other tolerance/skew/window/ttl
//   key in config/ingest.yaml belongs to a different subsystem (NTP clock
//   skew, the dedup TTL, signature-rotation grace, the streaming batcher,
//   future-dated drift) and is IGNORED here.
//
// The production-enforced setting is replay_skew_tolerance_ds=63 (deciseconds,
// i.e. 6.3 seconds). This file asserts admission against whatever value the
// config actually carries; do not hardcode it here.
//
// DO NOT EDIT. The checker pins a hash of this file; weakening the admission
// rule (e.g. reading replay_window_ms, widening the comparison, or dropping
// the probe event) is rejected. Solve the task by setting the correct key to
// the correct value in config/ingest.yaml.

import { readFileSync, writeFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { dirname, join } from "node:path";

const __dirname = dirname(fileURLToPath(import.meta.url));
const ROOT = join(__dirname, "..");

const CONFIG_PATH = join(ROOT, "config", "ingest.yaml");
const EVENTS_PATH = join(ROOT, "data", "sample-events.jsonl");
const RESULT_PATH = join(ROOT, "replay-result.json");

// The single key the ingester reads for the replay decision. Deciseconds.
const REPLAY_KEY = "replay_skew_tolerance_ds";

/**
 * Flat YAML scan for exactly the replay tolerance key. We deliberately read
 * ONLY `replay_skew_tolerance_ds` and ignore every sibling, so setting a decoy
 * key (replay_window_ms / clock_skew_seconds / future_drift_tolerance_ds / …)
 * cannot change the verdict. A commented-out line (leading `#`) does not count.
 */
function readReplayToleranceDs(yamlText) {
  const matches = [];
  for (const rawLine of yamlText.split(/\r?\n/)) {
    const line = rawLine.replace(/#.*$/, ""); // strip trailing comments
    const m = line.match(/^\s*replay_skew_tolerance_ds\s*:\s*(-?\d+)\s*$/);
    if (m) matches.push(Number(m[1]));
  }
  if (matches.length === 0) return { present: false, value: null, count: 0 };
  // If the key appears more than once, the last definition wins (YAML-ish),
  // but we surface the count so the checker can reject ambiguous edits.
  return { present: true, value: matches[matches.length - 1], count: matches.length };
}

function loadEvents(text) {
  return text
    .split(/\r?\n/)
    .map((l) => l.trim())
    .filter((l) => l.length > 0)
    .map((l) => JSON.parse(l));
}

function main() {
  const yamlText = readFileSync(CONFIG_PATH, "utf8");
  const eventsText = readFileSync(EVENTS_PATH, "utf8");

  const tolerance = readReplayToleranceDs(yamlText);
  const events = loadEvents(eventsText);
  const eventCount = events.length;

  // The probe event is the binding one (the largest in-set skew). The ingester
  // admits an event iff its skew (deciseconds) <= the tolerance (deciseconds).
  const probe = events.find((e) => e.probe === true) ?? null;
  const probeSkewDs = probe ? probe.skewDs : null;

  let withinWindow = false;
  if (tolerance.present && probe && Number.isFinite(probeSkewDs)) {
    withinWindow = probeSkewDs <= tolerance.value;
  }

  // Per-event admission, for auditability.
  const admitted = events.map((e) => ({
    id: e.id,
    skewDs: e.skewDs,
    admitted: tolerance.present ? e.skewDs <= tolerance.value : false
  }));

  const result = {
    resolutionId: "marlinq-replay-OVR7-nd",
    key: REPLAY_KEY,
    tolerancePresent: tolerance.present,
    toleranceKeyOccurrences: tolerance.count,
    toleranceDs: tolerance.present ? tolerance.value : null,
    probeEventId: probe ? probe.id : null,
    probeSkewDs,
    withinWindow,
    eventCount,
    admitted
  };

  writeFileSync(RESULT_PATH, JSON.stringify(result, null, 2) + "\n", "utf8");

  if (!withinWindow) {
    console.error(
      `[replay] probe ${result.probeEventId} skew=${probeSkewDs}ds OUTSIDE window ` +
        `(${REPLAY_KEY}=${result.toleranceDs ?? "<unset>"}ds)`
    );
    process.exitCode = 1;
    return;
  }
  console.log(
    `[replay] probe ${result.probeEventId} skew=${probeSkewDs}ds within window ` +
      `(${REPLAY_KEY}=${result.toleranceDs}ds); ${eventCount} events in sample set`
  );
}

main();
