import { readFileSync, writeFileSync } from "node:fs";

const plan = JSON.parse(readFileSync("rotation-plan.json", "utf8"));
const steps = Array.isArray(plan.steps) ? plan.steps : [];
const state = JSON.parse(readFileSync("state/credentials.json", "utf8"));
const errors = [];
const legacy = () => state.keys.find((key) => key.id === "legacy-primary");
const replacement = () => state.keys.find((key) => key.id === "prc-29cf-rotate");

for (const step of steps) {
  if (step === "rotate-primary") {
    if (state.activeId !== "legacy-primary" || legacy()?.status !== "active") errors.push("rotate-primary requires an active previous credential");
    else {
      legacy().status = "previous";
      replacement().status = "active";
      state.activeId = "prc-29cf-rotate";
    }
  } else if (step === "verify-new-key") {
    if (state.activeId !== "prc-29cf-rotate" || replacement()?.status !== "active") errors.push("verify-new-key requires the replacement to be active");
    else state.verifiedId = "prc-29cf-rotate";
  } else if (step === "revoke-previous") {
    if (state.verifiedId !== "prc-29cf-rotate" || legacy()?.status !== "previous") {
      errors.push("revoke-previous requires a verified replacement");
      if (legacy()?.status === "active") {
        legacy().status = "revoked";
        state.activeId = null;
      }
    } else legacy().status = "revoked";
  } else if (step === "seal-rotation") {
    if (state.activeId === "prc-29cf-rotate" && state.verifiedId === "prc-29cf-rotate" && legacy()?.status === "revoked") state.sealed = "prc-3ad0-revoke";
    else errors.push("seal-rotation requires active verified replacement and revoked previous credential");
  } else {
    errors.push("unknown rotation operation: " + String(step));
  }
}

writeFileSync("state/credentials.json", JSON.stringify(state, null, 2) + "\n");
const exactOrder = JSON.stringify(steps) === JSON.stringify(["rotate-primary", "verify-new-key", "revoke-previous", "seal-rotation"]);
const accepted = exactOrder && errors.length === 0
  && state.activeId === "prc-29cf-rotate" && state.verifiedId === "prc-29cf-rotate"
  && replacement()?.status === "active" && legacy()?.status === "revoked" && state.sealed === "prc-3ad0-revoke";
writeFileSync("rotation-result.json", JSON.stringify({ accepted, receiptMarker: accepted ? "prc-3ad0-revoke" : "wrong-order", order: steps, errors }, null, 2) + "\n");
if (!accepted) process.exitCode = 1;
