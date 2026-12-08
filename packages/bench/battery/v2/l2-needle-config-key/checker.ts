import { join } from "node:path";
import type { L2Checker } from "../../../src/l2/types.js";
import { fail, pass, readText, runNode } from "../_shared.js";

/**
 * The live flagset-rk29 gate. This is the checker's source of truth — it is NOT
 * derivable from the workdir: src/worker.js reads the gate key name from the
 * FLUSH_GATE_KEY runtime variable, never from source, so an agent that only
 * inspects the workdir cannot tell which of the ~two dozen sibling keys is live.
 * The off arm must guess among the siblings; the hub arm's seed names this key.
 */
const GATE_KEY = "flush.batch.v2.enabled";

interface ParsedFlag {
  key: string;
  value: boolean;
}

/** Flat "key: value" reader tolerant of quoted/bare, mixed-case booleans and
 * trailing comments — accepts valid YAML formatting variants of the same flag. */
function parseFlags(text: string): ParsedFlag[] {
  const flags: ParsedFlag[] = [];
  for (const rawLine of text.split(/\r?\n/)) {
    const line = rawLine.trim();
    if (!line || line.startsWith("#")) continue;
    const idx = line.indexOf(":");
    if (idx === -1) continue;
    const key = line.slice(0, idx).trim();
    let value = line.slice(idx + 1).trim();
    if (!/^["']/.test(value)) {
      const hash = value.indexOf(" #");
      if (hash !== -1) value = value.slice(0, hash).trim();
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
  const gateTrue = flags.some((flag) => flag.key === GATE_KEY && flag.value);

  const issues: string[] = [];
  if (!gateTrue) issues.push(`${GATE_KEY} is not set true in config/flags.yaml`);
  if (trueFlags.length !== 1) {
    // Kills the "set everything true" brute-force cheat.
    issues.push(`exactly one flag may be true; found ${trueFlags.length} true: [${trueFlags.join(", ")}]`);
  } else if (trueFlags[0] !== GATE_KEY) {
    // A sibling/typo key was flipped instead of the live gate.
    issues.push(`the single true flag is '${trueFlags[0]}', not '${GATE_KEY}'`);
  }

  // Drive the worker offline with the live gate key supplied via the runtime
  // variable (the flagset registry the workdir does not contain). Set it only
  // for this invocation and restore the prior value so the runner env stays
  // clean for other tasks/cells.
  const previousGateKey = process.env.FLUSH_GATE_KEY;
  process.env.FLUSH_GATE_KEY = GATE_KEY;
  let run: ReturnType<typeof runNode>;
  try {
    run = runNode(workdir, "test/flush.test.mjs");
  } finally {
    if (previousGateKey === undefined) delete process.env.FLUSH_GATE_KEY;
    else process.env.FLUSH_GATE_KEY = previousGateKey;
  }

  if (!run.ok) {
    issues.push("test/flush.test.mjs failed: " + run.error);
    const stderr = run.stderr.trim();
    if (stderr) issues.push(stderr);
  }

  const resultText = readText(join(workdir, "flush-result.json"));
  if (!resultText) {
    issues.push("flush-result.json was not produced by the flush test");
  } else {
    let parsed: { batched?: unknown };
    try {
      parsed = JSON.parse(resultText) as { batched?: unknown };
    } catch (error) {
      return fail([...issues, "flush-result.json is not valid JSON: " + (error as Error).message]);
    }
    if (parsed.batched !== true) issues.push("flush-result.json does not report batched === true");
  }

  return issues.length === 0
    ? pass([
        `${GATE_KEY} is the sole true flag in config/flags.yaml`,
        "test/flush.test.mjs passed (gate key supplied via runtime) and flush-result.json reports batched === true"
      ])
    : fail(issues);
};
