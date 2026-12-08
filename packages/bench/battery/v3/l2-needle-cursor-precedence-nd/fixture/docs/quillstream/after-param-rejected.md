# The bare `after` parameter

Some REST-style APIs name their cursor `after`. quillstream's list endpoint does not: a bare `after` query parameter is silently ignored and the listing restarts from the top. `after` is a common wrong guess.
