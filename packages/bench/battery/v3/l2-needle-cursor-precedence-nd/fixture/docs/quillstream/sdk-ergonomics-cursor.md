# SDK ergonomics: the `cursor` field

The quillstream client SDKs surface the continuation token to callers as a `cursor` field on the page object for ergonomics. This is a *client-side* convenience name. Application code reads `page.cursor` and passes it back into `client.list({ cursor })`. The SDK is responsible for serializing it to the correct wire parameter before the HTTP request leaves the process. Do not assume `cursor` is the wire param name — it is an alias.
