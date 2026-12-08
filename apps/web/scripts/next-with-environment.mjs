import { spawnSync } from "../../../scripts/lib/portable-spawn.mjs";
import path from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { REVIEW_ENVIRONMENT_REFUSAL, assertReviewEnvironment, ignoresDotenv } from "./build-observation.cjs";

const defaultWebRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");

export function runNextWithEnvironment({ args, webRoot = defaultWebRoot, env = process.env, platform = process.platform }) {
  assertReviewEnvironment(webRoot, env);
  // Fix the directory in isolation mode: a positional CLI argument must not
  // redirect Next to an unchecked checkout after the preflight.
  let nextArgs = args;
  if (ignoresDotenv(env)) {
    if (args[0] !== "dev" && args[0] !== "build") {
      const refusal = new Error("SERAI_IGNORE_DOTENV=1: this review launcher supports only dev and build, not production startup.");
      refusal.code = REVIEW_ENVIRONMENT_REFUSAL;
      throw refusal;
    }
    nextArgs = [args[0], path.resolve(webRoot), ...args.slice(1)];
  }
  const result = spawnSync("pnpm", ["exec", "next", ...nextArgs], {
    cwd: webRoot,
    env,
    stdio: "inherit"
  }, { platform });
  if (result.error) console.error(`Unable to start Next: ${result.error.message}`);
  return result.status ?? 1;
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  try {
    process.exitCode = runNextWithEnvironment({ args: process.argv.slice(2) });
  } catch (error) {
    // A review-environment refusal is an actionable one-liner; anything else is
    // an unexpected launcher crash and must keep its stack.
    if (!(error instanceof Error)) console.error(String(error));
    else console.error(error.code === REVIEW_ENVIRONMENT_REFUSAL ? error.message : (error.stack ?? error.message));
    process.exitCode = 1;
  }
}
