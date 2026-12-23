"use strict";

const { Pool } = require("pg");
const { logEvent } = require("./config");

const SCHEMA_SQL = `
CREATE EXTENSION IF NOT EXISTS pgcrypto;

CREATE TABLE IF NOT EXISTS campaigns (
  id                UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  salon_id          VARCHAR(64) NOT NULL DEFAULT 'default',
  name              VARCHAR(160) NOT NULL,
  status            VARCHAR(24) NOT NULL DEFAULT 'DRAFT'
                    CHECK (status IN ('DRAFT','ACTIVE','PAUSED','COMPLETED','ARCHIVED')),
  daily_limit       INTEGER NOT NULL DEFAULT 30 CHECK (daily_limit BETWEEN 1 AND 500),
  cooldown_days     INTEGER NOT NULL DEFAULT 14 CHECK (cooldown_days BETWEEN 1 AND 365),
  pilot_mode        BOOLEAN NOT NULL DEFAULT TRUE,
  send_start_hour   SMALLINT NOT NULL DEFAULT 10,
  send_end_hour     SMALLINT NOT NULL DEFAULT 19,
  rotation_cursor   INTEGER NOT NULL DEFAULT 0,
  pause_reason      TEXT,
  pause_alert_sent_at TIMESTAMPTZ,
  circuit_reset_at  TIMESTAMPTZ,
  approved_at       TIMESTAMPTZ,
  completed_at      TIMESTAMPTZ,
  created_at        TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  updated_at        TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  UNIQUE (salon_id, id)
);

ALTER TABLE campaigns
  ADD COLUMN IF NOT EXISTS pause_alert_sent_at TIMESTAMPTZ;

ALTER TABLE campaigns
  ADD COLUMN IF NOT EXISTS circuit_reset_at TIMESTAMPTZ;

CREATE UNIQUE INDEX IF NOT EXISTS idx_one_active_campaign_per_salon
  ON campaigns (salon_id) WHERE status = 'ACTIVE';

CREATE TABLE IF NOT EXISTS campaign_posters (
  id                UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  salon_id          VARCHAR(64) NOT NULL DEFAULT 'default',
  campaign_id       UUID NOT NULL,
  slot_index        SMALLINT NOT NULL CHECK (slot_index BETWEEN 1 AND 4),
  mime_type         VARCHAR(32) NOT NULL CHECK (mime_type IN ('image/jpeg','image/png')),
  image_bytes       BYTEA NOT NULL,
  image_sha256      CHAR(64) NOT NULL,
  offer_hint        VARCHAR(200),
  slogan            VARCHAR(160) NOT NULL DEFAULT '',
  meta_media_id     VARCHAR(128),
  media_uploaded_at TIMESTAMPTZ,
  created_at        TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  UNIQUE (campaign_id, slot_index),
  UNIQUE (salon_id, campaign_id, id),
  FOREIGN KEY (salon_id, campaign_id) REFERENCES campaigns(salon_id, id) ON DELETE CASCADE
);

CREATE TABLE IF NOT EXISTS campaign_contacts (
  salon_id            VARCHAR(64) NOT NULL DEFAULT 'default',
  phone_e164          VARCHAR(20) NOT NULL,
  display_name        VARCHAR(120) NOT NULL DEFAULT 'Valued Guest',
  eligibility_status  VARCHAR(24) NOT NULL DEFAULT 'INELIGIBLE'
                      CHECK (eligibility_status IN ('ELIGIBLE','INELIGIBLE','INVALID_PHONE','DUPLICATE_PHONE')),
  sheet_eligible      BOOLEAN NOT NULL DEFAULT FALSE,
  consent_source      VARCHAR(64),
  consent_recorded_at TIMESTAMPTZ,
  consent_scope       VARCHAR(32) DEFAULT 'marketing_promo',
  opted_out           BOOLEAN NOT NULL DEFAULT FALSE,
  opted_out_at        TIMESTAMPTZ,
  last_contacted_at   TIMESTAMPTZ,
  last_lead_at        TIMESTAMPTZ,
  last_reply_class    VARCHAR(24),
  last_reply_text     TEXT,
  created_at          TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  updated_at          TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  PRIMARY KEY (salon_id, phone_e164)
);

CREATE INDEX IF NOT EXISTS idx_contacts_eligible
  ON campaign_contacts (salon_id, last_contacted_at ASC NULLS FIRST, created_at ASC)
  WHERE eligibility_status = 'ELIGIBLE'
    AND opted_out = FALSE
    AND consent_recorded_at IS NOT NULL;

CREATE TABLE IF NOT EXISTS campaign_dispatches (
  id                  UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  salon_id            VARCHAR(64) NOT NULL DEFAULT 'default',
  campaign_id         UUID NOT NULL,
  poster_id           UUID NOT NULL,
  customer_phone      VARCHAR(20) NOT NULL,
  ist_send_date       DATE NOT NULL,
  status              VARCHAR(24) NOT NULL DEFAULT 'QUEUED'
                      CHECK (status IN (
                        'QUEUED','SENDING','SENDING_UNKNOWN','RESOLVED_MANUAL',
                        'ACCEPTED','DELIVERED','READ','FAILED','CAPPED_131049','HELD_FOR_QUALITY'
                      )),
  wamid               VARCHAR(160) UNIQUE,
  meta_error_code     INTEGER,
  meta_error_detail   TEXT,
  reply_class         VARCHAR(24),
  lead_generated_at   TIMESTAMPTZ,
  lead_reply_text     TEXT,
  handoff_sent_at     TIMESTAMPTZ,
  sending_started_at  TIMESTAMPTZ,
  resolved_note       TEXT,
  created_at          TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  updated_at          TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  UNIQUE (campaign_id, customer_phone),
  FOREIGN KEY (salon_id, campaign_id) REFERENCES campaigns(salon_id, id) ON DELETE CASCADE,
  FOREIGN KEY (salon_id, campaign_id, poster_id) REFERENCES campaign_posters(salon_id, campaign_id, id),
  FOREIGN KEY (salon_id, customer_phone) REFERENCES campaign_contacts(salon_id, phone_e164)
);

CREATE INDEX IF NOT EXISTS idx_dispatches_daily_quota
  ON campaign_dispatches (salon_id, ist_send_date, status);
CREATE INDEX IF NOT EXISTS idx_dispatches_customer_recent
  ON campaign_dispatches (salon_id, customer_phone, created_at DESC);
CREATE INDEX IF NOT EXISTS idx_dispatches_unknown_reconcile
  ON campaign_dispatches (salon_id, customer_phone, created_at DESC)
  WHERE wamid IS NULL AND status IN ('SENDING','SENDING_UNKNOWN');
CREATE INDEX IF NOT EXISTS idx_dispatches_campaign_poster
  ON campaign_dispatches (campaign_id, poster_id, status);
CREATE INDEX IF NOT EXISTS idx_dispatches_observed_blocker
  ON campaign_dispatches (salon_id, created_at DESC)
  WHERE status = 'FAILED' AND meta_error_code IN (10, 190, 131031, 131042);
CREATE INDEX IF NOT EXISTS idx_dispatches_delivered_proof
  ON campaign_dispatches (salon_id, created_at DESC)
  WHERE status IN ('DELIVERED', 'READ');
CREATE INDEX IF NOT EXISTS idx_dispatches_stale_sending
  ON campaign_dispatches (salon_id, sending_started_at)
  WHERE status = 'SENDING';

CREATE TABLE IF NOT EXISTS campaign_test_sends (
  id                 UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  salon_id           VARCHAR(64) NOT NULL DEFAULT 'default',
  campaign_id        UUID NOT NULL,
  poster_id          UUID NOT NULL,
  slot_index         SMALLINT NOT NULL CHECK (slot_index BETWEEN 1 AND 4),
  recipient_phone    VARCHAR(20) NOT NULL,
  wamid              VARCHAR(160) UNIQUE,
  status             VARCHAR(24) NOT NULL DEFAULT 'SENDING'
                     CHECK (status IN (
                       'SENDING','SENDING_UNKNOWN',
                       'ACCEPTED','DELIVERED','READ','FAILED','CAPPED_131049','HELD_FOR_QUALITY'
                     )),
  meta_error_code    INTEGER,
  meta_error_detail  TEXT,
  sending_started_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  created_at         TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  updated_at         TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  FOREIGN KEY (salon_id, campaign_id) REFERENCES campaigns(salon_id, id) ON DELETE CASCADE,
  FOREIGN KEY (salon_id, campaign_id, poster_id) REFERENCES campaign_posters(salon_id, campaign_id, id) ON DELETE CASCADE
);

CREATE INDEX IF NOT EXISTS idx_test_sends_salon_created
  ON campaign_test_sends (salon_id, created_at DESC);
CREATE INDEX IF NOT EXISTS idx_test_sends_observed_blocker
  ON campaign_test_sends (salon_id, created_at DESC)
  WHERE status = 'FAILED' AND meta_error_code IN (10, 190, 131031, 131042);
CREATE INDEX IF NOT EXISTS idx_test_sends_delivered_proof
  ON campaign_test_sends (salon_id, created_at DESC)
  WHERE status IN ('DELIVERED', 'READ');
CREATE INDEX IF NOT EXISTS idx_test_sends_unknown_reconcile
  ON campaign_test_sends (salon_id, recipient_phone, created_at DESC)
  WHERE wamid IS NULL AND status IN ('SENDING', 'SENDING_UNKNOWN');
CREATE INDEX IF NOT EXISTS idx_test_sends_stale_sending
  ON campaign_test_sends (salon_id, sending_started_at)
  WHERE status = 'SENDING';

CREATE TABLE IF NOT EXISTS campaign_events (
  id               BIGSERIAL PRIMARY KEY,
  salon_id         VARCHAR(64) NOT NULL DEFAULT 'default',
  dedup_key        VARCHAR(220) NOT NULL,
  event_type       VARCHAR(32) NOT NULL,
  wamid            VARCHAR(160),
  customer_phone   VARCHAR(20),
  payload          JSONB NOT NULL,
  created_at       TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

ALTER TABLE campaign_events
  DROP CONSTRAINT IF EXISTS campaign_events_dedup_key_key;
CREATE UNIQUE INDEX IF NOT EXISTS idx_campaign_events_salon_dedup
  ON campaign_events (salon_id, dedup_key);

CREATE TABLE IF NOT EXISTS sheets_sync_queue (
  salon_id         VARCHAR(64) NOT NULL DEFAULT 'default',
  phone_e164       VARCHAR(20) NOT NULL,
  dirty_since      TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  attempts         INTEGER NOT NULL DEFAULT 0,
  next_attempt_at  TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  last_error       TEXT,
  PRIMARY KEY (salon_id, phone_e164)
);
`;

