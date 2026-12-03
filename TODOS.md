# Deferred Roadmap (TODOS)

Items explicitly deferred during `/plan-ceo-review` (SELECTIVE EXPANSION) until Pilot Salon #1 completes live campaign cycles:

1. **Multi-tenant SaaS onboarding & credential vault**
   - *Scope:* Tenant signup UI, session-based RBAC, KMS-encrypted per-salon WABA credentials, per-tenant cron fan-out.
   - *Ready today:* All core Postgres tables already enforce composite `salon_id` foreign keys.
   - *Trigger:* After Pilot Salon #1 completes 2 live campaign cycles and Salon #2 commits.

2. **Automated poster winner weighting (Thompson sampling / epsilon-greedy)**
   - *Scope:* Shift daily traffic automatically toward the highest-converting poster instead of equal 25% round-robin.
   - *Trigger:* After >= 500 delivered messages with baseline equal-split conversion data.

3. **Object storage offload (GCS/S3) for poster images**
   - *Scope:* Swap Postgres `BYTEA` poster storage behind a thin storage adapter for GCS/S3 buckets.
   - *Trigger:* When stored campaign posters exceed 500 MB (~25+ active salons).

4. **Cross-service Aura booking conversion webhook attribution**
   - *Scope:* Match campaign `LEAD_GENERATED` phones against confirmed Aura bookings via an async read-only webhook/query without coupling runtime availability.
   - *Trigger:* After both Aura and Campaign Agent run live customer traffic simultaneously.
