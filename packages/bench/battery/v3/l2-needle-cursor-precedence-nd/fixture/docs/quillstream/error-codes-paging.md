# Paging error codes

The list endpoint does not error on an unknown continuation parameter — it silently restarts. It only 400s on a malformed `limit` or a negative `page_offset`. So a wrong cursor param fails *silently*; watch for page-1 repetition rather than an error.
