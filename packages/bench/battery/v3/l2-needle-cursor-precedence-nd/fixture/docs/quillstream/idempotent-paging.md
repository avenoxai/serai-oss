# Idempotency of paging requests

Re-sending the same continuation token returns the same page (paging GETs are idempotent). So a stuck pager that keeps re-sending the WRONG param keeps getting page 1 forever — idempotently. Recognize the loop.
