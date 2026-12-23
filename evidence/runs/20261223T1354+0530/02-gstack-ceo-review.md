# GStack CEO Review — `salon-campaign-agent`

- **Date:** 2026-12-23
- **Skill Workflow:** `plan-ceo-review` (SELECTIVE EXPANSION posture, aligned with `docs/designs/meta-e2e-integration.md`)
- **Product:** Standalone WhatsApp Lead-Generation Campaign Manager Agent for Salons

## 1. Executive Verdict

**VERDICT: HOLD CORE SCOPE & HARDEN FOR PILOT #1 — DO NOT EXPAND INTO GENERIC SAAS YET.**

`salon-campaign-agent` solves a real, high-ROI problem for small Indian salons: re-engaging dormant/existing clients via Meta-compliant 4-poster WhatsApp drips without paying ₹1,500–₹3,000/month for horizontal BSP suites (Wati/AiSensy/Interakt) or migrating off their existing Google Sheets workflow. The recent Meta E2E hardening (`GET /api/meta/health`, `campaign_test_sends`, WABA webhook isolation, non-circular `CRITICAL` outage alerting, Thompson sampling at `>= 500` deliveries) already pushes the product to the exact boundary of **Pilot #1 readiness**. Adding more features now would add risk without validating real salon conversion economics.

## 2. Landscape & Competitive Positioning (2025–2026 India Salon Market)

- **Vertical Salon SaaS (Snip and Glow, EaseMySalon, Saloon/LeadUp, Invoay):** ₹799–₹1,500/month bundling POS, GST billing, staff commissions, and WhatsApp reminders/campaigns. High switching cost because the salon must adopt a new POS.
- **Horizontal WhatsApp Marketing Suites (AiSensy, Wati, Interakt, Gallabox):** ₹1,500–₹3,000+/month + Meta conversation fees; require manual CSV/Zapier sync and offer generic chatbots rather than salon-specific poster rotation + booking handoff.
- **Lightweight Click-to-Chat CRMs (The Kainchi):** Zero Cloud API complexity, but manual sending and no automated delivery/opt-out/frequency-cap compliance.
- **`salon-campaign-agent` Differentiation:**
  1. **Zero POS migration:** Uses the salon's existing Google Sheet (`Campaign_Contacts`) as the staff-owned input and mirrors 6 agent-owned status columns back.
  2. **Zero SaaS markup:** Direct Meta Cloud API integration with built-in `131049` frequency-cap handling, `STOP` suppression, and circuit breakers.
  3. **Self-diagnosing Meta console:** Surfaces `131042` billing blocks, `LIMITED` phone health, and async test-send verdicts directly to the operator instead of hiding failures in Cloud Run logs.
  4. **Zero coupling to Aura (`saloon-booking-agent`):** Lead handoff via `wa.me` link keeps booking availability 100% isolated.

## 3. Product & Business Evaluation

### 12-Point CEO Assessment
1. **Problem & Target Customer:** Single-location or boutique Indian salons (starting with Natural's Unisex Salon, Kottakkal) with 500–5,000 historical customer phone numbers in spreadsheets who want compliant, low-effort WhatsApp re-engagement.
2. **Value Proposition:** Turn a static Google Sheet + 4 promotional posters into a 30/day staggered IST drip with AI-drafted slogans, 1-click approval, and warm-lead handoff to the booking desk.
3. **Workflow & Usability:** 4-step operator flow: (a) Mark `Campaign_Eligible = YES` in Sheet -> (b) Upload 4 posters & review AI slogans -> (c) Send Test to My Phone & verify `DELIVERED` -> (d) 1-Click Approve & Activate.
4. **PMF Assumptions:** Assumes salon owners can supply 4 posters/cycle and maintain `Campaign_Eligible` + consent columns in Google Sheets. High validity for Pilot #1; friction increases if scaling to 10+ non-technical salon owners.
5. **Operational Feasibility:** 30/day cap + 10 AM–7 PM IST window + 14-day cooldown prevents spamming and protects Meta phone quality rating.
6. **Acquisition & Retention:** Retention depends on measurable `LEAD_GENERATED` replies and booked appointments. Currently `LEAD_GENERATED` is tracked; actual booking conversion attribution is deferred (`TODOS.md #4`).
7. **Pricing & Monetization:** Internal/single-salon deployment pays only Meta conversation fees + minimal Cloud Run/Postgres hosting (~$5–$15/mo). Commercial SaaS would need ₹999–₹1,499/mo positioning to compete with vertical Indian salon tools.
8. **Business Risks:** Meta WABA billing (`131042`), unapproved display name (`NON_EXISTS` / `LIMITED`), and silent account-wide outages remain the #1 operational risk.
9. **Scope & Complexity:** `poster-optimizer.js` (Thompson sampling) is already implemented and safely gated behind `>= 500` delivered messages. Do not add any more optimization/ML features before Pilot #1 data arrives.
10. **MVP vs Commercial Readiness:** Ready for **Controlled Internal Pilot** once code fixes (`F-01`..`F-08`) are merged, deployed to Cloud Run, and Meta phone/billing is cleared. **Not** ready for self-serve commercial multi-tenant SaaS (no tenant onboarding, RBAC, or billing).
11. **Highest-Value Next Improvements:** (1) Fix the 5 backend reliability/validation gaps (`F-01`..`F-05`), (2) verify on Node 22 Docker runtime, (3) clear Meta `131042` / display name and run Pilot #1.

## 4. Explicit Scope Classification

| Category | Items |
|---|---|
| **Essential for current product to work** | 4-poster upload + magic-byte validation, AI slogan + `132018` sanitizer, Sheet sync + E.164 normalization, staggered IST drip + `withSalonLock`, 3-way webhook classifier + `STOP` suppression, circuit breaker (sync + async `F-01`), single-flight Sheets flush (`F-02`), UUID/integer input validation (`F-03`, `F-04`), clean shutdown (`F-05`). |
| **Essential for controlled internal pilot** | `GET /api/meta/health` + `DELIVERED` proof gate, `campaign_test_sends` live verdict feed, Node 22 Docker verification, updated `README.md`, Cloud Run deployment of committed `main`. |
| **Essential before real customer pilot** | Clear Meta WABA `131042` billing & display name (`NON_EXISTS` -> `APPROVED`), provision GCP `CRITICAL` email alert (`TODOS.md #5`), verify live Postgres `SCHEMA_SQL` migration and live Google Sheets + Meta webhook round-trip. |
| **Future commercial-product enhancements** | Multi-tenant SaaS onboarding & KMS vault (`TODOS.md #1`), GCS/S3 poster offload (`TODOS.md #3`), Aura booking conversion attribution (`TODOS.md #4`), session-based auth & rate limiting (`F-12`). |
| **Unnecessary or premature features** | Custom visual poster editor, multi-step AI chatbot inside campaign agent (violates Aura isolation), automated billing/invoicing, custom analytics BI builder. |
