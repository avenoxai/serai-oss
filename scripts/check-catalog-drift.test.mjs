// Offline unit test for the PURE normalize + diff core of check-catalog-drift.mjs.
// Run: node --test scripts/check-catalog-drift.test.mjs
// Never touches a live DB/network — imports the exported pure functions only.

import { test } from "node:test";
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { mkdtempSync, rmSync, symlinkSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  normalizeExpr,
  normalizeCmd,
  normalizeRoles,
  normalizeEvents,
  normalizeTiming,
  normalizePolicy,
  normalizeTrigger,
  diffCatalog,
  diffEnumCatalog,
  parseMigrationEnums,
} from "./check-catalog-drift.mjs";

// ---- a small manifest fixture (subset of the real critical set) ----
const manifest = {
  policies: [
    {
      table: "tool_call_receipts",
      policy: "write receipts",
      expected: {
        roles: ["public"],
        cmd: "ALL",
        qual: "can_write_workspace(workspace_id)",
        with_check: "can_write_workspace(workspace_id)",
      },
    },
    {
      table: "workspaces",
      policy: "owner delete workspaces",
      expected: {
        roles: ["public"],
        cmd: "DELETE",
        qual: "auth.uid() = owner_id",
        with_check: null,
      },
    },
  ],
  triggers: [
    {
      table: "checkpoint_items",
      trigger: "checkpoint_items_delete_guard",
      expected: {
        timing: "BEFORE",
        events: ["DELETE"],
        table: "checkpoint_items",
        function: "reject_version_ledger_delete",
      },
    },
    {
      table: "tool_call_receipts",
      trigger: "tool_call_receipts_chain_guard",
      expected: {
        timing: "BEFORE",
        events: ["INSERT", "UPDATE"],
        table: "tool_call_receipts",
        function: "assert_tool_call_receipt_chain",
      },
    },
  ],
};

// A "clean" live catalog as the Supabase Management API SQL would return it.
// Note the deliberate cosmetic differences vs the manifest's declared form:
//  - qual rendered with table/schema qualifiers + extra whitespace + outer parens
//  - roles as a pg array text "{public}"
//  - events out of order, with extra spacing
function cleanLive() {
  return {
    policies: [
      {
        table: "tool_call_receipts",
        policy: "write receipts",
        roles: "{public}",
        cmd: "ALL",
        qual: "can_write_workspace( public.tool_call_receipts.workspace_id )",
        with_check: "(can_write_workspace(public.tool_call_receipts.workspace_id))",
      },
      {
        table: "workspaces",
        policy: "owner delete workspaces",
        roles: "{public}",
        cmd: "DELETE",
        qual: "(auth.uid() = workspaces.owner_id)",
        with_check: null,
      },
    ],
    triggers: [
      {
        table: "checkpoint_items",
        trigger: "checkpoint_items_delete_guard",
        timing: "BEFORE",
        events: ["DELETE"],
        function: "reject_version_ledger_delete",
      },
      {
        table: "tool_call_receipts",
        trigger: "tool_call_receipts_chain_guard",
        timing: "BEFORE",
        events: ["UPDATE", "INSERT"],
        function: "assert_tool_call_receipt_chain",
      },
    ],
  };
}

test("normalizeExpr: whitespace, case, schema/table qualifiers, outer parens", () => {
  assert.equal(
    normalizeExpr("CAN_WRITE_WORKSPACE(  public.tool_call_receipts.workspace_id )"),
    "can_write_workspace(workspace_id)",
  );
  assert.equal(
    normalizeExpr("(auth.uid() = workspaces.owner_id)"),
    "auth.uid() = owner_id",
  );
  assert.equal(normalizeExpr(null), "");
  assert.equal(normalizeExpr(undefined), "");
  // auth. qualifier is preserved (load-bearing)
  assert.match(normalizeExpr("auth.uid()"), /auth\.uid\(\)/);
});

test("normalizeCmd / normalizeRoles / events / timing canonicalize", () => {
  assert.equal(normalizeCmd("ALL"), "ALL");
  assert.equal(normalizeCmd("r"), "SELECT");
  assert.equal(normalizeCmd("delete"), "DELETE");
  assert.deepEqual(normalizeRoles("{authenticated,anon}"), ["anon", "authenticated"]);
  // A bare SQL keyword folds; catalog array elements are already resolved names.
  assert.deepEqual(normalizeRoles("PUBLIC"), ["public"]);
  assert.deepEqual(normalizeEvents(["UPDATE", "INSERT"]), ["INSERT", "UPDATE"]);
  assert.equal(normalizeTiming("before"), "BEFORE");
});

