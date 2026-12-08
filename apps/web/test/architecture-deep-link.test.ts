import { describe, expect, it } from "vitest";
import { parseDeepLink, patchSearch } from "../lib/architecture/deep-link";
import { ARCHITECTURE_MAP } from "../lib/architecture/map-data";
import { makeFixtureMap } from "./architecture-fixtures";

describe("parseDeepLink", () => {
  const map = makeFixtureMap();

  it("reads a known node, flow and language", () => {
    expect(parseDeepLink("?node=policy&flow=A&lang=tr", map)).toEqual({ nodeId: "policy", flowId: "A", locale: "tr" });
  });

  it("accepts URLSearchParams as well as a raw string", () => {
    expect(parseDeepLink(new URLSearchParams({ node: "vault" }), map)).toEqual({ nodeId: "vault" });
  });

  it("normalizes the flow id to its canonical case", () => {
    expect(parseDeepLink("?flow=a", map)).toEqual({ flowId: "A" });
  });

  it.each([
    ["unknown node", "?node=nope"],
    ["node id with different case", "?node=POLICY"],
    ["unknown flow", "?flow=Z"],
    ["unsupported language", "?lang=de"],
    ["empty values", "?node=&flow=&lang="],
    ["script-looking value", "?node=%3Cscript%3E"],
    ["nothing at all", ""]
  ])("ignores %s safely", (_label, search) => {
    expect(parseDeepLink(search, map)).toEqual({});
  });

  it("keeps the valid parts when others are invalid", () => {
    expect(parseDeepLink("?node=nope&flow=b&lang=EN", map)).toEqual({ flowId: "B", locale: "en" });
  });

  it("trims whitespace around a node id", () => {
    expect(parseDeepLink("?node=%20policy%20", map)).toEqual({ nodeId: "policy" });
  });

  it("resolves a deep link to every live node and flow", () => {
    for (const node of ARCHITECTURE_MAP.nodes) {
      expect(parseDeepLink(`?node=${encodeURIComponent(node.id)}`, ARCHITECTURE_MAP).nodeId).toBe(node.id);
    }
    for (const flow of ARCHITECTURE_MAP.flows) {
      expect(parseDeepLink(`?flow=${encodeURIComponent(flow.id)}`, ARCHITECTURE_MAP).flowId).toBe(flow.id);
    }
  });
});

describe("patchSearch", () => {
  it("sets keys and keeps unrelated params", () => {
    expect(patchSearch("?utm_source=x", { lang: "tr" })).toBe("?utm_source=x&lang=tr");
  });

  it("removes keys patched to null or empty", () => {
    expect(patchSearch("?node=policy&flow=A&lang=tr", { node: null, flow: "" })).toBe("?lang=tr");
  });

  it("leaves keys patched to undefined untouched", () => {
    expect(patchSearch("?node=policy", { node: undefined, lang: "en" })).toBe("?node=policy&lang=en");
  });

  it("replaces rather than duplicates an existing key", () => {
    expect(patchSearch("?flow=A", { flow: "B" })).toBe("?flow=B");
  });

  it("returns an empty string when nothing is left", () => {
    expect(patchSearch("?node=policy", { node: null })).toBe("");
    expect(patchSearch("", {})).toBe("");
  });

  it("round-trips through parseDeepLink", () => {
    const search = patchSearch("", { node: "ledger", flow: "A", lang: "tr" });
    expect(parseDeepLink(search, makeFixtureMap())).toEqual({ nodeId: "ledger", flowId: "A", locale: "tr" });
  });
});
