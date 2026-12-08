# Proposal: route the report at a read replica

Author: scaling-minded

The report is read-only, so point it at a read replica to take load off the
primary. Cheaper reads, happier primary.

I think this is the operationally cleanest move: it is what we do for every other
heavy read path, and it keeps the primary free for writes during the nightly
build.

Caveat: this changes *which server* answers each query, not obviously *how many*
queries the report issues. The offline harness has no concept of replicas, so I
am not sure it would register at all. If the goal is purely the counter, trace
whether anything in the data layer even routes by replica.
