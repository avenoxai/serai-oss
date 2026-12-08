import type { SqliteDatabase } from "./sqlite-schema.js";

interface StoreIdentityRow {
  seed_hash: string;
}

export function ensureSqliteStoreIdentity(
  database: SqliteDatabase,
  seedHash: string
): void {
  const existing = database.prepare(
    "SELECT seed_hash FROM store_seed_identity WHERE singleton = 1"
  ).get() as StoreIdentityRow | undefined;

  if (!existing) {
    const eventCount = database.prepare(
      "SELECT count(*) AS value FROM store_events"
    ).get() as { value: number };
    if (eventCount.value > 0) {
      throw new Error(
        "SQLite store has canonical events but no seed identity; explicit migration is required."
      );
    }
    database.prepare(
      "INSERT OR IGNORE INTO store_seed_identity(singleton, seed_hash, created_at) VALUES (1, ?, ?)"
    ).run(seedHash, new Date().toISOString());
    const stored = database.prepare(
      "SELECT seed_hash FROM store_seed_identity WHERE singleton = 1"
    ).get() as StoreIdentityRow | undefined;
    if (stored?.seed_hash !== seedHash) {
      throw new Error(
        "SQLite store seed does not match the seed used to create this database."
      );
    }
    return;
  }

  if (existing.seed_hash !== seedHash) {
    throw new Error(
      "SQLite store seed does not match the seed used to create this database."
    );
  }
}
