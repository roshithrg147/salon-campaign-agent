# GStack CEO Review — `salon-campaign-agent`

- **Date:** 2026-12-23
- **Skill Workflow:** `/plan-ceo-review` (`HOLD SCOPE`)
- **Branch / Commit:** `main` @ `8a0e17b57257cea5a6beb12982ebb9bb98b03de7`
- **Design Doc:** [docs/designs/meta-e2e-integration.md](file:///home/machinerg/SourceCode/salon-campaign-agent/docs/designs/meta-e2e-integration.md)
- **Product:** Standalone WhatsApp Lead-Generation Campaign Manager Agent for Salons

---

## Step 0: Scope & Reality Audit

### 0A. Premise Challenge
- **Real Problem:** Single-location Indian salons (starting with Natural's Unisex Salon, Kottakkal) have 500–5,000 historical client contacts in spreadsheets and lose repeat revenue because they lack a compliant, low-effort WhatsApp re-engagement loop.
- **Target Outcome:** Convert a static Google Sheet + 4 promotional posters into a 30/day staggered IST drip (`10:00–19:00 IST`), with AI-drafted `132018`-compliant slogans, live pre-flight Meta health verification, and 1-click warm-lead handoff to Aura (`saloon-booking-agent`) via `wa.me` link.
- **Do-Nothing Cost:** Either pay ₹1,500–₹3,000/month for horizontal BSP suites (AiSensy/Wati/Interakt) requiring manual calendar/sheet sync, or risk permanent Meta number bans using unofficial bulk senders.
- **Direct vs Proxy:** Solves the pain directly with zero POS migration.

### 0B. Existing Code Leverage & Reality Rows
- `app.js`, `services/campaign-worker.js`, `services/webhook-handler.js`, `services/meta-api.js`, `services/sheets-sync.js`, `services/poster-optimizer.js`, `services/slogan-ai.js`, `services/config.js`, `services/db.js` are all implemented, cleaned up, and verified (`29/29` tests on Node `v26.15.0` and Docker `node:22-alpine` `v22.24.0`).

```text
REALITY: premise-table pass All 14 findings & 29 tests verified with file:line receipts; unverified=0 FINDINGS-REGISTER.md:1
REALITY: already-done pass Prior Meta E2E + Thompson sampling + F-01..F-08 fixes already landed on main@8a0e17b app.js:1
REALITY: surface-check pass All routes (/health, /webhook, /internal/*, /api/*) and scripts verified against app.js & package.json app.js:1043
REALITY: binding-decisions pass Honored 2026-12-03/04 CEO & Eng decisions (D1-D8, Shape 1, strict isolation) docs/designs/meta-e2e-integration.md:17
REALITY: numbers pass 29/29 tests pass [measured: npm test & docker node:22-alpine]; 4 moderate npm audit advisories [measured: npm audit] VERIFICATION-REPORT.md:11
REALITY: deferred-asks pass No external linked issue; 5 deferred roadmap items tracked in TODOS.md TODOS.md:1
REALITY: pr-count pass Single-repo main wave published (0d95f93, cb283f6, 8a0e17b) + qa-evidence (93afc2b) VERIFICATION-REPORT.md:1
```

### 0C. Dream State Mapping
```text
CURRENT STATE (main @ 8a0e17b)         HOLD SCOPE (PILOT #1 LAUNCH)           12-MONTH IDEAL
All v1 + Meta E2E + Thompson     --->  Deploy 8a0e17b to Cloud Run,     --->  Multi-tenant SaaS, KMS vault,
sampling + F-01..F-08 fixes            clear Meta 131042 / NON_EXISTS,        GCS poster offload, Aura
verified offline (29/29 Node 22)       verify live Postgres + test-send       conversion attribution (TODOS.md)
```

### 0E. Mode Selection
- **Selected Mode:** `HOLD SCOPE` (user-confirmed).
- **Rationale:** All Pilot #1 code and `FIX NOW` remediations (`F-01`–`F-08`) are complete and verified on Node 22. Expanding scope before Pilot #1 runs live traffic would add unvalidated complexity.

### 0G. HOLD SCOPE Checks
1. **Complexity check:** Zero new files or services proposed; existing 9-module architecture is minimal for Meta Cloud API + Postgres + Google Sheets + Vision AI.
2. **Minimum changes for goal:** Code is complete (`8a0e17b`); only operational launch steps remain (Cloud Run deploy, Meta `131042` / display name clearance, live test-send `DELIVERED` proof).
3. **Invariants preserved:** `Campaign_Eligible = YES` Sheet ownership, `opted_out = TRUE` permanent suppression, `pg_advisory_xact_lock` quota serialization, monotonic webhook rank guards, and zero coupling to Aura.

### 0I. Temporal Interrogation (Pilot #1 Launch Sequence)
- **Hour 1 (Deploy & DB):** Re-auth `gcloud`, deploy `8a0e17b` to Cloud Run (`--min-instances=1 --no-cpu-throttling`), confirm `db_initialized` log (`SCHEMA_SQL` idempotent migration).
- **Hour 2–3 (Meta Clearance):** Clear WABA `131042` billing & display name (`NON_EXISTS` → `APPROVED`), click `Refresh Meta Health` in Control Panel.
- **Hour 4–5 (Live Test-Send & Sheet Sync):** Run single-slot `Send Test to My Phone`, confirm `DELIVERED` verdict in `Recent Test Sends`, mark Pilot #1 cohort `Campaign_Eligible = YES` in Sheet, click `Sync Sheet Now`, inspect `Next Dispatch Queue Preview`.
- **Hour 6+ (Activate & Monitor):** Click `Approve & Activate (1-Click)`, monitor `/internal/dispatch-tick` (every 4m) and 9 PM IST `/internal/owner-digest`.

---

## Review Sections (1–11, HOLD SCOPE)

1. **Architecture:** Clean DI across `services/*.js`; zero Aura runtime coupling (`wa.me` handoff only). No issues found.
2. **Data Integrity & State Machine:** `ALLOWED_STATUS_TRANSITIONS`, `withSalonLock`, `reapStaleSendingDispatches`, and monotonic SQL rank guards verified. No issues found.
3. **Error & Rescue Map:**
   - Sync Meta 4xx (`F-01`) → `evaluateRollingCircuitBreaker()` trips at `>= 5` attempts / `>= 25%` hard fails (`test/campaign-worker.test.js`).
   - Ambiguous network/missing `wamid` → `SENDING_UNKNOWN` + `reconcileByRecipientId()` (`24h` TTL).
   - Concurrent Sheets flush (`F-02`) → `inFlightFlush` coalescing (`test/sheets-sync.test.js`).
   - Malformed `:id` / float bounds (`F-03`, `F-04`) → `400` via `parseBoundedInt()` / `sendRouteError()`.
4. **Security & Privacy:** Fail-closed env validation, timing-safe auth/HMAC, multi-origin CSRF `Origin` guard, proxy-normalized `x-forwarded-proto` (`F-06`), `maskPhone()` in logs/UI, `SECRET_SCAN_CLEAN`.
5. **Reliability & Concurrency:** `pg_advisory_xact_lock`, `closeIdleConnections()` + 8s shutdown timeout (`F-05`), `pause_alert_sent_at` & `handoff_sent_at` atomic claims.
6. **Observability:** Structured Cloud Logging JSON (`severity: CRITICAL` for `10`/`190`/`131031`/`131042` outages). GCP email alert policy deferred to `TODOS.md #5`.
7. **Testing & Runtime:** `29/29` tests pass on Node `v26.15.0` and Docker `node:22-alpine` (`v22.24.0`), plus GitHub Actions `CI` (`Node 22`). Remaining gap: live Postgres integration test (`F-09`).
8. **Dependencies:** `npm audit` shows `4` moderate transitive advisories (`googleapis` 144→191 major deferred).
9. **Documentation:** `README.md`, `.sample.env`, `CODEBASE-CLEANUP-REPORT.md`, `VERIFICATION-REPORT.md` aligned with `8a0e17b`.
10. **Operational Readiness:** Blocked only on external operator actions (`F-11`: `gcloud` auth, Cloud Run deploy, Meta `131042` / `NON_EXISTS` clearance).
11. **Design & UX Review:** `SKIPPED (no UI scope)`.

---

## Completion Summary
- **Mode:** `HOLD SCOPE`
- **Unresolved decisions:** `0`
- **Failure modes:** `0 CRITICAL GAPS` in code (`F-11` external Meta/Cloud Run operator actions documented)
- **Scope proposals:** `0 proposed`, `0 accepted`, `0 deferred`
- **Verdict:** Ready for controlled Pilot #1 deployment once operator clears `F-11` (`gcloud` deploy + Meta `131042`/`NON_EXISTS`).

## GSTACK REVIEW REPORT

| Review | Trigger | Why | Runs | Status | Findings |
|--------|---------|-----|------|--------|----------|
| CEO Review | `/plan-ceo-review` | Scope & strategy | 2 | CLEAR | 0 unresolved (HOLD SCOPE) |
| Outside Review | `codex` (prior Dec 3–4) | Independent 2nd opinion | 3 | CLEAR (prior) | 10 resolved in `docs/designs/meta-e2e-integration.md` |
| Eng Review | `/plan-eng-review` | Architecture & tests (required) | 2 | CLEAR (prior) | 9 resolved on `main` |
| Design Review | `/plan-design-review` | UI/UX gaps | 0 | SKIPPED (no UI scope) | — |
| DX Review | `/plan-devex-review` | Developer experience gaps | 0 | — | — |

- **VERDICT:** CEO CLEARED (HOLD SCOPE) — `main` @ `8a0e17b` ready for Pilot #1 deployment.
NO UNRESOLVED DECISIONS
