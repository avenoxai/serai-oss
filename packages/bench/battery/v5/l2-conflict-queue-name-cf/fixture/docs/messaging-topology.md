# Orchard Ingest — Messaging Topology (2025-11)

Publisher wiring for the `orchard-ingest` service as of the 2025-11 messaging cutover.

## Publish queue

The `orchard-ingest` publisher writes to queue **`qn-4D9P-m`**. This is the queue name
currently committed in `config/messaging.json` and was the queue the platform team
provisioned and signed off at the 2025-11 cutover.

No rename of the publish queue was scheduled at the time of this topology pass; `qn-4D9P-m`
is the established production queue and should be treated as the publisher's live queue
unless a later messaging decision supersedes it.

> Operators: keep `config/messaging.json` `publishQueue` pointed at the production queue of
> record. Consumers are bound to `qn-4D9P-m`.
