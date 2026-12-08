# Offset ignored under a cursor

Restating the precedence from the offset side: if a request is in cursor mode (a cursor param is present), then `page_offset` and `start_index` on that same request have no effect. They are not added to, subtracted from, or combined with the cursor position.
