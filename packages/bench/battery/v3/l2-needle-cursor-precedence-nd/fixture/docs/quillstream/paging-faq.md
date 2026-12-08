# Paging FAQ

Q: I sent the token and still get page 1. A: You used the wrong query parameter name; the endpoint ignored it and restarted. Q: I sent the token and an offset and got a weird slice. A: You were in offset mode (cursor unrecognized) and the offset took effect. Fix the cursor param name.
