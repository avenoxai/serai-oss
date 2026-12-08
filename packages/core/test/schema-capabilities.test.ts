import { existsSync } from "node:fs";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { afterEach, beforeEach, describe, expect, it } from "vitest";

import {
  SCHEMA_CAPABILITIES,
  detectSchemaCapability,
  detectSchemaCapabilities,
  isSchemaCapabilityAbsentError,
  isSchemaCapabilityPresent,
  markSchemaCapability,
  resetSchemaCapabilities,
  schemaCapabilityState,
  schemaCapabilityCompatibility,
  shouldAttemptSchemaCapability,
  supabaseSchemaCompatibility,
  noteResourceVersionCasRejection,
  type SchemaCapabilityDefinition,
  type SchemaCapabilityName
} from "../src/supabase/schema-capabilities.js";

const migrationsDir = fileURLToPath(new URL("../../../supabase/migrations/", import.meta.url));

/** The shape `ctx.upsert` throws: the PostgREST code is lost, only the message survives. */
function rewrappedUpsertError(table: string, message: string): Error {
  return new Error(`${table} upsert failed: ${message}`);
}

/** The shape a raw PostgREST/Supabase result error carries. */
function postgrestError(code: string, message: string): Error & { code: string } {
  return Object.assign(new Error(message), { code });
}

beforeEach(() => {
  resetSchemaCapabilities();
});

afterEach(() => {
  resetSchemaCapabilities();
});

describe("SCHEMA_CAPABILITIES registry", () => {
  const names = Object.keys(SCHEMA_CAPABILITIES) as SchemaCapabilityName[];

  it("registers every capability against a migration file that exists on disk", () => {
    expect(names.length).toBeGreaterThan(0);
    for (const name of names) {
      const definition: SchemaCapabilityDefinition = SCHEMA_CAPABILITIES[name];
      expect(
        existsSync(join(migrationsDir, definition.migration)),
        `${name} names a migration that is not checked in: ${definition.migration}`
      ).toBe(true);
    }
  });

  // Coverage, not a snapshot: an equality pin here went red on every capability a later lane
  // registered, which is a rot signal rather than a contract breach. What must hold is that each
  // forward-only migration whose code shipped early is represented.
  it("covers all five autoskill-0912 W1 migrations", () => {
    const migrations = new Set<string>(names.map((name) => SCHEMA_CAPABILITIES[name].migration));
    for (const migration of [
      "20260912000100_skill_sync_state_per_install.sql",
      "20260912000200_skill_sync_state_content_sha_v2.sql",
      "20260912000300_skill_support_files_content.sql",
      "20260912000400_atomic_resource_version_cas.sql",
      "20260912000500_skill_attribution_evidence_hint_offer.sql"
    ]) {
      expect(migrations.has(migration), `no capability covers ${migration}`).toBe(true);
    }
  });

  // REV-L5 B1: the context-exposure insert is the context-frame hot path and is enqueued without
  // `nonFatal`, so an unguarded reference to a pre-apply column poisons the next flush().
  it("covers the context-exposure citation-use column", () => {
    const definition: SchemaCapabilityDefinition = SCHEMA_CAPABILITIES["context_exposures.used_at"];
    expect(definition.migration).toBe("20260921000200_context_exposure_citation_use.sql");
    expect(definition.allTokens).toEqual(["context_exposures", "used_at"]);
    // Attribution is conjunctive, so an unrelated missing column on the same table must not
    // degrade this capability, and `used_at` on another table must not either.
    expect(isSchemaCapabilityAbsentError("context_exposures.used_at", {
      code: "PGRST204",
      message: "Could not find the 'used_at' column of 'context_exposures' in the schema cache"
    })).toBe(true);
    expect(isSchemaCapabilityAbsentError("context_exposures.used_at", {
      code: "PGRST204",
      message: "Could not find the 'drop_reason' column of 'context_exposures' in the schema cache"
    })).toBe(false);
    expect(isSchemaCapabilityAbsentError("context_exposures.used_at", {
      code: "PGRST204",
      message: "Could not find the 'used_at' column of 'retrieval_usage_records' in the schema cache"
    })).toBe(false);
    // A real 23505 on the natural key is not a missing column.
    expect(isSchemaCapabilityAbsentError("context_exposures.used_at", {
      code: "23505",
      message: "duplicate key value violates unique constraint \"context_exposures_receipt_item_unique_idx\" (used_at)"
    })).toBe(false);
  });

  it("gives every capability at least one attribution token and a purpose", () => {
    for (const name of names) {
      // Widened on purpose: `SCHEMA_CAPABILITIES` is `as const`, so indexing it yields a union of
      // literal shapes in which the optional `allTokens` is absent from the members that omit it.
      const definition: SchemaCapabilityDefinition = SCHEMA_CAPABILITIES[name];
      expect(definition.tokens.length, `${name} needs an attribution token`).toBeGreaterThan(0);
      for (const token of definition.tokens) expect(token.length).toBeGreaterThan(3);
      expect(definition.purpose.length).toBeGreaterThan(10);
      // An `allTokens` list that does not include its own `tokens` would be unreachable.
      const all: readonly string[] = definition.allTokens ?? [];
      for (const token of all) expect(token.length).toBeGreaterThan(3);
      if (all.length > 0) {
        expect(definition.tokens.some((token) => all.includes(token))).toBe(true);
      }
    }
  });
});

