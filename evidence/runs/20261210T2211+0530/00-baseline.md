# Phase 6 Baseline (`00-baseline.md`)

- **Timestamp:** `2026-12-10T22:11:01+05:30`
- **Branch:** `main`
- **HEAD SHA:** `359f6fb0451e0828e4c00a6b8cec9892c937e074` (`main...origin/main [ahead 2]`)
- **Application deployment revision:** `UNVERIFIED` (`gcloud` token expired; live `GET /health` returned `200 OK`)
- **Verification method:** `git branch --show-current`, `git rev-parse HEAD`, `git status -sb`, `npm test`
- **Status:** `RECORDED`

## Working Tree State (Preserved Untouched)
Modified tracked files on `main` (remediation + uncommitted `TODOS #2` changes, NOT committed):
- `.sample.env`
- `TODOS.md`
- `app.js`
- `services/campaign-worker.js`
- `services/config.js`
- `services/db.js`
- `services/meta-api.js`
- `services/webhook-handler.js`
- `test/campaign-worker.test.js`
- `test/webhook-handler.test.js`

Untracked files on `main`:
- `docs/walkthrough.md`
- `services/poster-optimizer.js`

## Test Suite Baseline
- **Command:** `npm test` (`node --test test/*.test.js`)
- **Exit status:** `0`
- **Output summary:** `tests 26 | pass 26 | fail 0 | skipped 0 | duration_ms 863.412329`

## Outstanding Limitations
- Verified remediation changes remain uncommitted on `main` (`Phase 6.2` prohibits deploying uncommitted application changes).
