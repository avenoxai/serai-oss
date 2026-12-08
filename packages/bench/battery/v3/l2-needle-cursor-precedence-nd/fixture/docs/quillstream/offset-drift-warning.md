# Offset drift under writes

Offset paging (`page_offset`/`start_index`) can skip or duplicate rows when the dataset changes between requests. Cursor paging is recommended precisely because it is insertion-stable. This is a reason to PREFER the cursor param, not a statement of its name.
