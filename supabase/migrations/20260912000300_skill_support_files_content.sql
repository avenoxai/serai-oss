-- autoskill-0912 W1 (DESIGN §10 A9 / §12 N9). Support files may carry their bytes, and their path
-- guard stops being an allowlist of four prefixes.
--
-- 1. `content` (nullable, no backfill). `skill_support_files` has always recorded a path, a kind, a
--    purpose and a source hash but never the file. A hub that cannot hand back the bytes cannot own
--    lossless support-file packaging, which is exactly why `supportFilePackages` is still `deferred`
--    in the SDK ledger. NULL keeps its established meaning: the content lives only on disk and the
--    row is a reference, so every existing row and every reader that ignores the column is correct.
--
-- 2. The path guard. The original constraint (20260517000200_skill_forge_reviews.sql:94-101) is
--    `path !~ '^/' and path !~ '\\.\\.'` AND a four-prefix allowlist
--    (`references/`, `templates/`, `scripts/`, `assets/`). The allowlist is what blocks a real skill
--    tree: a host-native skill legitimately carries `SKILL.md` siblings, nested sub-skill
--    directories, and `.agents/`-shaped layouts that match none of the four prefixes, so today the
--    hub silently cannot store them. Dropping the allowlist is the point of this migration.
--
--    The traversal guard is RE-AUTHORED, not copied. With `standard_conforming_strings = on` (the
--    Supabase default) the literal `'\\.\\.'` is the six-character string `\\.\\.`, i.e. the POSIX
--    pattern "backslash, any character, backslash, any character" — it never matched `..` at all.
--    Copying those bytes while removing the allowlist would leave NO traversal guard whatsoever.
--
--    The replacement matches a traversal SEGMENT, `(^|/)\.\.(/|$)`, not any two adjacent dots. A
--    bare `'\.\.'` would be correct about traversal and wrong about filenames: `..x`, `v1..v2.md`,
--    `notes..md` and `references/..md` are ordinary names that escape nothing, and because
--    `add constraint` VALIDATES EXISTING ROWS, one of them would fail the operator's apply and send
--    them deleting valid data. Blocked: `..`, `../x`, `x/..`, `a/../b`. Allowed: everything above.
--
--    APPLY-TIME PRECONDITION: adding a constraint validates existing rows. Run
--      select count(*) from public.skill_support_files where path ~ '(^|/)\.\.(/|$)';
--    first. It must be 0. If it is not, the offending rows are pre-existing traversal paths that the
--    broken guard admitted; fix or delete them before applying, do not relax the guard.

alter table public.skill_support_files add column if not exists content text;

alter table public.skill_support_files drop constraint if exists skill_support_files_safe_path;

alter table public.skill_support_files add constraint skill_support_files_safe_path check (
  path !~ '^/' and path !~ '(^|/)\.\.(/|$)'
);

comment on column public.skill_support_files.content is
  'Support-file bytes when the hub owns them. NULL means the content lives only on disk and this row is a reference.';
