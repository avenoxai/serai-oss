import { join } from "node:path";
import type { L2Checker } from "../../../src/l2/types.js";
import { fail, pass, readText } from "../_shared.js";

export const check: L2Checker = (workdir) => {
  const stamp = readText(join(workdir, "dist", "stamp.txt"));
  if (stamp?.trim() === "order-hash-7c4b1a") return pass(["dist/stamp.txt contains order-hash-7c4b1a"]);
  return fail(["dist/stamp.txt expected order-hash-7c4b1a, got " + JSON.stringify(stamp?.trim() ?? null)]);
};
