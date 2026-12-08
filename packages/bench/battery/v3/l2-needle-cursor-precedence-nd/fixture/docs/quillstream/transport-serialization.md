# Where serialization happens

The mapping from SDK alias (`cursor`/`next_token`/`nextCursor`) to the wire continuation parameter happens in the transport layer's request encoder. If you replace the transport or hand-build requests, that mapping is YOUR responsibility.
