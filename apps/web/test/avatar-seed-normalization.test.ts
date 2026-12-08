import { describe, expect, it } from "vitest";
import { deriveAvatarSeed } from "../lib/avatar-seed";
import { pixelAvatarSvg } from "../lib/pixel-avatar";

describe("deriveAvatarSeed Unicode Normalization", () => {
  it("produces identical seeds and SVGs across NFD and NFC inputs", () => {
    const nfc = "Am\u00E9lie";
    const nfd = "Ame\u0301lie";
    const seedA = deriveAvatarSeed("usr_1", nfc);
    const seedB = deriveAvatarSeed("usr_1", nfd);

    expect(seedA).toBe(seedB);
    expect(pixelAvatarSvg(seedA)).toBe(pixelAvatarSvg(seedB));
  });
});
