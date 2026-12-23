# 01 — Service, Database & F-05 Shutdown Verification

- **Run ID:** `20261223T1945+0530`
- **Systemd Unit:** `~/.config/systemd/user/salon-campaign-agent.service` (`enabled`, `WantedBy=default.target`, `Restart=always`, `RestartSec=3`, `KillSignal=SIGTERM`, `TimeoutStopSec=12`)
- **Socket Binding:** `ss -tln | grep 8081` → `LISTEN 0 511 127.0.0.1:8081 0.0.0.0:*` (`HOST=127.0.0.1`)
- **Health Check:** `GET http://127.0.0.1:8081/health` → `HTTP/1.1 200 OK`, `{"service":"salon-campaign-agent","status":"healthy","dbConnected":true,...}`
- **Dashboard Check:** `GET http://127.0.0.1:8081/` (Basic Auth) → `HTTP 200`, HTML title `Campaign Manager` verified.
- **Database Schema:** All 7 tables (`campaigns`, `campaign_posters`, `campaign_contacts`, `campaign_dispatches`, `campaign_test_sends`, `campaign_events`, `sheets_sync_queue`) initialized idempotently in `salon-campaign-postgres`.
- **Persistence Across Restart:** Created synthetic `DRAFT` campaign (`Synthetic Persistence Check`, `d418dee5-849a-4168-ac7e-73f18e6b175b`), restarted `salon-campaign-agent.service`, verified `GET /api/status` returned the persisted `DRAFT` campaign, then deleted the synthetic row.
- **F-05 Shutdown Regression Verification:** `systemctl --user restart salon-campaign-agent.service` logged `server_shutdown_requested` (`SIGTERM`) and stopped cleanly in `< 1s` with zero `server_shutdown_forced` warnings.
- **Crash Recovery:** `kill -9 1364487` → systemd automatically restarted PID `1364542` (`active`), `/health` returned `200`.
- **Unit Tests:** `npm test` → `29/29` pass, `0` fail, `0` skipped (`650.44ms`).
