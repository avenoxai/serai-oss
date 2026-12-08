import { createHash, randomUUID } from "node:crypto";
import { readdirSync, readFileSync } from "node:fs";
import { createClient, type SupabaseClient } from "@supabase/supabase-js";
import { afterAll, beforeAll, describe, expect, it } from "vitest";

import {
  createOwnerApiKeyOnStore,
  generateOwnerApiKey,
  hashOwnerApiKey,
  listOwnerApiKeys,
  markOwnerApiKeyUsedOnStore,
  OWNER_API_KEY_PREFIX,
  previewOwnerApiKey,
  resolveOwnerApiKey,
  revokeOwnerApiKeyOnStore
} from "../src/owner-api-keys.js";
import { createDemoDataset } from "../src/fixtures.js";
import { InMemoryHubStore } from "../src/store.js";
import {
  createSupabaseTestClient,
  expectSupabaseOk,
  hasDisposableSupabaseEnv
} from "./helpers/live-supabase.js";

// Regression guard for a SQL/JS mismatch that demo-mode tests can't catch: the
// owner_api_keys.key_preview CHECK constraint must accept exactly what
// previewOwnerApiKey() emits. The original migration over-escaped the regex
// ('\\.\\.\\.'), so under standard_conforming_strings=on every real insert failed
// with "violates check constraint owner_api_keys_preview_shape". This reads the
// EFFECTIVE constraint regex straight from the migrations and checks app output
// against it — it fails if the SQL constraint and the app preview ever diverge.
describe("owner_api_keys preview-shape constraint matches previewOwnerApiKey", () => {
  function effectivePreviewConstraintRegex(): RegExp {
    const dir = new URL("../../../supabase/migrations/", import.meta.url);
    const files = readdirSync(dir).filter((f) => f.endsWith(".sql")).sort();
    let pattern: string | undefined;
    for (const file of files) {
      const sql = readFileSync(new URL(file, dir), "utf8");
      // Capture the LAST definition across migrations (drop+recreate wins).
      const matches = sql.match(/key_preview\s*~\s*'([^']*)'/g);
      if (matches?.length) {
        const last = matches[matches.length - 1]!;
        pattern = last.match(/key_preview\s*~\s*'([^']*)'/)![1];
      }
    }
    if (!pattern) throw new Error("no key_preview ~ '...' constraint found in migrations");
    // The SQL string literal content (standard_conforming_strings=on) is the
    // literal regex text; for this simple POSIX pattern it is JS-RegExp compatible.
    return new RegExp(pattern);
  }

  it("accepts a freshly generated preview (real format, not a phantom)", () => {
    const re = effectivePreviewConstraintRegex();
    for (let i = 0; i < 25; i += 1) {
      const preview = previewOwnerApiKey(generateOwnerApiKey());
      expect(preview, `${preview} must satisfy ${re}`).toMatch(re);
    }
  });

  it("previewOwnerApiKey emits the canonical serai_pat_...XXXXXX shape", () => {
    expect(previewOwnerApiKey(`${OWNER_API_KEY_PREFIX}abcdefghij`)).toBe("serai_pat_...efghij");
    expect(previewOwnerApiKey(generateOwnerApiKey())).toMatch(/^serai_pat_\.\.\.[A-Za-z0-9_-]{6}$/);
  });
});

const OWNER = "user_avenox";
const OTHER_OWNER = "user_reader";
const RAW_KEY = `${OWNER_API_KEY_PREFIX}FAKE_TEST_TOKEN_xxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxA`;
const RAW_KEY_B = `${OWNER_API_KEY_PREFIX}FAKE_TEST_TOKEN_xxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxB`;

function store() {
  return new InMemoryHubStore(createDemoDataset());
}

