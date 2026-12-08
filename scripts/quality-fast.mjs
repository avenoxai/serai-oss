#!/usr/bin/env node
import { ensurePinnedPnpm } from "./check-package-manager.mjs";
import { run, runDiffCheck, runPnpm } from "./quality-lib.mjs";

// This gate never forwards scanner bypass flags such as --no-check. Only the hook's
// immutable snapshot grammar can replace the default checkout measurement.
const egressArgs = process.argv.slice(2);
if (egressArgs.length && (egressArgs[0] !== "--committed" || egressArgs.length % 2 !== 1
  || egressArgs.slice(1).some((arg, index) => index % 2 === 0
    ? arg !== "--commit" : !/^(?:[0-9a-f]{40}|[0-9a-f]{64})$/u.test(arg)))) {
  throw new Error("quality-fast accepts only --committed followed by --commit <full-object-id> pairs");
}
ensurePinnedPnpm();

run("node", ["scripts/check-source-control-bytes.mjs"]);
// Fail stale reviewed identities before a candidate push schedules expensive FULL legs.
run("node", ["--import", "tsx", "scripts/check-gate-pins.mjs"]);
// The reference generator reads source only; catch schema/parser drift before scheduling FULL.
run("node", ["scripts/gen-cli-reference.mjs", "--check"]);

// Stop before any test work when the host is already paging heavily.
runPnpm(["--filter", "@serai/cli", "exec", "tsx", "--tsconfig", "tsconfig.source.json", "src/host-resource-preflight.ts"]);

runDiffCheck();
// Keep the quality runner's child-command and fixture contracts in the cheap feedback loop.
run("node", ["--test", "scripts/check-javascript-syntax.test.mjs", "scripts/check-source-control-bytes.test.mjs"]);
// SourceTextModule parses every ESM file without evaluating it, preserving `node --check`
// semantics while paying for one Node startup instead of one startup per file.
run("node", ["--no-warnings", "--experimental-vm-modules", "scripts/check-javascript-syntax.mjs"]);
run("node", ["scripts/check-governed-mutation-routes.mjs"]);
run("node", ["scripts/check-egress-ratchet.mjs", ...egressArgs]);
// Every stateful write-then-rename must either flush before its rename or declare what losing the
// file costs. Ratcheted from the measured baseline, so it blocks a new undeclared-loss site the day
// it lands and only ever tightens. #663 and #673 were both found by reading comments this gate now
// checks mechanically.
run("node", ["scripts/check-durable-write-declarations.mjs"]);
run("node", ["scripts/surface-parity-inventory.mjs", "--check"]);
run("node", ["scripts/check-test-registration.mjs"]);
runPnpm(["--filter", "@serai/core", "test", "--", "test/ci-workflow.test.ts", "test/quality-ratchet-contract.test.ts"]);