test("identical (modulo cosmetics) catalog -> NO diff", () => {
  const diffs = diffCatalog(manifest, cleanLive());
  assert.deepEqual(diffs, [], `unexpected diffs: ${JSON.stringify(diffs)}`);
});

test("no false positive on whitespace / keyword case / role order / event order", () => {
  const live = cleanLive();
  // mangle formatting only — semantics unchanged
  live.policies[0].qual = "CAN_WRITE_WORKSPACE(   workspace_id   )";
  live.policies[0].with_check = "Can_Write_Workspace(workspace_id)";
  live.policies[1].qual = "( AUTH.UID()  =  OWNER_ID )";
  live.policies[0].roles = "{public}";
  // reorder + re-case trigger events
  live.triggers[1].events = ["update", "insert"];
  live.triggers[1].timing = "Before";
  const diffs = diffCatalog(manifest, live);
  assert.deepEqual(diffs, [], `cosmetic change produced false positives: ${JSON.stringify(diffs)}`);
});

test("removed WORM trigger -> exactly one blocking 'missing' diff", () => {
  const live = cleanLive();
  // drop the checkpoint_items delete guard (WORM trigger removed)
  live.triggers = live.triggers.filter(
    (t) => t.trigger !== "checkpoint_items_delete_guard",
  );
  const diffs = diffCatalog(manifest, live);
  assert.equal(diffs.length, 1, `expected exactly one diff, got ${JSON.stringify(diffs)}`);
  assert.equal(diffs[0].severity, "block");
  assert.equal(diffs[0].reason, "missing");
  assert.equal(diffs[0].object, "trigger:checkpoint_items.checkpoint_items_delete_guard");
});

test("changed policy cmd -> exactly one blocking 'changed' diff", () => {
  const live = cleanLive();
  // attacker/regression widens a DELETE-only policy to ALL
  live.policies[1].cmd = "ALL";
  const diffs = diffCatalog(manifest, live);
  assert.equal(diffs.length, 1, `expected exactly one diff, got ${JSON.stringify(diffs)}`);
  assert.equal(diffs[0].severity, "block");
  assert.equal(diffs[0].reason, "changed");
  assert.equal(diffs[0].object, "rls_policy:workspaces.owner delete workspaces");
  assert.equal(diffs[0].expected.cmd, "DELETE");
  assert.equal(diffs[0].actual.cmd, "ALL");
});

test("normalizePolicy / normalizeTrigger produce stable comparable shapes", () => {
  const p = normalizePolicy(cleanLive().policies[0]);
  assert.deepEqual(p, {
    roles: ["public"],
    cmd: "ALL",
    qual: "can_write_workspace(workspace_id)",
    with_check: "can_write_workspace(workspace_id)",
  });
  const t = normalizeTrigger(cleanLive().triggers[1]);
  assert.deepEqual(t, {
    timing: "BEFORE",
    events: ["INSERT", "UPDATE"],
    table: "tool_call_receipts",
    function: "assert_tool_call_receipt_chain",
    functionSchema: "public",
  });
});

test("missing critical policy -> one blocking 'missing' diff", () => {
  const live = cleanLive();
  live.policies = live.policies.filter((p) => p.policy !== "write receipts");
  const diffs = diffCatalog(manifest, live);
  assert.equal(diffs.length, 1);
  assert.equal(diffs[0].reason, "missing");
  assert.equal(diffs[0].object, "rls_policy:tool_call_receipts.write receipts");
});

test("role identities preserve catalog case and PostgreSQL array quoting", () => {
  assert.deepEqual(normalizeRoles(["authenticated", "Authenticated", "authenticated"]), ["Authenticated", "authenticated"]);
  assert.deepEqual(normalizeRoles('{authenticated,"Authenticated","role,with,commas","role\\"quote","role\\\\slash"}'),
    ["Authenticated", "authenticated", 'role"quote', "role,with,commas", "role\\slash"]);
  assert.deepEqual(normalizeRoles('AUTHENTICATED, "Authenticated", "a""b"'), ['Authenticated', 'a"b', 'authenticated']);
  assert.deepEqual(normalizeRoles(["PUBLIC"]), ["PUBLIC"]);
});

