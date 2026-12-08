# Paging overview

quillstream supports two paging styles on the list endpoint: cursor mode and offset mode. Cursor mode is preferred and is selected by supplying the continuation parameter. Offset mode is legacy and selected by `page_offset`/`start_index` when no cursor is present. The two modes are mutually exclusive on a single request.
