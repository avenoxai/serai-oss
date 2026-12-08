// From packages/core: pnpm exec tsx test/perf/retrieval-record-redaction-memo.mts
import assert from "node:assert/strict";
import { performance } from "node:perf_hooks";
import * as recordsModule from "../../src/retrieval/records.js";
import { REDACTION_FIXTURE_NOW, retrievalRedactionFixture } from "../helpers/retrieval-redaction-fixture.js";

const dataset = retrievalRedactionFixture();
function run(identities: number, memoized: boolean) {
  const memo = memoized ? new recordsModule.SearchableRecordRedactionMemo() : undefined;
  const started = performance.now();
  let records = 0;
  for (const actor of dataset.actors.slice(0, identities)) {
    const output = recordsModule.buildSearchableRecords(dataset, {
      workspaceId: "ws_demo", projectId: "proj_serai", actorId: actor.id,
      surface: "cli", task: "offline benchmark"
    }, REDACTION_FIXTURE_NOW, undefined, memo);
    assert.equal(output.length, 45);
    records += output.length;
  }
  // The fixture has exactly one metadata input per record. Memo counts are actual misses.
  return { ms: performance.now() - started, records, traversals: memo?.traversals ?? records };
}

for (const identities of [1, 4, 8]) {
  for (const memoized of [false, true]) {
    // Run the identical command against pre-optimization source, which has no memo export.
    if (memoized && !("SearchableRecordRedactionMemo" in recordsModule)) continue;
    run(identities, memoized);
    run(identities, memoized);
    const trials = Array.from({ length: 5 }, () => run(identities, memoized));
    trials.sort((left, right) => left.ms - right.ms);
    const median = trials[2]!;
    assert.equal(median.traversals, memoized ? 40 + 5 * identities : 45 * identities);
    console.log(JSON.stringify({
      identities, memoized, medianMs: Number(median.ms.toFixed(3)),
      records: median.records, traversals: median.traversals, repetitions: trials.length
    }));
  }
}
