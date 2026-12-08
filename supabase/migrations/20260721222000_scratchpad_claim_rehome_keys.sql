-- Recompute scope-derived scratchpad identities during provisional-workspace
-- claims. If the target scope already has the same canonical note, preserve the
-- moved row as a duplicate trace, merge its aggregate into the target canonical,
-- and attach every moved occurrence to that canonical note.

create or replace function public.scratchpad_content_key_v1_sql(
  p_workspace_id uuid,
  p_project_id uuid,
  p_kind text,
  p_area text,
  p_body text
)
returns text
language plpgsql
immutable
set search_path = public, extensions
as $$
declare
  v_area text := nullif(normalize(btrim(p_area), NFC), '');
  v_payload text;
begin
  v_payload := '['
    || to_jsonb('scratchpad-exact-v1'::text)::text || ','
    || to_jsonb(p_workspace_id::text)::text || ','
    || case when p_project_id is null then 'null' else to_jsonb(p_project_id::text)::text end || ','
    || to_jsonb(p_kind)::text || ','
    || case when v_area is null then 'null' else to_jsonb(v_area)::text end || ','
    || to_jsonb(normalize(p_body, NFC))::text
    || ']';
  return encode(extensions.digest(convert_to(v_payload, 'UTF8'), 'sha256'), 'hex');
end;
$$;

create or replace function public.scratchpad_occurrence_key_v1_sql(
  p_actor_id uuid,
  p_session_id text,
  p_source_receipt_id uuid,
  p_content_key text,
  p_created_at timestamptz
)
returns text
language plpgsql
immutable
set search_path = public, extensions
as $$
declare
  v_reporter_key text := coalesce(nullif(p_session_id, ''), p_source_receipt_id::text);
  v_payload text;
begin
  v_payload := '['
    || to_jsonb('scratchpad-occurrence-v1'::text)::text || ','
    || to_jsonb(p_actor_id::text)::text || ','
    || case when v_reporter_key is null then 'null' else to_jsonb(v_reporter_key)::text end || ','
    || to_jsonb(p_content_key)::text || ','
    || to_jsonb(to_char(p_created_at at time zone 'UTC', 'YYYY-MM-DD"T"HH24'))::text
    || ']';
  return encode(extensions.digest(convert_to(v_payload, 'UTF8'), 'sha256'), 'hex');
end;
$$;

create or replace function public.scratchpad_deterministic_uuid(p_seed text)
returns uuid
language plpgsql
immutable
set search_path = public, extensions
as $$
declare
  v_hash text := encode(extensions.digest(convert_to(p_seed, 'UTF8'), 'sha256'), 'hex');
  v_variant text;
begin
  v_variant := to_hex(((get_byte(decode(substr(v_hash, 17, 2), 'hex'), 0) >> 4) & 3) | 8);
  return (
    substr(v_hash, 1, 8) || '-' ||
    substr(v_hash, 9, 4) || '-4' ||
    substr(v_hash, 14, 3) || '-' ||
    v_variant || substr(v_hash, 18, 3) || '-' ||
    substr(v_hash, 21, 12)
  )::uuid;
end;
$$;

revoke execute on function public.scratchpad_content_key_v1_sql(uuid, uuid, text, text, text)
  from public, anon, authenticated;
revoke execute on function public.scratchpad_occurrence_key_v1_sql(uuid, text, uuid, text, timestamptz)
  from public, anon, authenticated;
revoke execute on function public.scratchpad_deterministic_uuid(text)
  from public, anon, authenticated;

create or replace function public.rekey_scratchpad_note_on_claim()
returns trigger
language plpgsql
set search_path = public
as $$
declare
  v_existing public.scratchpad_notes%rowtype;
  v_new_content_key text;
begin
  if new.workspace_id = old.workspace_id
     and coalesce(new.project_id, '00000000-0000-0000-0000-000000000000'::uuid)
       = coalesce(old.project_id, '00000000-0000-0000-0000-000000000000'::uuid) then
    return new;
  end if;
  if current_setting('serai.allow_version_ledger_rehome', true) <> 'on'
     or old.content_key is null
     or old.normalization_version <> 1 then
    return new;
  end if;

  v_new_content_key := public.scratchpad_content_key_v1_sql(
    new.workspace_id,
    new.project_id,
    new.kind::text,
    new.area,
    new.body
  );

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

