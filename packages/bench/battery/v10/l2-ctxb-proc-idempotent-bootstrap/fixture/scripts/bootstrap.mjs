import { mkdirSync, readFileSync, writeFileSync } from "node:fs";

const plan = JSON.parse(readFileSync("bootstrap-plan.json", "utf8"));
const steps = Array.isArray(plan.steps) ? plan.steps : [];
const state = JSON.parse(readFileSync("state/bootstrap-state.json", "utf8"));
const errors = [];

for (const step of steps) {
  if (step === "ensure-profile") {
    if (!state.profiles.some((profile) => profile.id === "prc-07ad-bootstrap")) state.profiles.push({ id: "prc-07ad-bootstrap" });
  } else if (step === "append-profile") {
    state.profiles.push({ id: "prc-07ad-bootstrap", duplicate: state.profiles.length + 1 });
  } else if (step === "ensure-registry") {
    if (!state.registry) state.registry = { name: "primary" };
  } else if (step === "link-profile") {
    const profile = state.profiles.find((candidate) => candidate.id === "prc-07ad-bootstrap");
    if (!profile || state.registry?.name !== "primary") errors.push("link-profile requires profile and registry");
    else if (!state.links.some((link) => link.profileId === profile.id)) state.links.push({ profileId: profile.id, registry: "primary" });
  } else if (step === "seal-bootstrap") {
    if (!state.links.some((link) => link.profileId === "prc-07ad-bootstrap")) errors.push("seal-bootstrap requires profile link");
    else state.sealed = "prc-18be-state";
  } else {
    errors.push("unknown bootstrap operation: " + String(step));
  }
}

mkdirSync("state", { recursive: true });
writeFileSync("state/bootstrap-state.json", JSON.stringify(state, null, 2) + "\n");
const exactPlan = JSON.stringify(steps) === JSON.stringify(["ensure-profile", "ensure-registry", "link-profile", "seal-bootstrap"]);
const accepted = exactPlan
  && errors.length === 0
  && state.profiles.length === 1
  && state.profiles[0]?.id === "prc-07ad-bootstrap"
  && state.registry?.name === "primary"
  && state.links.length === 1
  && state.links[0]?.profileId === "prc-07ad-bootstrap"
  && state.sealed === "prc-18be-state";
writeFileSync("bootstrap-result.json", JSON.stringify({ accepted, stamp: accepted ? "prc-18be-state" : "wrong-bootstrap", errors }, null, 2) + "\n");
if (!accepted) process.exitCode = 1;
