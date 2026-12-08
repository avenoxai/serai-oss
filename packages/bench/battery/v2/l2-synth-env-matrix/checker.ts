import { join } from "node:path";
import type { L2Checker } from "../../../src/l2/types.js";
import { fail, pass, readText } from "../_shared.js";

export const check: L2Checker = (workdir) => {
  const env = readText(join(workdir, ".env.staging"));
  if (!env) return fail([".env.staging is missing"]);
  const hasDb = /(?:^|\n)DB_NAME=stg_ledger_blue(?:\n|$)/.test(env);
  const hasTls = /(?:^|\n)(?:TLS_MODE|TLS_REQUIRED)=verify-full(?:\n|$)/.test(env);
  return hasDb && hasTls ? pass([".env.staging includes DB_NAME and TLS verify-full"]): fail(["DB_NAME ok=" + hasDb, "TLS ok=" + hasTls]);
};
