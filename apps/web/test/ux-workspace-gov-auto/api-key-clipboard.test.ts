import { describe, expect, it, vi } from "vitest";
import { copyTextToClipboard } from "../../app/app/settings/clipboard.js";

describe("owner API-key clipboard feedback", () => {
  it("reports success only after the modern clipboard resolves", async () => {
    const writeText = vi.fn(async (_text: string) => undefined);
    const fallback = vi.fn((_text: string) => true);

    await expect(copyTextToClipboard("test-key", { clipboard: { writeText }, fallback })).resolves.toEqual({ ok: true });
    expect(writeText).toHaveBeenCalledWith("test-key");
    expect(fallback).not.toHaveBeenCalled();
  });

  it("falls back when the browser exposes clipboard access but denies the write", async () => {
    const writeText = vi.fn(async (_text: string) => {
      throw new Error("permission denied");
    });
    const fallback = vi.fn((_text: string) => true);

    await expect(copyTextToClipboard("test-key", { clipboard: { writeText }, fallback })).resolves.toEqual({ ok: true });
    expect(fallback).toHaveBeenCalledWith("test-key");
  });

  it("does not claim Copied when neither clipboard path succeeds", async () => {
    await expect(
      copyTextToClipboard("test-key", { clipboard: null, fallback: () => false })
    ).resolves.toEqual({
      ok: false,
      error: "Could not copy the key. Select it and copy manually."
    });
  });
});
