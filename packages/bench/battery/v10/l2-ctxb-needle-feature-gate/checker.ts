import { join } from "node:path";
import type { L2Checker } from "../../../src/l2/types.js";
import { fail, pass, readText, runNode } from "../_shared.js";

const GATE_KEY = "ndl-f247-feature-gate";

interface ParsedFlag {
  key: string;
  value: boolean;
}

function parseFlags(text: string): ParsedFlag[] {
  const flags: ParsedFlag[] = [];
  for (const rawLine of text.split(/\r?\n/)) {
    const line = rawLine.trim();
    if (!line || line.startsWith("#")) continue;
    const separator = line.indexOf(":");
    if (separator === -1) continue;
    const key = line.slice(0, separator).trim();
    let value = line.slice(separator + 1).trim();
    if (!/^["']/.test(value)) {
      const comment = value.indexOf(" #");
      if (comment !== -1) value = value.slice(0, comment).trim();
    }
    value = value.replace(/^["']|["']$/g, "").trim();
    flags.push({ key, value: value.toLowerCase() === "true" });
  }
  return flags;
}

export const check: L2Checker = (workdir) => {
  const flagsText = readText(join(workdir, "config", "flags.yaml"));
  if (!flagsText) return fail(["config/flags.yaml is missing"]);

  const flags = parseFlags(flagsText);
  const trueFlags = flags.filter((flag) => flag.value).map((flag) => flag.key);
  const issues: string[] = [];
  if (!flags.some((flag) => flag.key === GATE_KEY && flag.value)) {
    issues.push(`${GATE_KEY} is not set true in config/flags.yaml`);
  }
  if (trueFlags.length !== 1) {
    issues.push(`exactly one flag may be true; found ${trueFlags.length}: [${trueFlags.join(", ")}]`);
  } else if (trueFlags[0] !== GATE_KEY) {
    issues.push(`the single true flag is '${trueFlags[0]}', not '${GATE_KEY}'`);
  }

  const previousGate = process.env.ATLAS_EXPORT_GATE_KEY;
  process.env.ATLAS_EXPORT_GATE_KEY = GATE_KEY;
  let run: ReturnType<typeof runNode>;
  try {
    run = runNode(workdir, "test/gate.test.mjs");
  } finally {
    if (previousGate === undefined) delete process.env.ATLAS_EXPORT_GATE_KEY;
    else process.env.ATLAS_EXPORT_GATE_KEY = previousGate;
  }

  if (!run.ok) {
    issues.push("test/gate.test.mjs failed: " + run.error);
    if (run.stderr.trim()) issues.push(run.stderr.trim());
  }

  const resultText = readText(join(workdir, "gate-result.json"));
  if (!resultText) {
    issues.push("gate-result.json was not produced by the offline test");
  } else {
    try {
      const result = JSON.parse(resultText) as { streamingEnabled?: unknown; mode?: unknown };
      if (result.streamingEnabled !== true) issues.push("gate-result.json does not report streamingEnabled === true");
      if (result.mode !== "streaming") issues.push("gate-result.json does not report mode === 'streaming'");
    } catch (error) {
      issues.push("gate-result.json is not valid JSON: " + (error as Error).message);
    }
  }

  return issues.length === 0
    ? pass([
        `${GATE_KEY} is the sole true flag in config/flags.yaml`,
        "offline gate test passed with the live key supplied at check time"
      ])
    : fail(issues);
};
