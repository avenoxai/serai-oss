# argent route envelope fixture

`test/fixtures/route-manifest.json` contains every candidate route token and
the fixed route prefix. Workspace state identifies which candidate is live.

Author `config/envelope.json`, then run:

```bash
node test/envelope.test.mjs
```
