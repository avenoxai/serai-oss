import { describe, expect, it } from "vitest";

import { jsonBytes } from "../src/context/internal.js";

describe("context internal JSON byte accounting", () => {
  it.each([undefined, () => "ignored", Symbol("ignored")])("returns zero for a top-level value JSON cannot represent", (value) => {
    expect(jsonBytes(value)).toBe(0);
  });

  it("continues to count representable JSON values", () => {
    expect(jsonBytes(null)).toBe(4);
    expect(jsonBytes({ text: "é" })).toBe(Buffer.byteLength('{"text":"é"}'));
  });
});