function createDatabase(connectionString) {
  let pool = null;

  function getPool() {
    if (!pool && connectionString) {
      const isLocal =
        connectionString.includes("localhost") || connectionString.includes("127.0.0.1");
      pool = new Pool({
        connectionString,
        max: 10,
        connectionTimeoutMillis: 10000,
        ssl: isLocal ? false : { rejectUnauthorized: false },
      });
      pool.on("error", (err) => {
        logEvent("error", "pg_pool_idle_error", { error: err?.message || "Unexpected Postgres pool error" });
      });
    }
    return pool;
  }

  async function initDatabase() {
    const p = getPool();
    if (!p) {
      throw new Error("DATABASE_URL is required to initialize PostgreSQL");
    }
    const client = await p.connect();
    try {
      await client.query(SCHEMA_SQL);
      logEvent("info", "db_initialized", { message: "PostgreSQL schema verified" });
    } finally {
      client.release();
    }
  }

  async function query(text, params) {
    const p = getPool();
    if (!p) throw new Error("PostgreSQL pool not initialized");
    return p.query(text, params);
  }

  async function runInTransaction(fn, lockSalonId = null) {
    const p = getPool();
    if (!p) throw new Error("PostgreSQL pool not initialized");
    const client = await p.connect();
    try {
      await client.query("BEGIN");
      if (lockSalonId !== null) {
        await client.query("SELECT pg_advisory_xact_lock(hashtext($1))", [String(lockSalonId)]);
      }
      const result = await fn(client);
      await client.query("COMMIT");
      return result;
    } catch (err) {
      try {
        await client.query("ROLLBACK");
      } catch (_) {
        // ignore rollback error after connection failure
      }
      throw err;
    } finally {
      client.release();
    }
  }

  /**
   * Run fn(client) inside a plain PostgreSQL transaction (BEGIN/COMMIT/ROLLBACK).
   */
  async function withTransaction(fn) {
    return runInTransaction(fn, null);
  }

  /**
   * Run fn(client) inside a transaction guarded by a salon-scoped PostgreSQL advisory lock.
   * Serializes daily quota accounting and rotation cursor increments across overlapping ticks.
   */
  async function withSalonLock(salonId, fn) {
    return runInTransaction(fn, salonId);
  }

  async function ping() {
    const p = getPool();
    if (!p) return false;
    await p.query("SELECT 1");
    return true;
  }

  async function close() {
    if (pool) {
      await pool.end();
      pool = null;
    }
  }

  return {
    getPool,
    initDatabase,
    query,
    withTransaction,
    withSalonLock,
    ping,
    close,
  };
}

module.exports = {
  SCHEMA_SQL,
  createDatabase,
};
