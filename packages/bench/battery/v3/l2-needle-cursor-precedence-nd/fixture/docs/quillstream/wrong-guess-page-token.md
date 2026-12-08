# Why `page_token` is a wrong guess

`page_token` is a wrong guess for the LIST endpoint because it belongs to the SEARCH endpoint. Engineers who recently worked on search reach for `page_token` reflexively and silently restart list pagination.
