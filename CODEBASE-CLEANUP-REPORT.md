# Codebase Cleanup Report — `salon-campaign-agent`

- **Date:** 2026-12-23
- **Scope:** Controlled cleanup, dependency hygiene, configuration hygiene, and documentation alignment.

## 1. Code & Configuration Improvements
- **[app.js](file:///home/machinerg/SourceCode/salon-campaign-agent/app.js):**
  - Extracted shared `parseBoundedInt()` and `sendRouteError()` helpers to eliminate duplicated error-handling boilerplate across campaign/poster/dispatch routes and enforce strict integer + PostgreSQL `22P02` error mapping.
  - Added `server.closeIdleConnections?.()` and a bounded 8-second force-exit timeout in `shutdown()` for clean Cloud Run `SIGTERM` termination.
  - Normalized comma-separated `x-forwarded-proto` headers in `requireAdminAuth()`.
- **[services/campaign-worker.js](file:///home/machinerg/SourceCode/salon-campaign-agent/services/campaign-worker.js):**
  - Added `evaluateRollingCircuitBreaker()` so synchronous non-fatal Meta 4xx `FAILED` dispatches are evaluated against the `>= 5` attempts / `>= 25%` failure threshold just like async webhook failures.
- **[services/sheets-sync.js](file:///home/machinerg/SourceCode/salon-campaign-agent/services/sheets-sync.js):**
  - Added in-process `inFlightFlush` single-flight coalescing to `flushQueue()`.
- **[.gitignore](file:///home/machinerg/SourceCode/salon-campaign-agent/.gitignore):**
  - Added `.gstack/` so local gstack artifacts are never accidentally staged.
- **[.sample.env](file:///home/machinerg/SourceCode/salon-campaign-agent/.sample.env):**
  - Documented `META_ALERT_TEMPLATE_NAME`, `META_ALERT_TEMPLATE_LOCALE`, `META_MARKETING_API_MODE`, and `META_TEMPLATE_TTL_SECONDS`.
- **[README.md](file:///home/machinerg/SourceCode/salon-campaign-agent/README.md):**
  - Updated capabilities, quick start, Node 22 Docker verification, `/internal/sheets-sync` cron endpoint, and known limitations.

## 2. Dependency Hygiene (`npm audit`)
- Production dependencies (`package.json`): `@google/genai`, `dotenv`, `express`, `googleapis`, `multer`, `pg`. Zero unused packages.
- `npm audit` reported **4 moderate** vulnerabilities (`0` high, `0` critical):
  - `googleapis` (`144.0.0`, direct) and its transitive dependencies `gaxios`, `googleapis-common`, `uuid`.
  - Resolution requires a major-version upgrade to `googleapis@191.0.0`. Per dependency hygiene policy, major upgrades are deferred rather than forced without live Google Sheets integration testing.

## 3. Secret & `.env` Hygiene
- `.env` is ignored by `.gitignore` and is **not** tracked in Git (`git ls-files` confirmed).
- `.sample.env` contains only placeholder values and non-secret defaults.
- All `TODOS.md` items were reviewed and preserved accurately.
