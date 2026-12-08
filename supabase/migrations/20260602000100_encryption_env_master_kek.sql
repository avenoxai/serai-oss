-- Encryption: real credential custody via an env-injected master KEK (envelope encryption).
-- Adds the 'env-master-kek' provider and a column to persist the wrapped per-record DEK.
-- See adrs/0008-encryption-key-management.md and packages/core/src/encryption.ts (resolveDataKey).

-- 1. New provider value. Additive + idempotent. NOT referenced as a literal anywhere else in this
--    file (Postgres forbids using a freshly-added enum value within the same transaction).
alter type encryption_provider add value if not exists 'env-master-kek';

-- 2. Wrapped data-key material for env-master-kek records; NULL for local-dev / vault / kms.
--    Shape: { ciphertext, nonce, authTag, kekFingerprint } (base64 except the hex fingerprint).
--    Holds only the DEK encrypted under the master KEK; the plaintext DEK never reaches the DB.
alter table encryption_key_records
  add column if not exists wrapped_key_material jsonb;

-- 3. Stop defaulting new key records to a provider whose resolver is unimplemented and now fails
--    closed. local-dev is the only universally-resolvable default; production rows must be created
--    explicitly as 'env-master-kek'. ('local-dev' is a pre-existing enum value, so this is safe in
--    the same transaction as the ADD VALUE above.)
alter table encryption_key_records
  alter column provider set default 'local-dev';

comment on column encryption_key_records.wrapped_key_material is
  'env-master-kek provider only: per-record AES-256-GCM data key wrapped by SERAI_MASTER_KEK (base64 ciphertext/nonce/authTag + hex kekFingerprint). A database dump cannot derive the key without the out-of-band master KEK. See ADR-0008.';
