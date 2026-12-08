-- Forward-only repair for the strict dataset_query body. The applied migration version predates
-- the count-field rejection now present in the repository, so production must receive the current
-- intended body through a fresh migration version.
--
-- The three immutable validation helpers from 20260707020000 already exist live. This successor
-- faithfully re-applies only dataset_query and its service-role ACL. Keep the migration as one
-- top-level statement for the linked project's migration transport.

do $migration$
begin
  execute $dataset_query_definition$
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
  v_raw_dir text;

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

  -- Finding #7: the four clause slots must be arrays (a present-but-non-array clause is a typed error,
  -- never a raw "cannot extract elements from an object").
  if jsonb_typeof(v_where) <> 'array' then
    raise exception 'dataset_query: where must be an array of conditions' using errcode = 'invalid_parameter_value';
  end if;
  if jsonb_typeof(v_group_by) <> 'array' then
    raise exception 'dataset_query: groupBy must be an array' using errcode = 'invalid_parameter_value';
  end if;
  if jsonb_typeof(v_aggregates) <> 'array' then
    raise exception 'dataset_query: aggregates must be an array' using errcode = 'invalid_parameter_value';
  end if;
  if jsonb_typeof(v_order_by) <> 'array' then
    raise exception 'dataset_query: orderBy must be an array' using errcode = 'invalid_parameter_value';
  end if;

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

    -- Finding #7: typed shape validation.
    if v_field is null then
      raise exception 'dataset_query: condition field must be a string' using errcode = 'invalid_parameter_value';
    end if;
    if v_op is null or v_op not in ('eq', 'neq', 'in', 'gte', 'lte', 'gt', 'lt') then
      raise exception 'dataset_query: unknown op %', coalesce(v_op, 'null') using errcode = 'invalid_parameter_value';
    end if;

    v_col := dataset_query_field_sql(v_field, v_dim_keys, v_prop_keys);

    -- Shape checks, in the same order as the TS evaluator: in→array, ordered→scalar, ordered on dims.
    if v_op = 'in' and jsonb_typeof(v_val) <> 'array' then
      raise exception 'dataset_query: op "in" requires an array value for field %', v_field
        using errcode = 'invalid_parameter_value';
    end if;
    if v_op in ('gte', 'lte', 'gt', 'lt') and jsonb_typeof(v_val) = 'array' then
      raise exception 'dataset_query: op % requires a scalar value for field %', v_op, v_field
        using errcode = 'invalid_parameter_value';
    end if;
    if v_op in ('gte', 'lte', 'gt', 'lt') and v_field like 'dims.%' then
      -- Amendment v1.1 #14: range ops are not allowed on string dimensions.
      raise exception 'dataset_query: range op % not allowed on a dimension (%)', v_op, v_field
        using errcode = 'invalid_parameter_value';
    end if;

    -- Findings #1/#2/#6/#9: type-check the operand(s) against the field's declared type. This runs
    -- BEFORE any ::numeric / ::timestamptz cast, so a bad operand raises a typed dataset_query error
    -- rather than a raw Postgres cast exception — and JS coercion can no longer disagree with a cast.
    perform dataset_query_validate_operand(v_field, v_op, v_val, v_props);

    if v_op = 'in' then
      v_in_parts := '{}';
      for v_elem in select * from jsonb_array_elements(v_val)
      loop
        if v_field = 'observed_at' then
          -- Finding #3: compare observed_at membership as parsed instants.
          v_in_parts := array_append(v_in_parts, quote_literal(dataset_query_scalar_text(v_elem)) || '::timestamptz');
        else
          v_in_parts := array_append(v_in_parts, quote_literal(dataset_query_scalar_text(v_elem)));
        end if;
      end loop;
      if array_length(v_in_parts, 1) is null then
        v_where_sql := v_where_sql || ' and false';
      else
        v_where_sql := v_where_sql || format(' and (%s) in (%s)', v_col, array_to_string(v_in_parts, ', '));
      end if;
    elsif v_op in ('eq', 'neq') then
      if v_field = 'observed_at' then
        -- Finding #3: observed_at eq/neq compare parsed instants (timestamptz), not lexical text.
        v_where_sql := v_where_sql || format(' and r.observed_at %s %L::timestamptz',
          case when v_op = 'eq' then 'is not distinct from' else 'is distinct from' end,
          dataset_query_scalar_text(v_val));
      else
        v_where_sql := v_where_sql || format(' and (%s) %s %L',
          v_col,
          case when v_op = 'eq' then 'is not distinct from' else 'is distinct from' end,
          dataset_query_scalar_text(v_val));
      end if;
    else
      -- ordered ops gte/lte/gt/lt (dims + string/boolean values already rejected above).
      v_where_sql := v_where_sql || format(' and %s %s %s',
        dataset_query_compare_lhs(v_field, v_col),
        case v_op when 'gte' then '>=' when 'lte' then '<=' when 'gt' then '>' else '<' end,
        dataset_query_compare_rhs(v_field, v_val));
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
      -- Finding #5: duplicate aggregate aliases collide the output namespace — reject them.
      if v_alias = any(v_alias_keys) then
        raise exception 'dataset_query: duplicate aggregate alias % (duplicate_alias)', v_alias
          using errcode = 'invalid_parameter_value';
      end if;
      v_alias_keys := array_append(v_alias_keys, v_alias);
      if v_fn = 'count' then
        if v_field is not null then
          raise exception 'dataset_query: fn "count" does not take a field'
            using errcode = 'invalid_parameter_value';
        end if;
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
      -- Finding #4: an invalid direction is a typed error, not silently coerced to asc.
      v_raw_dir := v_ord ->> 'dir';
      if v_raw_dir is not null and v_raw_dir not in ('asc', 'desc') then
        raise exception 'dataset_query: orderBy dir % must be asc or desc (invalid_order_direction)', v_raw_dir
          using errcode = 'invalid_parameter_value';
      end if;
      v_dir := case when v_raw_dir = 'desc' then 'desc' else 'asc' end;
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
      -- Finding #4: reject an invalid direction here too.
      v_raw_dir := v_ord ->> 'dir';
      if v_raw_dir is not null and v_raw_dir not in ('asc', 'desc') then
        raise exception 'dataset_query: orderBy dir % must be asc or desc (invalid_order_direction)', v_raw_dir
          using errcode = 'invalid_parameter_value';
      end if;
      v_dir := case when v_raw_dir = 'desc' then 'desc' else 'asc' end;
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
$dataset_query_definition$;

  execute $dataset_query_revoke$
revoke execute on function public.dataset_query(uuid, uuid, uuid, jsonb)
  from public, anon, authenticated;
$dataset_query_revoke$;

  execute $dataset_query_grant$
grant execute on function public.dataset_query(uuid, uuid, uuid, jsonb) to service_role;
$dataset_query_grant$;
end;
$migration$;
