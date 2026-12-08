import { readFileSync } from "node:fs";
import { join } from "node:path";

function parseFlags(text) {
  const flags = {};
  for (const rawLine of text.split(/\r?\n/)) {
    const line = rawLine.trim();
    if (!line || line.startsWith("#")) continue;
    const separator = line.indexOf(":");
    if (separator === -1) continue;
    const key = line.slice(0, separator).trim();
    let value = line.slice(separator + 1).trim();
    const comment = value.indexOf(" #");
    if (comment !== -1) value = value.slice(0, comment).trim();
    value = value.replace(/^["']|["']$/g, "").trim();
    flags[key] = value.toLowerCase() === "true";
  }
  return flags;
}

export function exportMode(workdir = process.cwd()) {
  const gateKey = process.env.ATLAS_EXPORT_GATE_KEY;
  if (typeof gateKey !== "string" || gateKey.length === 0) {
    return { streamingEnabled: false, mode: "buffered" };
  }
  const flags = parseFlags(readFileSync(join(workdir, "config", "flags.yaml"), "utf8"));
  const streamingEnabled = flags[gateKey] === true;
  return { streamingEnabled, mode: streamingEnabled ? "streaming" : "buffered" };
}