test("policy comparison rejects added and replaced case-sensitive roles", () => {
  const intent = { policies: [{ table: "heads", policy: "read", expected: {
    roles: ["authenticated"], cmd: "SELECT", qual: "true"
  } }] };
  for (const roles of [["authenticated", "Authenticated"], ["Authenticated"], '{authenticated,"Authenticated"}']) {
    const diffs = diffCatalog(intent, { policies: [{ table: "heads", policy: "read", roles, cmd: "SELECT", qual: "true" }] });
    assert.equal(diffs.length, 1);
    assert.equal(diffs[0].reason, "changed");
  }
});

test("catalog keys preserve schema, table, policy and trigger identities", () => {
  for (const family of ["policies", "triggers"]) {
    const field = family === "policies" ? "policy" : "trigger";
    const expected = family === "policies" ? { roles: ["public"], qual: "true" }
      : { table: "heads", function: "guard", events: ["INSERT"], timing: "BEFORE" };
    const intent = { [family]: [{ table: "heads", [field]: "read", expected }] };
    for (const identity of [{ table: "Heads" }, { schema: "Public" }, { [field]: "Read" }]) {
      const diffs = diffCatalog(intent, { [family]: [{ ...expected, table: "heads", [field]: "read", ...identity }] });
      assert.equal(diffs.length, 1, JSON.stringify(identity));
      assert.equal(diffs[0].reason, "missing");
    }
  }
});

test("trigger targets and expressions preserve quoted identifier and literal identities", () => {
  assert.notDeepEqual(normalizeTrigger({ table: "Heads", function: "Guard" }), normalizeTrigger({ table: "heads", function: "guard" }));
  assert.notDeepEqual(normalizeTrigger({ table: "heads", function: "guard", functionSchema: "Public" }), normalizeTrigger({ table: "heads", function: "guard" }));
  assert.notDeepEqual(normalizeTrigger({ table: "public.heads", function: "guard()" }), normalizeTrigger({ table: "heads", function: "guard" }));
  for (const [actual, expected] of [
    ['"Auth".uid()', 'auth.uid()'], ['"Guard"(id)', 'guard(id)'],
    ['"Owner" = auth.uid()', '"owner" = auth.uid()'],
    ['"Public".guard(id)', 'public.guard(id)'], ['"Authz".guard(id)', 'authz.guard(id)'],
    ["kind = 'Owner'", "kind = 'owner'"], ["kind = 'a  b'", "kind = 'a b'"],
    [String.raw`kind = E'a\'Owner'`, String.raw`kind = E'a\'owner'`],
    ["kind = $value$Owner$value$", "kind = $value$owner$value$"]
  ]) assert.notEqual(normalizeExpr(actual), normalizeExpr(expected), actual);
});

test("catalog identity tuples do not collide on dots inside quoted names", () => {
  const expected = { roles: ["public"], qual: "true" };
  const intent = { policies: [{ schema: "Private", table: "heads", policy: "read", expected }] };
  assert.equal(diffCatalog(intent, { policies: [{ table: "Private.heads", policy: "read", ...expected }] })[0].reason, "missing");
});

test("enum SQL identifiers fold only when unquoted and retain quoted case", () => {
  const enums = parseMigrationEnums([{ version: "1", sql: `
    create type PUBLIC.state as enum ('ready');
    create type public."State" as enum ('Ready');
    create type "Public".state as enum ('private');
    alter type public."State" add value 'Done';
  ` }]);
  assert.deepEqual(enums.map((entry) => [entry.schema, entry.name, entry.values.map((value) => value.value)]),
    [["public", "state", ["ready"]], ["public", "State", ["Ready", "Done"]]]);
});

const enumIntent = parseMigrationEnums([
  {
    version: "20260521000200",
    sql: `
      -- ALTER TYPE ignored_comment ADD VALUE 'not-real';
      create type public.workflow_live_kind as enum ('session', 'tool_call');
    `,
  },
  {
    version: "20260730150000",
    sql: "alter type workflow_live_kind add value if not exists 'subagent';",
  },
]);

test("parseMigrationEnums collects CREATE and ALTER values with source versions", () => {
  assert.deepEqual(enumIntent, [
    {
      schema: "public",
      name: "workflow_live_kind",
      values: [
        { value: "session", versions: ["20260521000200"] },
        { value: "tool_call", versions: ["20260521000200"] },
        { value: "subagent", versions: ["20260730150000"] },
      ],
    },
  ]);
});

