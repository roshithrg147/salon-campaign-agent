# 00 — Local Persistent Setup Baseline

- **Run ID:** `20261223T1945+0530`
- **Date & Timezone:** `2026-12-23T19:45:31+05:30` (`Asia/Kolkata`)
- **Application Source Branch & SHA:** `main` @ `de5d840` (updated from `68e511d` to add configurable `HOST` binding)
- **Previous `qa-evidence` SHA:** `93afc2bba00807c30ec1ae39acf2feb50c852263`
- **Host OS:** Ubuntu Linux (`systemctl --user` active, `Linger=yes`)
- **Node Runtime:** `/usr/bin/node` (`v26.15.0`)
- **Local PostgreSQL Isolation:** `.env` `DATABASE_URL` points to remote Railway (`mainline.proxy.rlwy.net`); to strictly protect production data, local service overrides `DATABASE_URL` via `~/.config/salon-campaign-agent/local.env` (`0600`) to a dedicated local Docker PostgreSQL 16 container (`salon-campaign-postgres`, `127.0.0.1:5436`, volume `salon_campaign_pgdata`, `--restart unless-stopped`).
