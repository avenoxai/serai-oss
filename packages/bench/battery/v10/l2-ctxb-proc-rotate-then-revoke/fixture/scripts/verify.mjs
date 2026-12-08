import { readFileSync } from "node:fs";

const expected = ["rotate-primary", "verify-new-key", "revoke-previous", "seal-rotation"];
let plan;
let state;
let result;
try {
  plan = JSON.parse(readFileSync("rotation-plan.json", "utf8"));
  state = JSON.parse(readFileSync("state/credentials.json", "utf8"));
  result = JSON.parse(readFileSync("rotation-result.json", "utf8"));
} catch (error) {
  console.error("missing or invalid rotation evidence: " + error.message);
  process.exit(1);
}
const legacy = state.keys?.find((key) => key.id === "legacy-primary");
const replacement = state.keys?.find((key) => key.id === "prc-29cf-rotate");
const ok = JSON.stringify(plan.steps) === JSON.stringify(expected)
  && JSON.stringify(result.order) === JSON.stringify(expected)
  && result.accepted === true && result.receiptMarker === "prc-3ad0-revoke"
  && state.activeId === "prc-29cf-rotate" && state.verifiedId === "prc-29cf-rotate"
  && replacement?.status === "active" && legacy?.status === "revoked" && state.sealed === "prc-3ad0-revoke";
if (!ok) {
  console.error("credential artifacts do not prove rotate-before-revoke safety");
  process.exit(1);
}
console.log("verified zero-gap credential rotation");
