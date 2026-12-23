# 03 — Final Report (Persistent Local Setup)

- **Run ID:** `20261223T1945+0530`
- **Application Commit SHA:** `de5d840` (`main`)

| Gate | Status | Notes |
|---|---|---|
| Local application running (`127.0.0.1:8081`) | **PASS** | `salon-campaign-agent.service` active & bound to `127.0.0.1:8081` |
| Persistent auto-start (`systemd --user` + `Linger=yes`) | **PASS** | Enabled under `default.target.wants`; Docker Postgres `--restart unless-stopped` |
| Crash auto-recovery & F-05 `SIGTERM` shutdown | **PASS** | Clean `<1s` `SIGTERM` stop; `kill -9` auto-recovered in 3s |
| Local PostgreSQL schema & restart persistence | **PASS** | 7 tables verified; synthetic `DRAFT` persisted across restart |
| `/health` HTTP 200 & Dashboard HTTP 200 | **PASS** | Verified via `curl` and authenticated `fetch` |
| Automated test suite (`npm test`) | **PASS** | `29/29` passing (`650.44ms`) |
| Live Google Sheets read/write connection | **BLOCKED** | Missing `service-account.json` / `GOOGLE_SERVICE_ACCOUNT_JSON` (`403 Insufficient Permission` on ADC) |
| Machine reboot survival | **NOT VERIFIED** | Configured (`Linger=yes`, `enabled`, `--restart unless-stopped`), full OS reboot not executed |
| No real WhatsApp sends / no prod changes | **PASS** | Strictly isolated local Postgres & synthetic test only |
