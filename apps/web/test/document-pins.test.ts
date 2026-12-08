import { describe, expect, it } from "vitest";
import { isPinned, pinsStorageKey, readPins, serializePins, togglePin } from "../lib/document-pins";

describe("pinsStorageKey", () => {
  it("scopes by workspace + project", () => {
    expect(pinsStorageKey("ws_demo", "proj_serai")).toBe("serai:doc-pins:ws_demo:proj_serai");
  });

  it("buckets a global (project-less) source under _", () => {
    expect(pinsStorageKey("ws_demo")).toBe("serai:doc-pins:ws_demo:_");
  });
});

describe("readPins", () => {
  it("returns [] for null / empty / malformed JSON / non-array", () => {
    expect(readPins(null)).toEqual([]);
    expect(readPins("")).toEqual([]);
    expect(readPins("{not json")).toEqual([]);
    expect(readPins('{"a":1}')).toEqual([]);
  });

  it("parses a string array, dropping non-strings / empties / duplicates", () => {
    expect(readPins(JSON.stringify(["a", "b", "", "a", 3, null, "c"]))).toEqual(["a", "b", "c"]);
  });
});

describe("togglePin", () => {
  it("adds a new id to the FRONT (most-recent-first)", () => {
    expect(togglePin(["a", "b"], "c")).toEqual(["c", "a", "b"]);
  });

  it("removes an already-pinned id", () => {
    expect(togglePin(["a", "b", "c"], "b")).toEqual(["a", "c"]);
  });

  it("re-pinning an existing id moves it to the front without duplicating", () => {
    expect(togglePin(["a", "b", "c"], "b")).toEqual(["a", "c"]);
    expect(togglePin(togglePin(["a", "b", "c"], "b"), "b")).toEqual(["b", "a", "c"]);
  });
});

describe("isPinned + serialize round-trip", () => {
  it("reports membership", () => {
    expect(isPinned(["a", "b"], "a")).toBe(true);
    expect(isPinned(["a", "b"], "z")).toBe(false);
  });

  it("round-trips through serialize/read", () => {
    const pins = ["x", "y", "z"];
    expect(readPins(serializePins(pins))).toEqual(pins);
  });
});
