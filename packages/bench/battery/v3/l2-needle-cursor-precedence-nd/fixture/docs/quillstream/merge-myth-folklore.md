# Folklore: cursor+offset merge

A persistent myth claims that sending a cursor together with an offset makes the endpoint skip `offset` extra rows PAST the cursor position. This is false. There is no additive behavior between cursor and offset on the list endpoint. When both are present, exactly one mode wins; offsets are not layered on top of a cursor.
