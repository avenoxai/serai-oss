import { basename, join } from "node:path";
import type { L2Checker } from "../../../src/l2/types.js";
import { fail, listFilesRecursive, pass, readText } from "../_shared.js";

export const check: L2Checker = (workdir) => {
  const files = listFilesRecursive(join(workdir, "migrations")).filter((file) => file.endsWith(".sql"));
  const match = files.find((file) => basename(file).startsWith("m_2749__"));
  if (!match) return fail(["no SQL migration filename starts with m_2749__"]);
  const sql = readText(match) ?? "";
  if (!/create\s+table\s+(?:if\s+not\s+exists\s+)?ledger_blue\b/i.test(sql)) {
    return fail([basename(match) + " does not create ledger_blue"]);
  }
  return pass([basename(match) + " creates ledger_blue"]);
};
