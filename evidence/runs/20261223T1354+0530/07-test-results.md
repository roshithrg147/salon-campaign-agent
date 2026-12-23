# 07 — Test Results

- **Run ID:** `20261223T1354+0530`
- **Date & Timezone:** `2026-12-23T13:54+05:30` (`Asia/Kolkata`)
- **Application Commit SHA:** `8a0e17b57257cea5a6beb12982ebb9bb98b03de7`
- **Verification Type:** Local automated unit/HTTP tests (mocked Postgres, Meta Graph, Google Sheets) + Docker `node:22-alpine` target runtime verification.

## Summary Table

| Command | Environment | Exit Code | Tests | Pass | Fail | Skip | Duration | Log |
|---|---|---|---|---|---|---|---|---|
| `for f in app.js services/*.js scripts/*.js test/*.js; do node --check "$f"; done` | Node `v26.15.0` | `0` | 14 files | 14 | 0 | 0 | — | — |
| `npm test` (TDD RED) | Node `v26.15.0` | `1` | 29 | 26 | 3 | 0 | `711.30ms` | — |
| `npm test` (Final GREEN) | Node `v26.15.0` | `0` | 29 | 29 | 0 | 0 | `691.85ms` | `logs/npm-test-node26.txt` |
| `docker build -t salon-campaign-agent:verify .` | Docker `29.10.2` (`node:22-alpine`) | `0` | — | — | — | — | `24s` | — |
| `docker run --rm -v "$PWD/test:/usr/src/app/test:ro" --entrypoint sh salon-campaign-agent:verify -c "node -v && node --test test/*.test.js"` | `node:22-alpine` (`v22.24.0`) | `0` | 29 | 29 | 0 | 0 | `838.45ms` | `logs/npm-test-node22-docker.txt` |
