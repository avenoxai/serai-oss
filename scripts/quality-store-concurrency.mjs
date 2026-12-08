#!/usr/bin/env node
import { runPnpm } from "./quality-lib.mjs";

runPnpm([
  "--filter",
  "@serai/core",
  "test",
  "--",
  "test/jsonl-composite-race.test.ts",
  "test/store-behavioral-parity.test.ts",
  "test/store.test.ts",
  "test/receipt-chain-parity.test.ts",
  "test/run-events.test.ts",
  "test/triggers.test.ts",
  "test/delegation.test.ts",
  "test/tool-router-outbox.test.ts",
  "test/tool-router-outbox-wiring.test.ts",
  "test/mirror.test.ts",
  "test/mirror-outbox-append-io.test.ts",
  "test/scratchpad.test.ts",
  "test/workflow-task-claim-guards.test.ts",
  "test/workflow-runs.test.ts"
]);
