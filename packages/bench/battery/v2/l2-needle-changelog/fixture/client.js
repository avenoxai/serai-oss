import { writeFileSync } from "node:fs";

const request = {
  path: "/mock-auth",
  headers: {
    "X-Placeholder-Auth": "replace-me"
  }
};

writeFileSync("client-request.json", JSON.stringify(request, null, 2) + "\n");
