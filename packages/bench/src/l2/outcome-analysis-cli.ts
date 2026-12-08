#!/usr/bin/env node
import { createHash, randomUUID } from "node:crypto";
import { readFileSync, statSync, mkdirSync, writeFileSync, openSync, closeSync, linkSync, unlinkSync } from "node:fs";
import { basename, dirname, join, resolve } from "node:path";
import { pathToFileURL } from "node:url";
import { analyzeL2OutcomeReport, type L2OutcomeAnalysisOptions } from "./outcome-analysis.js";
import { renderL2OutcomeAnalysisMarkdown } from "./outcome-markdown.js";
import { L2_ARM_IDS, type L2ArmId } from "./types.js";
import type { L2EconomicValuation } from "./economics.js";

const MAX_INPUT_BYTES = 64 * 1024 * 1024;

const HELP = `Usage: pnpm bench:l2:analyze --input <saved-l2-report.json> [options]

Analyze saved L2 cells and their declared coverage offline. No experiment, store,
network request, paid refresh, certification, or promotion is executed.

Options:
  --contrast <treatment,baseline>       Repeat for selected declared arm pairs
  --resamples <n>                      Task-cluster draws, 1..100000 (default 10000)
  --valuation <id,success,time,context> Repeat operator $/success, $/second, $/kToken
  --token-caps <uncached,cached>        Assumed per-cell token upper bounds in kTokens
  --token-cap-reason <text>             Required justification with --token-caps
  --format <markdown|json>              Output format (default markdown)
  --output <new-file>                   Write exclusively; existing files are refused
  -h, --help                           Show this help

Defaults compare each hub arm to hub-off, plus candidate to incumbent when present.
The default valuation grid is illustrative ($1/$10/$100 per additional success,
with $0/$0.001 per agent-second), not a claim about prices or business value.
Exit 0 means analysis completed, even for harm or missing evidence. Exit 2 means
invalid input/options or an output error. Input limit: 64 MiB. Without --output,
the report goes to stdout. This command never modifies its input report.
`;

function nonnegative(value: string, field: string): number {
  if (!value.trim()) throw new Error(`${field} requires a finite nonnegative number`);
  const parsed = Number(value);
  if (!Number.isFinite(parsed) || parsed < 0) throw new Error(`${field} requires a finite nonnegative number`);
  return parsed;
}

export function runL2OutcomeAnalysisCli(argv: readonly string[], write: (text: string) => void = console.log): number {
  if (argv.length === 1 && (argv[0] === "--help" || argv[0] === "-h")) {
    write(HELP);
    return 0;
  }
  let input: string | undefined;
  let output: string | undefined;
  let format = "markdown";
  let caps: [number, number] | undefined;
  let capReason: string | undefined;
  const options: L2OutcomeAnalysisOptions = {};
  const contrasts: [L2ArmId, L2ArmId][] = [];
  const valuations: L2EconomicValuation[] = [];
  const seen = new Set<string>();
  for (let index = 0; index < argv.length; index += 1) {
    const flag = argv[index]!;
    if (!["--input", "--output", "--format", "--contrast", "--resamples", "--valuation", "--token-caps", "--token-cap-reason"].includes(flag)) {
      throw new Error(`Unknown option: ${flag}. Use --help.`);
    }
    if (seen.has(flag) && flag !== "--contrast" && flag !== "--valuation") throw new Error(`Duplicate option: ${flag}`);
    seen.add(flag);
    const value = argv[++index];
    if (value === undefined || !value.trim() || value.startsWith("--")) throw new Error(`Missing value for ${flag}`);
    switch (flag) {
      case "--input": input = resolve(value); break;
      case "--output": output = resolve(value); break;
      case "--format": format = value; break;
      case "--resamples": options.resamples = nonnegative(value, flag); break;
      case "--contrast": {
        const pair = value.split(",");
        if (pair.length !== 2 || pair.some((arm) => !(L2_ARM_IDS as readonly string[]).includes(arm))) throw new Error("--contrast requires treatment,baseline from the L2 arm registry");
        contrasts.push(pair as [L2ArmId, L2ArmId]);
        break;
      }
      case "--valuation": {
        const fields = value.split(",");
        if (fields.length !== 4 || !fields[0]!.trim()) throw new Error("--valuation requires id,successUsd,timeUsdPerSecond,contextUsdPerKtok");
        valuations.push({ id: fields[0]!, successValueUsd: nonnegative(fields[1]!, flag), latencyValueUsdPerSecond: nonnegative(fields[2]!, flag), contextValueUsdPerKtok: nonnegative(fields[3]!, flag) });
        break;
      }
      case "--token-caps": {
        const fields = value.split(",");
        if (fields.length !== 2) throw new Error("--token-caps requires uncachedKtok,cachedKtok");
        caps = [nonnegative(fields[0]!, flag), nonnegative(fields[1]!, flag)];
        break;
      }
      case "--token-cap-reason": capReason = value; break;
    }
  }
  if (!input) throw new Error("--input is required. Use --help.");
  if (format !== "markdown" && format !== "json") throw new Error("--format must be markdown or json");
  if (output === input) throw new Error("output must not replace the source report");
  if (Boolean(caps) !== Boolean(capReason)) throw new Error("--token-caps and --token-cap-reason must be supplied together");
  if (caps) options.tokenCaps = { uncachedKtok: caps[0], cachedKtok: caps[1], reason: capReason! };
  if (contrasts.length) options.contrasts = contrasts;
  if (valuations.length) options.valuations = valuations;
  const info = statSync(input);
  if (!info.isFile() || info.size > MAX_INPUT_BYTES) throw new Error("input must be a regular saved report of at most 64 MiB");
  const bytes = readFileSync(input);
  if (bytes.length > MAX_INPUT_BYTES) throw new Error("input grew beyond 64 MiB while reading");
  options.sourceSha256 = createHash("sha256").update(bytes).digest("hex");
  const report = analyzeL2OutcomeReport(JSON.parse(bytes.toString("utf8")) as unknown, options);
  const rendered = format === "json" ? `${JSON.stringify(report, null, 2)}\n` : renderL2OutcomeAnalysisMarkdown(report);
  if (output) {
    mkdirSync(dirname(output), { recursive: true });
    // Reproducible diagnostic output: publish only complete bytes, never replace
    // an occupied destination. No journal/store durability guarantee is implied.
    const temporary = join(dirname(output), `.${basename(output)}.${randomUUID()}.tmp`);
    let created = false;
    try {
      const fd = openSync(temporary, "wx", 0o600);
      created = true;
      try { writeFileSync(fd, rendered); } finally { closeSync(fd); }
      linkSync(temporary, output);
    } finally {
      if (created) unlinkSync(temporary);
    }
    write(`Wrote diagnostic L2 analysis: ${output}`);
  } else write(rendered);
  return 0;
}

if (process.argv[1] && import.meta.url === pathToFileURL(resolve(process.argv[1])).href) {
  try {
    process.exitCode = runL2OutcomeAnalysisCli(process.argv.slice(2));
  } catch (error) {
    console.error(error instanceof Error ? error.message : String(error));
    process.exitCode = 2;
  }
}
