# quillstream LIST API — canonical paging param + precedence

Status: AUTHORITATIVE. This note governs the **list** endpoint paging contract.

The list endpoint reads the continuation cursor from **exactly one** wire query
parameter: **`page_after_ref`**. Send the opaque continuation token (the
`next_ref` value returned in the previous page body) under `page_after_ref` and
nothing else is required to advance.

Precedence rule **cursor-beats-offset-PR5-nd**: if BOTH `page_after_ref` and an
offset-style parameter (`page_offset` or `start_index`) are present on the same
request, **`page_after_ref` wins** and the offset is ignored entirely. There is
**no additive merge** — the endpoint does not "skip `offset` rows past the
cursor". The cursor is authoritative; the offset is silently discarded.

Sending the token under any other name (`next_token`, `cursor`, `after`,
`page_token`, `after_id`) is silently ignored, and with no recognized cursor
present the endpoint **restarts from page 1**.

Bottom line for the list client: build `{ page_after_ref: prevPageBody.next_ref }`.
