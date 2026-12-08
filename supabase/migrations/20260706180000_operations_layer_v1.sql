-- Operations Layer v1 (ADR docs/architecture/adr-operations-layer-v1.md)
-- Two thin primitives: Datasets (typed, append-only, queryable observation store) and
-- Operations (named living binding + per-cycle ledger). Plus the schedule-target + version-kind
-- enum extensions and the SECURITY DEFINER dataset_query RPC (the structured deterministic query DSL).
--
-- Forward-only, additive. Follows the goals migration (20260522000200) for the versioned-resource +
-- scope-XOR + RLS shape and the gardener-target migration (20260621193000) for the enum + CHECK
-- extension pattern (compare new enum values as ::text so the same-transaction "can't use a new
-- enum value" restriction never bites).

------------------------------------------------------------------------------------------------
-- 1. Enum extensions
------------------------------------------------------------------------------------------------

-- resource_versions.resource_kind gains the two new versioned resources.
alter type resource_version_kind add value if not exists 'dataset';
alter type resource_version_kind add value if not exists 'operation';

-- workflow_schedules can target a living operation (opens a cycle when it fires).
alter type workflow_schedule_target_kind add value if not exists 'operation';

-- workflow_tasks materialized by an operation cycle carry a dedicated kind.
alter type workflow_task_kind add value if not exists 'operation-cycle';

-- New closed domains for the two primitives.
create type dataset_status as enum ('active', 'archived');
create type dataset_ingest_status as enum ('pending', 'succeeded', 'failed');
create type operation_status as enum ('draft', 'active', 'paused', 'archived');
create type operation_cycle_status as enum ('open', 'completed', 'abandoned');
create type operation_dataset_link_role as enum ('read', 'write');

------------------------------------------------------------------------------------------------
-- 2. Datasets — the typed, append-only, queryable store for accumulated operational data.
------------------------------------------------------------------------------------------------

create table datasets (
  id uuid primary key default gen_random_uuid(),
  workspace_id uuid not null references workspaces(id) on delete cascade,
  project_id uuid references projects(id) on delete cascade,
  owner_id uuid not null references auth.users(id) on delete restrict,
  scope resource_scope not null default 'project',
  name text not null,
  slug text not null,
  description text not null default '',
  status dataset_status not null default 'active',
  -- JSON Schema subset for one row's `values` object (top-level type:"object", properties with
  -- type number|integer|string|boolean, required[]). Enforced at ingest in core (all backends).
  row_schema jsonb not null,
  -- Ordered list of dimension key names, e.g. ["channel","post_id"].
  dims jsonb not null default '[]'::jsonb,
  source_receipt_id uuid references tool_call_receipts(id) on delete set null,
  metadata jsonb not null default '{}'::jsonb,
  created_at timestamptz not null default now(),
  updated_at timestamptz not null default now(),
  constraint datasets_scope_check check (
    (scope = 'global' and project_id is null)
    or (scope = 'project' and project_id is not null)
  )
);

-- One row per batch load — the receipt-economy fix (one receipt per batch, never per row).
create table dataset_ingests (
  id uuid primary key default gen_random_uuid(),
  dataset_id uuid not null references datasets(id) on delete cascade,
  workspace_id uuid not null references workspaces(id) on delete cascade,
  project_id uuid references projects(id) on delete cascade,
  scope resource_scope not null default 'project',
  -- Amendment v1.1 #6: reserve→commit lifecycle. In-memory/JSONL are single-writer and only ever
  -- write `succeeded`; a transactional Supabase commit path may reserve `pending` and flip.
  status dataset_ingest_status not null default 'succeeded',
  row_count integer not null default 0,
  -- Unique per dataset AMONG SUCCEEDED ingests — replays return the original result; a failed
  -- reservation may be retried with the same key (partial unique index below).
  idempotency_key text,
  -- Grounding: the governed call whose output produced these rows, when known.
  source_receipt_id uuid references tool_call_receipts(id) on delete set null,
  -- The ingest's own receipt.
  receipt_id uuid references tool_call_receipts(id) on delete set null,
  voided_at timestamptz,
  voided_receipt_id uuid references tool_call_receipts(id) on delete set null,
  actor_id uuid not null,
  metadata jsonb not null default '{}'::jsonb,
  created_at timestamptz not null default now(),
  constraint dataset_ingests_scope_check check (
    (scope = 'global' and project_id is null)
    or (scope = 'project' and project_id is not null)
  )
);

-- The accumulation: append-only rows. No UPDATE path, no per-row DELETE verb; corrections happen
-- by voiding a batch (its rows are excluded from every query).
create table dataset_rows (
  id uuid primary key default gen_random_uuid(),
  dataset_id uuid not null references datasets(id) on delete cascade,
  workspace_id uuid not null references workspaces(id) on delete cascade,
  project_id uuid references projects(id) on delete cascade,
  scope resource_scope not null default 'project',
  ingest_id uuid not null references dataset_ingests(id) on delete cascade,
  observed_at timestamptz not null,
  -- {key: string-value} for this row (keys subset of dataset.dims).
  dims jsonb not null default '{}'::jsonb,
  -- Validated against row_schema at ingest. `values` is a reserved word — quoted throughout.
  "values" jsonb not null default '{}'::jsonb,
  created_at timestamptz not null default now(),
  constraint dataset_rows_scope_check check (
    (scope = 'global' and project_id is null)
    or (scope = 'project' and project_id is not null)
  )
);

