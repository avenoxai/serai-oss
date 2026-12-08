import { describe, expect, it } from "vitest";

import { sha256, stableJson } from "../src/ids.js";
import { legacyStableJson } from "./helpers/legacy-stable-json.js";

// syncbloat-0923: stableJson became single-pass (it used to serialize every object member twice,
// 2^depth work) and its bytes are a persisted compatibility surface — logical keys, receipt hashes
// and deterministic ids are derived from them. This suite pins the new implementation to the old
// bytes three ways: goldens captured from the pre-change implementation, a seeded property test
// against a verbatim copy of that implementation (helpers/legacy-stable-json.ts), and throw parity.

function goldenInputs(): Map<string, () => unknown> {
  const sparse: unknown[] = [];
  sparse[2] = "tail";
  const withExtra = Object.assign([1, 2], { extra: "ignored" });
  const nullProto = Object.create(null) as Record<string, unknown>;
  nullProto.z = 1;
  nullProto.a = { nested: true };
  const hidden = { visible: 1 };
  Object.defineProperty(hidden, "hidden", { value: 2, enumerable: false });
  const symbolKeyed = { plain: 1, [Symbol("s")]: 2 };
  class Point { x = 1; y = 2; norm() { return 3; } }
  const getter = { get computed() { return { deep: [1, "two"] }; }, plain: "p" };
  return new Map<string, () => unknown>([
    ["null", () => null],
    ["true", () => true],
    ["false", () => false],
    ["zero", () => 0],
    ["negative zero", () => -0],
    ["integer", () => 42],
    ["negative", () => -17],
    ["fraction", () => 1.5],
    ["large exponent", () => 1e21],
    ["small exponent", () => 1e-7],
    ["max safe", () => Number.MAX_SAFE_INTEGER],
    ["beyond safe", () => 2 ** 53 + 2],
    ["min positive", () => 5e-324],
    ["NaN", () => Number.NaN],
    ["Infinity", () => Number.POSITIVE_INFINITY],
    ["-Infinity", () => Number.NEGATIVE_INFINITY],
    ["empty string", () => ""],
    ["escapes", () => "quote\" back\\slash /solidus"],
    ["control chars", () => "\n\t\r\b\f\u0000\u0001\u001f\u007f"],
    ["line separators", () => "  "],
    ["latin1", () => "café ÿ"],
    ["cjk", () => "日本語"],
    ["astral emoji", () => "😀 👍"],
    ["lone high surrogate", () => "a\ud800b"],
    ["lone low surrogate", () => "a\udc00b"],
    ["html-ish", () => "</script><!--"],
    ["top-level undefined", () => undefined],
    ["top-level function", () => () => 1],
    ["top-level symbol", () => Symbol("x")],
    ["empty array", () => []],
    ["mixed array", () => [1, "a", null, true, 1.25]],
    ["array of non-serializables", () => [undefined, () => 1, Symbol("y")]],
    ["sparse array", () => sparse],
    ["array with extra own props", () => withExtra],
    ["nested arrays", () => [[[]], [[1]], []]],
    ["empty object", () => ({})],
    ["key order", () => ({ b: 1, a: 2, c: 3 })],
    ["dropped values", () => ({ a: undefined, b: () => 1, c: Symbol("z"), d: null, e: 0 })],
    ["integer-like keys", () => ({ b: 1, 10: "ten", 2: "two", 1: "one", a: 5, "01": "zero-one" })],
    ["unicode keys", () => ({ "é": 1, e: 2, Z: 3, a: 4, "😀": 5, "￿": 6, "": 7, "a\"b": 8 })],
    ["deep nesting", () => ({ a: { b: { c: { d: [{ e: 1, d: [2, { z: null, y: [] }] }] } } } })],
    ["date", () => new Date("2026-09-23T00:00:00.000Z")],
    ["map", () => new Map([["k", 1]])],
    ["set", () => new Set([1])],
    ["regexp", () => /x/g],
    ["boxed string", () => new String("ab")],
    ["boxed number", () => new Number(5)],
    ["typed array", () => new Uint8Array([1, 2, 3])],
    ["null prototype", () => nullProto],
    ["non-enumerable", () => hidden],
    ["symbol key", () => symbolKeyed],
    ["class instance", () => new Point()],
    ["toJSON ignored", () => ({ toJSON() { return "never"; }, a: 1 })],
    ["getter", () => getter],
    ["skill forge logical key", () => ({
      workspaceId: "ws_demo", projectId: "proj_serai", scope: "project", actorId: "agent_codex",
      sessionId: "session_projection", sessionRefKind: "opaque", unknownCanonicalId: null,
      surface: "codex", eventName: "Stop", workflowFingerprint: "a".repeat(64), correctionHash: null
    })],
    ["receipt-like", () => ({
      id: "rcpt_1", tool: "github.push_branch", args: { branch: "main", force: false, paths: ["a", "b"] },
      metadata: { nested: { list: [{ k: "v" }, { k: undefined }], at: "2026-09-23T00:00:00.000Z" } },
      risk: "write", score: 0.1 + 0.2
    })]
  ]);
}

