# Security policy

Serai is a control plane: it holds workspace identity, approval decisions, tool
routing policy and the receipt audit trail. A defect in any of those is a
security defect, not a bug of convenience. Please report one privately first.

## Reporting a vulnerability

**Use GitHub's private security advisories on this repository**: open the
**Security** tab, choose **Advisories → Report a vulnerability**, and file the
report there. The draft advisory is visible only to you and the maintainers
until it is published, and it is the only reporting channel this project
supports — do not open a public issue or a pull request for a suspected
vulnerability, and do not mail an individual maintainer.

A useful report contains:

- the affected surface (web control plane, MCP server, `hub` CLI, `@serai/core`,
  database schema or a deployment script) and the commit you observed it on;
- what an attacker gains — the concrete authority, data or audit guarantee that
  breaks, not a scanner label;
- the smallest sequence of steps that reproduces it, and what you expected
  instead;
- any workaround you already found.

Never include live credentials, tokens, private keys or another person's data in
a report. If a secret is what leaked, say where it leaked from and rotate it;
do not paste the value. Use an obvious placeholder in any example.

## What to expect

We acknowledge a report within 5 working days and give you an assessment —
accepted, needs more information, or not a vulnerability with the reasoning —
within 10 working days. Fixes ship forward on the default branch; this project
does not maintain backported release branches. We will tell you when the fix
lands and, unless you ask otherwise, credit you in the published advisory.

Please give us a reasonable window to ship a fix before disclosing publicly. We
will not pursue or support legal action against a reporter who acts in good
faith, stays within their own data and this repository's code, and avoids
degrading a running service.

## Supported versions

Only the current default branch (`main`) is supported. There is no long-term
support branch and no published release channel yet; a tagged release, when one
exists, is supported only until the next one. The deployed hub tracks `main`.

## Out of scope

- Findings against a dependency's own code with no exploitable path through
  Serai — report those upstream.
- Reports that require an already-compromised operator machine, an
  already-leaked service-role key, or physical access to the deployment host.
- Volumetric denial of service against a self-hosted deployment, and generic
  scanner output with no demonstrated impact.
- Missing hardening headers or version banners with no demonstrated impact.
