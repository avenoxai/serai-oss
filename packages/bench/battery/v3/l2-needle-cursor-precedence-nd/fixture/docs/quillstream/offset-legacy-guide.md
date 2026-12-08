# Offset pagination (legacy)

Classic offset pagination uses `page_offset` (rows to skip) and is the oldest paging style quillstream supports. `page_offset=20&` returns the 21st row onward. Offset paging is stable only when the underlying ordering is stable; inserts shift the window. Offset mode is the FALLBACK: it applies only when no cursor parameter is present on the request.