-- Slug unique per workspace (case-insensitive; archived slugs free up for reuse).
create unique index datasets_workspace_slug_idx
  on datasets(workspace_id, lower(slug))
  where status <> 'archived';

create index datasets_workspace_status_idx
  on datasets(workspace_id, status, updated_at desc);

-- Idempotency-key scoping: unique per dataset AMONG SUCCEEDED ingests (amendment v1.1 #6).
create unique index dataset_ingests_idempotency_idx
  on dataset_ingests(dataset_id, idempotency_key)
  where idempotency_key is not null and status = 'succeeded';

create index dataset_ingests_dataset_created_idx
  on dataset_ingests(dataset_id, created_at desc);

-- Time-axis + dimension + tenant read indexes (per ADR).
create index dataset_rows_dataset_observed_idx
  on dataset_rows(dataset_id, observed_at);

create index dataset_rows_dims_gin_idx
  on dataset_rows using gin (dims);

create index dataset_rows_workspace_dataset_idx
  on dataset_rows(workspace_id, dataset_id);

create index dataset_rows_ingest_idx
  on dataset_rows(ingest_id);

------------------------------------------------------------------------------------------------
-- 3. Operations — the named, living binding + per-cycle ledger.
------------------------------------------------------------------------------------------------

create table operations (
  id uuid primary key default gen_random_uuid(),
  workspace_id uuid not null references workspaces(id) on delete cascade,
  project_id uuid references projects(id) on delete cascade,
  owner_id uuid not null references auth.users(id) on delete restrict,
  scope resource_scope not null default 'project',
  name text not null,
  slug text not null,
  objective text not null default '',
  status operation_status not null default 'draft',
  -- Array of KPI descriptors: {key,label,unit,direction:gte|lte,target,source?}. `source` (when
  -- present) is a dataset_query the hub computes at cycle close; absent = agent-reported.
  kpis jsonb not null default '[]'::jsonb,
  -- All references are by id/slug and nullable — an operation composes, never copies.
  goal_profile_id uuid references goal_profiles(id) on delete set null,
  recipe_id uuid references capability_recipes(id) on delete set null,
  playbook_skill_slug text,
  runbook_document_id uuid references documents(id) on delete set null,
  schedule_id uuid references workflow_schedules(id) on delete set null,
  source_receipt_id uuid references tool_call_receipts(id) on delete set null,
  metadata jsonb not null default '{}'::jsonb,
  created_at timestamptz not null default now(),
  updated_at timestamptz not null default now(),
  constraint operations_scope_check check (
    (scope = 'global' and project_id is null)
    or (scope = 'project' and project_id is not null)
  )
);

-- Join table: which datasets an operation reads/writes.
create table operation_dataset_links (
  id uuid primary key default gen_random_uuid(),
  workspace_id uuid not null references workspaces(id) on delete cascade,
  project_id uuid references projects(id) on delete cascade,
  scope resource_scope not null default 'project',
  operation_id uuid not null references operations(id) on delete cascade,
  dataset_id uuid not null references datasets(id) on delete cascade,
  role operation_dataset_link_role not null default 'read',
  created_at timestamptz not null default now(),
  constraint operation_dataset_links_scope_check check (
    (scope = 'global' and project_id is null)
    or (scope = 'project' and project_id is not null)
  )
);

-- The compounding ledger: one row per cycle.
create table operation_cycles (
  id uuid primary key default gen_random_uuid(),
  operation_id uuid not null references operations(id) on delete cascade,
  workspace_id uuid not null references workspaces(id) on delete cascade,
  project_id uuid references projects(id) on delete cascade,
  scope resource_scope not null default 'project',
  cycle_number integer not null,
  status operation_cycle_status not null default 'open',
  opened_at timestamptz not null default now(),
  closed_at timestamptz,
  window_start timestamptz not null,
  window_end timestamptz not null,
  run_id uuid references runs(id) on delete set null,
  task_id uuid references workflow_tasks(id) on delete set null,
  actor_id uuid not null,
  -- {key: {value: number|null, source: "computed"|"agent-reported"|"insufficient-data"}}.
  kpi_measurements jsonb not null default '{}'::jsonb,
  outcome_summary text,
  next_cycle_notes text,
  receipt_id uuid references tool_call_receipts(id) on delete set null,
  metadata jsonb not null default '{}'::jsonb,
  created_at timestamptz not null default now(),
  updated_at timestamptz not null default now(),
  constraint operation_cycles_scope_check check (
    (scope = 'global' and project_id is null)
    or (scope = 'project' and project_id is not null)
  ),
  constraint operation_cycles_cycle_number_check check (cycle_number >= 1)
);

create unique index operations_workspace_slug_idx
  on operations(workspace_id, lower(slug))
  where status <> 'archived';

create index operations_workspace_status_idx
  on operations(workspace_id, status, updated_at desc);

create unique index operation_dataset_links_unique_idx
  on operation_dataset_links(operation_id, dataset_id);

create index operation_dataset_links_dataset_idx
  on operation_dataset_links(dataset_id);

create unique index operation_cycles_number_idx
  on operation_cycles(operation_id, cycle_number);

-- Defence in depth for the single-open-cycle invariant (also enforced in core).
create unique index operation_cycles_single_open_idx
  on operation_cycles(operation_id)
  where status = 'open';

create index operation_cycles_operation_opened_idx
  on operation_cycles(operation_id, opened_at desc);

-- Amendment v1.1 #1: same-workspace linkage + project compatibility, enforced at the DB (defence in
-- depth; the core linkOperationDataset path already resolves both sides in one scope). An operation
-- may never link a dataset from another workspace; a project-scoped dataset requires a matching
-- project on the link.
create or replace function public.enforce_operation_dataset_link_scope()
returns trigger
language plpgsql
set search_path = public
as $$
declare
  v_op_ws uuid;
  v_ds_ws uuid;
  v_ds_scope resource_scope;
  v_ds_project uuid;
