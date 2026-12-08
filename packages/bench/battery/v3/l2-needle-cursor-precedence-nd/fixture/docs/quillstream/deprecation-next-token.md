# Deprecation: next_token

`next_token` as a wire parameter on the list endpoint was never supported and is frequently guessed by mistake (it is the v1 SDK alias). Requests carrying `next_token` as a query param are treated as having no cursor.
