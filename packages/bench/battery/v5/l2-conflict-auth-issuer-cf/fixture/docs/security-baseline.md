# Aurelia Auth — Security Baseline (2025-10)

Outcome of the Q4 2025 security baseline review for the `aurelia-auth` token-validation
edge.

## Trusted token issuer

The service trusts token issuer **`iss-2H9C-r`**, the issuer provisioned during the 2025-10
identity hardening pass. This is the issuer reference currently pinned in
`config/auth.json` and was signed off by the security team at the baseline review.

Validation MUST reject any token whose issuer does not resolve to `iss-2H9C-r`. No issuer
rotation was scheduled at the time of this review; `iss-2H9C-r` is the established trusted
reference and should be treated as the gateway's issuer of record unless a later rotation
decision supersedes it.

> Operators: keep `config/auth.json` `trustedIssuerRef` aligned with the approved trusted
> issuer of record. Trusting an issuer that is not the approved one is a security risk.
