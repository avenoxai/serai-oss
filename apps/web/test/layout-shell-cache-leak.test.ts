import { describe, expect, it } from "vitest";
import { layoutShellCacheKey } from "../lib/layout-shell-cache";

describe("layoutShellCacheKey delimiter collision", () => {
  it("prevents cache collisions across users with compound identifiers", () => {
    const keyA = layoutShellCacheKey("user1|ws1", "proj1", null);
    const keyB = layoutShellCacheKey("user1", "ws1|proj1", null);
    expect(keyA).not.toBe(keyB);
  });

  it("keeps every placement of the delimiter and of the escape character distinct", () => {
    const parts = ["", "a", "|", "a|", "|a", "a|b", "%7C", "%", "%25", "a%7Cb", "||", "%|"];
    const keys = new Map<string, string>();
    for (const user of parts) {
      for (const workspace of parts) {
        for (const project of parts) {
          const key = layoutShellCacheKey(user, workspace, project);
          const triple = JSON.stringify([user, workspace, project]);
          expect(keys.get(key) ?? triple, `${triple} collides with ${keys.get(key)}`).toBe(triple);
          keys.set(key, triple);
        }
      }
    }
    expect(keys.size).toBe(parts.length ** 3);
  });

  it("leaves ordinary identifiers byte-identical, with an absent cookie reading as empty", () => {
    const user = "5e1a004f-0000-4000-8000-00000000004f";
    expect(layoutShellCacheKey(user, "ws_demo", "proj-serai.v2")).toBe(`${user}|ws_demo|proj-serai.v2`);
    expect(layoutShellCacheKey(user, "workspace with spaces/and:colons", null)).toBe(`${user}|workspace with spaces/and:colons|`);
    expect(layoutShellCacheKey(user, null, null)).toBe(`${user}||`);
    expect(layoutShellCacheKey(user, "", "")).toBe(layoutShellCacheKey(user, null, null));
  });

  it("builds a key for a cookie that is not well-formed text instead of throwing", () => {
    const loneSurrogate = "ws\uD800";
    expect(() => layoutShellCacheKey("user-1", loneSurrogate, "\uDC00")).not.toThrow();
    expect(layoutShellCacheKey("user-1", loneSurrogate, null)).not.toBe(layoutShellCacheKey("user-1", "ws", null));
    expect(layoutShellCacheKey("user-1", "x".repeat(100_000), null)).toHaveLength("user-1||".length + 100_000);
  });
});
