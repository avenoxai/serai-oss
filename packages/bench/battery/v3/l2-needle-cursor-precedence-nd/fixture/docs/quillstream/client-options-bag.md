# Client options bag mapping

When you call `client.list({ cursor, limit })`, the options bag keys are NOT the wire params. The transport maps `cursor` (alias) to the wire continuation param and `limit` to `page_size`. If you bypass the client and hit HTTP directly, you must use wire names.
