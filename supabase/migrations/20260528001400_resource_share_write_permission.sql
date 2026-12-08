-- Allow explicit write-capable resource grants without treating raw-I/O access
-- as mutation authority.

alter table resource_share_grants drop constraint if exists resource_share_grants_permission_check;
alter table resource_share_grants
  add constraint resource_share_grants_permission_check check (
    permission in ('read', 'use', 'write', 'raw-io')
  );