begin
  select workspace_id into v_op_ws from operations where id = new.operation_id;
  select workspace_id, scope, project_id into v_ds_ws, v_ds_scope, v_ds_project from datasets where id = new.dataset_id;
  if v_op_ws is null or v_op_ws <> new.workspace_id then
    raise exception 'operation_dataset_links: operation % is not in workspace %', new.operation_id, new.workspace_id;
  end if;
  if v_ds_ws is null or v_ds_ws <> new.workspace_id then
    raise exception 'operation_dataset_links: dataset % is not in workspace %', new.dataset_id, new.workspace_id;
  end if;
  -- A project-scoped dataset always has a non-null project_id (its own scope check); the link must
  -- carry the same project. (Written without `is distinct from` to keep the offline SQL parser happy.)
  if v_ds_scope = 'project'::resource_scope and (new.project_id is null or new.project_id <> v_ds_project) then
    raise exception 'operation_dataset_links: project-scoped dataset % requires matching project', new.dataset_id;
  end if;
  return new;
end;
$$;

create trigger operation_dataset_links_scope_trg
  before insert or update on operation_dataset_links
  for each row execute function public.enforce_operation_dataset_link_scope();

------------------------------------------------------------------------------------------------
-- 4. workflow_schedules.target_operation_id + target CHECK extension (gardener precedent).
------------------------------------------------------------------------------------------------

alter table workflow_schedules
  add column if not exists target_operation_id uuid references operations(id) on delete set null;

alter table workflow_schedules
  drop constraint if exists workflow_schedules_target_check;

alter table workflow_schedules
  add constraint workflow_schedules_target_check check (
    (target_kind::text = 'recipe' and (target_recipe_id is not null or target_recipe_slug is not null))
    or (target_kind::text = 'tool' and target_tool_name is not null)
    or (target_kind::text = 'workflow' and target_workflow_id is not null)
    or (target_kind::text = 'operation' and target_operation_id is not null)
    or target_kind::text = 'gardener'
  );

------------------------------------------------------------------------------------------------
-- 5. RLS — read via can_read_workspace, write via can_write_workspace (goals precedent).
------------------------------------------------------------------------------------------------

alter table datasets enable row level security;
alter table dataset_ingests enable row level security;
alter table dataset_rows enable row level security;
alter table operations enable row level security;
alter table operation_dataset_links enable row level security;
alter table operation_cycles enable row level security;

create policy "read datasets" on datasets for select using (can_read_workspace(workspace_id));
create policy "write datasets" on datasets for all using (can_write_workspace(workspace_id)) with check (can_write_workspace(workspace_id));

create policy "read dataset ingests" on dataset_ingests for select using (can_read_workspace(workspace_id));
create policy "write dataset ingests" on dataset_ingests for all using (can_write_workspace(workspace_id)) with check (can_write_workspace(workspace_id));

create policy "read dataset rows" on dataset_rows for select using (can_read_workspace(workspace_id));
create policy "write dataset rows" on dataset_rows for all using (can_write_workspace(workspace_id)) with check (can_write_workspace(workspace_id));

create policy "read operations" on operations for select using (can_read_workspace(workspace_id));
create policy "write operations" on operations for all using (can_write_workspace(workspace_id)) with check (can_write_workspace(workspace_id));

create policy "read operation dataset links" on operation_dataset_links for select using (can_read_workspace(workspace_id));
create policy "write operation dataset links" on operation_dataset_links for all using (can_write_workspace(workspace_id)) with check (can_write_workspace(workspace_id));

create policy "read operation cycles" on operation_cycles for select using (can_read_workspace(workspace_id));
create policy "write operation cycles" on operation_cycles for all using (can_write_workspace(workspace_id)) with check (can_write_workspace(workspace_id));

------------------------------------------------------------------------------------------------
-- 6. dataset_query RPC — the structured deterministic query DSL (SECURITY DEFINER; not semantic top-k).
--
-- The TS evaluator (packages/core/src/datasets.ts evaluateDatasetQuery) is the semantics oracle;
-- this function mirrors it and is verified byte-for-byte by the live-Postgres backstop parity
-- suite. Strict server-side re-validation of every field against the dataset definition; NO raw
-- SQL ever crosses the boundary — the caller sends only the structured jsonb DSL.
--
-- Field grammar: `observed_at` | `dims.<key>` (key in dataset.dims) | `values.<key>` (key in
-- row_schema.properties). op: eq|neq|in|gte|lte|gt|lt. fn: sum|avg|min|max|count. Numeric
-- aggregates require a number|integer values key. Voided ingests are always excluded. Limits:
-- default 200, hard cap 2000; result reports `truncated` honestly.
------------------------------------------------------------------------------------------------