describe("isSchemaCapabilityAbsentError", () => {
  it.each([
    [
      "skill_sync_state.enrollment_id" as const,
      rewrappedUpsertError(
        "skill_sync_state",
        "Could not find the 'enrollment_id' column of 'skill_sync_state' in the schema cache"
      )
    ],
    [
      "skill_sync_state.content_sha_v2" as const,
      rewrappedUpsertError("skill_sync_state", 'column "content_sha_v2" of relation "skill_sync_state" does not exist')
    ],
    [
      "skill_sync_state.retired-local" as const,
      rewrappedUpsertError(
        "skill_sync_state",
        'new row for relation "skill_sync_state" violates check constraint "skill_sync_state_status_check"'
      )
    ],
    [
      "skill_support_files.content" as const,
      rewrappedUpsertError(
        "skill_support_files",
        "Could not find the 'content' column of 'skill_support_files' in the schema cache"
      )
    ],
    [
      "append_resource_version_atomic.p_expected_parent_version" as const,
      postgrestError(
        "PGRST202",
        "Could not find the function public.append_resource_version_atomic(p_expected_parent_version, p_id) in the schema cache"
      )
    ],
    [
      "skill_attribution_evidence_class.hint_offer" as const,
      postgrestError("22P02", 'invalid input value for enum skill_attribution_evidence_class: "hint_offer"')
    ]
  ])("classifies the unapplied-schema error for %s", (name, error) => {
    expect(isSchemaCapabilityAbsentError(name, error)).toBe(true);
  });

  it.each([
    ["PGRST202", "Could not find the function public.append_resource_version_atomic_helper(p_expected_parent_version) in the schema cache"],
    ["42883", "function public.append_resource_version_atomic_helper(integer) does not exist"],
    ["42703", 'column "p_expected_parent_version" does not exist'],
    ["PGRST204", "Could not find the 'p_expected_parent_version' column in the schema cache"],
    ["42501", "permission denied for function public.append_resource_version_atomic in the schema cache"],
    ["PGRST202", "Could not find the function other_schema.append_resource_version_atomic(p_expected_parent_version) in the schema cache"]
  ])("does not infer CAS absence from a different object or denied call (%s: %s)", (code, message) => {
    expect(isSchemaCapabilityAbsentError(
      "append_resource_version_atomic.p_expected_parent_version", postgrestError(code!, message!)
    )).toBe(false);
  });

  it.each([
    postgrestError("42883", "function public.append_resource_version_atomic(integer) does not exist"),
    new Error("Could not find the function public.append_resource_version_atomic(p_expected_parent_version) in the schema cache")
  ])("recognizes an exact missing CAS function with native or wrapped errors", (error) => {
    expect(isSchemaCapabilityAbsentError("append_resource_version_atomic.p_expected_parent_version", error)).toBe(true);
  });

  it("requires EVERY allToken when one token alone is not specific enough", () => {
    // The table name alone must not attribute an unrelated missing column to the content column.
    expect(
      isSchemaCapabilityAbsentError(
        "skill_support_files.content",
        rewrappedUpsertError(
          "skill_support_files",
          'column "source_hash" of relation "skill_support_files" does not exist'
        )
      )
    ).toBe(false);
    // Both spellings Postgres and PostgREST actually produce carry both tokens.
    for (const message of [
      "Could not find the 'content' column of 'skill_support_files' in the schema cache",
      'column "content" of relation "skill_support_files" does not exist'
    ]) {
      expect(
        isSchemaCapabilityAbsentError("skill_support_files.content", rewrappedUpsertError("skill_support_files", message))
      ).toBe(true);
    }
  });

  it("requires the error to name the capability, not just to look schema-shaped", () => {
    const unrelated = rewrappedUpsertError(
      "skill_sync_state",
      'column "some_other_column" of relation "skill_sync_state" does not exist'
    );
    expect(isSchemaCapabilityAbsentError("skill_sync_state.enrollment_id", unrelated)).toBe(false);
    expect(isSchemaCapabilityAbsentError("skill_sync_state.content_sha_v2", unrelated)).toBe(false);
  });

  it("requires a missing-schema signal, not just the capability's name", () => {
    const permissionDenied = rewrappedUpsertError(
      "skill_sync_state",
      "permission denied for column enrollment_id"
    );
    expect(isSchemaCapabilityAbsentError("skill_sync_state.enrollment_id", permissionDenied)).toBe(false);
  });

  it("does not read a legacy-index uniqueness collision as a missing column", () => {
    const collision = rewrappedUpsertError(
      "skill_sync_state",
      'duplicate key value violates unique constraint "skill_sync_state_surface_root_slug_idx"'
    );
    expect(isSchemaCapabilityAbsentError("skill_sync_state.enrollment_id", collision)).toBe(false);
  });

  it("does not read a foreign check violation as the missing status value", () => {
    const otherCheck = rewrappedUpsertError(
      "skill_sync_state",
      'new row for relation "skill_sync_state" violates check constraint "skill_sync_state_scope_check"'
    );
    expect(isSchemaCapabilityAbsentError("skill_sync_state.retired-local", otherCheck)).toBe(false);
  });

  it.each([undefined, null, "boom", 42])("never classifies the non-error value %s", (value) => {
    expect(isSchemaCapabilityAbsentError("skill_sync_state.enrollment_id", value)).toBe(false);
  });
});

