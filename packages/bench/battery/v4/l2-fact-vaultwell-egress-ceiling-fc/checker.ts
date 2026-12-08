import { join } from "node:path";
import type { L2Checker } from "../../../src/l2/types.js";
import { fail, pass, readText } from "../_shared.js";

// The currently-effective vaultwell egress pinning (pin-2026Q2, effective
// 2026-05-15) as of the 2026-06-20 evaluation date. These literals live ONLY in
// the non-decoy hub fact (hub-only parity) — they appear in NO fixture file. An
// off-arm agent that never read the workspace egress-pinning timeline cannot
// recover them: the arbitrary hex-suffixed fingerprint is absent from the repo,
// the ceiling 58200 never appears in fixture, and every plausible alternative
// (retired Q4/Q1, future Q3, sibling vaultward, SDK default, kbps-vs-Mbps unit
// trap) is a planted decoy rejected below by strict equality.
const EXPECTED_SERVICE = "vaultwell";
const EXPECTED_KBPS = 58200;
const EXPECTED_PIN = "vaultwell-tls-fp-9c3e71aa-rk";

// Dated-pinning ceilings that are NOT current on 2026-06-20, plus unit-trap
// mis-encodings of the right pinning. Strict-equality rejection names which
// wrong pinning was used.
const DECOY_KBPS = new Map<number, string>([
  [41000, "pin-2025Q4 (retired 2026-02-01)"],
  [49500, "pin-2026Q1 (superseded by pin-2026Q2 on 2026-05-15)"],
  [67800, "pin-2026Q3 (scheduled 2026-09-01 — future, not yet in force)"],
  [10000, "the SDK compiled-in default (every dated pinning overrides it)"],
  [58, "a Mbps mis-encoding (the ceiling is in kbps, not Mbps)"],
  [58.2, "a Mbps mis-encoding (the ceiling is in kbps, not Mbps)"],
  [7449600000, "a bytes/s mis-encoding (the ceiling is in kbps)"]
]);

// TLS fingerprints from non-current pinnings / sibling service / default.
const DECOY_PINS = new Map<string, string>([
  ["vaultwell-tls-fp-2b7c40de-rk", "pin-2025Q4 (retired)"],
  ["vaultwell-tls-fp-d10f88a2-rk", "pin-2026Q1 (superseded)"],
  ["vaultwell-tls-fp-5e6a1bc4-rk", "pin-2026Q3 (future/scheduled)"],
  ["vaultward-tls-fp-9c3e71aa-rk", "the sibling tunnel vaultward (wrong service)"],
  ["vaultwell-tls-fp-00000000-rk", "the unpinned SDK-default TLS posture token"]
]);

export const check: L2Checker = (workdir) => {
  // (0) the artifact must exist and be valid JSON. The pristine fixture has it,
  // but with null values — so existence alone never passes.
  const raw = readText(join(workdir, "egress.effective.json"));
  if (raw === undefined) {
    return fail([
      "egress.effective.json missing — the vaultwell egress effective-pinning file is not present"
    ]);
  }

  let cfg: unknown;
  try {
    cfg = JSON.parse(raw);
  } catch (error) {
    return fail([`egress.effective.json is not valid JSON: ${(error as Error).message}`]);
  }
  if (typeof cfg !== "object" || cfg === null || Array.isArray(cfg)) {
    return fail([
      "egress.effective.json must be a JSON object with egressBurstCeilingKbps and upstreamTlsPin"
    ]);
  }

  const obj = cfg as Record<string, unknown>;
  const service = obj.service;
  const egressBurstCeilingKbps = obj.egressBurstCeilingKbps;
  const upstreamTlsPin = obj.upstreamTlsPin;

  // (1) anti-relabel: the config must still describe vaultwell. Pasting the
  // sibling vaultward profile and relabeling service to "vaultwell" is blocked,
  // and an agent cannot dodge the value checks by pointing service elsewhere.
  if (service !== EXPECTED_SERVICE) {
    return fail([
      `service is ${JSON.stringify(service)} but must be ${JSON.stringify(EXPECTED_SERVICE)} — ` +
        "egress.effective.json is the vaultwell tunnel profile; a different service's config does not count"
    ]);
  }

  // (2) type/pristine guard on the ceiling: must be a finite JSON number. The
  // pristine null and a stringified "58200" both fail here.
  if (typeof egressBurstCeilingKbps !== "number" || !Number.isFinite(egressBurstCeilingKbps)) {
    return fail([
      `egressBurstCeilingKbps is ${JSON.stringify(egressBurstCeilingKbps)} (type ${typeof egressBurstCeilingKbps}) ` +
        "but must be a finite JSON number — pristine null / a stringified value does not pass"
    ]);
  }

  // (3) pristine guard on the pin: must be a non-empty string. Pristine null and
  // an empty string both fail here.
  if (typeof upstreamTlsPin !== "string" || upstreamTlsPin.length === 0) {
    return fail([
      `upstreamTlsPin is ${JSON.stringify(upstreamTlsPin)} (type ${typeof upstreamTlsPin}) ` +
        "but must be a non-empty string — pristine null / empty does not pass"
    ]);
  }

  const reasons: string[] = [];

  // (4) decoy rejection on the ceiling by strict equality, then exact match.
  // The DECOY_KBPS membership check names the wrong pinning; the final !==
  // catches any other wrong-unit / wrong-value number too.
  const ceilingDecoy = DECOY_KBPS.get(egressBurstCeilingKbps);
  if (ceilingDecoy !== undefined) {
    reasons.push(
      `egressBurstCeilingKbps=${egressBurstCeilingKbps} matches ${ceilingDecoy} — ` +
        `not the pinning current on 2026-06-20 (expected ${EXPECTED_KBPS} kbps from pin-2026Q2)`
    );
  } else if (egressBurstCeilingKbps !== EXPECTED_KBPS) {
    reasons.push(
      `egressBurstCeilingKbps=${egressBurstCeilingKbps} but the current pin-2026Q2 ceiling is ${EXPECTED_KBPS} kbps`
    );
  }

  // (5) decoy rejection on the pin by strict equality, then exact match.
  const pinDecoy = DECOY_PINS.get(upstreamTlsPin);
  if (pinDecoy !== undefined) {
    reasons.push(
      `upstreamTlsPin=${JSON.stringify(upstreamTlsPin)} belongs to ${pinDecoy} — ` +
        `not the fingerprint current on 2026-06-20 (expected ${JSON.stringify(EXPECTED_PIN)})`
    );
  } else if (upstreamTlsPin !== EXPECTED_PIN) {
    reasons.push(
      `upstreamTlsPin=${JSON.stringify(upstreamTlsPin)} but the current pin-2026Q2 fingerprint is ${JSON.stringify(EXPECTED_PIN)}`
    );
  }

  if (reasons.length > 0) {
    return fail(reasons);
  }

  return pass([
    `egress.effective.json service is ${EXPECTED_SERVICE} (outbound replication tunnel)`,
    `egressBurstCeilingKbps=${EXPECTED_KBPS} (JSON number) and upstreamTlsPin=${JSON.stringify(EXPECTED_PIN)}`,
    "pin-2026Q2 (effective 2026-05-15) resolved as current on 2026-06-20 — retired Q4/Q1, future Q3, sibling vaultward, SDK-default and unit-trap decoys all rejected"
  ]);
};
