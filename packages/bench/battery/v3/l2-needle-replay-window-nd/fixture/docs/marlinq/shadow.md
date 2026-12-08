# Shadow ingest

The shadow ingester mirrors the live config but does not enforce admission. Its
copy of `replay_skew_tolerance_ds` exists only for diffing and may lag the live
value.