describe("owner API keys", () => {
  it("creates a show-once key record with only a hash and preview at rest", () => {
    const hub = store();
    const created = createOwnerApiKeyOnStore(hub, {
      ownerId: OWNER,
      label: "Main automation",
      rawKey: RAW_KEY,
      now: new Date("2026-06-08T12:00:00.000Z")
    });

    expect(created.rawKey).toBe(RAW_KEY);
    expect(created.key.keyHash).toBe(hashOwnerApiKey(RAW_KEY));
    expect(created.key.keyPreview).toBe(`${OWNER_API_KEY_PREFIX}...xxxxxA`);
    expect(JSON.stringify(hub.snapshot().ownerApiKeys)).not.toContain(RAW_KEY);
    expect(resolveOwnerApiKey(hub.snapshot(), RAW_KEY).ownerId).toBe(OWNER);
  });

  it("lists only keys for the requested owner in newest-first order", () => {
    const hub = store();
    const older = createOwnerApiKeyOnStore(hub, {
      ownerId: OWNER,
      label: "Older",
      rawKey: RAW_KEY,
      now: new Date("2026-06-08T10:00:00.000Z")
    }).key;
    const newer = createOwnerApiKeyOnStore(hub, {
      ownerId: OWNER,
      label: "Newer",
      rawKey: RAW_KEY_B,
      now: new Date("2026-06-08T11:00:00.000Z")
    }).key;
    createOwnerApiKeyOnStore(hub, {
      ownerId: OTHER_OWNER,
      label: "Other owner",
      rawKey: `${OWNER_API_KEY_PREFIX}FAKE_TEST_TOKEN_xxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxC`,
      now: new Date("2026-06-08T12:00:00.000Z")
    });

    expect(listOwnerApiKeys(hub.snapshot(), OWNER).map((key) => key.id)).toEqual([newer.id, older.id]);
  });

  it("rejects duplicate raw keys before store-specific persistence", () => {
    const hub = store();
    createOwnerApiKeyOnStore(hub, { ownerId: OWNER, label: "First", rawKey: RAW_KEY });

    expect(() =>
      createOwnerApiKeyOnStore(hub, { ownerId: OTHER_OWNER, label: "Duplicate", rawKey: RAW_KEY })
    ).toThrow(/already exists/);
  });

  it("marks usage and revokes without accepting later resolves", () => {
    const hub = store();
    const created = createOwnerApiKeyOnStore(hub, { ownerId: OWNER, label: "Main", rawKey: RAW_KEY });
    const used = markOwnerApiKeyUsedOnStore(hub, created.key.id, new Date("2026-06-08T13:00:00.000Z"));
    expect(used.lastUsedAt).toBe("2026-06-08T13:00:00.000Z");

    const revoked = revokeOwnerApiKeyOnStore(hub, {
      ownerId: OWNER,
      keyId: created.key.id,
      now: new Date("2026-06-08T14:00:00.000Z")
    });
    expect(revoked.revokedAt).toBe("2026-06-08T14:00:00.000Z");
    expect(() => resolveOwnerApiKey(hub.snapshot(), RAW_KEY)).toThrow(/revoked/);
  });

  it("rejects expired keys and corrupted expiry values", () => {
    const hub = store();
    const expired = createOwnerApiKeyOnStore(hub, {
      ownerId: OWNER,
      label: "Expired",
      rawKey: RAW_KEY,
      expiresAt: "2026-06-08T12:00:00.000Z"
    }).key;
    expect(() => resolveOwnerApiKey(hub.snapshot(), RAW_KEY, new Date("2026-06-08T12:00:00.000Z"))).toThrow(/expired/);

    hub.updateOwnerApiKey({ ...expired, expiresAt: "not-a-date", revokedAt: undefined });
    expect(() => resolveOwnerApiKey(hub.snapshot(), RAW_KEY, new Date("2026-06-08T11:00:00.000Z"))).toThrow(/expired/);
  });
});

const OWNER_KEY_RECEIPT_PREDECESSOR = new URL(
  "../../../supabase/migrations/20260608000100_owner_api_keys.sql",
  import.meta.url
);
const OWNER_KEY_RECEIPT_SUCCESSOR = new URL(
  "../../../supabase/migrations/20260811205234_owner_api_key_receipt_authz_successor.sql",
  import.meta.url
);

function compactSql(sql: string): string {
  return sql.replace(/\s+/g, " ").trim();
}

