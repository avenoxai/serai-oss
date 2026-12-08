# Replay window overview

A webhook event is admitted only if its timestamp is recent enough — i.e. its
skew into the past is within the replay tolerance. Too-old events are treated as
replays and rejected. The tolerance is configured in `config/ingest.yaml`. Read
the migration note before editing: the unit is not seconds.
