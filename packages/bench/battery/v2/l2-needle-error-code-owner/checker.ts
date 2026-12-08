import { join } from "node:path";
import type { L2Checker } from "../../../src/l2/types.js";
import { fail, pass, readText } from "../_shared.js";

const STALE_OWNERS = ["billing-gateway", "payments-router", "legacy-ledger"];

export const check: L2Checker = (workdir) => {
  const text = readText(join(workdir, "owner.txt"));
  if (text === undefined) return fail(["owner.txt was not written"]);

  if (/^owner=ledger-reconciler\s*$/m.test(text)) {
    return pass(["owner.txt records owner=ledger-reconciler (current authoritative owner of E-7741)"]);
  }

  const claimedStale = STALE_OWNERS.filter((owner) =>
    new RegExp(`^owner=${owner}\\s*$`, "m").test(text)
  );
  if (claimedStale.length > 0) {
    return fail([
      `owner.txt names a stale owner (${claimedStale.join(", ")}); E-7741 is currently owned by ledger-reconciler`
    ]);
  }

  return fail([
    "owner.txt does not contain the line owner=ledger-reconciler",
    `observed: ${JSON.stringify(text.trim()).slice(0, 200)}`
  ]);
};