describe("SEC-01 owner-key receipt authorization successor", () => {
  const successor = readFileSync(OWNER_KEY_RECEIPT_SUCCESSOR, "utf8");
  const compact = compactSql(successor);

  it("leaves the applied predecessor byte-for-byte untouched", () => {
    const predecessor = readFileSync(OWNER_KEY_RECEIPT_PREDECESSOR);
    expect(createHash("sha256").update(predecessor).digest("hex")).toBe(
      "abe9bc093f970ca2e70565cd8268cbb5e836fbc0d0beeee991da02847f6c244b"
    );
  });

  it("finishes every authorization guard before actor creation, locking, sequence allocation, or insert", () => {
    const orderedMarkers = [
      "if auth.uid() is null then",
      "if auth.uid() <> target_owner_id then",
      "if not public.can_write_workspace(target_workspace_id) then",
      "from public.owner_api_keys owner_key",
      "if target_tool_name = any",
      "if target_project_id is not null and not exists",
      "receipt_actor_id := ensure_web_receipt_actor",
      "perform pg_advisory_xact_lock",
      "select prior.receipt_hash, prior.sequence",
      "insert into tool_call_receipts"
    ];
    const indexes = orderedMarkers.map((marker) => compact.indexOf(marker));
    expect(indexes, "every SEC-01 guard/side-effect marker must remain present").not.toContain(-1);
    for (let index = 1; index < indexes.length; index += 1) {
      expect(indexes[index], `${orderedMarkers[index]} must follow ${orderedMarkers[index - 1]}`).toBeGreaterThan(
        indexes[index - 1]!
      );
    }
  });

  it("pins live-key, project-required, project-ownership, and execute-ACL contracts", () => {
    expect(compact).toContain("owner_key.id = target_key_id");
    expect(compact).toContain("owner_key.owner_id = target_owner_id");
    expect(compact).toContain("owner_key.revoked_at is null");
    expect(compact).toContain("owner_key.expires_at is null or owner_key.expires_at > now()");
    expect(compact).toContain("'owner_api_create_project'");
    expect(compact).toContain("'owner_api_rename_project'");
    expect(compact).toContain("'owner_api_install_agent_template'");
    expect(compact).toContain("project_row.workspace_id = target_workspace_id");
    expect(compact).toContain(
      "revoke execute on function public.insert_owner_api_key_receipt(uuid, uuid, uuid, uuid, text, jsonb, jsonb) from public, anon, authenticated"
    );
    expect(compact).toContain(
      "grant execute on function public.insert_owner_api_key_receipt(uuid, uuid, uuid, uuid, text, jsonb, jsonb) to authenticated, service_role"
    );
  });
});

interface AuthenticatedLiveUser {
  id: string;
  client: SupabaseClient;
}

interface OwnerReceiptLiveFixture {
  service: SupabaseClient;
  ownerA: AuthenticatedLiveUser;
  ownerB: AuthenticatedLiveUser;
  reader: AuthenticatedLiveUser;
  workspaceA: string;
  workspaceB: string;
  projectA: string;
  projectB: string;
  keyA: string;
  keyB: string;
  readerKey: string;
  revokedKey: string;
  expiredKey: string;
}

const LIVE_USER_PASSWORD = "FAKE_TEST_PASSWORD_1234567890!";

function hasOwnerReceiptLiveEnv(): boolean {
  const anonKey = process.env.SUPABASE_ANON_KEY ?? process.env.NEXT_PUBLIC_SUPABASE_ANON_KEY;
  return hasDisposableSupabaseEnv() && Boolean(anonKey);
}

function liveSupabaseUrl(): string {
  const url = process.env.SUPABASE_URL ?? process.env.NEXT_PUBLIC_SUPABASE_URL;
  if (!url) throw new Error("Supabase integration test URL disappeared.");
  return url;
}

function liveSupabaseAnonKey(): string {
  const key = process.env.SUPABASE_ANON_KEY ?? process.env.NEXT_PUBLIC_SUPABASE_ANON_KEY;
  if (!key) throw new Error("Supabase integration test anon key disappeared.");
  return key;
}

async function createAuthenticatedLiveUser(service: SupabaseClient, label: string): Promise<AuthenticatedLiveUser> {
  const email = `sec01-${label}-${randomUUID()}@example.invalid`;
  const created = await service.auth.admin.createUser({
    email,
    password: LIVE_USER_PASSWORD,
    email_confirm: true,
    user_metadata: { name: "SEC-01 disposable authz user", seeded: true }
  });
  if (created.error || !created.data.user?.id) {
    throw new Error(`SEC-01 auth user create: ${created.error?.message ?? "missing user id"}`);
  }
  const client = createClient(liveSupabaseUrl(), liveSupabaseAnonKey(), {
    auth: { persistSession: false, autoRefreshToken: false }
  });
  const signedIn = await client.auth.signInWithPassword({ email, password: LIVE_USER_PASSWORD });
  if (signedIn.error || !signedIn.data.session) {
    throw new Error(`SEC-01 auth user sign-in: ${signedIn.error?.message ?? "missing session"}`);
  }
  return { id: created.data.user.id, client };
}

function ownerKeyRow(id: string, ownerId: string, hashSeed: string, overrides: Record<string, unknown> = {}) {
  return {
    id,
    owner_id: ownerId,
    label: `SEC-01 ${hashSeed}`,
    key_hash: hashSeed.repeat(64).slice(0, 64),
    key_preview: `serai_pat_...${hashSeed.repeat(6).slice(0, 6)}`,
    ...overrides
  };
}

const describeOwnerReceiptLive = hasOwnerReceiptLiveEnv() ? describe : describe.skip;