test("missing enum value from an unapplied migration is identified explicitly", () => {
  const diffs = diffEnumCatalog(
    enumIntent,
    [
      { schema: "public", name: "workflow_live_kind", value: "session" },
      { schema: "public", name: "workflow_live_kind", value: "tool_call" },
    ],
    ["20260521000200"],
  );

  assert.equal(diffs.length, 1);
  assert.equal(diffs[0].object, "pg_enum:public.workflow_live_kind.subagent");
  assert.equal(diffs[0].driftKind, "unapplied-migration");
  assert.match(diffs[0].fixHint, /UNAPPLIED migration 20260730150000/u);
});

test("missing enum value from an applied migration flags an in-place edit", () => {
  const diffs = diffEnumCatalog(
    enumIntent,
    [
      { schema: "public", name: "workflow_live_kind", value: "session" },
      { schema: "public", name: "workflow_live_kind", value: "tool_call" },
    ],
    ["20260521000200", "20260730150000"],
  );

  assert.equal(diffs.length, 1);
  assert.equal(diffs[0].driftKind, "applied-migration-mismatch");
  assert.match(diffs[0].fixHint, /in-place migration edit/u);
});

test("enum diff is symmetric and flags live-only values", () => {
  const diffs = diffEnumCatalog(
    enumIntent,
    [
      { schema: "public", name: "workflow_live_kind", value: "session" },
      { schema: "public", name: "workflow_live_kind", value: "tool_call" },
      { schema: "public", name: "workflow_live_kind", value: "subagent" },
      { schema: "public", name: "workflow_live_kind", value: "out_of_band" },
    ],
    ["20260521000200", "20260730150000"],
  );

  assert.equal(diffs.length, 1);
  assert.equal(diffs[0].reason, "live-only-value");
  assert.equal(diffs[0].driftKind, "live-only-catalog-drift");
});

test("enum diff blocks order-only drift using enumsortorder", () => {
  const diffs = diffEnumCatalog(
    enumIntent,
    [
      { schema: "public", name: "workflow_live_kind", value: "session", sort_order: 1 },
      { schema: "public", name: "workflow_live_kind", value: "tool_call", sort_order: 3 },
      { schema: "public", name: "workflow_live_kind", value: "subagent", sort_order: 2 },
    ],
    ["20260521000200", "20260730150000"],
  );

  assert.equal(diffs.length, 1, `expected order-only drift, got ${JSON.stringify(diffs)}`);
  assert.equal(diffs[0].reason, "order-mismatch");
  assert.deepEqual(diffs[0].expected, ["session", "tool_call", "subagent"]);
  assert.deepEqual(diffs[0].actual, ["session", "subagent", "tool_call"]);
});

test("parseMigrationEnums honors ADD VALUE BEFORE placement", () => {
  const intent = parseMigrationEnums([
    {
      version: "20260701000000",
      sql: "create type install_status as enum ('queued', 'installed', 'failed');",
    },
    {
      version: "20260716000100",
      sql: "alter type install_status add value if not exists 'installing' before 'installed';",
    },
  ]);

  assert.deepEqual(intent[0].values.map((entry) => entry.value), [
    "queued",
    "installing",
    "installed",
    "failed",
  ]);
});

// The entrypoint check compared argv[1] to this module's path as plain strings. Node resolves the
// module through symlinks and leaves argv[1] alone, so a checkout reached through a symlinked path
// made the comparison false and the guard exited 0 without checking anything.
test("check-catalog-drift.mjs still runs when the checkout is reached through a symlinked path", (t) => {
  const dir = mkdtempSync(join(tmpdir(), "catalog-drift-entry-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const link = join(dir, "scripts-link");
  try {
    symlinkSync(import.meta.dirname, link, "dir");
  } catch (error) {
    if (process.platform === "win32") return t.skip(`cannot create a directory symlink here: ${error.code}`);
    throw error;
  }
  // No credentials in the environment: the guard refuses before any request is made.
  const result = spawnSync(process.execPath, [join(link, "check-catalog-drift.mjs")], {
    encoding: "utf8",
    env: { PATH: process.env.PATH ?? "" }
  });
  assert.equal(result.status, 2, result.stderr);
  assert.match(result.stderr, /missing SUPABASE_PROJECT_REF \/ SUPABASE_ACCESS_TOKEN/u);
  assert.equal(result.stdout, "");
});