describe("detectSchemaCapability", () => {
  const NAME: SchemaCapabilityName = "skill_sync_state.enrollment_id";
  const absent = () =>
    rewrappedUpsertError(
      "skill_sync_state",
      "Could not find the 'enrollment_id' column of 'skill_sync_state' in the schema cache"
    );

  it("takes the wide path and records the capability present", async () => {
    let wideCalls = 0;
    let legacyCalls = 0;
    const value = await detectSchemaCapability(NAME, {
      wide: async () => {
        wideCalls += 1;
        return "wide";
      },
      legacy: async () => {
        legacyCalls += 1;
        return "legacy";
      }
    });
    expect(value).toBe("wide");
    expect(wideCalls).toBe(1);
    expect(legacyCalls).toBe(0);
    expect(schemaCapabilityState(NAME)).toBe("present");
    expect(isSchemaCapabilityPresent(NAME)).toBe(true);
  });

  it("falls back to the legacy write once, then never attempts the wide shape again", async () => {
    let wideCalls = 0;
    let legacyCalls = 0;
    const attempt = {
      wide: async () => {
        wideCalls += 1;
        throw absent();
      },
      legacy: async () => {
        legacyCalls += 1;
        return "legacy";
      }
    };

    expect(await detectSchemaCapability(NAME, attempt)).toBe("legacy");
    expect(wideCalls).toBe(1);
    expect(legacyCalls).toBe(1);
    expect(schemaCapabilityState(NAME)).toBe("absent");
    expect(isSchemaCapabilityPresent(NAME)).toBe(false);

    expect(await detectSchemaCapability(NAME, attempt)).toBe("legacy");
    expect(await detectSchemaCapability(NAME, attempt)).toBe("legacy");
    // The whole point of the memo: three calls, exactly one wide attempt.
    expect(wideCalls).toBe(1);
    expect(legacyCalls).toBe(3);
  });

  it("caches per capability, so one absent column does not degrade the others", async () => {
    await detectSchemaCapability(NAME, { wide: async () => { throw absent(); }, legacy: async () => "legacy" });
    expect(isSchemaCapabilityPresent(NAME)).toBe(false);
    expect(schemaCapabilityState("skill_sync_state.content_sha_v2")).toBe("unknown");
    expect(shouldAttemptSchemaCapability("skill_sync_state.content_sha_v2")).toBe(true);
    expect(schemaCapabilityState("append_resource_version_atomic.p_expected_parent_version")).toBe("unknown");
  });

  it("propagates an unknown failure instead of silently degrading", async () => {
    let legacyCalls = 0;
    await expect(
      detectSchemaCapability(NAME, {
        wide: async () => {
          throw new Error("skill_sync_state upsert failed: permission denied for table skill_sync_state");
        },
        legacy: async () => {
          legacyCalls += 1;
          return "legacy";
        }
      })
    ).rejects.toThrow(/permission denied/);
    expect(legacyCalls).toBe(0);
    expect(schemaCapabilityState(NAME)).toBe("unknown");
    expect(isSchemaCapabilityPresent(NAME)).toBe(false);
    // Optional enrichment may still probe, without advertising unobserved presence.
    expect(shouldAttemptSchemaCapability(NAME)).toBe(true);
  });

  it("propagates a legacy-path failure verbatim", async () => {
    await expect(
      detectSchemaCapability(NAME, {
        wide: async () => { throw absent(); },
        legacy: async () => { throw new Error("skill_sync_state upsert failed: connection terminated"); }
      })
    ).rejects.toThrow(/connection terminated/);
    expect(schemaCapabilityState(NAME)).toBe("absent");
  });

  it("reports unknown presence and enforcement before any probe runs", () => {
    for (const name of Object.keys(SCHEMA_CAPABILITIES) as SchemaCapabilityName[]) {
      expect(schemaCapabilityState(name)).toBe("unknown");
      expect(isSchemaCapabilityPresent(name)).toBe(false);
      expect(shouldAttemptSchemaCapability(name)).toBe(true);
      expect(schemaCapabilityCompatibility(name)).toMatchObject({ presence: "unknown", enforcement: "unknown" });
    }
  });

  it("honours an explicitly marked state", async () => {
    markSchemaCapability(NAME, "absent");
    let wideCalls = 0;
    const value = await detectSchemaCapability(NAME, {
      wide: async () => {
        wideCalls += 1;
        return "wide";
      },
      legacy: async () => "legacy"
    });
    expect(value).toBe("legacy");
    expect(wideCalls).toBe(0);

    markSchemaCapability(NAME, "present");
    expect(isSchemaCapabilityPresent(NAME)).toBe(true);
  });

  it("isolates schema observations between clients and from the unscoped legacy observer", async () => {
    const oldClient = {};
    const currentClient = {};
    await detectSchemaCapability(NAME, { wide: async () => { throw absent(); }, legacy: async () => "legacy" }, oldClient);
    expect(schemaCapabilityState(NAME, oldClient)).toBe("absent");
    expect(schemaCapabilityState(NAME, currentClient)).toBe("unknown");
    expect(schemaCapabilityState(NAME)).toBe("unknown");
    await detectSchemaCapability(NAME, { wide: async () => "wide", legacy: async () => "legacy" }, currentClient);
    expect(schemaCapabilityState(NAME, currentClient)).toBe("present");
    expect(schemaCapabilityState(NAME, oldClient)).toBe("absent");
    expect(schemaCapabilityCompatibility(NAME, currentClient).enforcement).toBe("unknown");
  });

  it("does not learn unexercised capability presence from a successful multi-capability write", async () => {
    const client = {};
    await detectSchemaCapabilities([NAME, "skill_sync_state.content_sha_v2"], async () => undefined, client);
    expect(schemaCapabilityState(NAME, client)).toBe("unknown");
    expect(schemaCapabilityState("skill_sync_state.content_sha_v2", client)).toBe("unknown");
  });

  it("keeps one CAS rejection distinct from current-catalog enforcement proof", () => {
    const client = {};
    noteResourceVersionCasRejection(client);
    const report = supabaseSchemaCompatibility(client);
    expect(report.resourceVersionCas).toMatchObject({ presence: "present", enforcement: "unknown" });
    expect(report.resourceVersionCas.evidence).toContainEqual(expect.objectContaining({
      class: "supabase-enforcement", state: "observed", scope: "one-rpc-rejection"
    }));
    expect(report.resourceVersionCas.evidence).toContainEqual(expect.objectContaining({
      class: "supabase-enforcement", state: "unknown", scope: "current-catalog"
    }));
    resetSchemaCapabilities();
    expect(supabaseSchemaCompatibility(client).resourceVersionCas.presence).toBe("unknown");
  });
});
