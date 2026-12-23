# Salon Campaign Manager Agent (`salon-campaign-agent`)

Standalone, Meta-compliant WhatsApp Lead-Generation Campaign Manager Agent built as an independent service alongside `saloon-booking-agent` (Aura) with **zero code or runtime coupling**.

## Key Capabilities
- **4-Poster Rotating Drip (30/day):** Upload 4 pre-made JPEG/PNG posters (`<= 5 MB`, validated by magic bytes), stored in PostgreSQL `BYTEA` with automatic 25-day Meta `media_id` refresh.
- **Automated Poster Winner Weighting:** Equal 25% round-robin baseline until `>= 500` delivered messages (`POSTER_WEIGHTING_MIN_DELIVERED`), then Beta-Bernoulli Thompson sampling (`services/poster-optimizer.js`, `POSTER_WEIGHTING_MODE=thompson|round_robin`).
- **Vision AI Slogan Drafter + 1-Click Approval:** Google Gemini multimodal primary (`@google/genai`), NVIDIA Vision fallback, graceful manual fallback. Enforces Meta Error `132018` single-line `<= 160` char sanitization.
- **Meta Pre-Flight Health & Fail-Closed Approve (`GET /api/meta/health`):** Checks Graph Phone health (`status`, `quality_rating`, `health_status`, `name_status`), WABA review status, all 3 templates (`salon_promo_poster_v1`, `salon_owner_digest_v1`, `salon_campaign_alert_v1`), and 24h Postgres `DELIVERED`/`READ`-gated account blockers (`10`, `190`, `131031`, `131042`). `POST /api/campaigns/:id/approve` fails closed on hard blockers and supports `forceApprove` only when Graph/WABA verification is unreachable.
- **Tracked Async Test-Sends (`campaign_test_sends`):** `[Send Test to My Phone]` supports optional `slotIndex` (`1..4`) and `testPhone`, enforces a durable Postgres `10/hr` quota, stages 1 `SENDING` row at a time, and streams live webhook verdicts in the Control Panel.
- **Consent & Pilot Safety Gates:** Requires `Campaign_Eligible = YES` (Sheet-owned input, never overwritten by the agent), recorded consent (`Consent_Source` + `Consent_Recorded_At`), valid E.164 mobile format, `opted_out = FALSE`, and cooldown compliance.
- **Staggered IST Drip & Crash Safety:** `POST /internal/dispatch-tick` guarded by `CRON_SECRET`, `pg_advisory_xact_lock`, pre-POST `opted_out` re-check, persistent campaign-level `rotation_cursor`, `META_MARKETING_API_MODE=standard|mm_lite` toggle, and `SENDING_UNKNOWN` reconciliation (auto-backfill on late webhooks by `recipient_id` + manual `[Mark Resolved]`).
- **Read-Only Next Dispatch Queue Preview:** Shows the next up to 15 eligible consented guests (masked phone) and projected poster slots in `GET /api/status`.
- **3-Way Inbound Classification & Warm-Lead Handoff:**
  - `OPTED_OUT` (`STOP`, `wrong number`, `unsubscribe`): permanent suppression (matched + unmatched senders) + 1 polite confirmation.
  - `NOT_INTERESTED` (`no thanks`, `not interested`, `nope`): logged without false-positive lead attribution or Aura spam.
  - `LEAD_GENERATED` (Quick Reply `I'm Interested` or inquiry text, correlated via `context.id` first): mirrored to Google Sheets + sends max 1 warm reply inside Meta's free 24h window with Aura's `wa.me` booking link.
- **Automated Circuit Breaker & Non-Circular Alerting:** Immediately pauses `ACTIVE` campaigns on Meta fatal errors (`10`, `190`, `131031`, `131042`, `132000`, `132001`, `132015`, `132016`), `held_for_quality_assessment`, `>= 3` daily `STOP`s, or `>= 25%` non-131049 failures (`>= 5` attempts, both async webhooks and sync HTTP 4xx). Emits `CRITICAL` Cloud Logging (`owner_alert_out_of_band_required`) for account/billing outages and sends `salon_campaign_alert_v1` for other pauses.
- **Coalesced Google Sheets 2-Way Mirror:** Header-driven live E.164 row lookup (safe against staff sorting/inserting rows) writing exclusively to 6 agent-owned trailing columns via `spreadsheets.values.batchUpdate`, with single-flight coalescing.
- **Daily 9 PM IST Owner WhatsApp Digest:** `POST /internal/owner-digest` summarizes attempts, deliveries, `131049` caps, leads, and top-performing poster #1-#4.

## Quick Start

```bash
cp .sample.env .env
# Fill in required secrets (app fails closed if ADMIN_PASSWORD, APP_SECRET, CRON_SECRET, etc. are unset)
npm install
npm test

# Phase 0: Check / submit Meta WhatsApp templates (supports optional META_TEMPLATE_TTL_SECONDS)
npm run meta:templates -- --status

# Start server (initializes PostgreSQL schema idempotently on startup)
npm start
```

## Target Runtime & Docker Verification

Production targets **Node 22** (`node:22-alpine` in `Dockerfile` and `.github/workflows/ci.yml`):

```bash
docker build -t salon-campaign-agent:verify .
docker run --rm --entrypoint node salon-campaign-agent:verify -v
```

## Cron Schedule (Railway Cron or Cloud Scheduler)
- Every 4 minutes (`*/4 * * * *`): `POST /internal/dispatch-tick` with header `X-Cron-Secret: $CRON_SECRET`
- Daily 9:00 PM IST (`30 15 * * *` UTC): `POST /internal/owner-digest` with header `X-Cron-Secret: $CRON_SECRET`
- Optional manual Sheets flush: `POST /internal/sheets-sync` with header `X-Cron-Secret: $CRON_SECRET`
- Hosting: Always-on Railway container or Cloud Run with `--min-instances=1 --no-cpu-throttling` and `APP_ORIGIN` set to the comma-separated HTTPS origin(s).

## Known Limitations
- Single-tenant per deployment (`SALON_ID`) using HTTP Basic Auth (`ADMIN_PASSWORD` >= 12 chars in production).
- Unit tests run against in-memory mocks; live PostgreSQL `SCHEMA_SQL`, Google Sheets, and Meta Cloud API delivery must be verified in staging/pilot.
- GCP Cloud Monitoring email alert policy for `CRITICAL` `owner_alert_out_of_band_required` logs is tracked in `TODOS.md`.
