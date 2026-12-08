# SDK auto-pager

`client.list().autoPage()` hides paging entirely: it reads `next_ref`, re-sends it under the correct wire param, and yields rows until exhaustion. Use it when you can. Manual pagers must replicate exactly what it does on the wire.
