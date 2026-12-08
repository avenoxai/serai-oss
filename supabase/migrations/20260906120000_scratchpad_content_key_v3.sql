-- Teach claim-time scratchpad rehoming about normalization version 3.
--
-- V3 keeps every V2 stable facet and appends the exact normalized body, because
-- V2 hashed the facets alone whenever any of them was present: a second report
-- under the same area/tool/title but describing a DIFFERENT problem deduplicated
-- into the first note and its body was silently lost. The V3 tuple therefore has
-- eight slots and drops V2's stable-facet/body-fallback discriminator: the body
-- slot is now unconditional, so the discriminator carried no information.
--
-- Without this migration a version-3 row takes the trigger's early `return new`:
-- no mis-rekey, but no rekey at all, which leaves a claim-rehomed note carrying a
-- content key computed for its old holding-pen scope and permanently breaks dedup
-- in the target scope. Versions 1 and 2 keep byte-identical behavior.
--
-- The application persists the already-normalized, non-scope facets under
-- metadata.scratchpadContentKeyV2 (the metadata key is version-independent and is
-- deliberately unchanged) because the display title is body-derived when no
-- explicit title was supplied and ScratchpadNote has no dedicated tool column.
--
-- This migration is forward-only. It does not rewrite existing keys or rows: notes
-- already keyed under V1/V2 keep their keys, and the first V3 report matching one
-- of them starts a new canonical row.
--
-- Function DDL uses the SR-2026-011 DO-wrapper shape required by the linked
-- migration transport (bare PL/pgSQL DDL can fail with SQLSTATE 42601 there).
--
-- TS/SQL parity fixture, pinned by packages/core/test/scratchpad-content-key-v3-sql.test.ts,
-- which executes this file against a disposable PostgreSQL instance and compares the
-- result with computeScratchpadContentKeyV3 for a matrix of inputs:
--   select public.scratchpad_content_key_v3_sql(
--     '11111111-1111-4111-8111-111111111111'::uuid,
--     '22222222-2222-4222-8222-222222222222'::uuid,
--     'bug',
--     ' tool:github.push_branch ',
--     ' github.push_branch ',
--     'tool issue github push branch',
--     E'  first line   \r\n\tsecond line \n\n'
--   );
--   => 5d080e1061fd84b02890ceb801af478468ac2d5515be5c5cfe48f882c9bce9f6
-- The title argument is the already-normalized facet the trigger reads from
-- metadata.scratchpadContentKeyV2 -- here normalizeScratchpadTitleV2('Tool issue: github.push_branch').

do $migration$
begin
  execute $definition$
create or replace function public.scratchpad_content_key_v3_sql(
  p_workspace_id uuid,
  p_project_id uuid,
  p_kind text,
  p_area text,
  p_tool_name text,
  p_normalized_title text,
  p_body text
)
returns text
language plpgsql
immutable
set search_path = public, extensions
as $$
declare
  -- The JavaScript String.prototype.trimEnd()/trim() whitespace set minus the line
  -- feed that normalizeScratchpadContentV1 splits on. The E'' literal resolves every
  -- \uXXXX escape before the bracket expression below sees it, so that expression
  -- contains only literal characters and needs no escape processing of its own.
  c_line_ws constant text :=
    E' \t\u000B\u000C\u00A0\u1680\u2000\u2001\u2002\u2003\u2004\u2005\u2006\u2007\u2008\u2009\u200A\u2028\u2029\u202F\u205F\u3000\uFEFF';
  -- Rows reach this helper after the application boundary has normalized and
  -- redacted them. Preserve the canonical title verbatim: its digit placeholder
  -- is '#', so running punctuation normalization a second time would change it.
  v_area text := nullif(normalize(btrim(p_area), NFC), '');
  v_tool_name text := nullif(normalize(btrim(p_tool_name), NFC), '');
  v_title text := nullif(normalize(p_normalized_title, NFC), '');
  v_body text;
  v_payload text;
begin
  -- normalizeScratchpadContentV1, step for step: NFC, CRLF/CR -> LF, per-line
  -- trimEnd, then a whole-string trim. The application already stores the body in
  -- this shape, so for well-formed rows every step below is the identity.
  v_body := normalize(coalesce(p_body, ''), NFC);
  v_body := replace(replace(v_body, E'\r\n', E'\n'), E'\r', E'\n');
  v_body := regexp_replace(v_body, '[' || c_line_ws || ']+$', '', 'gn');
  v_body := btrim(v_body, c_line_ws || E'\n');

  -- Keep all eight tuple slots explicit. This is the SQL equivalent of the
  -- stableJson array hashed by computeScratchpadContentKeyV3.
  v_payload := '['
    || to_jsonb('scratchpad-content-v3'::text)::text || ','
    || to_jsonb(p_workspace_id::text)::text || ','
    || case when p_project_id is null then 'null' else to_jsonb(p_project_id::text)::text end || ','
    || to_jsonb(p_kind)::text || ','
    || case when v_area is null then 'null' else to_jsonb(v_area)::text end || ','
    || case when v_tool_name is null then 'null' else to_jsonb(v_tool_name)::text end || ','
    || case when v_title is null then 'null' else to_jsonb(v_title)::text end || ','
    || to_jsonb(v_body)::text
    || ']';

  return encode(extensions.digest(convert_to(v_payload, 'UTF8'), 'sha256'), 'hex');
end;
$$;
$definition$;

  execute $revoke$
revoke execute on function public.scratchpad_content_key_v3_sql(
  uuid, uuid, text, text, text, text, text
) from public, anon, authenticated;
$revoke$;
end;
$migration$;

do $migration$
begin
  execute $definition$
