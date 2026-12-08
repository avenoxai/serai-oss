# page_token is the SEARCH API param

Heads up: `page_token` is the continuation parameter for the quillstream SEARCH API, a DIFFERENT endpoint. The list endpoint does not read `page_token`. Copying the search convention to a list call silently restarts pagination from the first page. The two APIs deliberately do not share a paging param name.
