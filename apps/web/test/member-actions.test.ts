import { describe, expect, it } from "vitest";
import { canArchivePosition, canChangeMemberRole, canDisableMember, canEditPosition } from "../lib/member-actions";

describe("apps/web member action guards", () => {
  it.each([
    [{ role: "owner", status: "active" }, false],
    [{ role: "admin", status: "disabled" }, false],
    [{ role: "editor", status: "active" }, true],
    [{ role: "viewer", status: "invited" }, true]
  ])("controls role changes from role and status only", (member, expected) => {
    expect(canChangeMemberRole(member)).toBe(expected);
  });

  it.each([
    [{ role: "owner", status: "active" }, false],
    [{ role: "operator", status: "disabled" }, false],
    [{ role: "admin", status: "active" }, true],
    [{ role: "viewer", status: "invited" }, true]
  ])("allows pending email invites to be disabled by member id", (member, expected) => {
    expect(canDisableMember(member)).toBe(expected);
  });

  it.each([
    [{ source: "system", status: "active" }, true],
    [{ source: "workspace", status: "active" }, true],
    [{ source: "workspace", status: "archived" }, false]
  ])("allows editing active positions (system positions fork on edit)", (position, expected) => {
    expect(canEditPosition(position)).toBe(expected);
  });

  it.each([
    [{ source: "system", status: "active" }, false],
    [{ source: "workspace", status: "active" }, true],
    [{ source: "workspace", status: "archived" }, false]
  ])("only archives owner-authored, non-archived positions", (position, expected) => {
    expect(canArchivePosition(position)).toBe(expected);
  });
});