create or replace function public.rekey_scratchpad_note_on_claim()
returns trigger
language plpgsql
set search_path = public
as $$
declare
  v_existing public.scratchpad_notes%rowtype;
  v_new_content_key text;
  v_expected_old_content_key text;
  v_tool_name text;
  v_title text;
begin
  if new.workspace_id = old.workspace_id
     and coalesce(new.project_id, '00000000-0000-0000-0000-000000000000'::uuid)
       = coalesce(old.project_id, '00000000-0000-0000-0000-000000000000'::uuid) then
    return new;
  end if;
  if current_setting('serai.allow_version_ledger_rehome', true) <> 'on'
     or old.content_key is null
     or old.normalization_version not in (1, 2, 3) then
    return new;
  end if;

  if old.normalization_version = 1 then
    v_new_content_key := public.scratchpad_content_key_v1_sql(
      new.workspace_id,
      new.project_id,
      new.kind::text,
      new.area,
      new.body
    );
  else
    if jsonb_typeof(old.metadata->'scratchpadContentKeyV2') is distinct from 'object' then
      if old.normalization_version = 2 then
        raise exception 'scratchpad V2 claim rehome requires persisted content-key facets'
          using errcode = '22023';
      else
        raise exception 'scratchpad V3 claim rehome requires persisted content-key facets'
          using errcode = '22023';
      end if;
    end if;

    v_tool_name := nullif(old.metadata #>> '{scratchpadContentKeyV2,toolName}', '');
    v_title := nullif(old.metadata #>> '{scratchpadContentKeyV2,title}', '');

    if old.normalization_version = 2 then
      v_expected_old_content_key := public.scratchpad_content_key_v2_sql(
        old.workspace_id,
        old.project_id,
        old.kind::text,
        old.area,
        v_tool_name,
        v_title,
        old.body
      );
      if old.content_key <> v_expected_old_content_key then
        raise exception 'scratchpad V2 claim rehome facets do not match the persisted content key'
          using errcode = '22023';
      end if;

      v_new_content_key := public.scratchpad_content_key_v2_sql(
        new.workspace_id,
        new.project_id,
        new.kind::text,
        new.area,
        v_tool_name,
        v_title,
        new.body
      );
    else
      v_expected_old_content_key := public.scratchpad_content_key_v3_sql(
        old.workspace_id,
        old.project_id,
        old.kind::text,
        old.area,
        v_tool_name,
        v_title,
        old.body
      );
      if old.content_key <> v_expected_old_content_key then
        raise exception 'scratchpad V3 claim rehome facets do not match the persisted content key'
          using errcode = '22023';
      end if;

      v_new_content_key := public.scratchpad_content_key_v3_sql(
        new.workspace_id,
        new.project_id,
        new.kind::text,
        new.area,
        v_tool_name,
        v_title,
        new.body
      );
    end if;
  end if;

  select canonical.*
  into v_existing
  from public.scratchpad_notes canonical
  where canonical.workspace_id = new.workspace_id
    and canonical.project_id is not distinct from new.project_id
    and canonical.content_key = v_new_content_key
    and canonical.duplicate_of_id is null
    and canonical.id <> old.id
  for update;

  new.content_key := v_new_content_key;
  if not found then
    return new;
  end if;

  update public.scratchpad_notes canonical
  set severity = case greatest(
        case canonical.severity when 'low' then 1 when 'medium' then 2 when 'high' then 3 else 0 end,
        case new.severity when 'low' then 1 when 'medium' then 2 when 'high' then 3 else 0 end
      ) when 1 then 'low' when 2 then 'medium' when 3 then 'high' else null end,
      status = case when canonical.status = 'resolved' and new.status <> 'resolved' then new.status else canonical.status end,
      labels = coalesce((select array_agg(value order by value) from (
        select distinct value
        from unnest(coalesce(canonical.labels, '{}'::text[]) || coalesce(new.labels, '{}'::text[])) labels(value)
        order by value limit 8
      ) bounded), '{}'::text[]),
      occurrence_count = coalesce(canonical.occurrence_count, 1) + coalesce(new.occurrence_count, 1),
      first_seen_at = least(
        coalesce(canonical.first_seen_at, canonical.created_at),
        coalesce(new.first_seen_at, new.created_at)
      ),
      last_seen_at = greatest(
        coalesce(canonical.last_seen_at, canonical.updated_at),
        coalesce(new.last_seen_at, new.updated_at)
      ),
      reporter_actor_ids = coalesce((select array_agg(value order by value) from (
        select distinct value
        from unnest(coalesce(canonical.reporter_actor_ids, '{}'::uuid[]) || coalesce(new.reporter_actor_ids, '{}'::uuid[])) actors(value)
        order by value limit 64
      ) bounded), '{}'::uuid[]),
      reporter_surfaces = coalesce((select array_agg(value order by value) from (
        select distinct value
        from unnest(coalesce(canonical.reporter_surfaces, '{}'::text[]) || coalesce(new.reporter_surfaces, '{}'::text[])) surfaces(value)
        order by value limit 64
      ) bounded), '{}'::text[]),
      source_receipt_ids = coalesce((select array_agg(value order by value) from (
        select distinct value
        from unnest(coalesce(canonical.source_receipt_ids, '{}'::uuid[]) || coalesce(new.source_receipt_ids, '{}'::uuid[])) receipts(value)
        order by value limit 64
      ) bounded), '{}'::uuid[]),
      updated_at = greatest(canonical.updated_at, new.updated_at)
  where canonical.id = v_existing.id;

  new.duplicate_of_id := v_existing.id;
  return new;
end;
$$;
$definition$;

  execute $revoke$
revoke execute on function public.rekey_scratchpad_note_on_claim()
  from public, anon, authenticated;
$revoke$;
end;
$migration$;