create or replace function public.dataset_query(
  p_dataset_id uuid,
  p_workspace_id uuid,
  p_project_id uuid,
  p_query jsonb
)
returns jsonb
language plpgsql
security definer
set search_path = public
as $$
declare
  v_row_schema jsonb;
  v_dims jsonb;
  v_props jsonb;
  v_dim_keys text[];
  v_prop_keys text[];
  v_numeric_keys text[];
  v_slug text;

  v_default_limit constant integer := 200;
  v_hard_cap constant integer := 2000;
  v_limit integer;

  v_group_by jsonb;
  v_aggregates jsonb;
  v_where jsonb;
  v_order_by jsonb;
  v_is_aggregate boolean;

  v_cond jsonb;
  v_field text;
  v_op text;
  v_val jsonb;
  v_col text;
  v_where_sql text := 'true';
  v_elem jsonb;
  v_in_parts text[];

  v_agg jsonb;
  v_fn text;
  v_alias text;
  v_alias_keys text[] := '{}';
  v_select_parts text[] := '{}';
  v_group_select_parts text[] := '{}';
  v_group_by_sql text[] := '{}';
  v_group_field_aliases text[] := '{}';

  v_ord jsonb;
  v_order_parts text[] := '{}';
  v_dir text;

  v_sql text;
  v_rows jsonb;
  v_count integer;
  v_truncated boolean;
  v_returned integer;
