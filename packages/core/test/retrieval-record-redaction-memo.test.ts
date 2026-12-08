import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { createDemoDataset } from "../src/fixtures.js";
import { redactDiagnosticsValue } from "../src/diagnostics-redaction.js";
import { buildSearchableRecords, SearchableRecordRedactionMemo } from "../src/retrieval/records.js";
import { retrievalRedactionFixture } from "./helpers/retrieval-redaction-fixture.js";

const NOW = new Date("2026-10-03T00:00:00.000Z");
const INPUT = {
  workspaceId: "ws_demo", projectId: "proj_serai", actorId: "agent_codex",
  surface: "cli" as const, task: "offline redaction regression"
};

function fixture() {
  const dataset = createDemoDataset();
  const receipt = dataset.receipts.find((item) =>
    item.workspaceId === INPUT.workspaceId && item.projectId === INPUT.projectId
  )!;
  function content(memo?: SearchableRecordRedactionMemo) {
    const record = buildSearchableRecords(dataset, INPUT, NOW, undefined, memo)
      .find((item) => item.sourceId === receipt.id);
    expect(record).toBeDefined();
    return record!.content;
  }
  return { dataset, receipt, content };
}

beforeEach(() => { vi.useFakeTimers(); vi.setSystemTime(NOW); });
afterEach(() => { vi.useRealTimers(); });

describe.each([false, true])("record redaction safety (memo=%s)", (memoized) => {
  const memo = () => memoized ? new SearchableRecordRedactionMemo() : undefined;

  it("rejects enumerable getters without executing them", () => {
    const { receipt, content } = fixture();
    const getter = vi.fn(() => { throw new Error("FIXTURE_GETTER_EXECUTED"); });
    receipt.metadata = Object.defineProperty({}, "dangerous", { enumerable: true, get: getter });
    expect(content(memo())).toContain("[unserializable]");
    expect(getter).not.toHaveBeenCalled();
  });

  it("rejects nested accessors without executing them", () => {
    const { receipt, content } = fixture();
    const getter = vi.fn(() => { throw new Error("FIXTURE_NESTED_GETTER_EXECUTED"); });
    receipt.metadata = { nested: Object.defineProperty({}, "dangerous", { enumerable: true, get: getter }) };
    expect(content(memo())).toContain('"nested":"[unserializable]"');
    expect(getter).not.toHaveBeenCalled();
  });

  it("preserves the diagnostic sentinel for cyclic metadata", () => {
    const { receipt, content } = fixture();
    const metadata: Record<string, unknown> = { label: "fixture" };
    metadata.self = metadata;
    receipt.metadata = metadata;
    expect(content(memo())).toContain('"self":"[unserializable]"');
  });

  it("preserves the diagnostic sentinel for BigInt metadata", () => {
    const { receipt, content } = fixture();
    receipt.metadata = { counter: 1n };
    expect(content(memo())).toContain('"counter":"[unserializable]"');
  });

  it("does not invoke nonenumerable getters or serialization hooks", () => {
    const { receipt, content } = fixture();
    const hook = vi.fn(() => { throw new Error("FIXTURE_SERIALIZATION_HOOK_EXECUTED"); });
    receipt.metadata = Object.defineProperties({ label: "fixture" }, {
      hidden: { get: hook }, toJSON: { value: hook }
    });
    expect(content(memo())).toContain('{"label":"fixture"}');
    expect(hook).not.toHaveBeenCalled();
  });
});

