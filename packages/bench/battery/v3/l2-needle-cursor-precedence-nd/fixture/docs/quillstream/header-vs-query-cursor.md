# Cursor goes in the query, not a header

The list endpoint reads the continuation token from a QUERY parameter, not from a request header. A few competing APIs use an `X-Cursor` header; quillstream's list endpoint does not — a cursor sent as a header is ignored and the listing restarts.
