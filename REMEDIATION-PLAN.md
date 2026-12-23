# Consolidated Remediation Plan — `salon-campaign-agent`

- **Date:** 2026-12-23
- **Sources:** Engineering Project Review (`PROJECT-REVIEW.md`), GStack CEO Review (`CEO-REVIEW.md`), `TODOS.md`, and `FINDINGS-REGISTER.md`.

## Priority Order & Execution Plan

### 1. FIX NOW (Implement with TDD in Phase 4 & Cleanup in Phase 5)
1. **`F-01` (High — Circuit Breaker on Synchronous Non-Fatal Failures):**
   - *Target:* [services/campaign-worker.js](file:///home/machinerg/SourceCode/salon-campaign-agent/services/campaign-worker.js)
   - *TDD:* Add regression test reproducing 5 synchronous non-fatal HTTP 4xx `FAILED` ticks (`errorCode: 131008`) where `runDispatchTick()` currently fails to trip the `>= 25%` failure-rate circuit breaker. Verify RED, then implement rolling circuit-breaker evaluation on synchronous `FAILED` outcomes (sharing the same `>= 5` attempts / `>= 25%` hard-fail / `circuit_reset_at` logic), then verify GREEN.
2. **`F-02` (Medium — Single-Flight Lock on `sheetsSync.flushQueue()`):**
   - *Target:* [services/sheets-sync.js](file:///home/machinerg/SourceCode/salon-campaign-agent/services/sheets-sync.js)
   - *TDD:* Add regression test firing two concurrent `flushQueue()` calls and asserting `spreadsheets.values.batchUpdate` is called only once instead of twice. Verify RED -> implement `inFlightFlush` coalescing -> verify GREEN.
3. **`F-03` & `F-04` (Medium — Campaign Integer Bounds & UUID Route Param Validation):**
   - *Target:* [app.js](file:///home/machinerg/SourceCode/salon-campaign-agent/app.js)
   - *TDD:* Add HTTP regression tests for `POST /api/campaigns` / `PUT /api/campaigns/:id` with float/zero/out-of-range `dailyLimit` and malformed UUID `:id` on campaign/poster/dispatch endpoints, expecting `400` instead of `500`. Verify RED -> implement strict integer + UUID validation -> verify GREEN.
4. **`F-05` & `F-06` (Medium/Low — Graceful Shutdown & Proxy `x-forwarded-proto`):**
   - *Target:* [app.js](file:///home/machinerg/SourceCode/salon-campaign-agent/app.js)
   - *Fix:* Normalize comma-separated `x-forwarded-proto` in `requireAdminAuth` (with regression test), and add `server.closeIdleConnections?.()` + bounded 8s force-exit timeout in `shutdown()`.
5. **`F-07` & `F-08` (Low/Medium — Hygiene & Documentation):**
   - *Target:* [.gitignore](file:///home/machinerg/SourceCode/salon-campaign-agent/.gitignore), [README.md](file:///home/machinerg/SourceCode/salon-campaign-agent/README.md)
   - *Fix:* Add `.gstack/` to `.gitignore`, inspect `npm audit` details (`F-10`), and update `README.md` to accurately reflect all implemented features, env vars, routes, and Node 22 Docker verification.

### 2. FIX BEFORE INTERNAL PILOT
- **`F-09`:** Execute a real PostgreSQL `SCHEMA_SQL` + smoke test against a local/CI Postgres container when DB is provisioned.

### 3. FIX BEFORE CUSTOMER PILOT (Operator Action — Out of Task Scope)
- **`F-11`:** Clear Meta WABA `131042` billing & display name (`NON_EXISTS` -> `APPROVED`), re-auth `gcloud`, and deploy committed `main` to Cloud Run.

### 4. DEFER / ACCEPTED RISK
- **`F-10`:** Transitive `npm audit` moderate advisories (document exact packages; do not force breaking major upgrades).
- **`F-12`, `F-13`, `F-14`:** Multi-tenant auth/RBAC (`TODOS.md #1`), batched Sheets backoff `UPDATE`, and GCP Cloud Monitoring email alert policy (`TODOS.md #5`).
