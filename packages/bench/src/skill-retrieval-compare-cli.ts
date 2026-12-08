#!/usr/bin/env node
import { resolve } from "node:path";
import {
  DEFAULT_PAIRED_SKILL_RETRIEVAL_MIN_QUERIES,
  evaluatePairedSkillRetrieval,
  readPairedSkillRetrievalFixture
} from "./skill-retrieval-compare.js";

interface CliArgs {
  input?: string;
  minimumQueryCount: number;
  allowInsufficient: boolean;
  help: boolean;
}

function usage(): string {
  return [
    "Usage: pnpm --filter @serai/bench measure:skill-retrieval --input <fixture.json> [options]",
    "",
    "Options:",
    `  --min-queries <n>       Minimum complete paired queries (default ${DEFAULT_PAIRED_SKILL_RETRIEVAL_MIN_QUERIES})`,
    "  --allow-insufficient    Exit zero for a valid schema fixture that lacks enough evidence",
    "  -h, --help              Show this help",
    "",
    "The fixture is scored offline. It must not contain raw or redacted query text."
  ].join("\n");
}

function parseArgs(argv: string[]): CliArgs {
  const args: CliArgs = {
    minimumQueryCount: DEFAULT_PAIRED_SKILL_RETRIEVAL_MIN_QUERIES,
    allowInsufficient: false,
    help: false
  };
  for (let index = 0; index < argv.length; index += 1) {
    const arg = argv[index]!;
    if (arg === "--input") {
      args.input = argv[++index];
      continue;
    }
    if (arg.startsWith("--input=")) {
      args.input = arg.slice("--input=".length);
      continue;
    }
    if (arg === "--min-queries") {
      args.minimumQueryCount = Number(argv[++index]);
      continue;
    }
    if (arg.startsWith("--min-queries=")) {
      args.minimumQueryCount = Number(arg.slice("--min-queries=".length));
      continue;
    }
    if (arg === "--allow-insufficient") {
      args.allowInsufficient = true;
      continue;
    }
    if (arg === "--help" || arg === "-h") {
      args.help = true;
      continue;
    }
    throw new Error(`Unknown argument: ${arg}`);
  }
  return args;
}

export function runSkillRetrievalCompareCli(argv: string[]): number {
  const args = parseArgs(argv);
  if (args.help) {
    console.log(usage());
    return 0;
  }
  if (!args.input) throw new Error(`${usage()}\n\nMissing required --input.`);
  if (!Number.isInteger(args.minimumQueryCount) || args.minimumQueryCount < 1) {
    throw new Error("--min-queries must be an integer >= 1.");
  }

  const fixture = readPairedSkillRetrievalFixture(resolve(args.input));
  const result = evaluatePairedSkillRetrieval(fixture, { minimumQueryCount: args.minimumQueryCount });
  console.log(JSON.stringify(result, null, 2));
  if (result.evidenceStatus === "insufficient-data" && !args.allowInsufficient) return 2;
  return 0;
}

const invokedPath = process.argv[1] ?? "";
if (invokedPath.endsWith("skill-retrieval-compare-cli.ts") || invokedPath.endsWith("skill-retrieval-compare-cli.js")) {
  try {
    process.exitCode = runSkillRetrievalCompareCli(process.argv.slice(2));
  } catch (error) {
    console.error((error as Error).message);
    process.exitCode = 1;
  }
}
