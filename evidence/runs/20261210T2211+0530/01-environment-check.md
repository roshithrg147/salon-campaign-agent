# Phase 6.1 Environment & Preflight Check (`01-environment-check.md`)

- **Timestamp:** `2026-12-10T22:11:01+05:30`
- **Source application commit SHA:** `359f6fb0451e0828e4c00a6b8cec9892c937e074` (with uncommitted remediation diff on `main`)
- **Application deployment revision:** `UNVERIFIED` (`gcloud` OAuth token expired/revoked)
- **Overall Phase 6.1 Status:** `FAILED (BLOCKED — stopped deployment cleanly)`

## Preflight Check Matrix

| # | Check | Command / Verification Method | Outcome | Actual Observed Result |
|---|---|---|---|---|
| 1 | Git status & branch | `git branch --show-current`, `git rev-parse HEAD`, `git status -sb` | **PASS (Dirty)** | `main` @ `359f6fb...`, ahead 2, 10 modified + 2 untracked files preserved. Commit required before Phase 6.2 deploy. |
| 2 | Full test suite | `npm test` (`exit 0`) | **PASS** | `26/26` passing, `0` failed, `0` skipped (`863.41ms`). |
| 3 | Node.js runtime | `node -v` (`exit 0`) | **MISMATCH** | Local `v26.15.0`; target `Dockerfile` uses `node:22-alpine` (`package.json` `engines.node >=20.0.0`). |
| 4 | Mandatory env vars | Key-presence inspection on `.env` (no secrets printed) | **PARTIAL / LOCAL** | Core secrets set; local `.env` has `GOOGLE_SERVICE_ACCOUNT_JSON=UNSET`, `GOOGLE_APPLICATION_CREDENTIALS=UNSET`, `NODE_ENV=development`, `APP_ORIGIN=http://localhost:8081`. Cloud Run runtime env unverified due to `gcloud` auth failure. |
| 5 | Production config dry-check | `loadConfig({ ...process.env, NODE_ENV: "production" })` (`exit 0`) | **PASS** | `LOAD_CONFIG_DEV_OK` and `LOAD_CONFIG_PROD_SIM_OK`. |
| 6 | PostgreSQL connectivity (read-only) | `SELECT version(), current_database(), current_user` | **PASS** | Connected to `salon_campaign_agent` as `campaign_agent_app` (`PostgreSQL 18.7`). |
| 7 | DB migration compatibility | `information_schema.columns` read-only inspection | **PENDING DEPLOY** | Existing live DB lacks `campaign_test_sends` table and `campaigns.pause_alert_sent_at` / `campaigns.circuit_reset_at` (legacy `initDatabase()` schema deployed; additive `CREATE/ALTER IF NOT EXISTS` in remediated `services/db.js` compatible, not yet executed). |
| 8 | Meta config & templates (read-only) | `npm run meta:templates -- --status` & `metaApi.getMetaHealth({ forceRefresh: true })` | **WARN / PROOF NEEDED** | Graph reachable (`true`), WABA `APPROVED` (`1702046511495807`), all 3 templates `APPROVED` (`salon_promo_poster_v1`, `salon_owner_digest_v1`, `salon_campaign_alert_v1`), Phone `+91 96745 24815` `CONNECTED` / `GREEN` but `healthStatus=LIMITED` and `nameStatus=NON_EXISTS` (requires 24h `DELIVERED` test proof for Approve). |
| 9 | Google Sheets config | `.env` presence check | **UNVERIFIED IN PROD** | `GOOGLE_SHEET_ID=SET(44)`, `SHEET_TAB_NAME=Campaign_Contacts`; credentials unset locally (`GOOGLE_SERVICE_ACCOUNT_JSON=UNSET`); Cloud Run secret/ADC binding unverified until `gcloud` auth. |
| 10 | Cloud Run & GitHub remote | `gcloud auth list`, `gcloud run services list`, `git ls-remote origin`, `curl /health` | **FAIL (BLOCKED)** | `gcloud` (`roshithrag@gmail.com`) failed: `invalid_grant: Token has been expired or revoked`; second account `roshithragh@gmail.com` lacks `salon-enterpise-agents`; `git ls-remote origin` (`roshithrg147/salon-campaign-agent.git`) failed: `remote: Repository not found`; live `/health` HTTP `200` (`dbConnected: true, campaignStatus: DRAFT`, old revision). |

## Excerpts (Sanitized)
```text
ERROR: (gcloud.run.services.list) There was a problem refreshing your current auth tokens: ('invalid_grant: Token has been expired or revoked.', {'error': 'invalid_grant', 'error_description': 'Token has been expired or revoked.'})
remote: Repository not found.
fatal: repository 'https://github.com/roshithrg147/salon-campaign-agent.git/' not found
```
