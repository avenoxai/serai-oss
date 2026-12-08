# Fleet sizing: an omp lane is ~1.7GB, and ~75% of it is MCP servers

Measured on one developer workstation with six discovered MCP servers: peak RSS over the full descendant closure, one lane, trivial prompt. Profiled by argv, not guessed:

| process | RSS |
|---|---|
| `bun` — **the omp harness itself** | **~330–460 MB** |
| the Serai MCP server (`hub mcp serve`) | ~150 MB |
| each npx-launched third-party MCP server + its `npm exec` parent | ~170–230 MB |
| a plugin-provided MCP server | ~80 MB |
| **total tree** | **~1700 MB** |

**omp boots every MCP server it can discover, on every launch** — it imports the Claude Code ecosystem wholesale (global + project + plugin configs). A `codex exec` lane measured ~108 MB, but only because the codex-fleet spawn template passes `-c mcp_servers={}`. **Harness to harness it is ~460MB vs ~108MB — about 4×, not 15×.**

Three compounding wastes:

1. **The `npx` double-cost** — every npx-launched MCP server keeps a resident `npm exec` parent, ~+50% memory per server for nothing.
2. **Duplicate servers** — the same MCP server can run twice from two npx cache entries (one pinned `@latest`, one not), paying twice for one server's worth of capability. Worth fixing in your MCP config regardless of omp.
3. **Per-lane duplication** — each lane spawns its own full copy. Four lanes is four MCP fleets. *This* is what makes omp fleets expensive, not the runtime.

Sizing rules:

- With MCP on, the codex-fleet **~20-lane ceiling does not transfer** — budget ~1.7GB/lane, realistically **4–8 concurrent**.
- **Prefer in-process subagent fan-out over multi-process lanes.** One omp process with 12 subagents pays the MCP tax once; 12 lanes pay it twelve times. Biggest lever available.
- **`--profile <name>` is the clean lane isolation** — a fresh profile doesn't inherit the discovered MCP set. It isolates auth too, so log in once interactively per profile before fleet use.
- **Does NOT work** (don't re-derive): `mcpServers: {}` in a `--config` overlay is a no-op because overlays deep-merge; `mcp.enableProjectConfig: false` doesn't stop globally-discovered servers; `--no-extensions` and `--no-lsp` change nothing (LSP is not the cost — verified, 1783MB with `--no-lsp` vs 1699MB without).
- Sum the **descendant closure**, not the root pid — root-only under-reports by more than half.

**Security note:** some MCP servers take an access token as a command-line argument, readable by any process via `ps`. That is the server's flaw, not omp's, but launching it per-lane multiplies the exposure. Audit your MCP argv separately.
