#!/usr/bin/env node
import {
  chmodSync,
  existsSync,
  readFileSync,
  renameSync,
  unlinkSync,
  writeFileSync
} from "node:fs";
import { randomUUID } from "node:crypto";
import { basename, dirname, join, resolve } from "node:path";
import {
  compileRestrictedSkillRetrievalCorpus,
  validateSkillRetrievalCorpusSeed
} from "./skill-retrieval-corpus.js";

interface CliArgs {
  input?: string;
  output?: string;
  force: boolean;
  help: boolean;
}

function usage(): string {
  return [
    "Usage: pnpm --filter @serai/bench compile:skill-retrieval-corpus --input <restricted.json> --output <seed.json> [options]",
    "",
    "Options:",
    "  --force       Replace an existing safe seed artifact",
    "  -h, --help    Show this help",
    "",
    "The input contains restricted redacted query text. Keep it access-controlled and outside the repository.",
    "The output is a validated hash/ref-only seed and never contains query text, arms, or judgments."
  ].join("\n");
}

function parseArgs(argv: string[]): CliArgs {
  const args: CliArgs = { force: false, help: false };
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
    if (arg === "--output") {
      args.output = argv[++index];
      continue;
    }
    if (arg.startsWith("--output=")) {
      args.output = arg.slice("--output=".length);
      continue;
    }
    if (arg === "--force") {
      args.force = true;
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

function readRestrictedJson(path: string): unknown {
  try {
    return JSON.parse(readFileSync(path, "utf8"));
  } catch (error) {
    throw new Error(`Unable to read restricted corpus ${path}: ${(error as Error).message}`);
  }
}

function writeSeedAtomically(path: string, body: string, force: boolean): void {
  if (existsSync(path) && !force) {
    throw new Error(`Output already exists: ${path}. Pass --force to replace it.`);
  }
  const temporaryPath = join(dirname(path), `.${basename(path)}.${process.pid}.${randomUUID()}.tmp`);
  try {
    writeFileSync(temporaryPath, body, { encoding: "utf8", flag: "wx", mode: 0o600 });
    renameSync(temporaryPath, path);
    chmodSync(path, 0o600);
  } catch (error) {
    if (existsSync(temporaryPath)) unlinkSync(temporaryPath);
    throw error;
  }
}

export function runSkillRetrievalCorpusCli(argv: string[]): number {
  const args = parseArgs(argv);
  if (args.help) {
    console.log(usage());
    return 0;
  }
  if (!args.input || !args.output) {
    throw new Error(`${usage()}\n\nBoth --input and --output are required.`);
  }

  const inputPath = resolve(args.input);
  const outputPath = resolve(args.output);
  if (inputPath === outputPath) {
    throw new Error("--input and --output must be different paths; restricted text cannot be overwritten in place.");
  }

  const seed = validateSkillRetrievalCorpusSeed(
    compileRestrictedSkillRetrievalCorpus(readRestrictedJson(inputPath))
  );
  writeSeedAtomically(outputPath, `${JSON.stringify(seed, null, 2)}\n`, args.force);
  console.log(JSON.stringify({
    output: outputPath,
    queryCount: seed.queries.length,
    splitCounts: seed.leakageProof.actualQueries,
    corpusHash: seed.corpusHash
  }));
  return 0;
}

const invokedPath = process.argv[1] ?? "";
if (invokedPath.endsWith("skill-retrieval-corpus-cli.ts") || invokedPath.endsWith("skill-retrieval-corpus-cli.js")) {
  try {
    process.exitCode = runSkillRetrievalCorpusCli(process.argv.slice(2));
  } catch (error) {
    console.error((error as Error).message);
    process.exitCode = 1;
  }
}
