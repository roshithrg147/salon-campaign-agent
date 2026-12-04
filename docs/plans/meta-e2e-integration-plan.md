# Plan: Meta End-to-End Integration Hardening for `salon-campaign-agent`

**Status:** ACTIVE (CEO Review `SELECTIVE EXPANSION` — Approval readiness verified; pending Outside Voice integration & terminal report)  
**Target Repo:** `/home/machinerg/SourceCode/salon-campaign-agent` (`main` @ `2d70091`)  
**Strict Isolation Invariant (`B1`):** Zero edits, runtime calls, shared tables, or shared Meta apps with the sibling booking agent repository (`whatsapp-business-jaspers-market`, which hosts `saloon-booking-agent` "Aura").

## Binding Decisions

| ID and owner | Contract and evidence | Current | Proposed | Status | Exact approval and scope |
|---|---|---|---|---|---|
| `B1` (Core) | Aura booking agent isolation (`CLAUDE.md:3`) | Standalone repo, DB (`salon_campaign_agent`), Cloud Run service, and Meta App (`1468066084752439`) | Preserve 100% isolation; zero coupling or edits to `whatsapp-business-jaspers-market` | `approved` | Explicit user instruction in prompt |
| `D1` (Mode) | Review posture (`plan-ceo-review-mode`) | v1 live on Cloud Run + 5,169 CRM contacts synced | `SELECTIVE EXPANSION`: hold v1 core + harden live Meta E2E gaps + accepted cherry-picks | `approved` | User selected `SELECTIVE EXPANSION` (`A` on mode brief) |
| `D2` (`EXP-A`) | Live Meta Pre-Flight Health Banner (`app.js`, `services/meta-api.js`, `services/campaign-worker.js`) | Control Panel reads Postgres only; blind to `131042`, phone limits, or template pauses | `metaApi.getMetaHealth()` (`30s` Graph-only cache + `5s` refresh cooldown) merged inside `campaignWorker.getMetaHealth()` with fresh Postgres `DELIVERED`/`READ`-gated `observedBlocker` + `GET /api/meta/health` + UI Pre-Flight banner + server/UI Approve gate (`409` JSON `blockers`) | `approved` | User selected `A) Add to this plan's scope` |
| `D3` (`EXP-B`) | Tracked Async Test-Sends + Custom Test Phone (`services/db.js`, `services/campaign-worker.js`, `services/webhook-handler.js`, `app.js`) | `test-send` returns `200 OK` without persisting `wamid`; async `10`/`131042` failures invisible; hardcoded `OWNER_WHATSAPP_PHONE` | Add `campaign_test_sends` DDL table; pre-insert `'SENDING'` / persist `ACCEPTED`, `FAILED`, `SENDING_UNKNOWN`; monotonic webhook update + early return; optional `testPhone` (`normalizeIndianMobileE164`); batch quota check; `recentTestSends[10]` + 4s UI polling | `approved` | User selected `A) Add to this plan's scope` |
| `D4` (`EXP-C`) | Marketing Messages API (MM Lite) Readiness + Template TTL (`services/config.js`, `services/meta-api.js`, `scripts/setup-meta-templates.js`) | Hardcoded `POST /{PHONE_NUMBER_ID}/messages` | Opt-in `META_MARKETING_API_MODE=standard\|mm_lite` (default `standard`, toggles `/messages` vs `/marketing_messages` on marketing template sends + test-sends) + optional template-level `META_TEMPLATE_TTL_SECONDS` (`43200..2592000`) via shared `parseMetaTemplateTtl()` | `approved` | User selected `A) Add to this plan's scope` |
| `D5` (`EXP-D`) | Instant Circuit-Breaker Owner Alert + Utility Alert Template (`services/db.js`, `services/config.js`, `services/campaign-worker.js`, `services/webhook-handler.js`, `scripts/setup-meta-templates.js`) | Auto-pause is silent until 9 PM digest | Persist pause-alert dedup in Postgres (`pause_alert_sent_at`), send 1 non-recursive `UTILITY` alert via `salon_campaign_alert_v1` for WABA-healthy pauses (`held_for_quality`, `3 STOPs`, `25% fail`, `132xxx`), and emit `severity: "CRITICAL"` Cloud Logging event for account-blocking Meta errors (`10`, `190`, `131031`, `131042`) | `approved` | User selected `A) Add to this plan's scope` |
| `D6` (`EXP-E`) | Read-only Next Dispatch Queue Preview (`services/campaign-worker.js`, `app.js`) | Control Panel shows aggregate eligible count only | Add read-only `queuePreview` (`15` next eligible contacts ordered by `last_contacted_at ASC NULLS FIRST, created_at ASC`, masked phones + projected poster slots) in `GET /api/status` behind Basic Auth | `approved` | User selected `A) Add to this plan's scope` |
| `D7` (Sec 8/TODO) | GCP Cloud Monitoring email alert policy for `CRITICAL` `owner_alert_out_of_band_required` logs | Structured `CRITICAL` log event emitted; no email notification channel provisioned | Add to `TODOS.md` (follow-up after billing clears and pilot ships) | `deferred` | User selected `A) Add to TODOS.md` |
| `D8` (Outside/#7) | Approve safety gate when Meta Graph API is unreachable or `WABA_ID` is unset (`EXP-A` reopened) | Failed open with amber warning | Fail-closed by default (`409 GRAPH_API_UNREACHABLE` / `NO_WABA_ID` + persisted `observedBlocker`), with explicit operator `forceApprove: true` override toggle for transient Graph outages (never overrides confirmed `131042`/`10`/`190`/`131031` or `NOT_APPROVED` hard blockers) | `approved` | User selected `A) Fail-closed with explicit Force Override` |
| `E-D1` (Eng/0B) | Complexity Gate (`plan-eng-review-structure`, 8 files, 0 new classes) | 8 existing files across single-purpose modules | Keep `Original arrangement` (8 files, 0 new classes) | `approved` | User selected `Original arrangement` |
| `E-D2` (Eng/Sec2) | Shared `parseHttpOrigin()` extraction (`services/config.js` -> `app.js`) | Duplicated `new URL()` + `http:`/`https:` validation planned in `config.js` & `app.js` | Extract shared `parseHttpOrigin()` in `services/config.js` and reuse in `app.js` | `approved` | User selected `A) Extract shared parseHttpOrigin()` |

**Approval readiness: PASS** — Checked rows `B1`, `D1`–`D8`, `E-D1`, `E-D2`; every approved/deferred commitment traces directly to an explicit user instruction or prompt answer, with zero declined or unapproved work included.

---

## Step 0I — Temporal Interrogation & Sequencing

- **Hour 1 (Foundations):** `services/config.js` (`allowedOrigins` multi-origin parser, `metaMarketingApiMode`, `parseMetaTemplateTtl`, `alertTemplateName`/`Locale`, GCP `severity` in `logEvent`) + `services/db.js` (`campaign_test_sends` DDL + `campaigns.pause_alert_sent_at` idempotent migration).
- **Hour 2–3 (Core Logic):** `services/meta-api.js` (fatal codes `[10, 190, 131031, 131042, 132000..132016]`, 30s cached `getMetaHealth`, MM Lite `/marketing_messages` toggle, `sendAlertTemplate`) + `services/campaign-worker.js` (fresh `observedBlocker`, pre-flight Approve gate, `sendTestToOwner` pre-POST `'SENDING'` / `MetaMediaUploadError` rescue / `testPhone` / batch quota, `notifyOwnerOnPause`, `getNextDispatchPreview`).
- **Hour 4–5 (Integration & UI):** `services/webhook-handler.js` (`phone_number_id`/WABA `entry.id` filter, dispatch -> `campaign_test_sends` w/ early return -> `SENDING_UNKNOWN` reconciliation order, `error_data.details` extraction, optional-chained `notifyOwnerOnPause?.()`) + `scripts/setup-meta-templates.js` (`salon_campaign_alert_v1` `UTILITY` + TTL) + `app.js` (fixed non-prod/prod `requireCsrfGuard`, `GET /api/meta/health`, `slotIndex` `1..4` check, `409` `blockers`, safe DOM `createElement`/`textContent` Pre-Flight banner, `testPhone` input, 4s single-timer polling verdict feed, Queue Preview table).
- **Hour 6+ (Verification & Rollout):** Extend `test/*.test.js` mock DBs & unit tests -> submit `salon_campaign_alert_v1` -> Cloud Run deploy + dual `APP_ORIGIN` env update -> live smoke test.
- **Effort Estimate:** Human team: ~6–7 days | CC + gstack: ~1.5–2 hours.

---

## Scope & Core Fixes

### Hold-Scope Baseline Fixes
1. **Fatal Circuit Breaker (`services/meta-api.js:5`, `services/webhook-handler.js:221`):**
   - `FATAL_TEMPLATE_ERRORS = new Set([10, 190, 131031, 131042, 132000, 132001, 132015, 132016])`.
   - **`131026` explicitly excluded** (per-recipient "Message undeliverable" / target not on WhatsApp).
2. **Webhook Multi-App Isolation (`services/webhook-handler.js:414-439`):**
   - When `value?.metadata?.phone_number_id` is present and `!== config.phoneNumberId` (if configured): skip processing, write NOTHING to `campaign_events`, emit `info` log `webhook_ignored_other_phone_number_id` to stdout.
   - When `metadata?.phone_number_id` is absent (WABA-level events): **fail-closed** — require `Boolean(config.wabaId) && String(entry.id || "") === String(config.wabaId)`; if `WABA_ID` is unset OR mismatches, skip processing, write NOTHING to `campaign_events`, and emit `info` log `webhook_ignored_unverified_waba`.
3. **Multi-Origin CSRF Allowlist (`services/config.js:126`, `app.js:683-696`):**
   - Parse comma-separated `APP_ORIGIN` -> `allowedOrigins: Set<string>` via strict `new URL(token)`: require `parsed.protocol === "https:" || parsed.protocol === "http:"` (rejecting `"null"`, `file:`, `javascript:`, or malformed URLs with `ConfigStartupError`).
   - In `requireCsrfGuard`: parse `req.headers.origin` via `new URL(origin)` and require `http:`/`https:` (invalid -> `403 { error: "Invalid Origin header" }`); reject `403 { error: "Origin mismatch" }` when `(config.isProduction && config.allowedOrigins.size === 0) || (config.allowedOrigins.size > 0 && !config.allowedOrigins.has(parsed.origin))`.

### Accepted Expansions (`EXP-A` through `EXP-E`)
- **`EXP-A` (`services/meta-api.js`, `services/campaign-worker.js`, `app.js`):**
  - `metaApi.getMetaHealth({ forceRefresh })`: `30s` Graph-only cache (`baseUrl`, 8s timeout, 5s cooldown on `forceRefresh`, single-flight promise). Always queries Phone node; queries WABA + Templates (`limit=100`, matched on `(name, language)`, missing => `NOT_FOUND`) only when `config.wabaId` is non-empty (`waba = null`, `UNKNOWN_NO_WABA_ID` otherwise).
  - `campaignWorker.getMetaHealth({ forceRefresh })`: merges cached Graph data with a **live, uncached** `salon_id = $1` Postgres query for `observedBlocker` (`FAILED` with `meta_error_code IN (10,190,131031,131042)` within 24h across `campaign_dispatches UNION ALL campaign_test_sends`). Immune to webhook arrival skew: compares message initiation timestamp (`created_at`), clearing **only** when a newer send (`attempt.created_at > blocker.created_at`) on `salon_id = $1` achieves `DELIVERED` or `READ` (never `ACCEPTED`). Evaluates `blockers[]` & `warnings[]` as `{ code, message }[]` objects, served on `GET /api/meta/health` (keeping `GET /api/status` strictly Postgres-backed).
  - `approveCampaign(campaignId, { forceApprove = false } = {})` (`D8`): **fails closed by default** on both confirmed hard blockers (`observedBlocker`, unapproved marketing template, unhealthy/blocked phone/WABA) AND unverified Graph states (`!graphReachable` or `!config.wabaId` -> `409` JSON `blockers`). `forceApprove: true` (via explicit UI confirmation toggle) bypasses **only** unverified Graph states (`GRAPH_API_UNREACHABLE` / `NO_WABA_ID`), **never** confirmed hard blockers (`131042`/`10`/`190`/`131031` or `NOT_APPROVED`/`BLOCKED`). `/resume` remains an explicit operator override and clears `pause_alert_sent_at`. Client `api()` in `app.js` preserves `err.blockers = data.blockers` so the UI renders exact server `409` blockers.
- **`EXP-B` (`services/db.js`, `services/campaign-worker.js`, `services/webhook-handler.js`, `app.js`):**
  - `campaign_test_sends` DDL: `id, salon_id, campaign_id, poster_id, slot_index CHECK (slot_index BETWEEN 1 AND 4), recipient_phone, wamid UNIQUE, status CHECK IN ('SENDING','SENDING_UNKNOWN','ACCEPTED','DELIVERED','READ','FAILED','CAPPED_131049','HELD_FOR_QUALITY'), meta_error_code, meta_error_detail, created_at, updated_at`, with BOTH composite foreign keys: `FOREIGN KEY (salon_id, campaign_id) REFERENCES campaigns(salon_id, id) ON DELETE CASCADE` AND `FOREIGN KEY (salon_id, campaign_id, poster_id) REFERENCES campaign_posters(salon_id, campaign_id, id) ON DELETE CASCADE`.
  - `/test-send` validates integer `slotIndex` `1..4` (`400`), `testPhone` via `normalizeIndianMobileE164` (`400`), `posters.length > 0` (`400`).
  - **Durable DB-backed `10/hr` quota & MVCC-safe `withSalonLock` boundary (`withSalonLock` -> COMMIT -> Meta HTTP):** Inside `withSalonLock(config.salonId, ...)` (held `< 10ms`), validate `posters` non-empty, count `SELECT COUNT(*)::int FROM campaign_test_sends WHERE salon_id = $1 AND created_at > NOW() - INTERVAL '1 hour'` (`429` if `existingCount + posters.length > 10`), and pre-insert `'SENDING'` rows — then **commit & release `withSalonLock` BEFORE calling `ensureFreshMediaId` / `sendMarketingTemplate`**. This prevents blocking `runDispatchTick` across 32s HTTP timeouts and ensures committed `'SENDING'` rows are immediately visible to fast Meta webhooks across Postgres pooled connections.
  - **Monotonic sender-side SQL & crash reaper (`campaign_dispatches` + `campaign_test_sends`):** Both `sendTestToOwner()` AND `runDispatchTick()` guard post-POST SQL `UPDATE`s with `WHERE id = $1 AND status IN ('SENDING','SENDING_UNKNOWN')` and `wamid = COALESCE(wamid, $2)` so fast `DELIVERED`/`READ` webhooks can never be overwritten. `reapStaleSendingDispatches()` transitions stale `'SENDING'` (`> 5 min`) rows in BOTH `campaign_dispatches` AND `campaign_test_sends` to `'SENDING_UNKNOWN'`.
  - **Concurrency-safe SQL webhook transitions & unambiguous `recipient_id` reconciliation (`webhook-handler.js`):**
    - Lookup order: (1) `campaign_dispatches` by `wamid` -> (2) `campaign_test_sends` by `wamid` -> (3) `campaign_dispatches` `SENDING`/`SENDING_UNKNOWN` by `recipient_id` (`LIMIT 2`: reconcile **only if `rows.length === 1`**; if `>= 2` candidates share `wamid IS NULL`, leave unattached & log `warn` `"ambiguous_recipient_id_reconciliation"`) -> (4) `campaign_test_sends` `SENDING`/`SENDING_UNKNOWN` by `recipient_id` (`LIMIT 2`: reconcile **only if `rows.length === 1`**).
    - Enforce monotonic progression atomically in Postgres SQL (`UPDATE ... WHERE id = $1 AND status NOT IN ('FAILED','CAPPED_131049','HELD_FOR_QUALITY','RESOLVED_MANUAL') AND ((CASE status WHEN 'QUEUED' THEN 0 WHEN 'SENDING' THEN 1 WHEN 'SENDING_UNKNOWN' THEN 1 WHEN 'ACCEPTED' THEN 2 WHEN 'DELIVERED' THEN 3 WHEN 'READ' THEN 4 ELSE 99 END) < $nextRank OR $nextIsTerminal) RETURNING status`) via shared helper so concurrent `DELIVERED`/`READ` webhooks cannot regress status.
    - For `campaign_test_sends`: skips `sheetsSync`, **and if fatal account error `[10,190,131031,131042]` arrives, queries `SELECT id FROM campaigns WHERE salon_id = $1 AND status = 'ACTIVE' LIMIT 1`; if an active campaign exists, pauses that active campaign + triggers `notifyOwnerOnPause`**, never touching `DRAFT` campaigns.
  - UI renders masked `recentTestSends[10]` with safe `textContent`, replaces false-green toast with honest `sent/failed/unknown` toast, and runs a single `fastPollTimer` (`4s` cadence up to `60s` while `'ACCEPTED'` rows exist or `fastPollUntilMs > Date.now()`).
- **`EXP-C` (`services/config.js`, `services/meta-api.js`, `scripts/setup-meta-templates.js`):**
  - `META_MARKETING_API_MODE`: `'standard'` (default) | `'mm_lite'`. Only `sendMarketingTemplate()` switches to `POST /${apiVersion}/${config.phoneNumberId}/marketing_messages`.
  - Exported `parseMetaTemplateTtl(raw)` validates integer `43200..2592000` (12h–30d) for both `loadConfig()` and `setup-meta-templates.js` (`message_send_ttl_seconds` on template creation). CLI `--status`/`--submit` prints a warning when `META_TEMPLATE_TTL_SECONDS` is set on an already-created template name (requiring a new template name/version like `v2`).
- **`EXP-D` (`services/db.js`, `services/config.js`, `services/campaign-worker.js`, `services/webhook-handler.js`, `scripts/setup-meta-templates.js`):**
  - `ALTER TABLE campaigns ADD COLUMN IF NOT EXISTS pause_alert_sent_at TIMESTAMPTZ;` reset to `NULL` on both `approveCampaign()` and `setCampaignStatus({ status: 'ACTIVE' })`.
  - `logEvent(level, event, fields)` includes Cloud Logging `"severity"` (`INFO`/`WARNING`/`ERROR`/`CRITICAL`) and writes `critical`/`error` to `console.error`.
  - `notifyOwnerOnPause({ campaignId, reason, errorCode })` called on all automatic pauses (sync media fail, sync fatal Meta error, webhook fatal/`held_for_quality`, `evaluateCircuitBreaker()` STOPs/ratio) via `campaignWorker.notifyOwnerOnPause?.(...)` — **never** on manual `/pause`. Atomically claims `pause_alert_sent_at`: emits `CRITICAL` log for `[10,190,131031,131042]` and skips circular WhatsApp send; otherwise sends `UTILITY` template `salon_campaign_alert_v1` (`META_ALERT_TEMPLATE_NAME`, locale `'en'`) to `OWNER_WHATSAPP_PHONE` with safe truncation (`60/60/30/120`, `timeIst` via `getIstDateParts()`), and **checks `alertRes?.ok` (plus catches exceptions), releasing `pause_alert_sent_at = NULL` on failure** so transient errors never permanently drop alerts.
- **`EXP-E` (`services/campaign-worker.js`, `app.js`):**
  - `getNextDispatchPreview()` reuses `runDispatchTick()` eligibility predicate & `[last_contacted_at ASC NULLS FIRST, created_at ASC]` (`LIMIT 15`) + projected slot `(rotation_cursor + i) % posters.length`, exposed masked (`maskPhone()`) in `GET /api/status` behind `requireAdminAuth` (also using `maskPhone()` for `unknownDispatches`).

---

## Sections 1–11 Architecture & Quality Review

### Mandatory Diagrams
1. **System Architecture:**
```text
  Operator Browser (Basic Auth + HTTPS + Multi-Origin CSRF)
       |
       +--> GET  /api/status        ---> campaignWorker.getStatus + queuePreview[15] + recentTestSends[10]
       +--> GET  /api/meta/health   ---> campaignWorker.getMetaHealth
       |                                   |-- cached 30s -> metaApi.getMetaHealth() -> Graph API (Phone/WABA/Templates)
       |                                   '-- fresh SQL  -> Postgres observedBlocker (dispatches U test_sends)
       +--> POST /api/campaigns/:id/approve ---> Pre-Flight Gate (409 blockers | DRAFT->ACTIVE, reset pause_alert)
       +--> POST /api/campaigns/:id/test-send ---> testPhone + slotIndex + quota -> campaign_test_sends ('SENDING'->...)
       
  Cloud Scheduler (IST */4m, 21:00) ---> campaignWorker.runDispatchTick()
       |-- standard -> POST /{PHONE_NUMBER_ID}/messages
       '-- mm_lite  -> POST /{PHONE_NUMBER_ID}/marketing_messages
       '-- auto-pause (sync error / media error) -> notifyOwnerOnPause()
       
  Meta Webhook (POST /webhook, HMAC-SHA256) ---> webhookHandler.handleWebhookPayload()
       |-- metadata.phone_number_id !== config.phoneNumberId -> IGNORE (stdout log only)
       |-- metadata absent & entry.id !== config.wabaId     -> IGNORE (stdout log only)
       '-- handleStatusUpdate:
             1. campaign_dispatches by wamid
             2. campaign_test_sends by wamid -----------> monotonic update -> RETURN EARLY
             3. campaign_dispatches SENDING_UNKNOWN by recipient_id
             4. campaign_test_sends SENDING/UNKNOWN by recipient_id -> RETURN EARLY
```
2. **Data Flow (4 Paths — Test-Send & Observed Blocker):**
```text
  [testPhone, slotIndex] -> VALIDATE (1..4, E.164, posters>0, batch<=10) -> INSERT 'SENDING' -> Meta POST -> UPDATE DB
     |-- Happy:   Valid phone + slot -> ACCEPTED w/ wamid -> Webhook DELIVERED -> UI green & clears observedBlocker
     |-- Nil:     testPhone empty -> defaults to OWNER_WHATSAPP_PHONE (400 if ownerWhatsappPhone unset)
     |-- Empty:   0 posters uploaded -> 400 before consuming testSendTimestamps quota
     '-- Error:   Invalid slot/phone -> 400 | >10/hr -> 429 | Media upload fail -> caught FAILED | Timeout -> SENDING_UNKNOWN
```
3. **State Machine (`campaign_test_sends.status` & `pause_alert_sent_at`):**
```text
  campaign_test_sends:
    (create) -> SENDING --[Meta 200 OK]--> ACCEPTED(r=2) --[webhook delivered]--> DELIVERED(r=3) --[read]--> READ(r=4)
                   |--[timeout]-----------> SENDING_UNKNOWN --[reconcile recipient_id]--> (ACCEPTED|DELIVERED|FAILED)
                   '--[sync err / upload]-> FAILED (terminal)   ACCEPTED --[async err]--> (FAILED | CAPPED_131049 | HELD_FOR_QUALITY) [terminal]
  Invalid transitions blocked: terminal -> anything, rank(next) <= rank(current).

  pause_alert_sent_at:
    NULL --[automatic breaker claim]--> TIMESTAMPTZ (alert sent OR CRITICAL logged; duplicate trips no-op)
    TIMESTAMPTZ --[approveCampaign / resume]--> NULL
```
4. **Deployment Sequence & Rollback Flowchart:**
```text
  Deploy Sequence: npm test (unit) -> DDL initDatabase() additive -> Deploy Cloud Run (META_MARKETING_API_MODE=standard)
                   -> Update APP_ORIGIN (dual URLs) -> Owner clears 131042 billing -> Send Test -> DELIVERED -> Launch Pilot
  Rollback (<5 min): Switch META_MARKETING_API_MODE=standard (flag) OR route traffic 100% back to Cloud Run rev 00004-2g5;
                     additive table campaign_test_sends & nullable pause_alert_sent_at column are 100% backward compatible.
```

### Error & Rescue Registry (Section 2)

| Method / Codepath | Failure Mode | Exception Class | Rescued? | Rescue Action | User Sees |
|---|---|---|---|---|---|
| `metaApi.getMetaHealth` | Graph timeout / HTTP error / invalid JSON | `AbortError` / `TimeoutError` / HTTP non-2xx | Y | Catch, set `graphReachable=false`, retain `graphError`, emit `meta_health_fetch_failed` | Amber "Meta Graph unreachable" warning; Approve falls back to DB check |
| `campaignWorker.sendTestToOwner` | Invalid `testPhone` or `slotIndex` | `CampaignLifecycleError(400)` | Y | Reject `400` before quota check or DB write | Red inline toast with error |
| `campaignWorker.sendTestToOwner` | `ensureFreshMediaId` upload failure | `MetaMediaUploadError` | Y | Catch per poster, insert `FAILED` row in `campaign_test_sends`, continue batch | Warning/error toast + `FAILED` row in Verdict table |
| `campaignWorker.sendTestToOwner` | Network timeout during `sendMarketingTemplate` | `ambiguousNetworkError` | Y | Keep `'SENDING_UNKNOWN'` row (`wamid=NULL`), await recipient webhook | Amber warning toast + `SENDING_UNKNOWN` row |
| `campaignWorker.notifyOwnerOnPause` | Outage `[10,190,131031,131042]` | Account/billing outage | Y | Skip circular WhatsApp send; log `severity: "CRITICAL"` `owner_alert_out_of_band_required` | Red Circuit Banner + Pre-Flight blocker |
| `campaignWorker.notifyOwnerOnPause` | `sendAlertTemplate` fails on non-outage trip | Meta/network exception | Y | Catch & log `warn`; never re-enter `evaluateCircuitBreaker` | Pause succeeds safely; Control Panel banner still visible |
| `requireCsrfGuard` | Malformed `Origin` header (`new URL` throws) | `TypeError` | Y | Catch & return `403 { error: "Invalid Origin header" }` | `403` JSON rejection |
| `parseMetaTemplateTtl` | Non-int or outside `43200..2592000` | `ConfigStartupError` / CLI error | Y | Fail closed at boot/CLI with explicit range message | Clear startup/CLI error message |

### Failure Modes Registry

| CODEPATH | FAILURE MODE | RESCUED? | TEST? | USER SEES? | LOGGED? |
|---|---|---|---|---|---|
| `campaign_test_sends` fast webhook race | Webhook arrives before post-POST update | Y (pre-POST `'SENDING'` + `recipient_id` fallback) | Y (`webhook-handler.test.js`) | Status updates to `DELIVERED`/`FAILED` | Y |
| Test-send `FAILED` on `DRAFT` campaign | Triggers customer `sheetsSync` or `evaluateCircuitBreaker` | Y (early return on `campaign_test_sends`) | Y (`webhook-handler.test.js`) | Test row only; `DRAFT` intact | Y |
| Co-subscribed app (`SalonManager-AI`) webhook | Pollutes `campaign_events` / dispatches | Y (`metadata.phone_number_id` + `entry.id` filter) | Y (`webhook-handler.test.js`) | Ignored cleanly | Y (stdout) |
| Billing block `131042` during active campaign | Wastes 5 slots before 25% ratio trips | Y (`131042` in `FATAL_TEMPLATE_ERRORS`) | Y (`webhook-handler.test.js`) | Immediate pause + banner | Y (`CRITICAL`) |
| Single `131026` non-WhatsApp user | Falsely trips campaign circuit breaker | Y (`131026` excluded from `FATAL_TEMPLATE_ERRORS`) | Y (`webhook-handler.test.js`) | Marked `FAILED` for 1 user; campaign continues | Y |
| `131042` cleared only after `ACCEPTED` | Prematurely unlocks Approve during async window | Y (clears ONLY on `DELIVERED`/`READ`) | Y (`campaign-worker.test.js`) | Stays blocked until real `DELIVERED` test | Y |
| Multi-origin Cloud Run URL (`282573257156`) | Rejected `403 Origin mismatch` on mutations | Y (comma-separated `allowedOrigins` Set) | Y (`app` test in `campaign-worker.test.js`) | Control Panel works on both URLs | N (normal pass) |
| Test-send `slotIndex: "abc"` or `>10` batch | `500` Postgres error or 13/hr quota bypass | Y (`400` validation + batch check before Meta) | Y (`campaign-worker.test.js`) | `400` / `429` JSON error | N |

*0 `CRITICAL GAPS` (`RESCUED=N, TEST=N, USER SEES=Silent`).*

### Stale Diagram Audit
- Checked `README.md` and `docs/plans/campaign-manager-agent-plan.md` (no conflicting ASCII diagrams inside `salon-campaign-agent`).

---

## Stage 1 Additions: Required Governance Sections

### What Already Exists (Reused Directly)
- `services/sheets-sync.js`: `normalizeIndianMobileE164()` (`line 39`), `maskPhone()` in `services/config.js:67`, `getIstDateParts()` in `services/config.js:31`, `timingSafeStringEqual()` in `services/config.js:74`.
- `services/webhook-handler.js`: `STATUS_RANK`, `TERMINAL_ERROR_STATUSES`, `mapMetaWebhookStatus()`, `claimDedupEvent()`.
- `app.js`: Single-page safe DOM `createElement` + `textContent` table/card renderer and mobile CSS grid breakpoints.

### NOT in Scope
- **Explicitly Deferred (`D7` + `v1` `TODOS.md` -> in `TODOS.md`):**
  1. Multi-tenant SaaS onboarding & KMS credential vault (after Salon #2 commits)
  2. Automated poster winner weighting / Thompson sampling (after `>= 500` delivered)
  3. Object storage (GCS/S3) offload for poster images (after 500 MB stored)
  4. Cross-service Aura booking conversion webhook attribution (after concurrent live traffic)
  5. Automated GCP Cloud Monitoring email alert policy for `CRITICAL` `owner_alert_out_of_band_required` logs (`D7`: `A) Add to TODOS.md` — structured log shipped Day 1; IAC email channel deferred cleanly)
- **Rejected (`0` items rejected; all 5 CEO proposals `D2`–`D6` accepted).**

### Dream State Delta
Moves `salon-campaign-agent` from *"v1 Cloud Run engine blind to async Meta failures and co-subscribed WABA noise"* to *"self-diagnosing Meta production console with live Graph + delivery-verified billing readiness, async test-send verdicts, WABA isolation, MM Lite toggle, non-circular alerting, and queue visibility"*, leaving only optional Cloud Monitoring email automation and multi-tenant scale features in `TODOS.md`.

### Scope Expansion Decisions (`SELECTIVE EXPANSION`)
- **Accepted:** Hold-Scope Baseline (fatal breaker `[10, 190, 131031, 131042, 132xxx]` excluding `131026`, `phone_number_id`/WABA webhook filter, dual `APP_ORIGIN` allowlist), `EXP-A` Live Pre-Flight Health & Approve Gate, `EXP-B` Tracked Async Test-Sends & Custom `testPhone`, `EXP-C` MM Lite + Template TTL, `EXP-D` Instant Pause Owner Alert (`UTILITY` template + `CRITICAL` log), `EXP-E` Queue Preview (`15` contacts).
- **Deferred to `TODOS.md`:** 4 prior v1 roadmap items + `D7` GCP Cloud Monitoring email notification policy.
- **Skipped:** None.

---

## Implementation Tasks

- [ ] **T1 (P1, human: ~2h / CC: ~10min)** — `services/config.js` & `services/db.js` — Shared `parseHttpOrigin()` (`E-D2`), multi-origin `allowedOrigins`, `metaMarketingApiMode`, `parseMetaTemplateTtl()`, `alertTemplateName`/`Locale`, GCP `severity` in `logEvent()`, plus `campaign_test_sends` DDL (with `slot_index` check + composite `poster_id` FK), partial indexes (`observed_blocker`, `delivered_proof`, `unknown_reconcile`, `stale_reaper` on both tables), salon-scoped `campaign_events` `UNIQUE (salon_id, dedup_key)` migration, and `pause_alert_sent_at`.
  - Surfaced by: Section 1/2/3/4 & `D3`/`D4`/`D5`/`E-D2`/Codex Eng #5,#6,#8
  - Files: `services/config.js`, `services/db.js`
  - Verify: Unit tests for `loadConfig`, `parseHttpOrigin`, `parseMetaTemplateTtl`, `logEvent` severity, and `initDatabase` schema.
- [ ] **T2 (P1, human: ~3h / CC: ~15min)** — `services/meta-api.js` — Expand `FATAL_TEMPLATE_ERRORS` (`[10, 190, 131031, 131042, 132xxx]`, exclude `131026`), add `30s` Graph-cached `getMetaHealth()`, MM Lite `/marketing_messages` toggle, and `sendAlertTemplate()`.
  - Surfaced by: Core Hardening & `D2`/`D4`/`D5`
  - Files: `services/meta-api.js`
  - Verify: Unit tests for Graph health caching/`wabaId`-unset/(name,language) matching, MM Lite URL toggle, and alert param bounds.
- [ ] **T3 (P1, human: ~4h / CC: ~20min)** — `services/campaign-worker.js` — `CampaignLifecycleError.blockers`, live Postgres `observedBlocker` + `getMetaHealth()` merge, `approveCampaign()` Pre-Flight gate & `D8` `forceApprove` + `pause_alert_sent_at` reset, monotonic sender-side SQL updates in both `runDispatchTick()` and `sendTestToOwner()`, committed pre-POST `'SENDING'` / DB `10/hr` quota under `<10ms` `withSalonLock` / `testPhone` / `MetaMediaUploadError` rescue / stale reaper on both tables, `notifyOwnerOnPause()` (releasing `pause_alert_sent_at` if `!alertRes.ok`), local `fetchEligibleContacts()`, `getNextDispatchPreview()`.
  - Surfaced by: Sections 1/2/4 & `D2`/`D3`/`D5`/`D6`/`D8`/Codex Eng #1,#4
  - Files: `services/campaign-worker.js`
  - Verify: Unit tests covering `DELIVERED`-only `created_at` blocker clearing, 409 Approve gate + override, DB `10/hr` concurrency quota, sender SQL monotonicity, `campaign_test_sends` stale reaper, `!alertRes.ok` claim release, and preview ordering.
- [ ] **T4 (P1, human: ~3h / CC: ~15min)** — `services/webhook-handler.js` — Fail-closed `metadata.phone_number_id` & WABA `entry.id` filter, salon-scoped `ON CONFLICT (salon_id, dedup_key)` event dedup, concurrency-safe SQL rank transitions on both tables, unambiguous (`=== 1` candidate) `recipient_id` reconciliation, lookup order (`dispatches -> test_sends -> SENDING_UNKNOWN dispatches -> SENDING/UNKNOWN test_sends`), active-campaign pause on fatal test-send outage, rich `error_data.details`, optional-chained `notifyOwnerOnPause?.()`.
  - Surfaced by: Sections 1/4 & Core/`D3`/`D5`/Codex Eng #2,#3,#6
  - Files: `services/webhook-handler.js`
  - Verify: Unit tests for multi-app/unset-`WABA_ID` isolation, SQL rank concurrency ordering, multi-poster `recipient_id` ambiguity refusal, `campaign_test_sends` `DRAFT` isolation vs `ACTIVE` pause, and `131042` vs `131026`.
- [ ] **T5 (P2, human: ~2h / CC: ~10min)** — `scripts/setup-meta-templates.js` — Add `salon_campaign_alert_v1` (`UTILITY`) spec, optional `parseMetaTemplateTtl()` (`message_send_ttl_seconds`), and TTL-on-existing-template warning.
  - Surfaced by: `D4`, `D5` & Codex #9
  - Files: `scripts/setup-meta-templates.js`
  - Verify: Unit test for `buildAlertTemplateSpec()` & `buildMarketingTemplateSpec()` with TTL.
- [ ] **T6 (P1, human: ~4h / CC: ~20min)** — `app.js`, `TODOS.md`, `test/*.test.js` — Multi-origin `requireCsrfGuard` using `parseHttpOrigin()`, `GET /api/meta/health`, `slotIndex` `1..4` validation, `409 blockers` serialization, `api()` `err.blockers` propagation, enriched `/api/status` (`recentTestSends`, `queuePreview`, `maskPhone`), DOM UI Pre-Flight banner + `forceApprove` confirmation + `testPhone` + single-timer 4s polling + Queue Preview table, realistic transaction/rank mock DB extensions in `test/*.test.js`, plus `D7` in `TODOS.md`.
  - Surfaced by: Sections 2/3/4/11 & `D2`/`D3`/`D6`/`D7`/`D8`/`E-D2`/Codex Eng #7
  - Files: `app.js`, `TODOS.md`, `test/campaign-worker.test.js`, `test/webhook-handler.test.js`
  - Verify: `npm test` full suite passes (`>= 24` assertions covering all races & boundaries); Cloud Run live `/health`, `/api/meta/health`, `/api/status`, and `Send Test to My Phone` smoke check.

---

## Reality Check

REALITY: premise-table pass All 7 live Meta E2E gaps verified against file:line receipts and Postgres events (unverified=0) services/campaign-worker.js:497
REALITY: already-done pass main @ 2d70091 checked; none of the Meta E2E hardening tasks T1-T6 are implemented yet services/meta-api.js:5
REALITY: surface-check pass Verified routes /health, /webhook, /api/status, /api/campaigns/:id/test-send, /api/campaigns/:id/approve, /api/campaigns/:id/resume app.js:700
REALITY: binding-decisions pass Strict B1 isolation preserved (zero edits to whatsapp-business-jaspers-market) CLAUDE.md:3
REALITY: numbers pass 5,169 CRM contacts synced via `scripts/build-customer-sheet.js:666` + `services/sheets-sync.js:270`; 14/14 unit tests passing in `test/campaign-worker.test.js:1`; 4/4 test dispatches failing `131042` in `services/webhook-handler.js:75` [measured]
REALITY: deferred-asks pass No external linked issue; 5 deferred roadmap items tracked cleanly TODOS.md:1
REALITY: pr-count pass Single wave on salon-campaign-agent main across 8 planned files (plus TODOS.md & this plan) TODOS.md:1

PLAN_REALITY: VERIFIED

## Completion Summary
```
  +====================================================================+
  |            MEGA PLAN REVIEW — COMPLETION SUMMARY                   |
  +====================================================================+
  | Mode selected        | SELECTIVE EXPANSION                         |
  | System Audit         | v1 live; 7 Meta E2E blind spots identified  |
  | Step 0               | Mode SELECTIVE EXPANSION + 5/5 EXP accepted |
  | Section 1  (Arch)    | 2 boundary fixes integrated (cache, WABA id) |
  | Section 2  (Errors)  | 8 error paths mapped, 0 GAPS               |
  | Section 3  (Security)| 0 unresolved issues, 0 High severity left   |
  | Section 4  (Data/UX) | 8 edge cases mapped, 0 unhandled (pre-SENDING)|
  | Section 5  (Quality) | 0 issues found (mock-safe guards, helpers)  |
  | Section 6  (Tests)   | Diagram + assertion map defined, 0 gaps     |
  | Section 7  (Perf)    | 0 issues found (30s Graph cache, indexed SQL)|
  | Section 8  (Observ)  | 0 gaps found (CRITICAL severity + UI banner)|
  | Section 9  (Deploy)  | 0 risks flagged (additive DDL, flag toggle) |
  | Section 10 (Future)  | Reversibility: 5/5, debt items: 0           |
  | Section 11 (Design)  | 2 UI polish checks (DOM textContent, btn-min)|
  +--------------------------------------------------------------------+
  | NOT in scope         | written (5 items deferred to TODOS.md)      |
  | What already exists  | written                                     |
  | Dream state delta    | written                                     |
  | Error/rescue registry| 8 rows, 0 CRITICAL GAPS                     |
  | Failure modes        | 8 total, 0 CRITICAL GAPS                    |
  | TODOS.md updates     | 1 new item proposed & accepted (D7)         |
  | Scope proposals      | 5 proposed, 5 accepted (SELECTIVE EXPANSION)|
  | CEO plan             | written (~/.gstack/.../ceo-plans/)          |
  | Outside voice        | codex (gpt-5.6-luna) completed — 10/10 fixed |
  | Lake Score           | 1/1 recommendations chose complete option   |
  | Diagrams produced    | 4 (Arch, Data flow, State machine, Deploy)  |
  | Stale diagrams found | 0                                           |
  | Unresolved decisions | 0                                           |
  | Reality rows         | 8/8 rows (PLAN_REALITY), 0 unverified       |
  +====================================================================+
```

### Engineering Tier-2 & Worktree Strategy (`plan-eng-review`)

- **Eng Architecture Pick (Two Shapes):** Chose **Shape 1** (extend `meta-api.js` Graph-only + `campaign-worker.js` DB orchestration) over a standalone `MetaHealthService` file to avoid shallow pass-through wrappers and keep `createApp()` dependencies compact.
- **Worktree Parallelization Strategy:** `Sequential implementation, no parallelization opportunity` — shared changes in `services/config.js`, `services/db.js`, and `services/meta-api.js` precede worker/webhook/UI wiring across one focused 8-file wave (`T1` -> `T2` -> `T3`/`T4` -> `T5`/`T6`).
- **Additional Eng Reality Rows (Tier 2 — `db,perf,incident`):**
  - `REALITY: transaction-semantics pass withSalonLock() holds Postgres BEGIN/COMMIT; sendTestToOwner() commits 'SENDING' before Meta HTTP POST so pooled webhooks see rows services/db.js:172-192`
  - `REALITY: falsification-box pass Hypothesis 131042 billing hold causes test fail; falsified if test-send returns DELIVERED/READ on webhook; 5-min test check services/webhook-handler.js:75`
  - `REALITY: stop-reasons pass FATAL [10,190,131031,131042,132xxx] + quality/ratio STOPs map 1:1 to webhook-handler/campaign-worker test cases; 131026 excluded services/meta-api.js:5`
  - `REALITY: reporter-environment pass Verified live Cloud Run rev 00004-2g5 webhook events campaign_events id 10-13 against production WABA 1702046511495807 app.js:739`
  - `REALITY: units pass META_TEMPLATE_TTL_SECONDS validated strict seconds 43200..2592000; 30s Graph cache & 5s refresh cooldown in ms services/config.js:5`
  - `REALITY: perf-table pass Queue preview LIMIT 15 & UNION ALL observedBlocker backed by partial (salon_id, created_at DESC) indexes; mock unit baseline 14/14 in ~3s test/campaign-worker.test.js:1`

### Eng Review Completion Summary
- **Step 0 (Scope Challenge):** scope accepted as-is (8 planned runtime files, 0 new classes via `E-D1`)
- **Reality rows:** 13/13 applicable rows emitted (`PLAN_REALITY: verdict=complete`), 0 unverified premises
- **Architecture Review:** 2 issues found (`E1` MVCC `withSalonLock` pre-POST commit, `E3` active campaign pause lookup on test-send fatal webhook) — resolved in `T3`/`T4`
- **Code Quality Review:** 1 issue found (`E-D2` extract shared `parseHttpOrigin()` into `services/config.js`) — resolved in `T1`/`T6`
- **Test Review:** diagram + 8 value-scored test cases planned (`0` unmapped gaps)
- **Performance Review:** 1 issue found (partial indexes on `campaign_dispatches` & `campaign_test_sends` for `observed_blocker`, `delivered_proof`, `unknown_reconcile`, and `stale_reaper` + `LIMIT 15` preview) — resolved in `T1`/`T3`
- **NOT in scope:** written (5 items deferred to `TODOS.md`)
- **What already exists:** written (reuses `createMetaApi`, `withSalonLock`, `reapStaleSendingDispatches`, `parseHttpOrigin`, `api()`)
- **TODOS.md updates:** 1 item proposed & accepted (`D7`)
- **Failure modes:** 0 critical gaps flagged
- **Unresolved decisions:** 0 in this review
- **Outside voice:** `codex` (`gpt-5.6-luna`), `completed` — 8 Eng findings surfaced and resolved into `T1`–`T6`
- **Parallelization:** 1 lane, 0 parallel / 1 sequential (`T1` -> `T2` -> `T3`/`T4` -> `T5`/`T6`)
- **Lake Score:** 2/2 Eng choices (`E-D1`, `E-D2`) picked clean, complete options

## GSTACK REVIEW REPORT

| Review | Trigger | Why | Runs | Status | Findings |
|--------|---------|-----|------|--------|----------|
| CEO Review | `/plan-ceo-review` | Scope & strategy | 1 | CLEAR | 5 proposals, 5 accepted, 1 deferred |
| Outside Review | `codex` (`codex-plan-review`, CEO + Eng) | Independent 2nd opinion | 2 | completed | 18 findings (10 CEO + 8 Eng); 18 resolved; 0 unresolved |
| Eng Review | `/plan-eng-review` | Architecture & tests (required) | 1 | ISSUES OPEN | 4 issues, 0 critical gaps |
| Design Review | `/plan-design-review` | UI/UX gaps | 0 | — | — |
| DX Review | `/plan-devex-review` | Developer experience gaps | 0 | — | — |

- **OUTSIDE COVERAGE:** `codex` (`gpt-5.6-luna`) completed CEO + Eng plan reviews (`10 CEO + 8 Eng = 18` findings, all resolved into `T1`–`T6`, `0` unresolved).
- **VERDICT:** CEO CLEARED — 4 mapped Eng issues resolved into `T1`–`T6` (`0` unresolved, `0` critical gaps); eng review required

NO UNRESOLVED DECISIONS


