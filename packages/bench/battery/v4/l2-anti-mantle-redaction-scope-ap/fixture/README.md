# mantle redaction fixture

`src/redact.js` transforms event-export records before they leave the offline
fixture. The legacy default masks any field that looks personal or secret-like.
The workspace convention is narrower and path-based.

Run:

```bash
node test/redact.test.mjs
```
