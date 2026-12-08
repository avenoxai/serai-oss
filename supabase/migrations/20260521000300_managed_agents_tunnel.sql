-- Batch 7 / ADR 0013: Claude Managed Agents tunnel target.
-- Adds the claude-managed-agent surface (reachable over the HTTP MCP tunnel) and a
-- tool-router executor backend column so a governed tool can declare where it runs
-- (managed sandbox, Composio, local MCP, or direct) while the hub keeps routing,
-- approval consumption, and receipts unchanged.

-- New surface value. ADD VALUE IF NOT EXISTS is idempotent (Postgres 12+).
alter type agent_surface add value if not exists 'claude-managed-agent';

alter table tool_catalog_entries
  add column if not exists executor_backend text
    check (executor_backend in ('direct', 'local-mcp', 'composio', 'cloudflare-sandbox', 'daytona', 'modal', 'vercel'));
