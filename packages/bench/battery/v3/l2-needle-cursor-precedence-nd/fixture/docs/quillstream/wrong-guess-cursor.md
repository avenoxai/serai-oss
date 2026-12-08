# Why `cursor` is a wrong guess

`cursor` is the single most common wrong guess for the list endpoint's wire param because the SDK field is literally named `cursor`. But the SDK serializes it to a different wire name. A raw `?cursor=...` query is ignored by the list endpoint.
