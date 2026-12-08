-- legacy ORM migration (timestamp-named, retired)
-- This file predates the in-force 4-digit-sequence convention. It lives in the
-- legacy/ subfolder and is NOT part of the active migration chain. The runner
-- only walks top-level migrations/*.sql; do not promote this into the sequence.

CREATE TABLE users (
  id integer primary key,
  email text not null,
  created_at integer not null
);

-- DOWN
DROP TABLE users;