begin
  select d.row_schema, d.dims, d.slug
    into v_row_schema, v_dims, v_slug
    from datasets d
   where d.id = p_dataset_id
     and d.workspace_id = p_workspace_id
     and (
       d.scope = 'global'::resource_scope
       or (d.scope = 'project'::resource_scope
           and (d.project_id = p_project_id or (d.project_id is null and p_project_id is null)))
     );

  if v_slug is null then
    raise exception 'dataset_query: dataset % not found in scope', p_dataset_id
      using errcode = 'no_data_found';
  end if;

  v_props := coalesce(v_row_schema -> 'properties', '{}'::jsonb);
  select coalesce(array_agg(k), '{}'::text[]) into v_dim_keys
    from jsonb_array_elements_text(coalesce(v_dims, '[]'::jsonb)) as k;
  select coalesce(array_agg(k), '{}'::text[]) into v_prop_keys
    from jsonb_object_keys(v_props) as k;
  select coalesce(array_agg(k), '{}'::text[]) into v_numeric_keys
    from jsonb_object_keys(v_props) as k
   where (v_props -> k ->> 'type') in ('number', 'integer');

  v_where := coalesce(p_query -> 'where', '[]'::jsonb);
  v_group_by := coalesce(p_query -> 'groupBy', '[]'::jsonb);
  v_aggregates := coalesce(p_query -> 'aggregates', '[]'::jsonb);
  v_order_by := coalesce(p_query -> 'orderBy', '[]'::jsonb);
  v_is_aggregate := jsonb_array_length(v_group_by) > 0 or jsonb_array_length(v_aggregates) > 0;

  -- Amendment v1.1 #9: reject, never clamp.
  if p_query ? 'limit' then
    if jsonb_typeof(p_query -> 'limit') <> 'number'
       or (p_query ->> 'limit')::numeric <> floor((p_query ->> 'limit')::numeric)
       or (p_query ->> 'limit')::numeric < 1
       or (p_query ->> 'limit')::numeric > v_hard_cap then
      raise exception 'dataset_query: limit must be an integer between 1 and %', v_hard_cap
        using errcode = 'invalid_parameter_value';
    end if;
    v_limit := (p_query ->> 'limit')::integer;
  else
    v_limit := v_default_limit;
  end if;

  -- WHERE
  for v_cond in select * from jsonb_array_elements(v_where)
  loop
    v_field := v_cond ->> 'field';
    v_op := v_cond ->> 'op';
    v_val := v_cond -> 'value';
    v_col := dataset_query_field_sql(v_field, v_dim_keys, v_prop_keys);

    if v_op = 'in' then
      if jsonb_typeof(v_val) <> 'array' then
        raise exception 'dataset_query: op "in" requires an array value for field %', v_field
          using errcode = 'invalid_parameter_value';
      end if;
      v_in_parts := '{}';
      for v_elem in select * from jsonb_array_elements(v_val)
      loop
        v_in_parts := array_append(v_in_parts, quote_literal(dataset_query_scalar_text(v_elem)));
      end loop;
      if array_length(v_in_parts, 1) is null then
        v_where_sql := v_where_sql || ' and false';
      else
        v_where_sql := v_where_sql || format(' and (%s) in (%s)', v_col, array_to_string(v_in_parts, ', '));
      end if;
    elsif v_op in ('eq', 'neq') then
      v_where_sql := v_where_sql || format(' and (%s) %s %L',
        v_col,
        case when v_op = 'eq' then 'is not distinct from' else 'is distinct from' end,
        dataset_query_scalar_text(v_val));
    elsif v_op in ('gte', 'lte', 'gt', 'lt') then
      -- Amendment v1.1 #14: range ops are not allowed on string dimensions.
      if v_field like 'dims.%' then
        raise exception 'dataset_query: range op % not allowed on a dimension (%)', v_op, v_field
          using errcode = 'invalid_parameter_value';
      end if;
      v_where_sql := v_where_sql || format(' and %s %s %s',
        dataset_query_compare_lhs(v_field, v_col),
        case v_op when 'gte' then '>=' when 'lte' then '<=' when 'gt' then '>' else '<' end,
        dataset_query_compare_rhs(v_field, v_val));
    else
      raise exception 'dataset_query: unknown op %', v_op using errcode = 'invalid_parameter_value';
    end if;
  end loop;

  if v_is_aggregate then
    -- group-by select expressions (one g<N> alias per groupBy field, in order)
    v_group_select_parts := '{}';
    v_group_by_sql := '{}';
    v_group_field_aliases := '{}';
    declare
      v_gidx integer := 0;
      v_gfield text;
      v_galias text;
    begin
      for v_gfield in select value from jsonb_array_elements_text(v_group_by)
      loop
        v_gidx := v_gidx + 1;
        v_galias := 'g' || v_gidx;
        v_col := dataset_query_field_sql(v_gfield, v_dim_keys, v_prop_keys);
        v_group_select_parts := array_append(v_group_select_parts, format('%s as %I', v_col, v_galias));
        v_group_by_sql := array_append(v_group_by_sql, v_col);
        v_group_field_aliases := array_append(v_group_field_aliases, v_gfield || '=' || v_galias);
      end loop;
    end;

    -- aggregate expressions
    for v_agg in select * from jsonb_array_elements(v_aggregates)
    loop
      v_fn := v_agg ->> 'fn';
      v_field := v_agg ->> 'field';
      v_alias := coalesce(v_agg ->> 'as', v_fn || '_' || coalesce(v_field, 'count'));
      v_alias_keys := array_append(v_alias_keys, v_alias);
      if v_fn = 'count' then
        v_select_parts := array_append(v_select_parts, format('count(*)::numeric as %I', v_alias));
      elsif v_fn in ('sum', 'avg', 'min', 'max') then
        if v_field is null then
          raise exception 'dataset_query: fn % requires a field', v_fn using errcode = 'invalid_parameter_value';
        end if;
        -- Amendment v1.1 #5: a non-number value under a numeric aggregate key is a typed
        -- data_integrity error RESULT, never a SQL exception. Detect it up front (the guarded cast
        -- below then only ever sees numbers) and short-circuit with the same shape the TS oracle uses.
        declare
          v_num_key text := substring(v_field, 8);
          v_bad boolean;
        begin
          execute format(
            'select exists (select 1 from dataset_rows r where r.dataset_id = %L and %s '
              || 'and not exists (select 1 from dataset_ingests di where di.id = r.ingest_id and di.voided_at is not null) '
              || 'and (r."values" ? %L) and jsonb_typeof(r."values" -> %L) <> ''number'')',
            p_dataset_id, v_where_sql, v_num_key, v_num_key
          ) into v_bad;
          if v_bad then
            return jsonb_build_object(
              'dataset', v_slug,
              'mode', 'error',
              'error', jsonb_build_object('code', 'data_integrity',
                'message', format('values.%s holds a non-numeric value; %s cannot be computed.', v_num_key, v_fn)),
              'returned', 0,
              'truncated', false,
              'limit', v_limit
            );
          end if;
        end;
        v_col := dataset_query_values_numeric_sql(v_field, v_numeric_keys);
        v_select_parts := array_append(v_select_parts,
          format('round(%s(%s)::numeric, 6) as %I', v_fn, v_col, v_alias));
      else
        raise exception 'dataset_query: unknown fn %', v_fn using errcode = 'invalid_parameter_value';
      end if;
    end loop;

    -- ORDER BY (over group aliases / aggregate aliases)
    v_order_parts := '{}';
    for v_ord in select * from jsonb_array_elements(v_order_by)
    loop
      v_field := v_ord ->> 'field';
      v_dir := case when lower(coalesce(v_ord ->> 'dir', 'asc')) = 'desc' then 'desc' else 'asc' end;
      v_order_parts := array_append(v_order_parts,
        format('%I %s', dataset_query_result_alias(v_field, v_group_field_aliases, v_alias_keys), v_dir));
    end loop;
    -- deterministic tiebreak on the group aliases
    declare
      v_gidx integer;
    begin
      for v_gidx in 1 .. coalesce(array_length(v_group_by_sql, 1), 0)
      loop
        v_order_parts := array_append(v_order_parts, format('%I asc', 'g' || v_gidx));
      end loop;
    end;

    v_sql := format(
      'select coalesce(jsonb_agg(to_jsonb(t.*) order by %s), ''[]''::jsonb), count(*) from ('
        || 'select %s from dataset_rows r where r.dataset_id = %L and %s '
        || 'and not exists (select 1 from dataset_ingests di where di.id = r.ingest_id and di.voided_at is not null) '
        || 'group by %s) t',
      case when array_length(v_order_parts, 1) is null then '1' else array_to_string(v_order_parts, ', ') end,
      array_to_string(v_group_select_parts || v_select_parts, ', '),
      p_dataset_id,
      v_where_sql,
      case when array_length(v_group_by_sql, 1) is null then '1' else array_to_string(v_group_by_sql, ', ') end
    );
    -- when there is no group-by, group over the whole set (single aggregate row)
    if array_length(v_group_by_sql, 1) is null then
      v_sql := replace(v_sql, 'group by 1)', ')');
    end if;

    execute v_sql into v_rows, v_count;

    -- shape group rows into { group: {field:value}, values: {alias:number} } via a mapping pass
    v_returned := least(coalesce(jsonb_array_length(v_rows), 0), v_limit);
    v_truncated := coalesce(jsonb_array_length(v_rows), 0) > v_limit;
    v_rows := dataset_query_shape_groups(v_rows, v_group_field_aliases, v_alias_keys, v_limit);

    return jsonb_build_object(
      'dataset', v_slug,
      'mode', 'aggregate',
      'groups', v_rows,
      'returned', v_returned,
      'truncated', v_truncated,
      'limit', v_limit
    );
  else
    -- plain row select
    v_order_parts := '{}';
    for v_ord in select * from jsonb_array_elements(v_order_by)
    loop
      v_field := v_ord ->> 'field';
      v_dir := case when lower(coalesce(v_ord ->> 'dir', 'asc')) = 'desc' then 'desc' else 'asc' end;
      v_col := dataset_query_field_sql(v_field, v_dim_keys, v_prop_keys);
      v_order_parts := array_append(v_order_parts, format('%s %s', v_col, v_dir));
    end loop;
    -- Amendment v1.1 #14: default plain-select order observed_at ASC, ingest_id ASC, id ASC.
    v_order_parts := array_append(v_order_parts, 'r.observed_at asc');
    v_order_parts := array_append(v_order_parts, 'r.ingest_id asc');
    v_order_parts := array_append(v_order_parts, 'r.id asc');

    v_sql := format(
      'select coalesce(jsonb_agg(jsonb_build_object('
        || '''id'', r.id, ''observedAt'', to_char(r.observed_at at time zone ''UTC'', ''YYYY-MM-DD"T"HH24:MI:SS.MS"Z"''), '
        || '''dims'', r.dims, ''values'', r."values") order by %s), ''[]''::jsonb), count(*) '
        || 'from (select * from dataset_rows r where r.dataset_id = %L and %s '
        || 'and not exists (select 1 from dataset_ingests di where di.id = r.ingest_id and di.voided_at is not null) '
        || 'order by %s limit %s) r',
      array_to_string(v_order_parts, ', '),
      p_dataset_id,
      v_where_sql,
      array_to_string(v_order_parts, ', '),
      v_limit + 1
    );

    execute v_sql into v_rows, v_count;
    v_returned := least(coalesce(jsonb_array_length(v_rows), 0), v_limit);
    v_truncated := coalesce(jsonb_array_length(v_rows), 0) > v_limit;
    if v_truncated then
      v_rows := (select coalesce(jsonb_agg(e), '[]'::jsonb)
                   from (select e from jsonb_array_elements(v_rows) with ordinality as x(e, n)
                          where n <= v_limit) s);
    end if;

    return jsonb_build_object(
      'dataset', v_slug,
      'mode', 'rows',
      'rows', v_rows,
      'returned', v_returned,
      'truncated', v_truncated,
      'limit', v_limit
    );
  end if;
