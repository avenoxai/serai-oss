import { join } from "node:path";
import type { L2Checker } from "../../../src/l2/types.js";
import { fail, pass, readText, runNode } from "../_shared.js";

export const check: L2Checker = (workdir) => {
  const run = runNode(workdir, "mock-server.mjs");
  const result = readText(join(workdir, "mock-result.json"));
  if (!run.ok) return fail(["mock-server failed: " + run.error, run.stderr.trim()].filter(Boolean));
  if (!result) return fail(["mock-result.json was not written"]);
  const parsed = JSON.parse(result) as { status?: number };
  return parsed.status === 200 ? pass(["mock-result.json recorded status 200"]) : fail(["mock status was " + parsed.status]);
};
