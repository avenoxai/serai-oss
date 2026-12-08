-- Fix the owner_api_keys preview-shape check constraint.
--
-- The original constraint (20260608000100) used an over-escaped regex:
--     key_preview ~ '^serai_pat_\\.\\.\\.[A-Za-z0-9_-]{6}$'
-- Under the Postgres default standard_conforming_strings=on, '\\.' is a literal
-- backslash followed by any char in the regex — so the pattern demanded three
-- backslashes that a real preview never contains. previewOwnerApiKey() emits
-- `serai_pat_...` + the last 6 base64url chars (e.g. serai_pat_...Ab3_x9), so
-- EVERY insert failed with "violates check constraint owner_api_keys_preview_shape".
--
-- Recreate the constraint with single-backslash literal dots so it matches the
-- app-generated preview shape. Idempotent: drop-if-exists then add.

alter table public.owner_api_keys
  drop constraint if exists owner_api_keys_preview_shape;

alter table public.owner_api_keys
  add constraint owner_api_keys_preview_shape
  check (key_preview ~ '^serai_pat_\.\.\.[A-Za-z0-9_-]{6}$');