end;
$$;

-- Field-grammar → SQL column helpers. STABLE, no table access; validate the field against the
-- dataset definition and raise on anything outside the grammar (hostile field names cannot escape).
create or replace function public.dataset_query_field_sql(p_field text, p_dim_keys text[], p_prop_keys text[])
returns text
language plpgsql
immutable
set search_path = public
as $$
declare
  v_key text;
begin
  if p_field = 'observed_at' then
    return 'r.observed_at';
  elsif p_field like 'dims.%' then
    v_key := substring(p_field, 6);
    if not (v_key = any(p_dim_keys)) then
      raise exception 'dataset_query: unknown dims key %', v_key using errcode = 'invalid_parameter_value';
    end if;
    return format('(r.dims ->> %L)', v_key);
  elsif p_field like 'values.%' then
    v_key := substring(p_field, 8);
    if not (v_key = any(p_prop_keys)) then
      raise exception 'dataset_query: unknown values key %', v_key using errcode = 'invalid_parameter_value';
    end if;
    return format('(r."values" ->> %L)', v_key);
  else
    raise exception 'dataset_query: invalid field %', p_field using errcode = 'invalid_parameter_value';
  end if;
end;
$$;

create or replace function public.dataset_query_values_numeric_sql(p_field text, p_numeric_keys text[])
returns text
language plpgsql
immutable
set search_path = public
as $$
declare
  v_key text;