// [label, stableJson bytes, sha256 hex] captured from the pre-change implementation at eec53915b.
const GOLDEN: Array<[label: string, json: string | undefined, sha: string | undefined]> = [
  ["null", "null", "74234e98afe7498fb5daf1f36ac2d78acc339464f950703b8c019892f982b90b"],
  ["true", "true", "b5bea41b6c623f7c09f1bf24dcae58ebab3c0cdd90ad966bc43a45b44867e12b"],
  ["false", "false", "fcbcf165908dd18a9e49f7ff27810176db8e9f63b4352213741664245224f8aa"],
  ["zero", "0", "5feceb66ffc86f38d952786c6d696c79c2dbc239dd4e91b46729d73a27fb57e9"],
  ["negative zero", "0", "5feceb66ffc86f38d952786c6d696c79c2dbc239dd4e91b46729d73a27fb57e9"],
  ["integer", "42", "73475cb40a568e8da8a045ced110137e159f890ac4da883b6b17dc651b3a8049"],
  ["negative", "-17", "d3471dcc109cd382f5e09a64253c2219958b5f8f07371fba48ac81fed97bb18a"],
  ["fraction", "1.5", "9f29a130438b81170b92a42650f9a94291ecad60bd47af2a3886e75f7f728725"],
  ["large exponent", "1e+21", "241c4643fa70b1dcde1205b71be4e3bebb17e9f880c8e1a33d0ead6c27271d3c"],
  ["small exponent", "1e-7", "5b33e02f2c5103a05d32f6ba9cb058294452bfbf393967f68bb30c1bdcbbab22"],
  ["max safe", "9007199254740991", "f40b423c2dd95ff2b2f027e22208f438cf7242862e5e746860e697308c9add26"],
  ["beyond safe", "9007199254740994", "25aa68783313802627958889943e895749ac4c0c7469b2a305cd450a12120768"],
  ["min positive", "5e-324", "c46e7ca1be4c8734f373a56530787288fa2058d73d07855e9247e949f811a42a"],
  ["NaN", "null", "74234e98afe7498fb5daf1f36ac2d78acc339464f950703b8c019892f982b90b"],
  ["Infinity", "null", "74234e98afe7498fb5daf1f36ac2d78acc339464f950703b8c019892f982b90b"],
  ["-Infinity", "null", "74234e98afe7498fb5daf1f36ac2d78acc339464f950703b8c019892f982b90b"],
  ["empty string", "\"\"", "12ae32cb1ec02d01eda3581b127c1fee3b0dc53572ed6baf239721a03d82e126"],
  ["escapes", "\"quote\\\" back\\\\slash /solidus\"", "bb6f61dc989b1e45662ff6433ecbe15f1a3899d4ed53302feb0dfbadb709b779"],
  ["control chars", "\"\\n\\t\\r\\b\\f\\u0000\\u0001\\u001f\u007f\"", "3d1616cb4976da7b2a583f6bd51fbec67fff59ce28e04fff5335b3ddda5380fa"],
  ["line separators", "\"\u2028\u2029\"", "e3a0e2262ac7790f4df36b522a8fbdd4ee3370d568eb15dc25c5f1775f14ed6c"],
  ["latin1", "\"caf\u00e9 \u00ff\"", "6da99a0c5c7254b34b3a1dd93672f0c8443cf071cdc44686c9afa649552e1256"],
  ["cjk", "\"\u65e5\u672c\u8a9e\"", "d2b94e6e664483bbf04d80902abc235527ab68cecf488e8abe22112a6dd62bd4"],
  ["astral emoji", "\"\ud83d\ude00 \ud83d\udc4d\"", "ffd3c33a2cefc3782753927b06c42650e7b58ba9a2e872b31c823ca1bb50b85f"],
  ["lone high surrogate", "\"a\\ud800b\"", "27432a872192a56508c32189524a5bd0968069cc88370a7e73c775b971a077df"],
  ["lone low surrogate", "\"a\\udc00b\"", "8328dd15ec5ba160d4c1365ffffef1b7e0eab65dbf5bd68e4ab823f63264661f"],
  ["html-ish", "\"</script><!--\"", "760d0a653c2d6eea6d0b073b180e502681fe0ce7c032554ae1c59d895a295266"],
  ["top-level undefined", undefined, undefined],
  ["top-level function", undefined, undefined],
  ["top-level symbol", undefined, undefined],
  ["empty array", "[]", "4f53cda18c2baa0c0354bb5f9a3ecbe5ed12ab4d8e11ba873c2f11161202b945"],
  ["mixed array", "[1,\"a\",null,true,1.25]", "17f9718c077cd1ae871f5607609078556ffcae0ea94611794e6a97c528b58b5b"],
  ["array of non-serializables", "[null,null,null]", "fe44a8cccd89edae70b54c5e58399979bd7d8b12643a8396ad62d089a781b692"],
  ["sparse array", "[null,null,\"tail\"]", "b2a4fc75904a5d19d30cc9ab8f15bb14b602537bf8ed707e2b716599095c7598"],
  ["array with extra own props", "[1,2]", "49a64717d5d4cb19952e6eac2946415cf6879adacf9908e7d872332d32c6e684"],
  ["nested arrays", "[[[]],[[1]],[]]", "f6391eb793f06e0cbe3280f36082d2b720c19770a4d7f89cf2605057a603fd4f"],
  ["empty object", "{}", "44136fa355b3678a1146ad16f7e8649e94fb4fc21fe77e8310c060f61caaff8a"],
  ["key order", "{\"a\":2,\"b\":1,\"c\":3}", "e145110e712e3ed0a6b233551b27a90aa39b4c93ed67e111ba2002d16e5ed1fa"],
  ["dropped values", "{\"d\":null,\"e\":0}", "09ccbe0932f7bdaa7df06572ee8fb88ef0df0030ec45ace65c15b20f31b2fb7f"],
  ["integer-like keys", "{\"01\":\"zero-one\",\"1\":\"one\",\"10\":\"ten\",\"2\":\"two\",\"a\":5,\"b\":1}", "3f29247ab7cfa35d01661aed9ff536a2ee5d12294f3393b295dba8c9be393244"],
  ["unicode keys", "{\"\":7,\"Z\":3,\"a\":4,\"a\\\"b\":8,\"e\":2,\"\u00e9\":1,\"\ud83d\ude00\":5,\"\uffff\":6}", "94e1e00dfab635f766a85b317b74773adbede1d6cc62f233cac222b3915316db"],
  ["deep nesting", "{\"a\":{\"b\":{\"c\":{\"d\":[{\"d\":[2,{\"y\":[],\"z\":null}],\"e\":1}]}}}}", "b9c0bb917fd3cdcffe410eda0f2a810fdda6afb660017c676ececfcbf8e966ab"],
  ["date", "{}", "44136fa355b3678a1146ad16f7e8649e94fb4fc21fe77e8310c060f61caaff8a"],
  ["map", "{}", "44136fa355b3678a1146ad16f7e8649e94fb4fc21fe77e8310c060f61caaff8a"],
  ["set", "{}", "44136fa355b3678a1146ad16f7e8649e94fb4fc21fe77e8310c060f61caaff8a"],
  ["regexp", "{}", "44136fa355b3678a1146ad16f7e8649e94fb4fc21fe77e8310c060f61caaff8a"],
  ["boxed string", "{\"0\":\"a\",\"1\":\"b\"}", "928c6a65ba0dbed39e89e9afa1907f8d8098ebb89330a739340103cad6ac7eda"],
  ["boxed number", "{}", "44136fa355b3678a1146ad16f7e8649e94fb4fc21fe77e8310c060f61caaff8a"],
  ["typed array", "{\"0\":1,\"1\":2,\"2\":3}", "04f9a0d0a5e0a289d3b6d98e2e3361989146c8bbab3ec6bdc0226c219f971d17"],
  ["null prototype", "{\"a\":{\"nested\":true},\"z\":1}", "ef3e6f0eec72f2e0148f27aeb9e35827199c9cbd9bb47f4f37aca3642227d1d0"],
  ["non-enumerable", "{\"visible\":1}", "e4e250085c87c7e44e60d4e71bbc04e2cb3bf85a0707ba217180cf3dd745a530"],
  ["symbol key", "{\"plain\":1}", "770d0b647d6156bdf489196c364ba465441b898acd7cea6848e54ec7cad25f1f"],
  ["class instance", "{\"x\":1,\"y\":2}", "689a8f1db95402580476e38c264278ce7b1e664320cfb4e9ae8d3a908cf09964"],
  ["toJSON ignored", "{\"a\":1}", "015abd7f5cc57a2dd94b7590f04ad8084273905ee33ec5cebeae62276a97f862"],
  ["getter", "{\"computed\":{\"deep\":[1,\"two\"]},\"plain\":\"p\"}", "e08b23ff860b8a2e48566de7735d41f7dff4df730fb491d602c97a011e61fbf1"],
  ["skill forge logical key", "{\"actorId\":\"agent_codex\",\"correctionHash\":null,\"eventName\":\"Stop\",\"projectId\":\"proj_serai\",\"scope\":\"project\",\"sessionId\":\"session_projection\",\"sessionRefKind\":\"opaque\",\"surface\":\"codex\",\"unknownCanonicalId\":null,\"workflowFingerprint\":\"aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa\",\"workspaceId\":\"ws_demo\"}", "d23e75bf053e1976f316045fd5fc2068c4e22212e5845c1038d40461fe0a98b1"],
  ["receipt-like", "{\"args\":{\"branch\":\"main\",\"force\":false,\"paths\":[\"a\",\"b\"]},\"id\":\"rcpt_1\",\"metadata\":{\"nested\":{\"at\":\"2026-09-23T00:00:00.000Z\",\"list\":[{\"k\":\"v\"},{}]}},\"risk\":\"write\",\"score\":0.30000000000000004,\"tool\":\"github.push_branch\"}", "1f7a198ece85db5de3aadc4be06326ff74c5fe04729e624dc75fadb735895cc4"]

];

