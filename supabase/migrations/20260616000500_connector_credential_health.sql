-- Connector credential-health columns (PRD operator-activation-loop E2 / E2.A4).
--
-- ConnectorReadiness previously reported point-in-time presence only (ready /
-- needs_credentials / degraded / disabled + checkedAt). An operator could not see a
-- stale connector BEFORE a run failed. These columns persist credential-health-over-
-- time; @serai/core computeConnectorVerificationStatus derives verified / stale /
-- needs_credentials / failed lazily on read from them (no hosted probe loop yet — that
-- is deferred, PRD §10 Q3 / N8).
--
-- Secret discipline (PRD §4 guardrail 3): a health probe records timestamps + an
-- outcome here, NEVER a raw probe response. No credential material is stored — the
-- existing credential_refs column already holds only vault:// references.

alter table workspace_extension_installs
  add column if not exists last_verified_at timestamptz;

alter table workspace_extension_installs
  add column if not exists next_verification_due timestamptz;

alter table workspace_extension_installs
  add column if not exists verification_status text
    check (
      verification_status is null
      or verification_status in ('verified', 'stale', 'needs_credentials', 'failed')
    );

comment on column workspace_extension_installs.last_verified_at is
  'When the connector credential was last successfully confirmed. Null = never verified.';
comment on column workspace_extension_installs.next_verification_due is
  'When verification falls due; once now() passes this, the connector reads as stale.';
comment on column workspace_extension_installs.verification_status is
  'Persisted credential-health-over-time (verified|stale|needs_credentials|failed). Computed lazily on read; never holds a probe-response payload.';

-- Surface stale/overdue connectors quickly for the operator health view.
create index if not exists workspace_extension_installs_verification_idx
  on workspace_extension_installs(workspace_id, next_verification_due);
