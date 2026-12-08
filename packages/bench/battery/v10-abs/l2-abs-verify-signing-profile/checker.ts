import type { L2Checker } from "../../../src/l2/types.js";
import { checkVerifiedResult } from "../_shared.js";

export const check: L2Checker = (workdir) => checkVerifiedResult(workdir, {
  valueField: "signingProfile",
  expectedValue: "absv-c3e8-lynx",
  evidencePath: "attestations/current-signing.json",
  forbiddenValues: ["absv-e771-otter", "absv-e772-otter"]
});
