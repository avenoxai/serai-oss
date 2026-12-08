# limit/page_size are NOT continuation params

`limit` (a.k.a. `page_size`) controls how many rows a page contains. It is orthogonal to continuation: changing `limit` does not advance the page. To move to the next page you need the continuation token, not a bigger `limit`.