create or replace function public.rekey_scratchpad_occurrence_on_claim()
returns trigger
language plpgsql
set search_path = public, extensions
as $$
declare
  v_canonical_note_id uuid;
  v_content_key text;
  v_new_occurrence_key text;
begin
  if new.workspace_id = old.workspace_id
     and coalesce(new.project_id, '00000000-0000-0000-0000-000000000000'::uuid)
       = coalesce(old.project_id, '00000000-0000-0000-0000-000000000000'::uuid) then
    return new;
  end if;
  if current_setting('serai.allow_version_ledger_rehome', true) <> 'on' then
    return new;
  end if;

  select coalesce(note.duplicate_of_id, note.id), note.content_key
  into v_canonical_note_id, v_content_key
  from public.scratchpad_notes note
  where note.id = old.note_id;

  if v_canonical_note_id is null or v_content_key is null then
    return new;
  end if;

  new.note_id := v_canonical_note_id;
  v_new_occurrence_key := public.scratchpad_occurrence_key_v1_sql(
    new.actor_id,
    new.session_id,
    new.source_receipt_id,
    v_content_key,
    new.created_at
  );

  if exists (
    select 1
    from public.scratchpad_note_occurrences occurrence
    where occurrence.workspace_id = new.workspace_id
      and occurrence.occurrence_key = v_new_occurrence_key
      and occurrence.id <> old.id
  ) then
    v_new_occurrence_key := encode(extensions.digest(convert_to(
      'scratchpad-rehome-collision-v1:' || old.occurrence_key || ':' || old.id::text || ':' || new.workspace_id::text,
      'UTF8'
    ), 'sha256'), 'hex');
  end if;

  new.occurrence_key := v_new_occurrence_key;
  new.id := public.scratchpad_deterministic_uuid(v_new_occurrence_key);
  return new;
end;
$$;

revoke execute on function public.rekey_scratchpad_note_on_claim()
  from public, anon, authenticated;
revoke execute on function public.rekey_scratchpad_occurrence_on_claim()
  from public, anon, authenticated;

drop trigger if exists scratchpad_notes_claim_rekey on public.scratchpad_notes;
create trigger scratchpad_notes_claim_rekey
  before update of workspace_id, project_id on public.scratchpad_notes
  for each row execute function public.rekey_scratchpad_note_on_claim();

drop trigger if exists scratchpad_note_occurrences_a_claim_rekey
  on public.scratchpad_note_occurrences;
create trigger scratchpad_note_occurrences_a_claim_rekey
  before update of workspace_id, project_id
  on public.scratchpad_note_occurrences
  for each row execute function public.rekey_scratchpad_occurrence_on_claim();

-- Replace the earlier WORM guard with the same narrow claim authorization while
-- admitting only the deterministic identity/link fields maintained above.
create or replace function public.forbid_scratchpad_note_occurrence_mutation()
returns trigger
language plpgsql
set search_path = public
as $$
begin
  if to_jsonb(new) = to_jsonb(old) then
    return new;
  end if;

  if (to_jsonb(new) - 'id' - 'workspace_id' - 'project_id' - 'note_id' - 'occurrence_key')
     = (to_jsonb(old) - 'id' - 'workspace_id' - 'project_id' - 'note_id' - 'occurrence_key')
     and current_setting('serai.allow_version_ledger_rehome', true) = 'on'
     and exists (
       select 1
       from public.agent_enrollments enrollment
       where enrollment.provisional_workspace_id = old.workspace_id
         and enrollment.status = 'pending'
     )
  then
    return new;
  end if;

  raise exception
    'scratchpad_note_occurrences are append-only (only deterministic claim re-home may update)'
    using errcode = '23514';
end;
$$;

revoke execute on function public.forbid_scratchpad_note_occurrence_mutation()
  from public, anon, authenticated;
