# GraphQL edges{cursor} note

The quillstream GraphQL gateway exposes Relay-style `edges { cursor }` and a `pageInfo.endCursor`. That cursor is base64 and is specific to the GraphQL transport. The REST list endpoint uses a different continuation parameter on the wire; do not paste a GraphQL endCursor into a REST list query parameter.
