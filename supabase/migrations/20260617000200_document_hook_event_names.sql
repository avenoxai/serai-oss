-- Document lifecycle mutations are recorded in hook_events so document
-- changes stay visible in the same audit stream as agent lifecycle events.
alter type hook_event_name add value if not exists 'DocumentCreated';
alter type hook_event_name add value if not exists 'DocumentChanged';
