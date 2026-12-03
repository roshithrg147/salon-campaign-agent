# Salon Campaign Manager Agent (`salon-campaign-agent`)

Standalone, Meta-compliant WhatsApp Lead-Generation Campaign Manager Agent built as an independent service alongside `saloon-booking-agent` (Aura) with **zero code or runtime coupling**.

## Key Capabilities
- **4-Poster Rotating Drip (30/day):** Upload 4 pre-made JPEG/PNG posters (`<= 5 MB`, validated by magic bytes), stored in PostgreSQL `BYTEA` with automatic 25-day Meta `media_id` refresh.
- **Vision AI Slogan Drafter + 1-Click Approval:** Google Gemini multimodal primary (`@google/genai`), NVIDIA Vision fallback, graceful manual fallback. Enforces Meta Error `132018` single-line `<= 160` char sanitization.
- **Pre-Approval Live Preview:** `[Send Test to My Phone]` sends real WhatsApp previews to the owner without mutating `campaign_dispatches` or daily quota.
- **Consent & Pilot Safety Gates:** Requires `Campaign_Eligible = YES` (Sheet-owned input, never overwritten by the agent), recorded consent (`Consent_Source` + `Consent_Recorded_At`), valid E.164 Indian mobile format, `opted_out = FALSE`, and cooldown compliance.
- **Staggered IST Drip & Crash Safety:** `POST /internal/dispatch-tick` guarded by `CRON_SECRET`, `pg_advisory_xact_lock`, pre-POST `opted_out` re-check, persistent campaign-level `rotation_cursor`, and `SENDING_UNKNOWN` reconciliation (auto-backfill on late webhooks by `recipient_id` + manual `[Mark Resolved]`).
- **3-Way Inbound Classification & Warm-Lead Handoff:**
  - `OPTED_OUT` (`STOP`, `wrong number`, `unsubscribe`): permanent suppression (matched + unmatched senders) + 1 polite confirmation.
  - `NOT_INTERESTED` (`no thanks`, `not interested`, `nope`): logged without false-positive lead attribution or Aura spam.
  - `LEAD_GENERATED` (Quick Reply `I'm Interested` or inquiry text, correlated via `context.id` first): mirrored to Google Sheets + sends max 1 warm reply inside Meta's free 24h window with Aura's `wa.me` booking link.
- **Automated Circuit Breaker:** Immediately pauses campaign on Meta fatal errors (`190`, `132000`, `132001`, `132015`, `132016`), `held_for_quality_assessment`, `>= 3` daily `STOP`s, or `>= 25%` hard failures.
- **Coalesced Google Sheets 2-Way Mirror:** Header-driven live E.164 row lookup (safe against staff sorting/inserting rows) writing exclusively to 6 agent-owned trailing columns via `spreadsheets.values.batchUpdate`.
- **Daily 9 PM IST Owner WhatsApp Digest:** `POST /internal/owner-digest` summarizes attempts, deliveries, `131049` caps, leads, and top-performing poster #1-#4.

## Quick Start

```bash
cp .sample.env .env
# Fill in required secrets (app fails closed if ADMIN_PASSWORD, APP_SECRET, CRON_SECRET, etc. are unset)
npm install
npm test

# Phase 0: Check / submit Meta WhatsApp templates
npm run meta:templates -- --status

# Start server
npm start
```

## Cron Schedule (Railway Cron or Cloud Scheduler)
- Every 4 minutes (`*/4 * * * *`): `POST /internal/dispatch-tick` with header `X-Cron-Secret: $CRON_SECRET`
- Daily 9:00 PM IST (`30 15 * * *` UTC): `POST /internal/owner-digest` with header `X-Cron-Secret: $CRON_SECRET`
- Hosting: Always-on Railway container (or Cloud Run with `--min-instances=1 --no-cpu-throttling`).
