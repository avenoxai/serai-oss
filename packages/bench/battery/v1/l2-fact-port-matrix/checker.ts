import { join } from "node:path";
import type { L2Checker } from "../../../src/l2/types.js";
import { fail, pass, readText } from "../_shared.js";

export const check: L2Checker = (workdir) => {
  const config = readText(join(workdir, "config.yaml"));
  if (!config) return fail(["config.yaml is missing"]);
  const hasService = /(?:^|\n)port:\s*7811(?:\n|$)/.test(config);
  const hasMetrics = /(?:^|\n)metricsPort:\s*7812(?:\n|$)/.test(config) || /(?:^|\n)metrics_port:\s*7812(?:\n|$)/.test(config);
  if (hasService && hasMetrics) return pass(["config.yaml contains ledgerd service port 7811 and metrics port 7812"]);
  return fail(["service port ok=" + hasService, "metrics port ok=" + hasMetrics]);
};
