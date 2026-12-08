-- Keep the deterministic demo owner compatible with auth-backed FKs on
-- remote projects, where supabase/seed.sql is not applied through raw SQL.

insert into auth.users (
  id,
  instance_id,
  aud,
  role,
  email,
  encrypted_password,
  email_confirmed_at,
  raw_app_meta_data,
  raw_user_meta_data,
  created_at,
  updated_at
)
values (
  '00000000-0000-4000-8000-000000000001',
  '00000000-0000-0000-0000-000000000000',
  'authenticated',
  'authenticated',
  'serai-seed-owner@example.invalid',
  '',
  now(),
  '{"provider": "email", "providers": ["email"]}'::jsonb,
  '{"name": "Serai Seed Owner", "seeded": true}'::jsonb,
  now(),
  now()
)
on conflict (id) do update set
  email = excluded.email,
  raw_app_meta_data = excluded.raw_app_meta_data,
  raw_user_meta_data = excluded.raw_user_meta_data,
  updated_at = now();
