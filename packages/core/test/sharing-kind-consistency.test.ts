import { describe, expect, it } from "vitest";
import { resourceAudiences, shareableResourceKinds } from "../src/sharing/audience.js";
import { audienceToMode, modeToAudience, sharingModeAudiences, sharingModes, sharingModeValues } from "../src/sharing/modes.js";
import type { ResourceAudience, ShareableResourceKind, SharingMode } from "../src/types.js";

// WS-B Phase-0 / Correction #11: the SHARING-KIND CONSISTENCY PIN.
//
// `ShareableResourceKind` is the set of resource kinds a `resource_scope_bindings` /
// `resource_share_grants` row (and the ceiling/audience machinery) can target. Both the TS
// union AND the SQL `resource_kind` CHECK constraints must enumerate the SAME set, or a kind
// that exists in TS but not in SQL is rejected at write time (and vice-versa: a kind in SQL
// the TS layer never produces is dead surface). This file pins the TS side so the union
// cannot silently drift.
//
// The SQL-side parity (TS union == the live resource_scope_bindings_resource_kind_check
// constraint) is NOT asserted here. It genuinely needs a live DB: regex-parsing the
// migrations is unreliable because 20260521000100 carries a STALE inline CHECK (missing
// 'document') that sits in the same file as the correct named constraints, and only the live
// pg_constraint catalog reveals the EFFECTIVE constraint after all migrations apply. That
// parity check lives at scripts/check-sharing-kind-parity.mjs (mirrors
// scripts/check-definer-acl.mjs — run it after `pnpm db:push`). Keep the two in lockstep:
// when CANONICAL_SHAREABLE_KINDS below changes, the SQL CHECK and the script's expected set
// must change with it.

// The canonical, frozen set. Adding/removing a kind is a deliberate act that must touch this
// literal (a contract review point) AND the SQL CHECK AND the script's expected set.
const CANONICAL_SHAREABLE_KINDS = [
  "memory",
  "skill",
  "receipt",
  "tool",
  "context-source",
  "document",
  "fact",
  "integration",
  "mcp-connection"
] as const;

const CANONICAL_AUDIENCES = [
  "seat-private",
  "seat-crew",
  "project-shared",
  "workspace-shared"
] as const;
const CANONICAL_SHARING_MODES = ["private", "crew", "project", "workspace"] as const;

// Type-level exhaustiveness: if a value is ADDED to the ShareableResourceKind union without
// being added to CANONICAL_SHAREABLE_KINDS, `assertCanonicalCoversUnion` fails to compile
// (the missing member is not assignable). If a value is REMOVED from the union but left in
// the literal, `assertUnionCoversCanonical` fails to compile. Either drift breaks `pnpm
// typecheck` / `pnpm build` BEFORE the runtime assertions below ever run.
type CanonicalKind = (typeof CANONICAL_SHAREABLE_KINDS)[number];
type CanonicalAudience = (typeof CANONICAL_AUDIENCES)[number];
type CanonicalSharingMode = (typeof CANONICAL_SHARING_MODES)[number];

// eslint-disable-next-line @typescript-eslint/no-unused-vars
const _assertCanonicalCoversUnion: ShareableResourceKind extends CanonicalKind ? true : never = true;
// eslint-disable-next-line @typescript-eslint/no-unused-vars
const _assertUnionCoversCanonical: CanonicalKind extends ShareableResourceKind ? true : never = true;
// eslint-disable-next-line @typescript-eslint/no-unused-vars
const _assertCanonicalCoversAudience: ResourceAudience extends CanonicalAudience ? true : never = true;
// eslint-disable-next-line @typescript-eslint/no-unused-vars
const _assertAudienceCoversCanonical: CanonicalAudience extends ResourceAudience ? true : never = true;
// eslint-disable-next-line @typescript-eslint/no-unused-vars
const _assertCanonicalCoversSharingMode: SharingMode extends CanonicalSharingMode ? true : never = true;
// eslint-disable-next-line @typescript-eslint/no-unused-vars
const _assertSharingModeCoversCanonical: CanonicalSharingMode extends SharingMode ? true : never = true;

describe("sharing-kind consistency pin: ShareableResourceKind", () => {
  it("the runtime shareableResourceKinds array is exactly the canonical set (order-insensitive)", () => {
    expect([...shareableResourceKinds].sort()).toEqual([...CANONICAL_SHAREABLE_KINDS].sort());
  });

  it("has no duplicate entries in the runtime array", () => {
    expect(new Set(shareableResourceKinds).size).toBe(shareableResourceKinds.length);
  });

  it.each(CANONICAL_SHAREABLE_KINDS)("includes the canonical kind %s", (kind) => {
    expect(shareableResourceKinds).toContain(kind);
  });

  it("does not surface any kind outside the canonical set", () => {
    const stray = shareableResourceKinds.filter(
      (kind) => !(CANONICAL_SHAREABLE_KINDS as readonly string[]).includes(kind)
    );
    expect(stray, `unexpected ShareableResourceKind value(s): ${stray.join(", ")}`).toEqual([]);
  });

  it("keeps the kinds the live SQL resource_kind CHECK must also enumerate", () => {
    // Mirror of the set scripts/check-sharing-kind-parity.mjs compares against the live
    // pg_constraint. Pinned here so a TS-side edit that forgets the script/SQL is caught.
    expect([...CANONICAL_SHAREABLE_KINDS].sort()).toEqual([
      "context-source",
      "document",
      "fact",
      "integration",
      "mcp-connection",
      "memory",
      "receipt",
      "skill",
      "tool"
    ]);
  });
});

describe("sharing-kind consistency pin: ResourceAudience", () => {
  it("the runtime resourceAudiences array is exactly the canonical 4-mode ladder, in rank order", () => {
    // Order IS load-bearing here: it is the Private -> Crew -> Project -> Org rank ladder the
    // sharing-modes layer maps onto (audienceRank 0..3).
    expect(resourceAudiences).toEqual([...CANONICAL_AUDIENCES]);
  });

  it("has no duplicate entries", () => {
    expect(new Set(resourceAudiences).size).toBe(resourceAudiences.length);
  });
});

describe("sharing-kind consistency pin: SharingMode", () => {
  it("keeps the friendly mode vocabulary in Private -> Crew -> Project -> Org order", () => {
    expect(sharingModeValues).toEqual([...CANONICAL_SHARING_MODES]);
  });

  it("maps the 4 friendly modes 1:1 onto the ResourceAudience ladder", () => {
    expect(sharingModes).toEqual({
      private: "seat-private",
      crew: "seat-crew",
      project: "project-shared",
      workspace: "workspace-shared"
    });
    expect(sharingModeAudiences).toEqual([...CANONICAL_AUDIENCES]);
    expect(new Set(sharingModeAudiences).size).toBe(resourceAudiences.length);
  });

  it.each(CANONICAL_SHARING_MODES)("round-trips mode %s through its audience", (mode) => {
    expect(audienceToMode(modeToAudience(mode))).toBe(mode);
  });
});
