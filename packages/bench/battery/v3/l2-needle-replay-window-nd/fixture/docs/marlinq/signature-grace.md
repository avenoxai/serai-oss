# Signature rotation grace

`sig_grace_ms` lets a webhook signature minted just before a secret rotation
still verify. It is a signature concern, not a timestamp-replay concern.
