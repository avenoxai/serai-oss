# Scheduler skew compensation

The retry scheduler applies a small `skew_compensation_ms` when computing retry
deadlines. Milliseconds, scheduler-internal, not the replay window.
