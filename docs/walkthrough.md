# Walkthrough: Production-Grade Pilot Launch Hardening (`salon-campaign-agent`)

## Changes Made (`main` @ `359f6fb`)

- **`T1` / `D4` — Eligible Contacts Partial Index ([db.js](file:///home/machinerg/SourceCode/salon-campaign-agent/services/db.js#L75-L79)):**
  - Added `CREATE INDEX IF NOT EXISTS idx_contacts_eligible ON campaign_contacts (salon_id, last_contacted_at ASC NULLS FIRST, created_at ASC) WHERE eligibility_status = 'ELIGIBLE' AND opted_out = FALSE AND consent_recorded_at IS NOT NULL;` so `fetchEligibleContacts()` avoids sequential table scans on 4s dashboard polls and cron ticks.
- **`T2` / `D1`, `D7`, `D8` — Meta Health & Template Pagination ([meta-api.js](file:///home/machinerg/SourceCode/salon-campaign-agent/services/meta-api.js#L391-L465)):**
  - Added `health_status` to the Phone Graph query and exposed `phone.healthStatus` (`LIMITED`/`BLOCKED`/`AVAILABLE`) + `phone.healthEntities`.
  - Added bounded `paging.next` pagination (up to `MAX_TEMPLATE_PAGES = 5`, stopping early when `marketing`, `ownerDigest`, and `alert` templates are matched).
- **`T3` / `D2`, `D3`, `D6`, `D7` — Worker Approve Gates & Test-Send Staging ([campaign-worker.js](file:///home/machinerg/SourceCode/salon-campaign-agent/services/campaign-worker.js#L204-L485), [lines 893-1120](file:///home/machinerg/SourceCode/salon-campaign-agent/services/campaign-worker.js#L893-L1120)):**
  - Extracted shared `hasRecentDeliveryProof(sinceIso)` reused by both `getObservedBlocker()` and `getMetaHealth()`.
  - `getMetaHealth()` now marks `healthStatus === "BLOCKED"` as `PHONE_HEALTH_BLOCKED`, and requires a 24h `DELIVERED`/`READ` proof whenever `healthStatus === "LIMITED"` or `nameStatus` is unapproved (`NON_EXISTS`, etc.) — otherwise emitting `PHONE_LIMITED_NO_DELIVERY_PROOF`.
  - `approveCampaign()` checks `fetchEligibleContacts(db, { campaign, cooldownCutoffIso, limit: 1 })` and fails closed with `409 NO_ELIGIBLE_CONTACTS` when empty.
  - `sendTestToOwner()` validates the `10/hr` batch quota upfront, then stages `'SENDING'` rows **one poster at a time** inside `<10ms` `withSalonLock` immediately before each Meta POST (eliminating the multi-poster `reconcileByRecipientId` ambiguity race), and pauses any `ACTIVE` campaign + aborts remaining slots on synchronous `isFatalTemplate` errors.
- **`T4` / `D5` — Strict Phone-Scoped Webhook Filter & UI ([webhook-handler.js](file:///home/machinerg/SourceCode/salon-campaign-agent/services/webhook-handler.js#L564-L598), [app.js](file:///home/machinerg/SourceCode/salon-campaign-agent/app.js#L347)):**
  - `handleWebhookPayload()` now drops any change containing `statuses` or `messages` if `value.metadata.phone_number_id` is missing or mismatches `config.phoneNumberId` (0 DB writes).
  - Updated `renderMetaHealth()` in `app.js` to display `phone.healthStatus` and `phone.nameStatus` directly in the Phone health tile.
- **Tests ([campaign-worker.test.js](file:///home/machinerg/SourceCode/salon-campaign-agent/test/campaign-worker.test.js), [webhook-handler.test.js](file:///home/machinerg/SourceCode/salon-campaign-agent/test/webhook-handler.test.js)):**
  - Added assertions for `idx_contacts_eligible`, `health_status` (`LIMITED`/`BLOCKED`) + `24h` proof gate, `2`-page template pagination, `409 NO_ELIGIBLE_CONTACTS`, 1-at-a-time test-send staging, sync `isFatalTemplate` `ACTIVE` pause + batch break, and metadata-less `statuses`/`messages` webhook rejection.

---

## Validation Results

- **Unit Test Suite (`npm test`):** `21/21` passing, `0` failed, `0` skipped in `607.7ms` (after final commit `359f6fb`).
- **Meta Template Submission (`npm run meta:templates -- --submit` & `--status`):**
  - `salon_promo_poster_v1` (`en`, `MARKETING`, ID `1708628584401413`): `APPROVED`
  - `salon_owner_digest_v1` (`en`, `MARKETING`, ID `1907940270201178`): `APPROVED`
  - `salon_campaign_alert_v1` (`en`, `UTILITY`, ID `1829294358375430`): `PENDING` (newly submitted)
- **Git Commit:** Committed cleanly on `main` (`359f6fb`, 12 files).

---

## Remaining Operator Steps (`T5` Blocked on Local Auth / Manual Sheet Input)

1. **GitHub Push (auth required):**
   `git push origin main` returned `remote: Repository not found` for `https://github.com/roshithrg147/salon-campaign-agent.git`. Authenticate GitHub credentials locally (or verify the repo name/visibility) and push `main`.
2. **Cloud Run Deploy, Scheduler & GCP `CRITICAL` Email Alert (after `gcloud auth login`):**
   ```bash
   gcloud auth login
   gcloud config set project salon-enterpise-agents

   # 1. Deploy Cloud Run with dual APP_ORIGIN + standard mode
   gcloud run deploy salon-campaign-agent \
     --source . \
     --region asia-south1 \
     --min-instances=1 \
     --no-cpu-throttling \
     --port=8081 \
     --update-env-vars="APP_ORIGIN=https://salon-campaign-agent-xotqhbgsfq-el.a.run.app\,https://salon-campaign-agent-282573257156.asia-south1.run.app,META_MARKETING_API_MODE=standard"

   # 2. Verify Cloud Scheduler jobs (dispatch-tick */4m + owner-digest 21:00 IST)
   gcloud scheduler jobs list --location=asia-south1

   # 3. Create log-based metric + email alert policy (roshithrag@gmail.com)
   gcloud logging metrics create salon_campaign_out_of_band_alert \
     --description="Meta account/billing outage requiring out-of-band operator alert" \
     --log-filter='resource.type="cloud_run_revision" AND resource.labels.service_name="salon-campaign-agent" AND jsonPayload.event="owner_alert_out_of_band_required" AND severity="CRITICAL"'
   ```
   Then create the email notification channel for `roshithrag@gmail.com` and attach an alert policy on `logging.googleapis.com/user/salon_campaign_out_of_band_alert` (`> 0` in Cloud Monitoring).
3. **Pilot Salon #1 Live Launch Sequence:**
   1. Open `https://salon-campaign-agent-xotqhbgsfq-el.a.run.app/` and click **Refresh Meta Health**.
   2. Select a single slot (e.g., `Poster #4`) and run **Send Test to My Phone** -> confirm `DELIVERED` in **Recent Test Sends** (satisfies `D7` 24h proof while phone is `LIMITED`/`NON_EXISTS`).
   3. In Google Sheets (`Campaign_Contacts` tab), set `Campaign_Eligible = YES` for your Pilot Salon #1 cohort, then click **Sync Sheet Now** and verify **Next Dispatch Queue Preview**.
   4. Click **Approve & Activate (1-Click)**.