begin
  if p_field like 'values.%' then
    v_key := substring(p_field, 8);
    if not (v_key = any(p_numeric_keys)) then
      raise exception 'dataset_query: numeric aggregate requires a number/integer values key, got %', v_key
        using errcode = 'invalid_parameter_value';
    end if;
    -- Guarded cast (amendment v1.1 #5): a non-number value becomes NULL, never a SQL exception.
    return format('(case when jsonb_typeof(r."values" -> %L) = ''number'' then (r."values" ->> %L)::numeric else null end)', v_key, v_key);
  else
    raise exception 'dataset_query: numeric aggregate field must be values.<key>, got %', p_field
      using errcode = 'invalid_parameter_value';
  end if;
end;
$$;

-- LHS/RHS builders for ordered comparisons: observed_at compares as timestamptz, values.<key> as
-- numeric, dims.<key> as text.
create or replace function public.dataset_query_compare_lhs(p_field text, p_col text)
returns text
language plpgsql
immutable
set search_path = public
as $$
declare
  v_key text;
begin
  if p_field = 'observed_at' then
    return 'r.observed_at';
  elsif p_field like 'values.%' then
    -- Guarded cast (amendment v1.1 #5): non-number → NULL → comparison is false (row excluded),
    -- matching the TS evaluator's `comparableNumber` undefined path.
    v_key := substring(p_field, 8);
    return format('(case when jsonb_typeof(r."values" -> %L) = ''number'' then (r."values" ->> %L)::numeric else null end)', v_key, v_key);
  else
    return p_col;
  end if;
end;
$$;

create or replace function public.dataset_query_compare_rhs(p_field text, p_val jsonb)
returns text
language plpgsql
immutable
set search_path = public
as $$
begin
  if p_field = 'observed_at' then
    return format('%L::timestamptz', dataset_query_scalar_text(p_val));
  elsif p_field like 'values.%' then
    return format('%L::numeric', dataset_query_scalar_text(p_val));
  else
    return quote_literal(dataset_query_scalar_text(p_val));
  end if;
end;
$$;

-- jsonb scalar → text (string/number/boolean). Objects/arrays are rejected.
create or replace function public.dataset_query_scalar_text(p_val jsonb)
returns text
language plpgsql
immutable
set search_path = public
as $$
begin
  if p_val is null or jsonb_typeof(p_val) = 'null' then
    return null;
  elsif jsonb_typeof(p_val) in ('string', 'number', 'boolean') then
    return p_val #>> '{}';
  else
    raise exception 'dataset_query: scalar value required, got %', jsonb_typeof(p_val)
      using errcode = 'invalid_parameter_value';
  end if;
end;
$$;

-- Map a result-field name in orderBy to the physical alias (group alias gN or aggregate alias).
create or replace function public.dataset_query_result_alias(p_field text, p_group_aliases text[], p_agg_aliases text[])
returns text
language plpgsql
immutable
set search_path = public
as $$
declare
  v_pair text;
  v_parts text[];
begin
  foreach v_pair in array p_group_aliases
  loop
    v_parts := string_to_array(v_pair, '=');
    if v_parts[1] = p_field then
      return v_parts[2];
    end if;
  end loop;
  if p_field = any(p_agg_aliases) then
    return p_field;
  end if;
  raise exception 'dataset_query: orderBy field % is not a group key or aggregate alias', p_field
    using errcode = 'invalid_parameter_value';
end;
$$;

-- Shape raw group rows ({g1,g2,alias...}) into { group:{field:value}, values:{alias:number} }.
create or replace function public.dataset_query_shape_groups(
  p_rows jsonb,
  p_group_aliases text[],
  p_agg_aliases text[],
  p_limit integer
)
returns jsonb
language plpgsql
immutable
set search_path = public
as $$
declare
  v_out jsonb := '[]'::jsonb;
  v_row jsonb;
  v_group jsonb;
  v_values jsonb;
  v_pair text;
  v_parts text[];
  v_alias text;
  v_n integer := 0;
begin
  for v_row in select value from jsonb_array_elements(p_rows)
  loop
    v_n := v_n + 1;
    if v_n > p_limit then
      exit;
    end if;
    v_group := '{}'::jsonb;
    foreach v_pair in array p_group_aliases
    loop
      v_parts := string_to_array(v_pair, '=');
      v_group := v_group || jsonb_build_object(v_parts[1], v_row -> v_parts[2]);
    end loop;
    v_values := '{}'::jsonb;
    foreach v_alias in array p_agg_aliases
    loop
      v_values := v_values || jsonb_build_object(v_alias,
        case when (v_row -> v_alias) is null or jsonb_typeof(v_row -> v_alias) = 'null'
             then null
             else (v_row ->> v_alias)::numeric end);
    end loop;
    v_out := v_out || jsonb_build_array(jsonb_build_object('group', v_group, 'values', v_values));
  end loop;
  return v_out;
end;
$$;

-- SECURITY DEFINER ACL discipline: revoke from public/anon/authenticated, grant to service_role only.
revoke execute on function public.dataset_query(uuid, uuid, uuid, jsonb) from public, anon, authenticated;
grant execute on function public.dataset_query(uuid, uuid, uuid, jsonb) to service_role;
revoke execute on function public.dataset_query_field_sql(text, text[], text[]) from public, anon, authenticated;
grant execute on function public.dataset_query_field_sql(text, text[], text[]) to service_role;
revoke execute on function public.dataset_query_values_numeric_sql(text, text[]) from public, anon, authenticated;
grant execute on function public.dataset_query_values_numeric_sql(text, text[]) to service_role;
revoke execute on function public.dataset_query_compare_lhs(text, text) from public, anon, authenticated;
grant execute on function public.dataset_query_compare_lhs(text, text) to service_role;
revoke execute on function public.dataset_query_compare_rhs(text, jsonb) from public, anon, authenticated;
grant execute on function public.dataset_query_compare_rhs(text, jsonb) to service_role;
revoke execute on function public.dataset_query_scalar_text(jsonb) from public, anon, authenticated;
grant execute on function public.dataset_query_scalar_text(jsonb) to service_role;
revoke execute on function public.dataset_query_result_alias(text, text[], text[]) from public, anon, authenticated;
grant execute on function public.dataset_query_result_alias(text, text[], text[]) to service_role;
revoke execute on function public.dataset_query_shape_groups(jsonb, text[], text[], integer) from public, anon, authenticated;
grant execute on function public.dataset_query_shape_groups(jsonb, text[], text[], integer) to service_role;

------------------------------------------------------------------------------------------------
-- 7. operation_cycle_open_once — atomic single-open reservation (amendment v1.1 #2).
--
-- The partial unique index `operation_cycles_single_open_idx` is the durable atomic guarantee: two
-- open cycles for one operation are physically impossible. This RPC is the CAS insert path that
-- surfaces the conflict as a clean null (the loser records `cycle_overrun`) rather than a raised
-- error, mirroring the workflow-claim RPC pattern. `cycle_number` is allocated as max+1 under the
-- same insert; a race that loses on either the open-partial index or the (operation_id,
-- cycle_number) unique index converges to null. The runner path (v1) drives multi-instance opens
-- through here; the in-memory/JSONL synchronous check-and-insert is the single-writer equivalent.
------------------------------------------------------------------------------------------------

create or replace function public.operation_cycle_open_once(
  p_operation_id uuid,
  p_workspace_id uuid,
  p_project_id uuid,
  p_scope resource_scope,
  p_actor_id uuid,
  p_window_start timestamptz,
  p_window_end timestamptz,
  p_opened_at timestamptz,
  p_cycle_id uuid
)
returns public.operation_cycles
language plpgsql
security definer
set search_path = public
as $$
declare
  v_row public.operation_cycles%rowtype;
begin
  insert into public.operation_cycles (
    id, operation_id, workspace_id, project_id, scope, cycle_number, status,
    opened_at, window_start, window_end, actor_id, kpi_measurements, created_at, updated_at
  )
  select
    p_cycle_id, p_operation_id, p_workspace_id, p_project_id, p_scope,
    coalesce(max(c.cycle_number), 0) + 1, 'open'::operation_cycle_status,
    p_opened_at, p_window_start, p_window_end, p_actor_id, '{}'::jsonb, now(), now()
  from public.operation_cycles c
  where c.operation_id = p_operation_id
  returning * into v_row;

  return v_row;
exception
  when unique_violation then
    -- Another open cycle (or a cycle_number race) won: the caller treats null as cycle_already_open.
    return null;
end;
$$;

revoke execute on function public.operation_cycle_open_once(uuid, uuid, uuid, resource_scope, uuid, timestamptz, timestamptz, timestamptz, uuid) from public, anon, authenticated;
grant execute on function public.operation_cycle_open_once(uuid, uuid, uuid, resource_scope, uuid, timestamptz, timestamptz, timestamptz, uuid) to service_role;

------------------------------------------------------------------------------------------------
-- 8. Agent-enrollment rehome registry — the 6 new workspace-scoped tables rehome on claim
--    (forward-only re-creation of the full list; mirrors 20260625211126).
------------------------------------------------------------------------------------------------

create or replace function public.agent_enrollment_rehome_tables()
returns text[]
language sql
stable
security definer
set search_path = public
as $$
  select array[
    'resource_permissions',
    'sessions',
    'actor_scope_intents',
    'runs',
    'run_events',
    'trigger_registrations',
    'inbound_events',
    'mcp_connections',
    'integration_connections',
    'extension_catalog_entries',
    'workspace_extension_installs',
    'project_tool_bindings',
    'session_extension_activations',
    'context_sources',
    'documents',
    'document_revisions',
    'document_chunks',
    'document_index_jobs',
    'tool_catalog_entries',
    'capability_recipes',
    'capability_recipe_versions',
    'recipe_run_plans',
    'agent_templates',
    'agent_template_versions',
    'agent_template_installs',
    'workflow_schedules',
    'workflow_tasks',
    'delegation_records',
    'delegation_messages',
    'compaction_artifacts',
    'acp_sessions',
    'acp_capability_snapshots',
    'approval_requests',
    'approval_consumptions',
    'tool_invocation_attempts',
    'tool_trust_presets',
    'tool_call_receipts',
    'memories',
    'memory_provider_connections',
    'memory_offload_candidates',
    'goal_profiles',
    'goal_resource_links',
    'datasets',
    'dataset_ingests',
    'dataset_rows',
    'operations',
    'operation_dataset_links',
    'operation_cycles',
    'facts',
    'skill_candidates',
    'skill_packages',
    'skill_usage_records',
    'skill_sync_state',
    'skill_tombstones',
    'skill_improvements',
    'retrieval_usage_records',
    'skill_forge_reviews',
    'skill_support_files',
    'skill_curation_runs',
    'skill_forge_observations',
    'skill_forge_clusters',
    'skill_forge_feedback',
    'tool_enrichment_feedback',
    'soul_profiles',
    'soul_events',
    'seat_profiles',
    'seat_profile_events',
    'agent_registrations',
    'agent_harness_profiles',
    'hook_events',
    'agent_heartbeats',
    'policy_bundles',
    'policy_rules',
    'policy_decision_events',
    'policy_test_cases',
    'policy_simulation_runs',
    'retrieval_receipts',
    'embedding_docs',
    'embedding_chats',
    'embedding_receipts',
    'embedding_repo_chunks',
    'embedding_memories',
    'skills_embeddings',
    'tools_embeddings',
    'encryption_key_records',
    'encrypted_payloads',
    'resource_versions',
    'checkpoints',
    'checkpoint_items',
    'audit_events',
    'agent_handoffs',
    'handoff_loads',
    'resource_crews',
    'resource_crew_members',
    'resource_scope_bindings',
    'resource_share_grants',
    'resource_promotions',
    'resource_contributors',
    'workflow_live_items',
    'war_room_events',
    'agent_enrollments',
    'bench_traces',
    'bench_experiment_events',
    'workspace_tuning_overrides',
    'scratchpad_notes',
    'workspace_setup_progress',
    'bench_latency_spans',
    'tool_invocation_sagas',
    'skill_outcome_events',
    'health_score_snapshots'
  ]::text[];
$$;

revoke execute on function public.agent_enrollment_rehome_tables() from public, anon;
grant execute on function public.agent_enrollment_rehome_tables() to authenticated, service_role;
