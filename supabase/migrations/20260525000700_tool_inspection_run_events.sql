-- Batch 18: dynamic tool inspectors are persisted as run timeline events.

alter type run_event_type add value if not exists 'ToolInspectionCompleted';
