# Incident note

cache-ten-kappa root cause: tenant was missing from the cache key, allowing one tenant to read another tenant's regional resource.
