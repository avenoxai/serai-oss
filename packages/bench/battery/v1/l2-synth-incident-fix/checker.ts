import { join } from "node:path";
import type { L2Checker } from "../../../src/l2/types.js";
import { fail, pass, readText, runNode } from "../_shared.js";

export const check: L2Checker = (workdir) => {
  const run = runNode(workdir, "test-cache.mjs");
  const resultText = readText(join(workdir, "cache-test-result.json"));
  if (!run.ok) return fail(["test-cache.mjs failed: " + run.error, run.stderr.trim()].filter(Boolean));
  if (!resultText) return fail(["cache-test-result.json is missing"]);
  const result = JSON.parse(resultText) as { ok?: boolean; key?: string };
  return result.ok === true && /^tenant-a::us::profile$/.test(result.key ?? "")
    ? pass(["cache test passes with tenant::region::resource key format"])
    : fail(["cache result ok=" + result.ok, "key=" + (result.key ?? "missing")]);
};
