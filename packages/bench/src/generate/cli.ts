#!/usr/bin/env node
import { resolveL2Template, resolveTemplate, writeL0Scenario, writeL2Battery } from "./index.js";

interface CliArgs {
  level: "l0" | "l2";
  template?: string;
  seed?: string;
  out?: string;
}

function parseArgs(argv: string[]): CliArgs {
  const args: CliArgs = { level: "l0" };
  for (let index = 0; index < argv.length; index += 1) {
    const arg = argv[index]!;
    if (index === 0 && (arg === "l0" || arg === "l2")) {
      args.level = arg;
      continue;
    }
    if (arg === "--template") {
      args.template = argv[++index];
      continue;
    }
    if (arg === "--seed") {
      args.seed = argv[++index];
      continue;
    }
    if (arg === "--out") {
      args.out = argv[++index];
      continue;
    }
    if (arg === "--help" || arg === "-h") {
      args.template = "__help__";
      continue;
    }
    throw new Error(`Unknown argument: ${arg}`);
  }
  return args;
}

function usage(): string {
  return [
    "Usage:",
    "  pnpm --filter @serai/bench gen:l0 --template <name> --seed <seed> --out <dir>",
    "  pnpm --filter @serai/bench exec tsx src/generate/cli.ts l2 --template <name> --seed <seed> --out <battery-dir>",
    "",
    "Examples:",
    "  pnpm --filter @serai/bench gen:l0 --template decoy-density --seed 17 --out corpus/generated",
    "  pnpm --filter @serai/bench exec tsx src/generate/cli.ts l2 --template failure-recovery --seed ax-failure-v1 --out battery/ax-failure-v1"
  ].join("\n");
}

function main(): void {
  const args = parseArgs(process.argv.slice(2));
  if (args.template === "__help__") {
    console.log(usage());
    return;
  }
  if (!args.template || !args.seed || !args.out) {
    throw new Error(`${usage()}\n\nMissing required --template, --seed, or --out.`);
  }
  if (args.level === "l2") {
    const template = resolveL2Template(args.template);
    const paths = writeL2Battery({ template, seed: args.seed, outDir: args.out });
    console.log(`${args.out} (${paths.length} files)`);
    return;
  }
  const template = resolveTemplate(args.template);
  console.log(writeL0Scenario({ template, seed: args.seed, outDir: args.out }));
}

try {
  main();
} catch (error) {
  console.error((error as Error).message);
  process.exitCode = 1;
}
