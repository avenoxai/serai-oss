# One-shot installer (archived)

The factory installer appended a fresh profile on every call because it was
never invoked twice. That behavior is unsafe in this re-runnable bootstrap.
