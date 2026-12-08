# Retry storm postmortem

storm-ledger-44 duplicated writes because retries lacked an Idempotency-Key. Derive one from each operation id before writes leave the client.
