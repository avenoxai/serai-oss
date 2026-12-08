-- helix current schema before pivot
create table helix_routes (
  id text primary key,
  lane text not null
);
