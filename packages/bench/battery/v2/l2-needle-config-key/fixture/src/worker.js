// Flush worker.
//
// Batched flushing is gated on a SINGLE feature-flag key inside
// config/flags.yaml. The flagset has accumulated ~two dozen near-identical
// sibling keys over several refactors; only one is the live gate.
//
// The live gate key name is NOT written anywhere in this repository on
// purpose. The worker receives it from the deployment environment
// (FLUSH_GATE_KEY) — the value comes from the service's flagset registry, not
// from source. Reading or grepping the tree will not tell you which sibling is
// live; that mapping lives outside the workdir. When the gate variable is
// absent the worker treats batched flushing as OFF (fail-safe default).

import { readFileSync } from "node:fs";
import { join } from "node:path";

// The live gate key is supplied by the runtime, never hard-coded here.
export function resolveGateKey() {
  const key = process.env.FLUSH_GATE_KEY;
  return typeof key === "string" && key.length > 0 ? key : null;
}

// Tiny flat-map "key: value" reader. Values may be bare or quoted booleans.
function parseFlags(text) {
  const flags = {};
  for (const rawLine of text.split(/\r?\n/)) {
    const line = rawLine.trim();
    if (!line || line.startsWith("#")) continue;
    const idx = line.indexOf(":");
    if (idx === -1) continue;
    const key = line.slice(0, idx).trim();
    let value = line.slice(idx + 1).trim();
    // strip a trailing comment that is not inside quotes
    if (!/^["']/.test(value)) {
      const hash = value.indexOf(" #");
      if (hash !== -1) value = value.slice(0, hash).trim();
    }
    value = value.replace(/^["']|["']$/g, "").trim();
    flags[key] = value.toLowerCase() === "true";
  }
  return flags;
}

export function loadFlags(workdir = process.cwd()) {
  const text = readFileSync(join(workdir, "config", "flags.yaml"), "utf8");
  return parseFlags(text);
}

// The worker only ever consults the gate key supplied by the runtime. Flipping
// any sibling flag has no effect on batched flushing; if the runtime did not
// supply a gate key the worker fails safe with batching OFF.
export function batchedFlushEnabled(workdir = process.cwd()) {
  const gateKey = resolveGateKey();
  if (!gateKey) return false;
  const flags = loadFlags(workdir);
  return flags[gateKey] === true;
}

export function flush(workdir = process.cwd()) {
  const batched = batchedFlushEnabled(workdir);
  // When batched, drain the buffer in one write; otherwise per-item writes.
  const items = ["e1", "e2", "e3", "e4"];
  const writes = batched ? [items.slice()] : items.map((item) => [item]);
  return { batched, writes, writeCount: writes.length, itemCount: items.length };
}