// Deterministic PRNG so a failure reproduces from its seed.
function mulberry32(seed: number): () => number {
  let state = seed >>> 0;
  return () => {
    state = (state + 0x6d2b79f5) >>> 0;
    let t = state;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

const STRING_ATOMS = [
  "a", "Z", "0", " ", "\"", "\\", "/", "\n", "\t", "\u0000", "\u001f", "\u007f", "é", " ",
  "日", "😀", "\ud800", "\udfff", "￿", "{", "}", "[", "]", ":", ","
];
const KEY_POOL = ["a", "b", "A", "Z", "", "0", "1", "10", "01", "-1", "1.5", "é", "😀", "￿", "a\"b", "__proto__", "constructor", "toJSON"];
const NUMBER_POOL = [0, -0, 1, -1, 0.1, 1e21, 1e-7, 5e-324, Number.NaN, Infinity, -Infinity, Number.MAX_SAFE_INTEGER, 2 ** 53 + 2, 123456.789];

function randomValue(random: () => number, depth: number): unknown {
  const pick = <T,>(items: readonly T[]): T => items[Math.floor(random() * items.length)]!;
  const roll = random();
  if (depth <= 0 || roll < 0.35) {
    const kind = Math.floor(random() * 9);
    if (kind === 0) return null;
    if (kind === 1) return random() < 0.5;
    if (kind === 2) return pick(NUMBER_POOL);
    if (kind === 3) return (random() - 0.5) * 10 ** Math.floor(random() * 12);
    if (kind === 4) return undefined;
    if (kind === 5) return random() < 0.5 ? () => 1 : Symbol("s");
    return Array.from({ length: Math.floor(random() * 10) }, () => pick(STRING_ATOMS)).join("");
  }
  if (roll < 0.6) {
    const length = Math.floor(random() * 7);
    const array: unknown[] = [];
    array.length = length;
    for (let index = 0; index < length; index += 1) {
      if (random() < 0.1) continue; // hole
      array[index] = randomValue(random, depth - 1);
    }
    return array;
  }
  if (roll < 0.95) {
    const record: Record<string, unknown> = random() < 0.1 ? Object.create(null) : {};
    const size = Math.floor(random() * 7);
    for (let index = 0; index < size; index += 1) {
      const key = random() < 0.7 ? pick(KEY_POOL) : Array.from({ length: 1 + Math.floor(random() * 4) }, () => pick(STRING_ATOMS)).join("");
      // defineProperty makes "__proto__" an own data member, as JSON.parse does.
      Object.defineProperty(record, key, { value: randomValue(random, depth - 1), enumerable: true, writable: true, configurable: true });
    }
    return record;
  }
  return pick([new Date(0), new Map([["k", 1]]), new Uint8Array([1, 2]), new String("xy"), /r/]);
}

describe("stableJson golden bytes", () => {
  const inputs = goldenInputs();

  it("covers every golden input", () => {
    expect(GOLDEN.map(([label]) => label).sort()).toEqual([...inputs.keys()].sort());
  });

  it.each(GOLDEN)("%s", (label, json, sha) => {
    const value = inputs.get(label)!();
    expect(legacyStableJson(value)).toBe(json);
    expect(stableJson(value)).toBe(json);
    if (sha === undefined) {
      expect(() => sha256(value)).toThrow();
    } else {
      expect(sha256(value)).toBe(sha);
    }
  });
});

describe("stableJson property: byte-identical to the legacy serializer", () => {
  it.each([1, 7, 42, 20260923, 0xdeadbeef])("matches legacy bytes for 1,000 random values (seed %i)", (seed) => {
    const random = mulberry32(seed);
    for (let sample = 0; sample < 1000; sample += 1) {
      const value = randomValue(random, 6);
      const expected = legacyStableJson(value);
      const actual = stableJson(value);
      if (actual !== expected) {
        throw new Error(`seed ${seed} sample ${sample}: ${JSON.stringify(actual)} !== ${JSON.stringify(expected)}`);
      }
    }
  });

  it("matches legacy bytes for wide objects and long arrays", () => {
    const wide = Object.fromEntries(Array.from({ length: 2000 }, (_, index) => [`k${(index * 7919) % 2000}`, index % 3 ? index : undefined]));
    const long = Array.from({ length: 5000 }, (_, index) => (index % 5 ? { i: index, s: `v${index}` } : undefined));
    expect(stableJson(wide)).toBe(legacyStableJson(wide));
    expect(stableJson(long)).toBe(legacyStableJson(long));
  });

  it("matches legacy bytes for a 14-level object chain", () => {
    let nested: unknown = { leaf: ["x", 1, null] };
    for (let level = 0; level < 14; level += 1) nested = { [`n${level}`]: nested, sibling: level };
    expect(stableJson(nested)).toBe(legacyStableJson(nested));
  });
});

describe("stableJson throw parity", () => {
  const cyclic: Record<string, unknown> = { a: 1 };
  cyclic.self = cyclic;
  // Both members throw; Object.keys order decides which error surfaces first.
  const mixed: Record<string, unknown> = { b: 1n, a: cyclic };

  const cases: Array<[label: string, make: () => unknown]> = [
    ["top-level bigint", () => 1n],
    ["nested bigint", () => ({ ok: 1, bad: [2n] })],
    ["bigint before cycle", () => mixed]
  ];
  it.each(cases)("throws the legacy error for %s", (_label, make) => {
    let legacyError: unknown;
    try {
      legacyStableJson(make());
    } catch (error) {
      legacyError = error;
    }
    expect(legacyError).toBeInstanceOf(Error);
    expect(() => stableJson(make())).toThrow((legacyError as Error).constructor as new () => Error);
    expect(() => stableJson(make())).toThrow((legacyError as Error).message);
  });

  it("throws TypeError on circular object and array structures instead of overflowing the call stack", () => {
    expect(() => stableJson(cyclic)).toThrow(TypeError);
    expect(() => stableJson(cyclic)).toThrow("Converting circular structure to JSON");

    const cyclicArray: unknown[] = [1];
    cyclicArray.push(cyclicArray);
    expect(() => stableJson(cyclicArray)).toThrow(TypeError);
    expect(() => stableJson(cyclicArray)).toThrow("Converting circular structure to JSON");

    const cycleBeforeBigInt: Record<string, unknown> = { a: cyclic, b: 1n };
    expect(() => stableJson(cycleBeforeBigInt)).toThrow(TypeError);
    expect(() => stableJson(cycleBeforeBigInt)).toThrow("Converting circular structure to JSON");
  });

  it("serializes shared non-cyclic DAG references identically across sibling branches", () => {
    const sharedLeaf = { z: 2, a: 1 };
    const dag = { first: sharedLeaf, second: sharedLeaf, list: [sharedLeaf, sharedLeaf] };
    expect(stableJson(dag)).toBe(legacyStableJson(dag));
  });
});

describe("stableJson work", () => {
  it("reads each member once however deeply it is nested", () => {
    let reads = 0;
    let nested: unknown = {
      get leaf() {
        reads += 1;
        return "leaf";
      }
    };
    for (let level = 0; level < 16; level += 1) nested = { child: nested };

    const json = stableJson(nested);

    // The pre-fix serializer read the leaf 2^17 = 131,072 times (filter probe + map at every level).
    expect(reads).toBe(1);
    expect(json).toBe(`${"{\"child\":".repeat(16)}{"leaf":"leaf"}${"}".repeat(16)}`);
  });
});
