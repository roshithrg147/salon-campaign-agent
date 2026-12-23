# QA Evidence Repository (`qa-evidence`)

Permanent orphan branch storing sanitized verification evidence for `salon-campaign-agent`.

## Policy
- Separate orphan branch (`qa-evidence`); never merged into `main`, and no application code merged here.
- Zero secrets (`ACCESS_TOKEN`, `DATABASE_URL`, `ADMIN_PASSWORD`, `CRON_SECRET`, `APP_SECRET`, `VERIFY_TOKEN`, service account private keys).
- Zero customer PII or unrestricted WhatsApp message logs.
- Failed checks and blockers are preserved verbatim alongside passing checks.

## Runs
- `runs/20261210T2211+0530/` — Phase 6 Deployment Preflight (`BLOCKED` at Phase 6.1 gate).
- `runs/20261223T1354+0530/` — Comprehensive Project Review, GStack CEO Review, TDD Remediation, Node 22 Docker Verification & GitHub Publication (`COMPLETE` for authorized local/Docker/GitHub scope).
- `runs/20261223T1945+0530/` — Persistent Local Ubuntu Setup, Postgres Persistence, F-05 Shutdown & Sheets Auth Check (`PASS` local service/DB; `BLOCKED` live Sheets credentials).
