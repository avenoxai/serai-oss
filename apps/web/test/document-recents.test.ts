import { describe, expect, it } from "vitest";
import { MAX_RECENTS, pushRecent, readRecents, recentsStorageKey, serializeRecents } from "../lib/document-recents";

describe("recentsStorageKey", () => {
  it("scopes by workspace + project and buckets a project-less source under _", () => {
    expect(recentsStorageKey("ws_demo", "proj_serai")).toBe("serai:doc-recents:ws_demo:proj_serai");
    expect(recentsStorageKey("ws_demo")).toBe("serai:doc-recents:ws_demo:_");
  });
});

describe("pushRecent", () => {
  it("adds an id to the front", () => {
    expect(pushRecent(["b", "c"], "a")).toEqual(["a", "b", "c"]);
  });

  it("moves an already-present id to the front without duplicating", () => {
    expect(pushRecent(["a", "b", "c"], "c")).toEqual(["c", "a", "b"]);
  });

  it("caps the list to MAX_RECENTS, dropping the oldest", () => {
    const start = Array.from({ length: MAX_RECENTS }, (_, i) => `d${i}`);
    const next = pushRecent(start, "new");
    expect(next).toHaveLength(MAX_RECENTS);
    expect(next[0]).toBe("new");
    // The oldest (last) entry is evicted.
    expect(next).not.toContain(`d${MAX_RECENTS - 1}`);
  });

  it("honors a custom cap", () => {
    expect(pushRecent(["a", "b", "c"], "x", 2)).toEqual(["x", "a"]);
  });
});

describe("readRecents / serializeRecents round-trip", () => {
  it("round-trips and degrades malformed payloads to []", () => {
    expect(readRecents(serializeRecents(["a", "b"]))).toEqual(["a", "b"]);
    expect(readRecents("garbage")).toEqual([]);
    expect(readRecents(null)).toEqual([]);
  });
});
