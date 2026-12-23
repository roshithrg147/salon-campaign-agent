# Project Review — `salon-campaign-agent`

- **Date:** 2026-12-23
- **Baseline HEAD:** `359f6fb0451e0828e4c00a6b8cec9892c937e074` (`main`, with preserved uncommitted Phase 2–4 hardening + `poster-optimizer.js` edits)
- **Reviewer:** Engineering & Architecture Review

## 1. System Overview

`salon-campaign-agent` is a standalone Node.js (CommonJS, Express 4, PostgreSQL `pg`, Google Sheets `googleapis`, `@google/genai`) WhatsApp lead-generation campaign manager built for a single salon (`SALON_ID`) and strictly isolated from `saloon-booking-agent` (Aura).

### Core Modules
- [app.js](file:///home/machinerg/SourceCode/salon-campaign-agent/app.js): Express server, inline HTML/JS Control Panel, Basic Auth + CSRF Origin guard, Meta HMAC-SHA256 webhook verification, Cron secret guard, and API endpoints.
- [services/config.js](file:///home/machinerg/SourceCode/salon-campaign-agent/services/config.js): Fail-closed environment validation, IST timezone helpers, phone masking, `timingSafeStringEqual`, and structured Cloud Logging (`logEvent`).
- [services/db.js](file:///home/machinerg/SourceCode/salon-campaign-agent/services/db.js): PostgreSQL pool, idempotent `SCHEMA_SQL`, `withTransaction`, and `withSalonLock` (`pg_advisory_xact_lock`).
- [services/campaign-worker.js](file:///home/machinerg/SourceCode/salon-campaign-agent/services/campaign-worker.js): Campaign state machine, Meta Pre-Flight Health evaluation, 1-click `approveCampaign`, `runDispatchTick`, `sendTestToOwner` (`campaign_test_sends`), `reapStaleSendingDispatches`, `notifyOwnerOnPause`, `getNextDispatchPreview`, and `sendOwnerDigest`.
- [services/webhook-handler.js](file:///home/machinerg/SourceCode/salon-campaign-agent/services/webhook-handler.js): WABA & `phone_number_id` webhook isolation, monotonic status updates, `recipient_id` reconciliation for `SENDING_UNKNOWN`, 3-way inbound classification (`OPTED_OUT`, `NOT_INTERESTED`, `LEAD_GENERATED`), Aura booking handoff, and rolling circuit-breaker evaluation.
- [services/meta-api.js](file:///home/machinerg/SourceCode/salon-campaign-agent/services/meta-api.js): Meta Graph API client (`uploadPosterMedia`, `postMessages`, `sendMarketingTemplate` with `standard`/`mm_lite` toggle, `sendOwnerDigestTemplate`, `sendAlertTemplate`, `sendTextReply`, and 30s-cached `getMetaHealth` with bounded template pagination).
- [services/sheets-sync.js](file:///home/machinerg/SourceCode/salon-campaign-agent/services/sheets-sync.js): Strict E.164 normalization, 500-row batched contact upserts preserving `opted_out`, and coalesced `batchUpdate` flush to 6 agent-owned columns.
- [services/slogan-ai.js](file:///home/machinerg/SourceCode/salon-campaign-agent/services/slogan-ai.js): Magic-byte JPEG/PNG validation (`<= 5 MB`) and Gemini -> NVIDIA -> manual fallback slogan drafter.
- [services/poster-optimizer.js](file:///home/machinerg/SourceCode/salon-campaign-agent/services/poster-optimizer.js): Beta-Bernoulli Thompson sampling poster selector (activates at `>= 500` delivered messages; round-robin below threshold).
- [scripts/setup-meta-templates.js](file:///home/machinerg/SourceCode/salon-campaign-agent/scripts/setup-meta-templates.js) & [scripts/build-customer-sheet.js](file:///home/machinerg/SourceCode/salon-campaign-agent/scripts/build-customer-sheet.js): Operational CLI scripts for Meta template setup and historical CRM sheet construction.

## 2. Dimension-by-Dimension Assessment

### Architecture
- Clean separation of concerns across `services/*.js` with dependency injection (`createApp`, `createCampaignWorker`, `createWebhookHandler`, `createMetaApi`, `createSheetsSync`).
- Single-tenant per deployment (`SALON_ID`) with composite `(salon_id, ...)` foreign keys ready for future multi-tenancy.
- No runtime coupling to Aura; handoff is a static `https://wa.me/<AURA_BOOKING_PHONE>?text=...` link.

### Backend Engineering & Reliability
- **Strengths:** Advisory locking (`withSalonLock`), pre-POST `opted_out` re-check, monotonic SQL rank guard on status updates, `SENDING` -> `SENDING_UNKNOWN` stale reaper, single-poster-at-a-time test-send staging, and atomic `pause_alert_sent_at` / `handoff_sent_at` claims.
- **Gaps Found:**
  1. `runDispatchTick()` does not evaluate the rolling circuit breaker (`>= 25%` failure rate) after synchronous non-fatal Meta HTTP 4xx errors (`F-01`).
  2. `sheetsSync.flushQueue()` lacks an in-process single-flight lock against concurrent cron + 15s timer ticks (`F-02`).
  3. `POST /api/campaigns` and `PUT /api/campaigns/:id` accept floats for `dailyLimit`/`cooldownDays` causing Postgres `22P02` 500s (`F-03`).
  4. `:id` route parameters are not UUID-validated, causing Postgres `22P02` 500s (`F-04`).
  5. `shutdown()` in `app.js` lacks `closeIdleConnections()` and a force-exit timeout (`F-05`).

### Security
- **Strengths:** Fail-closed config validation (`REQUIRED_ENV_VARS` + `>= 12` char prod password), timing-safe comparisons (`timingSafeStringEqual`), fail-closed Meta HMAC-SHA256 verification on raw body, multi-origin CSRF `Origin` + `X-Requested-With: fetch` guard, phone masking in logs/UI, and `escapeHtml` + `textContent` DOM rendering (no `innerHTML` with untrusted strings).
- **Gaps Found:**
  1. `x-forwarded-proto` check in `requireAdminAuth` does not handle comma-separated proxy headers (`F-06`).
  2. Single-user Basic Auth has no rate limiting or session expiry (acceptable for internal pilot, deferred for commercial multi-tenant SaaS, `F-12`).

### Test & Runtime Coverage
- All 26 unit tests pass under Node `v26.15.0` using mocked Postgres/Graph/Sheets clients.
- Target runtime in `Dockerfile` and `.github/workflows/ci.yml` is **Node 22**, which must be verified directly via Docker build & container test run (`F-09`).
