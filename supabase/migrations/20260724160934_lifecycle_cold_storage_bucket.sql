-- Production data lifecycle M4: private immutable evidence cold tier.
-- The service-role backend is the only writer/reader. No anon/authenticated
-- storage.objects policies are granted for this bucket.

insert into storage.buckets (
  id,
  name,
  public,
  file_size_limit,
  allowed_mime_types
)
values (
  'serai-lifecycle-cold',
  'serai-lifecycle-cold',
  false,
  536870912,
  array['application/json']::text[]
)
on conflict (id) do update
set
  public = false,
  file_size_limit = excluded.file_size_limit,
  allowed_mime_types = excluded.allowed_mime_types;
