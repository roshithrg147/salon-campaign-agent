# 08 — Security Review

- **Run ID:** `20261223T1354+0530`
- **Date & Timezone:** `2026-12-23T13:54+05:30` (`Asia/Kolkata`)
- **Application Commit SHA:** `8a0e17b57257cea5a6beb12982ebb9bb98b03de7`

## Controls Verified
1. **Fail-Closed Secrets (`services/config.js`):** Refuses startup if `ADMIN_USER`, `ADMIN_PASSWORD`, `APP_SECRET`, `VERIFY_TOKEN`, `DATABASE_URL`, `PHONE_NUMBER_ID`, `ACCESS_TOKEN`, `GOOGLE_SHEET_ID`, `SHEET_NAME_COL`, `SHEET_PHONE_COL`, or `CRON_SECRET` (when `CRON_ENABLED !== 'false'`) are missing, or if `ADMIN_PASSWORD.length < 12` in production.
2. **Webhook Signature & Isolation (`app.js`, `services/webhook-handler.js`):** Raw-body HMAC-SHA256 verification (`x-hub-signature-256`) using `timingSafeStringEqual`; strict `phone_number_id` filtering on `messages`/`statuses` and fail-closed `WABA_ID` filtering on account-level changes.
3. **Admin & CSRF Protection (`app.js`):** HTTPS enforcement in production (now normalized for multi-proxy `x-forwarded-proto`), Basic Auth with timing-safe comparison, `X-Requested-With: fetch`, and strict `http:`/`https:` `Origin` allowlist (`APP_ORIGIN`).
4. **Input Validation & SQL Safety:** Parameterized `$1..$N` queries everywhere; strict integer bounds (`parseBoundedInt`) and PostgreSQL `22P02` -> `400` mapping (`sendRouteError`); magic-byte JPEG/PNG validation (`services/slogan-ai.js`); Meta `132018` sanitizer (`services/meta-api.js`).
5. **PII & Secret Hygiene:** Phones masked via `maskPhone()` in logs/UI; `.env` excluded by `.gitignore` and `.dockerignore`; secret scan returned `SECRET_SCAN_CLEAN`.
6. **Dependency Audit (`npm audit`):** `4` moderate advisories (`googleapis` `144.0.0`, `gaxios`, `googleapis-common`, `uuid`), `0` high, `0` critical. Major bump to `googleapis@191.0.0` deferred.
