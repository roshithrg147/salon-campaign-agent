# Deferred Roadmap (TODOS)

Items explicitly deferred during `/plan-ceo-review` (SELECTIVE EXPANSION) until Pilot Salon #1 completes live campaign cycles:

1. **Multi-tenant SaaS onboarding & credential vault**
   - *Scope:* Tenant signup UI, session-based RBAC, KMS-encrypted per-salon WABA credentials, per-tenant cron fan-out.
   - *Ready today:* All core Postgres tables already enforce composite `salon_id` foreign keys.
   - *Trigger:* After Pilot Salon #1 completes 2 live campaign cycles and Salon #2 commits.

2. **Automated poster winner weighting (Thompson sampling)** — *Shipped in `services/poster-optimizer.js` + `services/campaign-worker.js` (`POSTER_WEIGHTING_MODE=thompson`, activates automatically after `>= 500` delivered messages; keeps equal 25% round-robin baseline until threshold).*

3. **Object storage offload (GCS/S3) for poster images**
   - *Scope:* Swap Postgres `BYTEA` poster storage behind a thin storage adapter for GCS/S3 buckets.
   - *Trigger:* When stored campaign posters exceed 500 MB (~25+ active salons).

4. **Cross-service Aura booking conversion webhook attribution**
   - *Scope:* Match campaign `LEAD_GENERATED` phones against confirmed Aura bookings via an async read-only webhook/query without coupling runtime availability.
   - *Trigger:* After both Aura and Campaign Agent run live customer traffic simultaneously.

5. **GCP Cloud Monitoring email alert policy for `CRITICAL` outage logs (`D7`)**
   - *Scope:* Provision a Cloud Monitoring log-based metric + email notification channel matching `jsonPayload.event="owner_alert_out_of_band_required" AND severity="CRITICAL"` so Meta billing/auth outages (`10`, `190`, `131031`, `131042`) trigger out-of-band email alerts automatically without opening Control Panel.
   - *Ready today:* `logEvent("critical", "owner_alert_out_of_band_required", ...)` emits structured Cloud Logging JSON with `"severity": "CRITICAL"` in `services/campaign-worker.js`.
   - *Trigger:* After WABA `131042` billing is cleared and Pilot Salon #1 launches.
