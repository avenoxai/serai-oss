import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { mkdtempSync, rmSync, symlinkSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import {
  CANONICAL_KINDS,
  SHARING_TABLES,
  resourceKindLiterals,
  sharingKindParity
} from "./check-sharing-kind-parity.mjs";

const KINDS = [...CANONICAL_KINDS];

function anyList(values, cast = "text") {
  return `ARRAY[${values.map((value) => `'${value.replaceAll("'", "''")}'::${cast}`).join(", ")}]`;
}

// The form pg_get_constraintdef renders for a text column.
function kindCheck(values = KINDS) {
  return `CHECK ((resource_kind = ANY (${anyList(values)})))`;
}

function rows(defFor) {
  return SHARING_TABLES.map((table) => ({
    table_name: table,
    constraint_name: `${table}_resource_kind_check`,
    def: defFor(table)
  }));
}

function read(def) {
  const { kinds, unreadable, mentions } = resourceKindLiterals(def);
  return { kinds: [...kinds], unreadable, mentions };
}

test("reads the canonical kinds from the rendered text-column CHECK", () => {
  assert.deepEqual(read(kindCheck()), { kinds: KINDS, unreadable: [], mentions: 1 });
  assert.deepEqual(sharingKindParity(rows(() => kindCheck())), { violations: [], tablesWithoutCheck: [] });
});

test("does not report another column's values as sharing kinds", () => {
  const status = "(status = ANY (ARRAY['active'::text, 'revoked'::text, 'expired'::text]))";
  const audience =
    "((audience = 'seat-private'::text) AND (seat_owner_id IS NOT NULL)) OR (audience = 'workspace-shared'::text)";
  for (const def of [
    `CHECK ((${status} AND (resource_kind = ANY (${anyList(KINDS)}))))`,
    `CHECK (((resource_kind = ANY (${anyList(KINDS)})) AND (${audience})))`,
    `CHECK ((note <> 'resource_kind'::text) AND (resource_kind = ANY (${anyList(KINDS)})))`
  ]) {
    assert.deepEqual(read(def), { kinds: KINDS, unreadable: [], mentions: 1 }, def);
    assert.deepEqual(sharingKindParity(rows(() => def)), { violations: [], tablesWithoutCheck: [] }, def);
  }
});

test("reads the varchar rendering, IN lists, single equality, quoted identifiers and escaped quotes", () => {
  assert.deepEqual(
    read(`CHECK (((resource_kind)::text = ANY ((${anyList(["memory", "skill"], "character varying")})::text[])))`).kinds,
    ["memory", "skill"]
  );
  assert.deepEqual(
    read("CHECK ((resource_kind IN ('memory'::text, 'skill'::text)) AND (audience IN ('seat-private'::text)))").kinds,
    ["memory", "skill"]
  );
  assert.deepEqual(read("CHECK ((resource_kind = 'memory'::text))"), { kinds: ["memory"], unreadable: [], mentions: 1 });
  assert.deepEqual(read(`CHECK (("resource_kind" = ANY (${anyList(["it's", "tool"])})))`).kinds, ["it's", "tool"]);
});

test("still reports a kind missing from or added to the resource_kind list, per constraint", () => {
  const stale = KINDS.filter((kind) => kind !== "document");
  const result = sharingKindParity(
    rows((table) =>
      table === "resource_promotions"
        ? kindCheck(stale)
        : table === "resource_contributors"
          ? kindCheck([...KINDS, "Memory"])
          : kindCheck()
    )
  );
  assert.deepEqual(result, {
    violations: [
      {
        table: "resource_promotions",
        constraint: "resource_promotions_resource_kind_check",
        missing: ["document"],
        extra: [],
        unreadable: []
      },
      {
        table: "resource_contributors",
        constraint: "resource_contributors_resource_kind_check",
        missing: [],
        extra: ["Memory"],
        unreadable: []
      }
    ],
    tablesWithoutCheck: []
  });
});

test("a second resource_kind comparison cannot widen the set unseen", () => {
  const widened = `CHECK (((resource_kind = ANY (${anyList(KINDS)})) OR (resource_kind = 'bogus'::text)))`;
  assert.deepEqual(read(widened).kinds, [...KINDS, "bogus"]);
  const [violation] = sharingKindParity(rows(() => widened)).violations;
  assert.deepEqual(violation.extra, ["bogus"]);
});

test("fails closed on a resource_kind reference it cannot read in full", () => {
  const cases = [
    [`CHECK (((resource_kind = ANY (${anyList(KINDS)})) OR (resource_kind ~~ 'x%'::text)))`, /1 of 2 resource_kind reference\(s\) are not a plain value list/u],
    [`CHECK ((resource_kind <> ALL (${anyList(["receipt"])})))`, /1 of 1 resource_kind reference/u],
    [`CHECK ((NOT (resource_kind = ANY (${anyList(KINDS)}))))`, /value list is negated/u],
    [`CHECK ((resource_kind = ANY (ARRAY['memory'::text, other_column])))`, /non-literal value in the resource_kind list: other_column/u],
    [`CHECK ((lower(resource_kind) = ANY (${anyList(KINDS)})))`, /1 of 1 resource_kind reference/u]
  ];
  for (const [def, reason] of cases) {
    const { unreadable } = resourceKindLiterals(def);
    assert.ok(unreadable.some((entry) => reason.test(entry)), `${def} -> ${JSON.stringify(unreadable)}`);
    const { violations } = sharingKindParity(rows(() => def));
    assert.equal(violations.length, SHARING_TABLES.length, def);
    assert.equal(violations[0].constraint, `${SHARING_TABLES[0]}_resource_kind_check`);
  }
});

test("fails closed when a boolean test is applied to a resource_kind value list", () => {
  const inList = KINDS.map((kind) => `'${kind}'::text`).join(", ");
  const varchar = `(resource_kind)::text = ANY ((${anyList(KINDS, "character varying")})::text[])`;
  for (const def of [
    `CHECK (((resource_kind = ANY (${anyList(KINDS)})) IS NOT TRUE))`,
    `CHECK (((resource_kind = ANY (${anyList(KINDS)})) = false))`,
    `CHECK (((resource_kind = ANY (${anyList(KINDS)})) IS FALSE))`,
    `CHECK (((resource_kind = ANY (${anyList(KINDS)})) <> true))`,
    `CHECK (((resource_kind = ANY (${anyList(KINDS)})) != true))`,
    `CHECK (((resource_kind = ANY (${anyList(KINDS)})) IS DISTINCT FROM true))`,
    `CHECK (((resource_kind = ANY (${anyList(KINDS)}))=FALSE))`,
    `CHECK (((resource_kind = ANY (${anyList(KINDS)})) < true))`,
    `CHECK (((resource_kind = ANY (${anyList(KINDS)})) <= false))`,
    `CHECK (((resource_kind = ANY (${anyList(KINDS)})) > false))`,
    `CHECK (((resource_kind = ANY (${anyList(KINDS)})) IN (false)))`,
    `CHECK (((resource_kind = ANY (${anyList(KINDS)})) NOT IN (true)))`,
    `CHECK (((resource_kind = ANY (${anyList(KINDS)})) BETWEEN false AND false))`,
    `CHECK (((resource_kind = ANY (${anyList(KINDS)})) not between true and true))`,
    `CHECK (((resource_kind = ANY (${anyList(KINDS)})) is not true))`,
    // Not an inversion, but not a plain list either: refused rather than evaluated.
    `CHECK (((resource_kind = ANY (${anyList(KINDS)})) IS TRUE))`,
    `CHECK (((resource_kind IN (${inList})) = false))`,
    `CHECK (resource_kind IN (${inList}) IS NOT TRUE)`,
    `CHECK (((${varchar}) = false))`,
    `CHECK (((${varchar}) IS NOT TRUE))`
  ]) {
    assert.deepEqual(read(def), {
      kinds: KINDS,
      unreadable: ["a boolean test is applied to the resource_kind value list"],
      mentions: 1
    }, def);
    const { violations, tablesWithoutCheck } = sharingKindParity(rows(() => def));
    assert.equal(violations.length, SHARING_TABLES.length, def);
    assert.deepEqual(tablesWithoutCheck, [], def);
    for (const violation of violations) {
      assert.deepEqual(violation.unreadable, ["a boolean test is applied to the resource_kind value list"], def);
    }
  }

  const single = "CHECK (((resource_kind = 'memory'::text) = false))";
  assert.deepEqual(read(single), {
    kinds: ["memory"],
    unreadable: ["a boolean test is applied to the resource_kind value list"],
    mentions: 1
  });
});

test("a boolean test on another predicate does not make the value list unreadable", () => {
  const list = `(resource_kind = ANY (${anyList(KINDS)}))`;
  const varchar = `((resource_kind)::text = ANY ((${anyList(KINDS, "character varying")})::text[]))`;
  for (const def of [
    `CHECK ((${list} AND (seat_owner_id IS NOT NULL)))`,
    `CHECK ((${list} AND ((archived = false) IS NOT TRUE)))`,
    `CHECK ((${list} AND (status = 'active'::text)))`,
    `CHECK (((revoked IS NOT TRUE) AND ${list}))`,
    `CHECK ((${list} OR (legacy = false)))`,
    `CHECK ((${varchar} AND (status <> 'revoked'::text)))`,
    // What pg_get_constraintdef appends to an unvalidated or non-inherited constraint is not a test.
    `CHECK ((resource_kind = ANY (${anyList(KINDS)}))) NOT VALID`,
    `CHECK ((resource_kind = ANY (${anyList(KINDS)}))) NO INHERIT`,
    `CHECK ((${list} AND (audience IN ('team'::text, 'public'::text))))`,
    `CHECK ((${list} AND (priority < 3)))`,
    // Unparenthesized: the cast must not be read as running on into the next comparison.
    "CHECK (resource_kind = 'memory'::text OR resource_kind = 'skill'::text)",
    "CHECK (resource_kind = 'memory'::character varying OR resource_kind = 'skill'::character varying)",
    `CHECK ((resource_kind = ANY (${anyList([...KINDS.slice(0, -1), "IS NOT TRUE"])})))`
  ]) {
    assert.deepEqual(read(def).unreadable, [], def);
  }
});

test("a constraint that only contains the text is not a resource_kind CHECK", () => {
  for (const def of [
    "CHECK ((note <> 'resource_kind'::text))",
    "CHECK ((old_resource_kind_v1 = ANY (ARRAY['memory'::text])))",
    null
  ]) {
    assert.equal(resourceKindLiterals(def).mentions, 0);
  }
  // Such a row neither satisfies "the table has a CHECK" nor hides a table that has none.
  const result = sharingKindParity([
    ...rows(() => kindCheck()).slice(1),
    { table_name: SHARING_TABLES[0], constraint_name: "note_check", def: "CHECK ((note <> 'resource_kind'::text))" }
  ]);
  assert.deepEqual(result, { violations: [], tablesWithoutCheck: [SHARING_TABLES[0]] });
  assert.deepEqual(sharingKindParity([]), { violations: [], tablesWithoutCheck: [...SHARING_TABLES] });
});

test("importing the module runs nothing; running it without configuration exits 2", () => {
  const result = spawnSync(process.execPath, [join(import.meta.dirname, "check-sharing-kind-parity.mjs")], {
    encoding: "utf8",
    env: { PATH: process.env.PATH ?? "" }
  });
  assert.equal(result.status, 2);
  assert.match(result.stderr, /missing SUPABASE_PROJECT_REF \/ SUPABASE_ACCESS_TOKEN/u);
  assert.equal(result.stdout, "");
});

test("still runs when the checkout is reached through a symlinked path", (t) => {
  const dir = mkdtempSync(join(tmpdir(), "sharing-kind-parity-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const link = join(dir, "scripts-link");
  try {
    symlinkSync(import.meta.dirname, link, "dir");
  } catch (error) {
    if (process.platform === "win32") return t.skip(`cannot create a directory symlink here: ${error.code}`);
    throw error;
  }
  const result = spawnSync(process.execPath, [join(link, "check-sharing-kind-parity.mjs")], {
    encoding: "utf8",
    env: { PATH: process.env.PATH ?? "" }
  });
  // Exit 0 with no output would mean the entrypoint check skipped the guard entirely.
  assert.equal(result.status, 2);
  assert.match(result.stderr, /missing SUPABASE_PROJECT_REF \/ SUPABASE_ACCESS_TOKEN/u);
});