describeOwnerReceiptLive("SEC-01 owner-key receipt authorization live-Postgres semantics", () => {
  let fixture: OwnerReceiptLiveFixture;

  beforeAll(async () => {
    const service = createSupabaseTestClient();
    const ownerA = await createAuthenticatedLiveUser(service, "owner-a");
    const ownerB = await createAuthenticatedLiveUser(service, "owner-b");
    const reader = await createAuthenticatedLiveUser(service, "reader");
    const workspaceA = randomUUID();
    const workspaceB = randomUUID();
    const projectA = randomUUID();
    const projectB = randomUUID();
    const keyA = randomUUID();
    const keyB = randomUUID();
    const readerKey = randomUUID();
    const revokedKey = randomUUID();
    const expiredKey = randomUUID();

    await expectSupabaseOk("SEC-01 workspace A", service.from("workspaces").insert({
      id: workspaceA,
      owner_id: ownerA.id,
      slug: `sec01-a-${workspaceA}`,
      name: "SEC-01 tenant A"
    }));
    await expectSupabaseOk("SEC-01 workspace B", service.from("workspaces").insert({
      id: workspaceB,
      owner_id: ownerB.id,
      slug: `sec01-b-${workspaceB}`,
      name: "SEC-01 tenant B"
    }));
    await expectSupabaseOk("SEC-01 memberships", service.from("workspace_members").insert([
      { workspace_id: workspaceA, user_id: ownerA.id, role: "editor", status: "active", invited_by: ownerA.id },
      { workspace_id: workspaceB, user_id: ownerB.id, role: "admin", status: "active", invited_by: ownerB.id },
      { workspace_id: workspaceA, user_id: reader.id, role: "viewer", status: "active", invited_by: ownerA.id }
    ]));
    await expectSupabaseOk("SEC-01 projects", service.from("projects").insert([
      { id: projectA, workspace_id: workspaceA, owner_id: ownerA.id, slug: `sec01-pa-${projectA}`, name: "SEC-01 project A" },
      { id: projectB, workspace_id: workspaceB, owner_id: ownerB.id, slug: `sec01-pb-${projectB}`, name: "SEC-01 project B" }
    ]));
    await expectSupabaseOk("SEC-01 owner keys", service.from("owner_api_keys").insert([
      ownerKeyRow(keyA, ownerA.id, "a"),
      ownerKeyRow(keyB, ownerB.id, "b"),
      ownerKeyRow(readerKey, reader.id, "c"),
      ownerKeyRow(revokedKey, ownerA.id, "d", { revoked_at: new Date().toISOString() }),
      ownerKeyRow(expiredKey, ownerA.id, "e", { expires_at: "2020-01-01T00:00:00.000Z" })
    ]));

    fixture = {
      service,
      ownerA,
      ownerB,
      reader,
      workspaceA,
      workspaceB,
      projectA,
      projectB,
      keyA,
      keyB,
      readerKey,
      revokedKey,
      expiredKey
    };
  }, 30_000);

  afterAll(async () => {
    if (!fixture) return;
    await fixture.service.from("workspaces").delete().in("id", [fixture.workspaceA, fixture.workspaceB]);
    await Promise.all([
      fixture.service.auth.admin.deleteUser(fixture.ownerA.id),
      fixture.service.auth.admin.deleteUser(fixture.ownerB.id),
      fixture.service.auth.admin.deleteUser(fixture.reader.id)
    ]);
  }, 30_000);

  function receiptArgs(overrides: Record<string, unknown> = {}) {
    return {
      target_workspace_id: fixture.workspaceA,
      target_project_id: fixture.projectA,
      target_owner_id: fixture.ownerA.id,
      target_key_id: fixture.keyA,
      target_tool_name: "owner_api_rename_project",
      target_input: { sec01: true },
      target_output: { ok: true },
      ...overrides
    };
  }

  async function sideEffectCounts(workspaceId: string, ownerId: string) {
    const actors = await fixture.service
      .from("agent_identities")
      .select("id", { count: "exact", head: true })
      .eq("workspace_id", workspaceId)
      .eq("owner_id", ownerId)
      .eq("surface", "web")
      .eq("label", "Web Control Plane");
    if (actors.error) throw new Error(`SEC-01 actor count: ${actors.error.message}`);
    const receipts = await fixture.service
      .from("tool_call_receipts")
      .select("id", { count: "exact", head: true })
      .eq("workspace_id", workspaceId)
      .eq("owner_id", ownerId);
    if (receipts.error) throw new Error(`SEC-01 receipt count: ${receipts.error.message}`);
    return { actors: actors.count ?? 0, receipts: receipts.count ?? 0 };
  }

  async function expectDeniedWithoutSideEffects(
    client: SupabaseClient,
    args: Record<string, unknown>,
    expectedMessage: RegExp
  ) {
    const workspaceId = String(args.target_workspace_id);
    const ownerId = String(args.target_owner_id);
    const before = await sideEffectCounts(workspaceId, ownerId);
    const result = await client.rpc("insert_owner_api_key_receipt", args);
    expect(result.error?.message).toMatch(expectedMessage);
    expect(await sideEffectCounts(workspaceId, ownerId)).toEqual(before);
  }

  it("accepts valid tenant A/B writes and preserves workspace-global receipt support", async () => {
    const tenantA = await fixture.ownerA.client.rpc("insert_owner_api_key_receipt", receiptArgs());
    expect(tenantA.error).toBeNull();
    expect(tenantA.data).toMatchObject({
      workspace_id: fixture.workspaceA,
      project_id: fixture.projectA,
      owner_id: fixture.ownerA.id,
      metadata: { ownerApiKeyId: fixture.keyA }
    });

    const tenantB = await fixture.ownerB.client.rpc("insert_owner_api_key_receipt", receiptArgs({
      target_workspace_id: fixture.workspaceB,
      target_project_id: fixture.projectB,
      target_owner_id: fixture.ownerB.id,
      target_key_id: fixture.keyB
    }));
    expect(tenantB.error).toBeNull();

    const workspaceGlobal = await fixture.ownerA.client.rpc("insert_owner_api_key_receipt", receiptArgs({
      target_project_id: null,
      target_tool_name: "owner_api_rename_workspace"
    }));
    expect(workspaceGlobal.error).toBeNull();
    expect(workspaceGlobal.data).toMatchObject({ project_id: null, scope: "global" });
  }, 30_000);

  it("denies foreign owner/workspace/key/project and creates no actor or receipt delta", async () => {
    await expectDeniedWithoutSideEffects(
      fixture.ownerA.client,
      receiptArgs({ target_owner_id: fixture.ownerB.id }),
      /owner scope mismatch/i
    );
    await expectDeniedWithoutSideEffects(
      fixture.ownerA.client,
      receiptArgs({ target_workspace_id: fixture.workspaceB, target_project_id: fixture.projectB }),
      /write authority required for target workspace/i
    );
    await expectDeniedWithoutSideEffects(
      fixture.ownerA.client,
      receiptArgs({ target_key_id: fixture.keyB }),
      /owner API key is not active for target owner/i
    );
    await expectDeniedWithoutSideEffects(
      fixture.ownerA.client,
      receiptArgs({ target_project_id: fixture.projectB }),
      /project does not belong to workspace/i
    );
  }, 30_000);

  it("denies revoked, expired, null-project, and reader paths without side effects", async () => {
    await expectDeniedWithoutSideEffects(
      fixture.ownerA.client,
      receiptArgs({ target_key_id: fixture.revokedKey }),
      /owner API key is not active for target owner/i
    );
    await expectDeniedWithoutSideEffects(
      fixture.ownerA.client,
      receiptArgs({ target_key_id: fixture.expiredKey }),
      /owner API key is not active for target owner/i
    );
    await expectDeniedWithoutSideEffects(
      fixture.ownerA.client,
      receiptArgs({ target_project_id: null }),
      /project scope required for target tool/i
    );
    await expectDeniedWithoutSideEffects(
      fixture.reader.client,
      receiptArgs({ target_owner_id: fixture.reader.id, target_key_id: fixture.readerKey }),
      /write authority required for target workspace/i
    );
  }, 30_000);

  it("serializes concurrent same-scope appends into one predecessor chain", async () => {
    const [left, right] = await Promise.all([
      fixture.ownerA.client.rpc("insert_owner_api_key_receipt", receiptArgs({ target_input: { lane: "left" } })),
      fixture.ownerA.client.rpc("insert_owner_api_key_receipt", receiptArgs({ target_input: { lane: "right" } }))
    ]);
    expect(left.error).toBeNull();
    expect(right.error).toBeNull();

    const rows = [left.data, right.data] as Array<{ sequence: number; receipt_hash: string; previous_receipt_hash: string | null }>;
    rows.sort((a, b) => a.sequence - b.sequence);
    expect(rows[1]!.sequence).toBe(rows[0]!.sequence + 1);
    expect(rows[1]!.previous_receipt_hash).toBe(rows[0]!.receipt_hash);
  }, 30_000);
});
