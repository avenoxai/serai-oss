# Unknown cursor => restart

If the list endpoint receives a continuation value under a parameter it does not recognize, it treats the request as a fresh listing and returns page 1. This is why sending the token under the wrong param name silently 're-serves' the first page instead of erroring.
