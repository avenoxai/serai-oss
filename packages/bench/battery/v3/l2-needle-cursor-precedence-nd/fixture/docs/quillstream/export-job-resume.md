# Export job resume token

The bulk export worker persists a resume token internally and resumes via `after_id` keyset scans against the primary index. Public callers never see or send these tokens; they are an implementation detail of the export pipeline.