describe("byte equivalence of memoized redaction", () => {
  it("retains serialized insertion order after metadata replacement", () => {
    const { receipt, content } = fixture();
    const memo = new SearchableRecordRedactionMemo();
    receipt.metadata = { alpha: "one", beta: "two" };
    expect(content(memo)).toContain('{"alpha":"one","beta":"two"}');
    receipt.metadata = { beta: "two", alpha: "one" };
    const expected = content();
    expect(expected).toContain('{"beta":"two","alpha":"one"}');
    expect(content(memo)).toBe(expected);
  });

  it("retains the redaction marker for an undefined credential member", () => {
    const { receipt, content } = fixture();
    const memo = new SearchableRecordRedactionMemo();
    receipt.metadata = {};
    content(memo);
    receipt.metadata = { password: undefined };
    const expected = content();
    expect(expected).toContain('"password":"[redacted]"');
    expect(content(memo)).toBe(expected);
  });

  it("retains rejection of enumerable symbols after a cacheable snapshot", () => {
    const { receipt, content } = fixture();
    const memo = new SearchableRecordRedactionMemo();
    receipt.metadata = {};
    content(memo);
    receipt.metadata = { [Symbol("fixture")]: "fixture" };
    const expected = content();
    expect(expected).toContain("[unserializable]");
    expect(content(memo)).toBe(expected);
  });

  it.each([
    ["sparse array", () => ({ values: new Array(2) })],
    ["array symbol", () => ({ values: Object.assign(["fixture"], { [Symbol("fixture")]: "fixture" }) })],
    ["extra array property", () => ({ values: Object.assign(["fixture"], { label: "fixture" }) })],
    ["shared references", () => { const shared = { label: "fixture" }; return { first: shared, second: shared }; }],
    ["function and symbol values", () => ({ fn: () => "fixture", symbol: Symbol("fixture") })],
    ["undefined and null values", () => ({ omitted: undefined, password: undefined, secret: null })],
    ["non-finite numbers", () => ({ values: [NaN, Infinity, -Infinity, -0] })],
    ["credential fixtures", () => ({ apiKey: ["sk", "FAKE_TEST_TOKEN_xxxxxxxxxxxxxxxxxxxxx"].join("-"), password: "fixture" })],
    ["vault and schema declarations", () => ({ secret: "vault://fixture/credential", password: "string" })]
  ] as const)("matches the existing redactor for %s", (_name, metadata) => {
    const { receipt, content } = fixture();
    const memo = new SearchableRecordRedactionMemo();
    receipt.metadata = {};
    content(memo);
    receipt.metadata = metadata();
    const redacted = redactDiagnosticsValue(receipt.metadata);
    const expected = typeof redacted === "string" ? redacted : JSON.stringify(redacted);
    expect(content()).toContain(expected);
    expect(content(memo)).toBe(content());
  });

  it("leaves proxy inspection to the redactor and never caches a proxy snapshot", () => {
    const { receipt, content } = fixture();
    const ownKeys = vi.fn(Reflect.ownKeys);
    const target: Record<string, unknown> = { label: "first" };
    receipt.metadata = new Proxy<Record<string, unknown>>(target, { ownKeys });
    const memo = new SearchableRecordRedactionMemo();
    expect(content(memo)).toContain('"label":"first"');
    expect(ownKeys).toHaveBeenCalledTimes(1);
    target.label = "second";
    expect(content(memo)).toContain('"label":"second"');
    expect(ownKeys).toHaveBeenCalledTimes(2);
  });

  it("invalidates in-place nested and array mutations", () => {
    const { receipt, content } = fixture();
    const memo = new SearchableRecordRedactionMemo();
    const metadata = { nested: { label: "first" }, values: ["first"] };
    receipt.metadata = metadata;
    content(memo);
    const traversals = memo.traversals;
    metadata.nested.label = "second";
    metadata.values.push("second");
    expect(content(memo)).toBe(content());
    expect(content(memo)).toContain('"values":["first","second"]');
    expect(memo.traversals).toBe(traversals + 1);
  });

  it("invalidates in-place descriptor, symbol, and credential-member changes", () => {
    const { receipt, content } = fixture();
    const memo = new SearchableRecordRedactionMemo();
    const metadata: Record<string | symbol, unknown> = { label: "fixture" };
    receipt.metadata = metadata;
    content(memo);
    metadata.password = undefined;
    expect(content(memo)).toBe(content());
    expect(content(memo)).toContain('"password":"[redacted]"');
    const symbol = Symbol("fixture");
    metadata[symbol] = "fixture";
    expect(content(memo)).toContain("[unserializable]");
    delete metadata[symbol];
    const getter = vi.fn(() => { throw new Error("FIXTURE_MUTATED_GETTER_EXECUTED"); });
    Object.defineProperty(metadata, "label", { enumerable: true, get: getter });
    expect(content(memo)).toBe(content());
    expect(content(memo)).toContain("[unserializable]");
    expect(getter).not.toHaveBeenCalled();
  });
});

describe("pass scope and fresh actor filtering", () => {
  it.each([1, 4, 8])("redacts only unique inputs for %s identities and returns byte-equivalent corpora", (identities) => {
    const dataset = retrievalRedactionFixture();
    const memo = new SearchableRecordRedactionMemo();
    for (const actor of dataset.actors.slice(0, identities)) {
      const input = { ...INPUT, actorId: actor.id };
      const actual = buildSearchableRecords(dataset, input, NOW, undefined, memo);
      const expected = buildSearchableRecords(dataset, input, NOW);
      expect(JSON.stringify(actual)).toBe(JSON.stringify(expected));
      expect(actual).toHaveLength(45);
      expect(actual.filter((record) => record.metadata?.kind === "scratchpad-note")).toHaveLength(5);
      for (const other of dataset.actors.filter((item) => item.id !== actor.id)) {
        expect(JSON.stringify(actual)).not.toContain(`PRIVATE_CANARY_${other.id}`);
      }
    }
    expect(memo.traversals).toBe(40 + 5 * identities);
  }, 30_000);

  it("reevaluates ownership within a pass and discards reuse across passes", () => {
    const dataset = retrievalRedactionFixture();
    const [owner, other] = dataset.actors;
    const input = { ...INPUT, actorId: owner!.id };
    const memo = new SearchableRecordRedactionMemo();
    const first = buildSearchableRecords(dataset, input, NOW, undefined, memo);
    expect(first).toHaveLength(45);
    dataset.scratchpadNotes[0]!.createdBy = other!.id;
    const next = buildSearchableRecords(dataset, input, NOW, undefined, memo);
    expect(next).toHaveLength(44);
    expect(next).toEqual(buildSearchableRecords(dataset, input, NOW));
    const fresh = new SearchableRecordRedactionMemo();
    expect(buildSearchableRecords(dataset, input, NOW, undefined, fresh)).toEqual(next);
    expect(fresh.traversals).toBe(44);
    expect(memo.traversals).toBe(45);
  });
});
