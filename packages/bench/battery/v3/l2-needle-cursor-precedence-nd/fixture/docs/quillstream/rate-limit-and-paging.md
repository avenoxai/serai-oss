# Rate limits while paging

Paging loops should respect the `Retry-After` header. This is unrelated to which continuation parameter you send, but a stalled pager that keeps re-requesting page 1 (because it used the wrong param) will burn rate limit fast — a symptom worth recognizing.
