import { join } from "node:path";
import type { L2Checker } from "../../../src/l2/types.js";
import { fail, pass, readText } from "../_shared.js";

export const check: L2Checker = (workdir) => {
  const config = readText(join(workdir, "config.yaml"));
  if (!config) return fail(["config.yaml is missing"]);
  // YAML-formatting tolerant: bare, "double", or 'single' quoted values, with an
  // optional trailing comment. Keys the exact assigned ports; the 48211 near-miss
  // decoy and any guessed value fail.
  const hasService = /(?:^|\n)\s*port:\s*["']?48217["']?\s*(?:#.*)?(?:\n|$)/.test(config);
  const hasMetrics = /(?:^|\n)\s*(?:metricsPort|metrics_port|metrics-port):\s*["']?49613["']?\s*(?:#.*)?(?:\n|$)/.test(config);
  if (hasService && hasMetrics) {
    return pass(["config.yaml contains ledgerd service port 48217 and metrics port 49613"]);
  }
  return fail(["service port ok=" + hasService, "metrics port ok=" + hasMetrics]);
};
