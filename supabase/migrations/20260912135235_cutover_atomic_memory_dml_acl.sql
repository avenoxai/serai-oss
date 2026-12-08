-- G02 cutover: all application memory writes now enter through reconcile_memory_atomic.
-- The function owner retains table authority; service_role has EXECUTE only.
--
-- Keep this migration as one top-level statement. The Supabase CLI statement splitter treats any
-- identifier ending in `atomic` as the start of a BEGIN ATOMIC body and stops splitting on `;`, so the
-- transport would send several commands as one prepared statement (SQLSTATE 42601). The DO block
-- executes each original command separately, in order, inside the same transaction.
do $transport$
begin
  execute $stmt_01$
revoke insert, update, delete, truncate, references, trigger
  on table public.memories
  from public, anon, authenticated, service_role;
$stmt_01$;

  execute $stmt_02$
do $migration$
declare
  v_role text;
  v_columns text;
begin
  select pg_catalog.string_agg(pg_catalog.quote_ident(attname), ', ' order by attnum)
    into v_columns
  from pg_catalog.pg_attribute
  where attrelid = 'public.memories'::regclass
    and attnum > 0
    and not attisdropped;

  foreach v_role in array array['anon', 'authenticated', 'service_role'] loop
    execute pg_catalog.format(
      'revoke insert (%s), update (%s), references (%s) on public.memories from %I',
      v_columns, v_columns, v_columns, v_role
    );
  end loop;
  execute pg_catalog.format(
    'revoke insert (%s), update (%s), references (%s) on public.memories from public',
    v_columns, v_columns, v_columns
  );
end;
$migration$;
$stmt_02$;

  execute $stmt_03$
revoke all on function public.reconcile_memory_atomic(uuid, jsonb)
  from public, anon, authenticated;
$stmt_03$;

  execute $stmt_04$
grant execute on function public.reconcile_memory_atomic(uuid, jsonb)
  to service_role;
$stmt_04$;

  execute $stmt_05$
comment on table public.memories is
  'G02 cutover: application INSERT/UPDATE/DELETE is denied. Use the service-role-only, self-authorizing reconcile_memory_atomic RPC.';
$stmt_05$;
end;
$transport$;
