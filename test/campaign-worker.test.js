"use strict";

const test = require("node:test");
const assert = require("node:assert/strict");
const crypto = require("node:crypto");

const { loadConfig, ConfigStartupError, parseHttpOrigin, parseMetaTemplateTtl, getIstTodayIso, isWithinIstWindow } = require("../services/config");
const { SCHEMA_SQL, createDatabase } = require("../services/db");
const { sanitizeTemplateParam, TemplateParamError, MetaMediaUploadError, FATAL_TEMPLATE_ERRORS, createMetaApi } = require("../services/meta-api");
const { validatePosterFile, InvalidPosterError, createSloganAI } = require("../services/slogan-ai");
const { createCampaignWorker, CampaignLifecycleError } = require("../services/campaign-worker");
const { selectPosterForDispatch, summarizePosterWeighting, sampleGamma, sampleBeta } = require("../services/poster-optimizer");
const { normalizeWebhookPhoneE164 } = require("../services/webhook-handler");
const { buildMarketingTemplateSpec, buildAlertTemplateSpec } = require("../scripts/setup-meta-templates");
const { createApp } = require("../app");

const VALID_PNG = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0x00, 0x00, 0x00, 0x0d]);
const VALID_JPG = Buffer.from([0xff, 0xd8, 0xff, 0xe0, 0x00, 0x10, 0x4a, 0x46, 0x49, 0x46]);

function makeTestConfig(overrides = {}) {
  return loadConfig(
    {
      NODE_ENV: "test",
      SALON_ID: "salon_test",
      SALON_NAME: "Natural's Unisex Salon",
      ADMIN_USER: "admin",
      ADMIN_PASSWORD: "super-secret-password-123",
      APP_SECRET: "meta-app-secret-xyz",
      VERIFY_TOKEN: "verify-tok",
      CRON_SECRET: "cron-secret-xyz",
      DATABASE_URL: "postgresql://localhost:5432/test",
      PHONE_NUMBER_ID: "100200300",
      ACCESS_TOKEN: "EAAG_test_token",
      GOOGLE_SHEET_ID: "sheet_123",
      SHEET_NAME_COL: "Name",
      SHEET_PHONE_COL: "Phone",
      OWNER_WHATSAPP_PHONE: "919876543210",
      AURA_BOOKING_PHONE: "919999888877",
      ...overrides,
    },
    { skipValidation: false }
  );
}

/**
 * In-memory Postgres-compatible mock supporting advisory-lock serialization,
 * quota counting, rotation_cursor, consent checks, and pre-POST opted_out checks.
 */
function createInMemoryDb() {
  const state = {
    campaigns: [],
    posters: [],
    contacts: [],
    dispatches: [],
    testSends: [],
    events: [],
    syncQueue: [],
  };

  let lockChain = Promise.resolve();

  async function query(sql, params = []) {
    const s = sql.replace(/\s+/g, " ").trim();

    if (s === "SELECT 1") return { rows: [{ ok: 1 }] };

    // Claim pause alert timestamp atomically
    if (s.startsWith("UPDATE campaigns SET pause_alert_sent_at = NOW() WHERE salon_id = $1 AND id = $2 AND pause_alert_sent_at IS NULL")) {
      const c = state.campaigns.find((x) => x.salon_id === params[0] && x.id === params[1] && !x.pause_alert_sent_at);
      if (!c) return { rows: [] };
      c.pause_alert_sent_at = new Date().toISOString();
      return { rows: [{ id: c.id, name: c.name }] };
    }

    // Release pause alert claim
    if (s.startsWith("UPDATE campaigns SET pause_alert_sent_at = NULL WHERE salon_id = $1 AND id = $2")) {
      const c = state.campaigns.find((x) => x.salon_id === params[0] && x.id === params[1]);
      if (c) c.pause_alert_sent_at = null;
      return { rows: [] };
    }

    // Approve campaign DRAFT -> ACTIVE (resets pause_alert_sent_at)
    if (s.startsWith("UPDATE campaigns SET status = 'ACTIVE', approved_at = NOW()")) {
      const c = state.campaigns.find((x) => x.salon_id === params[0] && x.id === params[1] && x.status === "DRAFT");
      if (!c) return { rows: [] };
      const existingActive = state.campaigns.find((x) => x.salon_id === params[0] && x.status === "ACTIVE" && x.id !== c.id);
      if (existingActive) {
        const err = new Error("duplicate active campaign");
        err.code = "23505";
        throw err;
      }
      c.status = "ACTIVE";
      c.approved_at = new Date().toISOString();
      c.pause_reason = null;
      c.pause_alert_sent_at = null;
      return { rows: [{ ...c }] };
    }

    // Campaign status update (enforces transition preconditions + unique ACTIVE index)
    if (s.startsWith("UPDATE campaigns SET status = $3")) {
      const [salonId, id, status, pauseReason, allowedFrom, nowIso] = params;
      const c = state.campaigns.find((x) => x.salon_id === salonId && x.id === id);
      if (!c) return { rows: [] };
      if (Array.isArray(allowedFrom) && !allowedFrom.includes(c.status)) {
        return { rows: [] };
      }
      if (status === "ACTIVE") {
        const existingActive = state.campaigns.find((x) => x.salon_id === salonId && x.status === "ACTIVE" && x.id !== id);
        if (existingActive) {
          const err = new Error("duplicate active campaign");
          err.code = "23505";
          throw err;
        }
      }
      c.status = status;
      c.pause_reason = status === "PAUSED" ? pauseReason : null;
      if (status === "ACTIVE") {
        c.pause_alert_sent_at = null;
        c.circuit_reset_at = nowIso || new Date().toISOString();
      }
      if (status === "COMPLETED") {
        c.completed_at = nowIso || new Date().toISOString();
      }
      return { rows: [{ ...c }] };
    }

    // Observed blocker 24h UNION ALL query
    if (s.includes(") blockers ORDER BY created_at DESC LIMIT 1")) {
      const [salonId, cutoffIso] = params;
      const outageCodes = new Set([10, 190, 131031, 131042]);
      const cutoffMs = cutoffIso ? new Date(cutoffIso).getTime() : Date.now() - 24 * 3600 * 1000;
      const rows = [
        ...state.dispatches
          .filter((d) => d.salon_id === salonId && d.status === "FAILED" && outageCodes.has(Number(d.meta_error_code)))
          .map((d) => ({ source: "dispatch", id: d.id, status: d.status, meta_error_code: d.meta_error_code, meta_error_detail: d.meta_error_detail, created_at: d.created_at || new Date().toISOString() })),
        ...state.testSends
          .filter((t) => t.salon_id === salonId && t.status === "FAILED" && outageCodes.has(Number(t.meta_error_code)))
          .map((t) => ({ source: "test_send", id: t.id, status: t.status, meta_error_code: t.meta_error_code, meta_error_detail: t.meta_error_detail, created_at: t.created_at || new Date().toISOString() })),
      ]
        .filter((r) => new Date(r.created_at).getTime() > cutoffMs)
        .sort((a, b) => new Date(b.created_at).getTime() - new Date(a.created_at).getTime());
      return { rows: rows.slice(0, 1) };
    }

    // Observed blocker delivery proof check (DELIVERED or READ strictly after blocker.created_at)
    if (s.includes("AS cleared") && s.includes("status IN ('DELIVERED', 'READ')")) {
      const [salonId, blockerCreatedAt] = params;
      const blockerMs = new Date(blockerCreatedAt).getTime();
      const cleared =
        state.dispatches.some(
          (d) =>
            d.salon_id === salonId &&
            (d.status === "DELIVERED" || d.status === "READ") &&
            new Date(d.created_at || 0).getTime() > blockerMs
        ) ||
        state.testSends.some(
          (t) =>
            t.salon_id === salonId &&
            (t.status === "DELIVERED" || t.status === "READ") &&
            new Date(t.created_at || 0).getTime() > blockerMs
        );
      return { rows: [{ cleared }] };
    }

    // Campaign by id (approveCampaign SELECT * FROM campaigns WHERE salon_id = $1 AND id = $2)
    if (s.startsWith("SELECT * FROM campaigns WHERE salon_id = $1 AND id = $2")) {
      const c = state.campaigns.find((x) => x.salon_id === params[0] && x.id === params[1]);
      return { rows: c ? [{ ...c }] : [] };
    }

    // Active / draft campaign select for preview / health
    if (s.includes("FROM campaigns WHERE salon_id = $1 AND status IN ('ACTIVE','PAUSED','DRAFT')")) {
      const order = { ACTIVE: 0, PAUSED: 1, DRAFT: 2 };
      const rows = state.campaigns
        .filter((x) => x.salon_id === params[0] && x.status in order)
        .sort((a, b) => order[a.status] - order[b.status]);
      return { rows: rows.length ? [{ ...rows[0] }] : [] };
    }

    // Active campaign select
    if (s.includes("FROM campaigns WHERE salon_id = $1 AND status = 'ACTIVE'")) {
      const c = state.campaigns.find((x) => x.salon_id === params[0] && x.status === "ACTIVE");
      return { rows: c ? [{ ...c }] : [] };
    }

    // Campaign by id
    if (
      s.startsWith("SELECT status FROM campaigns WHERE salon_id = $1 AND id = $2") ||
      s.startsWith("SELECT status, circuit_reset_at FROM campaigns WHERE salon_id = $1 AND id = $2")
    ) {
      const c = state.campaigns.find((x) => x.salon_id === params[0] && x.id === params[1]);
      return { rows: c ? [{ status: c.status, circuit_reset_at: c.circuit_reset_at || null }] : [] };
    }

    // Rolling circuit-breaker stats query
    if (s.includes("COUNT(*) FILTER (WHERE status = 'FAILED' AND COALESCE(meta_error_detail, '') != 'OPTED_OUT_PRE_SEND')::int AS hard_fails")) {
      const [salonId, campaignId, todayIst, resetCutoffIso] = params;
      const cutoffMs = resetCutoffIso ? new Date(resetCutoffIso).getTime() : 0;
      const matching = state.dispatches.filter((d) => {
        if (d.salon_id !== salonId || d.campaign_id !== campaignId || d.ist_send_date !== todayIst) return false;
        if (cutoffMs && d.created_at && new Date(d.created_at).getTime() < cutoffMs) return false;
        return true;
      });
      return {
        rows: [{
          attempts: matching.length,
          hard_fails: matching.filter((d) => d.status === "FAILED" && (d.meta_error_detail || "") !== "OPTED_OUT_PRE_SEND").length,
          opt_outs: matching.filter((d) => d.reply_class === "OPTED_OUT").length,
        }],
      };
    }

    // Count today's dispatches
    if (s.includes("COUNT(*)::int AS cnt FROM campaign_dispatches WHERE salon_id = $1 AND ist_send_date = $2")) {
      const cnt = state.dispatches.filter(
        (d) => d.salon_id === params[0] && d.ist_send_date === params[1]
      ).length;
      return { rows: [{ cnt }] };
    }

    // Per-poster delivered/lead stats for Thompson sampling
    if (s.includes("FROM campaign_dispatches WHERE salon_id = $1 AND campaign_id = $2 GROUP BY poster_id")) {
      const byPoster = new Map();
      for (const d of state.dispatches) {
        if (d.salon_id !== params[0] || d.campaign_id !== params[1]) continue;
        if (d.status !== "DELIVERED" && d.status !== "READ") continue;
        const entry = byPoster.get(d.poster_id) || { poster_id: d.poster_id, delivered: 0, leads: 0 };
        entry.delivered += 1;
        if (d.reply_class === "LEAD_GENERATED") entry.leads += 1;
        byPoster.set(d.poster_id, entry);
      }
      return { rows: Array.from(byPoster.values()) };
    }

    // Posters for campaign
    if (s.includes("FROM campaign_posters WHERE salon_id = $1 AND campaign_id = $2")) {
      let rows = state.posters
        .filter((p) => p.salon_id === params[0] && p.campaign_id === params[1])
        .sort((a, b) => a.slot_index - b.slot_index);
      if (params.length === 3) {
        rows = rows.filter((p) => p.slot_index === params[2]);
      }
      return { rows: rows.map((p) => ({ ...p })) };
    }

    // Poster metadata by id
    if (s.startsWith("SELECT id, slot_index, mime_type, meta_media_id, media_uploaded_at FROM campaign_posters")) {
      const p = state.posters.find((x) => x.salon_id === params[0] && x.id === params[1]);
      return { rows: p ? [{ ...p }] : [] };
    }

    // Poster bytes by id
    if (s.startsWith("SELECT image_bytes FROM campaign_posters")) {
      const p = state.posters.find((x) => x.salon_id === params[0] && x.id === params[1]);
      return { rows: p ? [{ image_bytes: p.image_bytes }] : [] };
    }

    // Update poster media_id
    if (s.startsWith("UPDATE campaign_posters SET meta_media_id = $3")) {
      const p = state.posters.find((x) => x.salon_id === params[0] && x.id === params[1]);
      if (p) {
        p.meta_media_id = params[2];
        p.media_uploaded_at = params[3];
      }
      return { rows: p ? [p] : [] };
    }

    // Insert poster
    if (s.startsWith("INSERT INTO campaign_posters")) {
      const [salonId, campId, slotIndex, mimeType, bytes, sha256, hint, slogan] = params;
      let existing = state.posters.find((p) => p.campaign_id === campId && p.slot_index === slotIndex);
      if (existing) {
        Object.assign(existing, {
          mime_type: mimeType,
          image_bytes: bytes,
          image_sha256: sha256,
          offer_hint: hint,
          slogan,
          meta_media_id: null,
          media_uploaded_at: null,
        });
      } else {
        existing = {
          id: `poster_${slotIndex}_${Date.now()}`,
          salon_id: salonId,
          campaign_id: campId,
          slot_index: slotIndex,
          mime_type: mimeType,
          image_bytes: bytes,
          image_sha256: sha256,
          offer_hint: hint,
          slogan,
          meta_media_id: null,
          media_uploaded_at: null,
        };
        state.posters.push(existing);
      }
      return { rows: [{ ...existing }] };
    }

    // Count contacts temporarily excluded only by cooldown (without dispatch in this campaign)
    if (s.startsWith("SELECT COUNT(*)::int AS cnt FROM campaign_contacts c WHERE c.salon_id = $1")) {
      const [salonId, pilotMode, campaignId] = params;
      const cnt = state.contacts.filter((c) => {
        if (c.salon_id !== salonId) return false;
        if (c.eligibility_status !== "ELIGIBLE") return false;
        if (c.opted_out === true) return false;
        if (!c.consent_recorded_at) return false;
        if (pilotMode && !c.sheet_eligible) return false;
        return !state.dispatches.some((d) => d.campaign_id === campaignId && d.customer_phone === c.phone_e164);
      }).length;
      return { rows: [{ cnt }] };
    }

    // Select eligible consented contacts (respects LIMIT $5 and ORDER BY last_contacted_at ASC NULLS FIRST)
    if (s.includes("FROM campaign_contacts c WHERE c.salon_id = $1")) {
      const [salonId, pilotMode, cooldownCutoffIso, campaignId, limit = 1] = params;
      const cutoff = new Date(cooldownCutoffIso).getTime();
      const eligible = state.contacts
        .filter((c) => {
          if (c.salon_id !== salonId) return false;
          if (c.eligibility_status !== "ELIGIBLE") return false;
          if (c.opted_out === true) return false;
          if (!c.consent_recorded_at) return false;
          if (pilotMode && !c.sheet_eligible) return false;
          if (c.last_contacted_at && new Date(c.last_contacted_at).getTime() >= cutoff) return false;
          if (state.dispatches.some((d) => d.campaign_id === campaignId && d.customer_phone === c.phone_e164)) {
            return false;
          }
          return true;
        })
        .sort((a, b) => {
          const at = a.last_contacted_at ? new Date(a.last_contacted_at).getTime() : -1;
          const bt = b.last_contacted_at ? new Date(b.last_contacted_at).getTime() : -1;
          return at - bt;
        })
        .slice(0, Number(limit))
        .map((c) => ({ phone_e164: c.phone_e164, display_name: c.display_name }));
      return { rows: eligible };
    }

    // Inflight count
    if (s.includes("status IN ('QUEUED','SENDING'") ) {
      const includeUnknown = s.includes("'SENDING_UNKNOWN'");
      const cnt = state.dispatches.filter(
        (d) =>
          d.campaign_id === params[0] &&
          (d.status === "QUEUED" || d.status === "SENDING" || (includeUnknown && d.status === "SENDING_UNKNOWN"))
      ).length;
      return { rows: [{ cnt }] };
    }

    // Increment rotation_cursor
    if (s.startsWith("UPDATE campaigns SET rotation_cursor = rotation_cursor + 1")) {
      const c = state.campaigns.find((x) => x.id === params[0]);
      if (c) c.rotation_cursor = (c.rotation_cursor || 0) + 1;
      return { rows: [] };
    }

    // Insert dispatch SENDING
    if (s.startsWith("INSERT INTO campaign_dispatches")) {
      const [salonId, campId, posterId, phone, istSendDate, startedAt] = params;
      const row = {
        id: `disp_${state.dispatches.length + 1}`,
        salon_id: salonId,
        campaign_id: campId,
        poster_id: posterId,
        customer_phone: phone,
        ist_send_date: istSendDate,
        status: "SENDING",
        wamid: null,
        sending_started_at: startedAt,
        created_at: startedAt,
        meta_error_code: null,
        meta_error_detail: null,
        reply_class: null,
      };
      state.dispatches.push(row);
      return { rows: [{ ...row }] };
    }

    // Pre-POST opted_out check
    if (s.startsWith("SELECT opted_out FROM campaign_contacts")) {
      const c = state.contacts.find((x) => x.salon_id === params[0] && x.phone_e164 === params[1]);
      return { rows: c ? [{ opted_out: c.opted_out }] : [] };
    }

    // Update poster slogan during approve
    if (s.startsWith("UPDATE campaign_posters SET slogan = $3 WHERE salon_id = $1 AND id = $2")) {
      const p = state.posters.find((x) => x.salon_id === params[0] && x.id === params[1]);
      if (p) p.slogan = params[2];
      return { rows: [] };
    }

    // Update dispatch ACCEPTED (monotonic sender SQL guard)
    if (s.startsWith("UPDATE campaign_dispatches SET status = 'ACCEPTED', wamid = COALESCE(wamid, $2)")) {
      const d = state.dispatches.find(
        (x) => x.id === params[0] && (x.status === "SENDING" || x.status === "SENDING_UNKNOWN")
      );
      if (d) {
        d.status = "ACCEPTED";
        d.wamid = d.wamid ?? params[1];
      }
      return { rows: d ? [d] : [] };
    }

    // Update contact last_contacted_at
    if (s.startsWith("UPDATE campaign_contacts SET last_contacted_at = $3")) {
      const c = state.contacts.find((x) => x.salon_id === params[0] && x.phone_e164 === params[1]);
      if (c) c.last_contacted_at = params[2];
      return { rows: [] };
    }

    // Update dispatch OPTED_OUT_PRE_SEND
    if (s.includes("meta_error_detail = 'OPTED_OUT_PRE_SEND'")) {
      const d = state.dispatches.find(
        (x) => x.id === params[0] && (x.status === "SENDING" || x.status === "SENDING_UNKNOWN")
      );
      if (d) {
        d.status = "FAILED";
        d.meta_error_detail = "OPTED_OUT_PRE_SEND";
      }
      return { rows: [] };
    }

    // Update dispatch FAILED/CAPPED (monotonic sender SQL guard)
    if (s.startsWith("UPDATE campaign_dispatches SET status = 'FAILED'") || s.startsWith("UPDATE campaign_dispatches SET status = $2")) {
      const d = state.dispatches.find(
        (x) => x.id === params[0] && (x.status === "SENDING" || x.status === "SENDING_UNKNOWN")
      );
      if (d) {
        const isFixedFail = s.startsWith("UPDATE campaign_dispatches SET status = 'FAILED'");
        d.status = isFixedFail ? "FAILED" : params[1];
        const code = isFixedFail ? params[1] : params[2];
        const detail = isFixedFail ? params[2] : params[3];
        d.meta_error_code = d.meta_error_code ?? code;
        d.meta_error_detail = d.meta_error_detail ?? detail;
      }
      return { rows: [] };
    }

    // campaign_test_sends concurrent active SENDING guard
    if (s.includes("FROM campaign_test_sends WHERE salon_id = $1 AND recipient_phone = $2 AND status = 'SENDING'")) {
      const [salonId, recipientPhone, cutoffIso] = params;
      const cutoffMs = new Date(cutoffIso).getTime();
      const cnt = state.testSends.filter(
        (t) =>
          t.salon_id === salonId &&
          t.recipient_phone === recipientPhone &&
          t.status === "SENDING" &&
          t.wamid === null &&
          new Date(t.sending_started_at).getTime() > cutoffMs
      ).length;
      return { rows: [{ cnt }] };
    }

    // campaign_test_sends hourly quota count
    if (s.startsWith("SELECT COUNT(*)::int AS cnt FROM campaign_test_sends")) {
      const cutoffMs = new Date(params[1]).getTime();
      const cnt = state.testSends.filter(
        (t) => t.salon_id === params[0] && new Date(t.created_at).getTime() > cutoffMs
      ).length;
      return { rows: [{ cnt }] };
    }

    // campaign_test_sends pre-POST INSERT SENDING
    if (s.startsWith("INSERT INTO campaign_test_sends")) {
      const [salonId, campaignId, posterId, slotIndex, recipientPhone, nowIso] = params;
      const row = {
        id: `test_${state.testSends.length + 1}`,
        salon_id: salonId,
        campaign_id: campaignId,
        poster_id: posterId,
        slot_index: slotIndex,
        recipient_phone: recipientPhone,
        wamid: null,
        status: "SENDING",
        meta_error_code: null,
        meta_error_detail: null,
        sending_started_at: nowIso,
        created_at: nowIso,
        updated_at: nowIso,
      };
      state.testSends.push(row);
      return { rows: [{ ...row }] };
    }

    // campaign_test_sends ACCEPTED monotonic update
    if (s.startsWith("UPDATE campaign_test_sends SET status = 'ACCEPTED', wamid = COALESCE(wamid, $2)")) {
      const t = state.testSends.find(
        (x) => x.id === params[0] && (x.status === "SENDING" || x.status === "SENDING_UNKNOWN")
      );
      if (t) {
        t.status = "ACCEPTED";
        t.wamid = t.wamid ?? params[1];
      }
      return { rows: t ? [{ ...t }] : [] };
    }

    // campaign_test_sends FAILED/CAPPED monotonic update
    if (s.startsWith("UPDATE campaign_test_sends SET status = 'FAILED'") || s.startsWith("UPDATE campaign_test_sends SET status = $2")) {
      const t = state.testSends.find(
        (x) => x.id === params[0] && (x.status === "SENDING" || x.status === "SENDING_UNKNOWN")
      );
      if (t) {
        const isFixedFail = s.startsWith("UPDATE campaign_test_sends SET status = 'FAILED'");
        t.status = isFixedFail ? "FAILED" : params[1];
        const code = isFixedFail ? params[1] : params[2];
        const detail = isFixedFail ? params[2] : params[3];
        t.meta_error_code = t.meta_error_code ?? code;
        t.meta_error_detail = t.meta_error_detail ?? detail;
      }
      return { rows: [] };
    }

    // campaign_test_sends recent list
    if (s.includes("FROM campaign_test_sends WHERE salon_id = $1 ORDER BY created_at DESC LIMIT 10")) {
      const rows = state.testSends
        .filter((t) => t.salon_id === params[0])
        .sort((a, b) => new Date(b.created_at).getTime() - new Date(a.created_at).getTime())
        .slice(0, 10);
      return { rows: rows.map((r) => ({ ...r })) };
    }

    // Immediate ambiguous SENDING -> SENDING_UNKNOWN on dispatch / test_send
    if (s.startsWith("UPDATE campaign_dispatches SET status = 'SENDING_UNKNOWN'") && s.includes("WHERE id = $1 AND status = 'SENDING'")) {
      const d = state.dispatches.find((x) => x.id === params[0] && x.status === "SENDING");
      if (d) {
        d.status = "SENDING_UNKNOWN";
        d.meta_error_detail = d.meta_error_detail ?? params[1];
      }
      return { rows: d ? [{ ...d }] : [] };
    }

    if (s.startsWith("UPDATE campaign_test_sends SET status = 'SENDING_UNKNOWN'") && s.includes("WHERE id = $1 AND status = 'SENDING'")) {
      const t = state.testSends.find((x) => x.id === params[0] && x.status === "SENDING");
      if (t) {
        t.status = "SENDING_UNKNOWN";
        t.meta_error_detail = t.meta_error_detail ?? params[1];
      }
      return { rows: t ? [{ ...t }] : [] };
    }

    // Stale SENDING reaper (campaign_dispatches + campaign_test_sends)
    if (s.startsWith("UPDATE campaign_dispatches SET status = 'SENDING_UNKNOWN'")) {
      const [salonId, cutoffIso] = params;
      const cutoff = new Date(cutoffIso).getTime();
      const reaped = [];
      for (const d of state.dispatches) {
        if (
          d.salon_id === salonId &&
          d.status === "SENDING" &&
          !d.wamid &&
          new Date(d.sending_started_at).getTime() < cutoff
        ) {
          d.status = "SENDING_UNKNOWN";
          reaped.push({ id: d.id, customer_phone: d.customer_phone });
        }
      }
      return { rows: reaped };
    }

    if (s.startsWith("UPDATE campaign_test_sends SET status = 'SENDING_UNKNOWN'")) {
      const [salonId, cutoffIso] = params;
      const cutoff = new Date(cutoffIso).getTime();
      const reaped = [];
      for (const t of state.testSends) {
        if (
          t.salon_id === salonId &&
          t.status === "SENDING" &&
          !t.wamid &&
          new Date(t.sending_started_at).getTime() < cutoff
        ) {
          t.status = "SENDING_UNKNOWN";
          reaped.push({ id: t.id, recipient_phone: t.recipient_phone });
        }
      }
      return { rows: reaped };
    }

    // Manual resolve SENDING_UNKNOWN
    if (s.startsWith("UPDATE campaign_dispatches SET status = 'RESOLVED_MANUAL'")) {
      const [salonId, id, note] = params;
      const d = state.dispatches.find(
        (x) => x.salon_id === salonId && x.id === id && x.status === "SENDING_UNKNOWN"
      );
      if (!d) return { rows: [] };
      d.status = "RESOLVED_MANUAL";
      d.resolved_note = note;
      return { rows: [{ ...d }] };
    }

    // Owner digest stats
    if (s.includes("COUNT(*) FILTER (WHERE status = 'CAPPED_131049')::int AS capped")) {
      const todays = state.dispatches.filter((d) => d.salon_id === params[0] && d.ist_send_date === params[1]);
      return {
        rows: [
          {
            attempts: todays.length,
            delivered: todays.filter((d) => d.status === "DELIVERED" || d.status === "READ").length,
            read_cnt: todays.filter((d) => d.status === "READ").length,
            capped: todays.filter((d) => d.status === "CAPPED_131049").length,
            unknown_cnt: todays.filter((d) => d.status === "SENDING_UNKNOWN").length,
            leads: todays.filter((d) => d.reply_class === "LEAD_GENERATED").length,
          },
        ],
      };
    }

    // Owner digest top poster
    if (s.includes("SELECT p.slot_index, COUNT(*) FILTER (WHERE d.reply_class = 'LEAD_GENERATED')")) {
      const todays = state.dispatches.filter((d) => d.salon_id === params[0] && d.ist_send_date === params[1]);
      const bySlot = new Map();
      for (const d of todays) {
        const p = state.posters.find((x) => x.id === d.poster_id);
        if (!p) continue;
        bySlot.set(p.slot_index, (bySlot.get(p.slot_index) || 0) + (d.reply_class === "LEAD_GENERATED" ? 1 : 0));
      }
      const sorted = [...bySlot.entries()].sort((a, b) => b[1] - a[1] || a[0] - b[0]);
      return { rows: sorted.length ? [{ slot_index: sorted[0][0], leads: sorted[0][1] }] : [] };
    }

    // Owner digest campaign status
    if (s.includes("SELECT status, pause_reason FROM campaigns")) {
      const c = state.campaigns.find((x) => x.salon_id === params[0]);
      return { rows: c ? [{ status: c.status, pause_reason: c.pause_reason }] : [] };
    }

    // Events insert
    if (s.startsWith("INSERT INTO campaign_events")) {
      const [salonId, dedupKey, eventType, wamid, phone, payload] = params;
      if (state.events.some((e) => e.dedup_key === dedupKey)) return { rows: [] };
      const ev = { id: state.events.length + 1, salon_id: salonId, dedup_key: dedupKey, event_type: eventType, wamid, customer_phone: phone, payload };
      state.events.push(ev);
      return { rows: [{ id: ev.id }] };
    }

    // Sheets queue count
    if (s.includes("FROM sheets_sync_queue")) {
      return { rows: [{ cnt: state.syncQueue.length }] };
    }

    return { rows: [] };
  }

  async function withSalonLock(_salonId, fn) {
    let release;
    const prev = lockChain;
    lockChain = new Promise((r) => {
      release = r;
    });
    await prev;
    try {
      return await fn({ query });
    } finally {
      release();
    }
  }

  return {
    state,
    query,
    withSalonLock,
    ping: async () => true,
  };
}

test("Fail-closed config rejects missing secrets and weak production password", () => {
  assert.throws(() => loadConfig({}), ConfigStartupError);
  assert.throws(
    () =>
      loadConfig({
        NODE_ENV: "production",
        ADMIN_USER: "admin",
        ADMIN_PASSWORD: "short",
        APP_SECRET: "sec",
        VERIFY_TOKEN: "vt",
        CRON_SECRET: "cs",
        DATABASE_URL: "postgres://x",
        PHONE_NUMBER_ID: "123",
        ACCESS_TOKEN: "tok",
        GOOGLE_SHEET_ID: "sh",
        SHEET_NAME_COL: "Name",
        SHEET_PHONE_COL: "Phone",
      }),
    /at least 12 characters/
  );
  const ok = makeTestConfig();
  assert.equal(ok.salonId, "salon_test");
});

test("Poster upload validation enforces JPEG/PNG magic bytes and 5 MB limit", () => {
  const png = validatePosterFile({ buffer: VALID_PNG, mimeType: "image/png" });
  assert.equal(png.mimeType, "image/png");
  const jpg = validatePosterFile({ buffer: VALID_JPG, mimeType: "image/jpeg" });
  assert.equal(jpg.mimeType, "image/jpeg");

  // Spoofed HTML renamed as .jpg
  assert.throws(
    () => validatePosterFile({ buffer: Buffer.from("<html><script>alert(1)</script></html>"), mimeType: "image/jpeg" }),
    InvalidPosterError
  );
  // Mismatched MIME
  assert.throws(
    () => validatePosterFile({ buffer: VALID_PNG, mimeType: "image/jpeg" }),
    InvalidPosterError
  );
  // Oversized (> 5 MB)
  assert.throws(
    () => validatePosterFile({ buffer: Buffer.concat([VALID_PNG, Buffer.alloc(5 * 1024 * 1024)]), mimeType: "image/png" }),
    InvalidPosterError
  );
});

test("Meta 132018 sanitizer collapses newlines, tabs, and >4 spaces and enforces 160-char max", () => {
  const cleaned = sanitizeTemplateParam("Glow   up\n\tthis     weekend!  ");
  assert.equal(cleaned, "Glow up this weekend!");
  assert.throws(() => sanitizeTemplateParam("   \n\t  "), TemplateParamError);
  assert.throws(() => sanitizeTemplateParam("a".repeat(161)), TemplateParamError);
});

test("Vision AI drafter falls back Gemini -> NVIDIA -> graceful manual empty string", async () => {
  // 1. Gemini fails -> NVIDIA succeeds
  const cfg1 = makeTestConfig({ GEMINI_API_KEY: "gkey", NVIDIA_API_KEY: "nkey" });
  const ai1 = createSloganAI(cfg1, {
    geminiClient: {
      models: {
        generateContent: async () => {
          throw new Error("503 Service Unavailable");
        },
      },
    },
    fetchImpl: async () => ({
      ok: true,
      json: async () => ({
        choices: [{ message: { content: '"Refresh your hair with 20% off Spa this week!"\n' } }],
      }),
    }),
  });
  const r1 = await ai1.draftSlogan({ imageBuffer: VALID_PNG, mimeType: "image/png", offerHint: "20% off" });
  assert.equal(r1.provider, "nvidia");
  assert.equal(r1.slogan, "Refresh your hair with 20% off Spa this week!");

  // 2. Both fail -> manual fallback (never throws 500)
  const ai2 = createSloganAI(cfg1, {
    geminiClient: { models: { generateContent: async () => { throw new Error("down"); } } },
    fetchImpl: async () => ({ ok: false, status: 500, text: async () => "boom" }),
  });
  const r2 = await ai2.draftSlogan({ imageBuffer: VALID_PNG, mimeType: "image/png" });
  assert.equal(r2.provider, "manual_fallback");
  assert.equal(r2.slogan, "");
  assert.ok(r2.warning);
});

test("Persistent rotation cursor splits 60 sends across 2 days evenly (15/15/15/15) and enforces consent gate", async () => {
  const config = makeTestConfig();
  const db = createInMemoryDb();
  db.state.campaigns.push({
    id: "camp_1",
    salon_id: "salon_test",
    name: "Dec Promo",
    status: "ACTIVE",
    daily_limit: 30,
    cooldown_days: 14,
    pilot_mode: true,
    send_start_hour: 10,
    send_end_hour: 19,
    rotation_cursor: 0,
  });
  for (let i = 1; i <= 4; i++) {
    db.state.posters.push({
      id: `p_${i}`,
      salon_id: "salon_test",
      campaign_id: "camp_1",
      slot_index: i,
      mime_type: "image/png",
      image_bytes: VALID_PNG,
      slogan: `Offer #${i}`,
      meta_media_id: `media_${i}`,
      media_uploaded_at: new Date("2026-12-01T00:00:00Z").toISOString(),
    });
  }

  // 1 UNCONSENTED contact (sheet_eligible=true, consent_recorded_at=null) must NOT be messaged!
  db.state.contacts.push({
    salon_id: "salon_test",
    phone_e164: "+919000000000",
    display_name: "Unconsented",
    eligibility_status: "ELIGIBLE",
    sheet_eligible: true,
    consent_recorded_at: null,
    opted_out: false,
    last_contacted_at: null,
  });

  // 60 CONSENTED contacts
  for (let i = 1; i <= 60; i++) {
    db.state.contacts.push({
      salon_id: "salon_test",
      phone_e164: `+9198765${String(i).padStart(5, "0")}`,
      display_name: `Guest ${i}`,
      eligibility_status: "ELIGIBLE",
      sheet_eligible: true,
      consent_source: "salon_intake_sheet",
      consent_recorded_at: "2026-11-01T10:00:00Z",
      opted_out: false,
      last_contacted_at: null,
    });
  }

  let seq = 0;
  const metaApi = {
    uploadPosterMedia: async () => ({ mediaId: "refreshed_media" }),
    sendMarketingTemplate: async () => ({ ok: true, wamid: `wamid_${++seq}` }),
  };
  const worker = createCampaignWorker({ config, db, metaApi, sheetsSync: { enqueueSync: async () => {} } });

  // Day 1 (11:00 AM IST = 05:30 UTC): 30 sends + 31st hits DAILY_QUOTA_REACHED
  const day1Ms = Date.parse("2026-12-03T05:30:00Z");
  for (let i = 0; i < 30; i++) {
    const r = await worker.runDispatchTick({ nowMs: day1Ms });
    assert.equal(r.dispatched, 1);
  }
  const day1Over = await worker.runDispatchTick({ nowMs: day1Ms });
  assert.equal(day1Over.skipped, "DAILY_QUOTA_REACHED");

  // Day 2: next 30 sends
  const day2Ms = Date.parse("2026-12-04T05:30:00Z");
  for (let i = 0; i < 30; i++) {
    const r = await worker.runDispatchTick({ nowMs: day2Ms });
    assert.equal(r.dispatched, 1);
  }

  // Verify unconsented contact was NEVER dispatched
  assert.equal(db.state.dispatches.some((d) => d.customer_phone === "+919000000000"), false);

  // Verify exact 15/15/15/15 split across Posters #1-#4 (R3-2 fix)
  const counts = { p_1: 0, p_2: 0, p_3: 0, p_4: 0 };
  for (const d of db.state.dispatches) counts[d.poster_id]++;
  assert.deepEqual(counts, { p_1: 15, p_2: 15, p_3: 15, p_4: 15 });
});

test("Advisory lock prevents quota overrun on concurrent ticks + pre-POST opted_out aborts send", async () => {
  const config = makeTestConfig();
  const db = createInMemoryDb();
  const nowMs = Date.parse("2026-12-03T06:00:00Z"); // 11:30 AM IST
  const todayIst = getIstTodayIso(nowMs);

  db.state.campaigns.push({
    id: "camp_1",
    salon_id: "salon_test",
    name: "Race Test",
    status: "ACTIVE",
    daily_limit: 2,
    cooldown_days: 14,
    pilot_mode: true,
    send_start_hour: 10,
    send_end_hour: 19,
    rotation_cursor: 0,
  });
  db.state.posters.push({
    id: "p_1",
    salon_id: "salon_test",
    campaign_id: "camp_1",
    slot_index: 1,
    mime_type: "image/png",
    image_bytes: VALID_PNG,
    slogan: "Promo 1",
    meta_media_id: "m_1",
    media_uploaded_at: new Date(nowMs - 2 * 24 * 3600 * 1000).toISOString(),
  });
  // Already 1 dispatch today -> only 1 slot left before daily_limit=2
  db.state.dispatches.push({
    id: "d_existing",
    salon_id: "salon_test",
    campaign_id: "camp_1",
    poster_id: "p_1",
    customer_phone: "+919800000001",
    ist_send_date: todayIst,
    status: "ACCEPTED",
    wamid: "w_0",
  });
  db.state.contacts.push(
    {
      salon_id: "salon_test",
      phone_e164: "+919800000002",
      display_name: "Alice",
      eligibility_status: "ELIGIBLE",
      sheet_eligible: true,
      consent_recorded_at: "2026-11-01T00:00:00Z",
      opted_out: false,
    },
    {
      salon_id: "salon_test",
      phone_e164: "+919800000003",
      display_name: "Bob",
      eligibility_status: "ELIGIBLE",
      sheet_eligible: true,
      consent_recorded_at: "2026-11-01T00:00:00Z",
      opted_out: false,
    }
  );

  let metaCalls = 0;
  const metaApi = {
    sendMarketingTemplate: async () => {
      metaCalls++;
      await new Promise((r) => setTimeout(r, 20));
      return { ok: true, wamid: `w_${metaCalls}` };
    },
  };
  const worker = createCampaignWorker({ config, db, metaApi, sheetsSync: { enqueueSync: async () => {} } });

  const [rA, rB] = await Promise.all([worker.runDispatchTick({ nowMs }), worker.runDispatchTick({ nowMs })]);
  assert.equal(metaCalls, 1);
  assert.equal([rA, rB].filter((r) => r.dispatched === 1).length, 1);
  assert.equal([rA, rB].filter((r) => r.skipped === "DAILY_QUOTA_REACHED").length, 1);

  // Now verify Codex Critical #1: STOP commits after claim, right before Meta POST
  db.state.campaigns[0].daily_limit = 5;
  const origQuery = db.query;
  db.query = async (sql, params) => {
    if (sql.includes("SELECT opted_out FROM campaign_contacts")) {
      // Simulate STOP webhook committing right before pre-POST check!
      const bob = db.state.contacts.find((c) => c.phone_e164 === "+919800000003");
      bob.opted_out = true;
    }
    return origQuery(sql, params);
  };
  const rOptOut = await worker.runDispatchTick({ nowMs });
  assert.equal(rOptOut.skipped, "OPTED_OUT_PRE_SEND");
  assert.equal(metaCalls, 1); // Meta was NOT called for Bob!
});

test("EXP-4 refreshes Meta media_id >25d old; SENDING_UNKNOWN reaper quarantines without retry; EXP-2/EXP-3 work", async () => {
  const config = makeTestConfig();
  const db = createInMemoryDb();
  const nowMs = Date.parse("2026-12-03T06:00:00Z");

  db.state.campaigns.push({
    id: "camp_1",
    salon_id: "salon_test",
    name: "TTL & Digest",
    status: "ACTIVE",
    daily_limit: 30,
    cooldown_days: 14,
    pilot_mode: true,
    send_start_hour: 10,
    send_end_hour: 19,
    rotation_cursor: 0,
  });
  db.state.posters.push(
    {
      id: "p_stale",
      salon_id: "salon_test",
      campaign_id: "camp_1",
      slot_index: 1,
      mime_type: "image/png",
      image_bytes: VALID_PNG,
      slogan: "Fresh hair!",
      meta_media_id: "old_media",
      media_uploaded_at: new Date(nowMs - 26 * 24 * 3600 * 1000).toISOString(),
    },
    {
      id: "p_fresh",
      salon_id: "salon_test",
      campaign_id: "camp_1",
      slot_index: 2,
      mime_type: "image/png",
      image_bytes: VALID_PNG,
      slogan: "Spa glow!",
      meta_media_id: "fresh_media",
      media_uploaded_at: new Date(nowMs - 5 * 24 * 3600 * 1000).toISOString(),
    }
  );
  // Stale SENDING row (10 minutes old)
  db.state.dispatches.push({
    id: "disp_stuck",
    salon_id: "salon_test",
    campaign_id: "camp_1",
    poster_id: "p_fresh",
    customer_phone: "+919876500099",
    ist_send_date: getIstTodayIso(nowMs),
    status: "SENDING",
    wamid: null,
    sending_started_at: new Date(nowMs - 10 * 60 * 1000).toISOString(),
  });

  let uploadCalls = 0;
  let digestParams = null;
  const metaApi = {
    uploadPosterMedia: async () => {
      uploadCalls++;
      return { mediaId: `new_media_${uploadCalls}` };
    },
    sendMarketingTemplate: async () => ({ ok: true, wamid: "w_test" }),
    sendOwnerDigestTemplate: async ({ params }) => {
      digestParams = params;
      return { ok: true, wamid: "w_digest" };
    },
  };
  const worker = createCampaignWorker({ config, db, metaApi, sheetsSync: { enqueueSync: async () => {} } });

  const f1 = await worker.ensureFreshMediaId("p_stale", nowMs);
  assert.equal(f1.refreshed, true);
  assert.equal(f1.mediaId, "new_media_1");

  const f2 = await worker.ensureFreshMediaId("p_fresh", nowMs);
  assert.equal(f2.refreshed, false);
  assert.equal(f2.mediaId, "fresh_media");
  assert.equal(uploadCalls, 1);

  // Stale reaper + manual resolve
  const reaped = await worker.reapStaleSendingDispatches(nowMs);
  assert.equal(reaped, 1);
  assert.equal(db.state.dispatches[0].status, "SENDING_UNKNOWN");
  const resolved = await worker.resolveUnknownDispatch({ dispatchId: "disp_stuck", note: "Checked Meta" });
  assert.equal(resolved.status, "RESOLVED_MANUAL");

  // EXP-3: Test-send must NOT create campaign_dispatches rows
  const beforeDispatches = db.state.dispatches.length;
  const testOut = await worker.sendTestToOwner({ campaignId: "camp_1", slotIndex: 1, nowMs });
  assert.equal(testOut.sent, 1);
  assert.equal(db.state.dispatches.length, beforeDispatches);

  // EXP-2: Owner digest computes accurate summary
  const digest = await worker.sendOwnerDigest({ nowMs });
  assert.equal(digest.ok, true);
  assert.equal(digestParams[0], getIstTodayIso(nowMs));
  assert.equal(digestParams[1], "1"); // 1 attempt today
});

test("Express HTTP security: fail-closed HMAC, Cron Secret, Basic Auth, CSRF, and multer upload", async () => {
  const config = makeTestConfig();
  const db = createInMemoryDb();
  db.state.campaigns.push({ id: "c1", salon_id: "salon_test", name: "Draft", status: "DRAFT" });

  const app = createApp({
    config,
    db,
    sloganAi: { draftSlogan: async () => ({ slogan: "Glow today!", provider: "gemini", warning: null }) },
    sheetsSync: { getHealthStatus: () => ({ lastSyncAt: null, lastSyncError: null }), flushQueue: async () => ({ flushed: 0 }) },
    campaignWorker: { runDispatchTick: async () => ({ skipped: "NO_ACTIVE_CAMPAIGN" }) },
    webhookHandler: { handleWebhookPayload: async () => ({ statuses: [], messages: [] }) },
  });

  const server = await new Promise((resolve) => {
    const s = app.listen(0, () => resolve(s));
  });
  const base = `http://127.0.0.1:${server.address().port}`;
  const basicAuth = "Basic " + Buffer.from("admin:super-secret-password-123").toString("base64");

  try {
    // 1. Unsigned webhook rejected (403)
    const rNoSig = await fetch(`${base}/webhook`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ object: "whatsapp_business_account", entry: [] }),
    });
    assert.equal(rNoSig.status, 403);

    // 2. Signed webhook accepted (200)
    const bodyStr = JSON.stringify({ object: "whatsapp_business_account", entry: [] });
    const sig = "sha256=" + crypto.createHmac("sha256", config.appSecret).update(bodyStr).digest("hex");
    const rSig = await fetch(`${base}/webhook`, {
      method: "POST",
      headers: { "Content-Type": "application/json", "x-hub-signature-256": sig },
      body: bodyStr,
    });
    assert.equal(rSig.status, 200);

    // 3. Cron endpoint rejects missing secret (401), accepts valid secret (200)
    assert.equal((await fetch(`${base}/internal/dispatch-tick`, { method: "POST" })).status, 401);
    assert.equal(
      (await fetch(`${base}/internal/dispatch-tick`, { method: "POST", headers: { "X-Cron-Secret": config.cronSecret } })).status,
      200
    );

    // 4. Admin panel requires Basic Auth
    assert.equal((await fetch(`${base}/`)).status, 401);
    assert.equal((await fetch(`${base}/`, { headers: { Authorization: basicAuth } })).status, 200);

    // 5. Mutating /api/* requires X-Requested-With: fetch CSRF header
    const rNoCsrf = await fetch(`${base}/api/campaigns/c1/posters/1`, {
      method: "POST",
      headers: { Authorization: basicAuth },
    });
    assert.equal(rNoCsrf.status, 403);

    // 6. Real multipart FormData upload via multer: rejects forged HTML, accepts valid PNG
    const badForm = new FormData();
    badForm.append("poster", new Blob([Buffer.from("<html>bad</html>")], { type: "image/jpeg" }), "evil.jpg");
    const rBadUpload = await fetch(`${base}/api/campaigns/c1/posters/1`, {
      method: "POST",
      headers: { Authorization: basicAuth, "X-Requested-With": "fetch" },
      body: badForm,
    });
    assert.equal(rBadUpload.status, 400);

    const goodForm = new FormData();
    goodForm.append("poster", new Blob([VALID_PNG], { type: "image/png" }), "poster1.png");
    goodForm.append("offerHint", "20% off facial");
    const rGoodUpload = await fetch(`${base}/api/campaigns/c1/posters/1`, {
      method: "POST",
      headers: { Authorization: basicAuth, "X-Requested-With": "fetch" },
      body: goodForm,
    });
    assert.equal(rGoodUpload.status, 201);
    const uploadedJson = await rGoodUpload.json();
    assert.equal(uploadedJson.poster.slogan, "Glow today!");
  } finally {
    server.close();
  }
});

test("Multi-origin CSRF allowlist, template TTL/alert CLI, MM Lite endpoint toggle & Graph health caching", async () => {
  assert.equal(parseHttpOrigin("https://a.run.app/path"), "https://a.run.app");
  assert.equal(parseHttpOrigin("null"), null);
  assert.equal(parseHttpOrigin("file:///etc/passwd"), null);
  assert.equal(parseHttpOrigin("javascript:alert(1)"), null);
  assert.equal(parseMetaTemplateTtl("86400"), 86400);
  assert.throws(() => parseMetaTemplateTtl("43199"), ConfigStartupError);
  assert.throws(() => parseMetaTemplateTtl("43200.5"), ConfigStartupError);
  assert.throws(() => makeTestConfig({ APP_ORIGIN: "https://a.run.app,file:///x" }), ConfigStartupError);

  const mktSpec = buildMarketingTemplateSpec("4::handle", { ttlSeconds: 86400 });
  assert.equal(mktSpec.message_send_ttl_seconds, 86400);
  const alertSpec = buildAlertTemplateSpec();
  assert.equal(alertSpec.category, "UTILITY");
  assert.equal(alertSpec.name, "salon_campaign_alert_v1");

  for (const code of [10, 190, 131031, 131042, 132000, 132001, 132015, 132016]) {
    assert.equal(FATAL_TEMPLATE_ERRORS.has(code), true);
  }
  assert.equal(FATAL_TEMPLATE_ERRORS.has(131026), false);

  assert.match(SCHEMA_SQL, /idx_contacts_eligible/);

  const urls = [];
  let now = 100000;
  const mmCfg = makeTestConfig({ META_MARKETING_API_MODE: "mm_lite", WABA_ID: "" });
  const api = createMetaApi(mmCfg, {
    nowFn: () => now,
    fetchImpl: async (url) => {
      urls.push(url);
      if (url.includes(`/${mmCfg.phoneNumberId}?`)) {
        return {
          ok: true,
          status: 200,
          json: async () => ({
            id: mmCfg.phoneNumberId,
            status: "CONNECTED",
            quality_rating: "GREEN",
            name_status: "NON_EXISTS",
            health_status: { can_send_message: "LIMITED" },
          }),
        };
      }
      return { ok: true, status: 200, json: async () => ({ messages: [{ id: "w_1" }] }) };
    },
  });

  await api.sendMarketingTemplate({ to: "+919876543210", customerName: "Asha", slogan: "Glow", mediaId: "mid" });
  await api.sendAlertTemplate({ to: "+919876543210", campaignName: "Dec Promo", reason: "3 STOPs", errorCode: "NONE", timeIst: "10:00 IST" });
  assert.equal(urls[0].endsWith(`/${mmCfg.phoneNumberId}/marketing_messages`), true);
  assert.equal(urls[1].endsWith(`/${mmCfg.phoneNumberId}/messages`), true);

  const h1 = await api.getMetaHealth();
  assert.equal(h1.graphReachable, true);
  assert.equal(h1.wabaIdConfigured, false);
  assert.equal(h1.phone.healthStatus, "LIMITED");
  assert.equal(h1.phone.nameStatus, "NON_EXISTS");
  assert.equal(h1.templates.marketing.status, "UNKNOWN_NO_WABA_ID");
  const h2 = await api.getMetaHealth();
  assert.equal(h2.cached, true);
  const h3 = await api.getMetaHealth({ forceRefresh: true });
  assert.equal(h3.cooldownSkipped, true);
  now += 6000;
  const h4 = await api.getMetaHealth({ forceRefresh: true });
  assert.equal(h4.cached, false);

  // D8: Template pagination follows paging.next when marketing/alert templates are past page 1
  const pagedCfg = makeTestConfig({ WABA_ID: "waba_paged" });
  const pagedApi = createMetaApi(pagedCfg, {
    fetchImpl: async (url) => {
      if (url.includes(`/${pagedCfg.phoneNumberId}?`)) {
        return { ok: true, status: 200, json: async () => ({ id: pagedCfg.phoneNumberId, status: "CONNECTED", quality_rating: "GREEN" }) };
      }
      if (url.includes("/message_templates") && !url.includes("cursor=p2")) {
        return {
          ok: true,
          status: 200,
          json: async () => ({
            data: [{ name: pagedCfg.marketingTemplateName, language: "en", status: "APPROVED" }],
            paging: { next: "https://graph.facebook.com/v21.0/waba_paged/message_templates?cursor=p2" },
          }),
        };
      }
      if (url.includes("cursor=p2")) {
        return {
          ok: true,
          status: 200,
          json: async () => ({
            data: [
              { name: pagedCfg.ownerDigestTemplateName, language: "en", status: "APPROVED" },
              { name: "salon_campaign_alert_v1", language: "en", status: "APPROVED" },
            ],
          }),
        };
      }
      return { ok: true, status: 200, json: async () => ({ id: "waba_paged", account_review_status: "APPROVED" }) };
    },
  });
  const pagedHealth = await pagedApi.getMetaHealth();
  assert.equal(pagedHealth.templates.marketing.status, "APPROVED");
  assert.equal(pagedHealth.templates.ownerDigest.status, "APPROVED");
  assert.equal(pagedHealth.templates.alert.status, "APPROVED");
});

test("EXP-A: observedBlocker clears ONLY on newer DELIVERED/READ send + D8 fail-closed Approve gate", async () => {
  const cfg = makeTestConfig({ WABA_ID: "waba_1" });
  const db = createInMemoryDb();
  const baseMs = Date.parse("2026-12-04T06:00:00Z");

  db.state.campaigns.push({
    id: "camp_1",
    salon_id: "salon_test",
    name: "Winter Offer",
    status: "DRAFT",
    daily_limit: 30,
    cooldown_days: 14,
    pilot_mode: true,
    pause_alert_sent_at: new Date(baseMs - 1000).toISOString(),
  });
  for (let i = 1; i <= 4; i++) {
    db.state.posters.push({
      id: `p_${i}`,
      salon_id: "salon_test",
      campaign_id: "camp_1",
      slot_index: i,
      mime_type: "image/png",
      image_bytes: VALID_PNG,
      slogan: `Offer #${i}`,
      meta_media_id: `media_${i}`,
      media_uploaded_at: new Date(baseMs).toISOString(),
    });
  }
  db.state.testSends.push({
    id: "t_blocker",
    salon_id: "salon_test",
    campaign_id: "camp_1",
    poster_id: "p_1",
    slot_index: 1,
    recipient_phone: "+919876543210",
    status: "FAILED",
    meta_error_code: 131042,
    meta_error_detail: "Business eligibility payment issue",
    created_at: new Date(baseMs - 5 * 60 * 1000).toISOString(),
  });
  // Synchronous ACCEPTED send after blocker must NOT clear 131042!
  db.state.testSends.push({
    id: "t_accepted",
    salon_id: "salon_test",
    campaign_id: "camp_1",
    poster_id: "p_1",
    slot_index: 1,
    recipient_phone: "+919876543210",
    status: "ACCEPTED",
    created_at: new Date(baseMs - 3 * 60 * 1000).toISOString(),
  });

  let graphOk = true;
  let phoneHealthOverride = {};
  const worker = createCampaignWorker({
    config: cfg,
    db,
    metaApi: {
      getMetaHealth: async () => graphOk
        ? {
            graphReachable: true,
            wabaIdConfigured: true,
            phone: { status: "CONNECTED", qualityRating: "GREEN", ...phoneHealthOverride },
            waba: { accountReviewStatus: "APPROVED" },
            templates: {
              marketing: { name: cfg.marketingTemplateName, language: "en", status: "APPROVED" },
              ownerDigest: { name: cfg.ownerDigestTemplateName, language: "en", status: "APPROVED" },
              alert: { name: cfg.alertTemplateName, language: "en", status: "APPROVED" },
            },
          }
        : { graphReachable: false, graphError: { code: null, message: "timeout" }, wabaIdConfigured: true, templates: {} },
    },
  });

  const b1 = await worker.getObservedBlocker(baseMs);
  assert.equal(b1.code, 131042);

  // forceApprove CANNOT override confirmed 131042 billing blocker!
  await assert.rejects(
    () => worker.approveCampaign("camp_1", { forceApprove: true, nowMs: baseMs }),
    (err) => err instanceof CampaignLifecycleError && err.statusCode === 409 && err.blockers.some((x) => x.code === "OBSERVED_131042")
  );

  // Newer DELIVERED send clears 131042
  db.state.testSends.push({
    id: "t_delivered",
    salon_id: "salon_test",
    campaign_id: "camp_1",
    poster_id: "p_1",
    slot_index: 1,
    recipient_phone: "+919876543210",
    status: "DELIVERED",
    created_at: new Date(baseMs - 60 * 1000).toISOString(),
  });
  assert.equal(await worker.getObservedBlocker(baseMs), null);

  // D1/D7: LIMITED / NON_EXISTS emits warning (not blocker) when 24h DELIVERED proof exists, and BLOCKED always fails
  phoneHealthOverride = { healthStatus: "LIMITED", nameStatus: "NON_EXISTS" };
  const hLimitedVerified = await worker.getMetaHealth({ nowMs: baseMs });
  assert.equal(hLimitedVerified.readyToLaunch, true);
  assert.equal(hLimitedVerified.warnings.some((w) => w.code === "PHONE_LIMITED_VERIFIED"), true);

  // Without recent DELIVERED/READ proof (>24h ago), LIMITED / NON_EXISTS blocks Approve
  db.state.testSends.find((t) => t.id === "t_delivered").created_at = new Date(baseMs - 30 * 3600 * 1000).toISOString();
  const hLimitedBlocked = await worker.getMetaHealth({ nowMs: baseMs });
  assert.equal(hLimitedBlocked.readyToLaunch, false);
  assert.equal(hLimitedBlocked.blockers.some((b) => b.code === "PHONE_LIMITED_NO_DELIVERY_PROOF"), true);
  db.state.testSends.find((t) => t.id === "t_delivered").created_at = new Date(baseMs - 60 * 1000).toISOString();

  phoneHealthOverride = { healthStatus: "BLOCKED", nameStatus: "APPROVED" };
  const hPhoneBlocked = await worker.getMetaHealth({ nowMs: baseMs });
  assert.equal(hPhoneBlocked.blockers.some((b) => b.code === "PHONE_HEALTH_BLOCKED"), true);
  phoneHealthOverride = {};

  // D2: Approve blocks with 409 NO_ELIGIBLE_CONTACTS when 0 eligible contacts exist
  await assert.rejects(
    () => worker.approveCampaign("camp_1", { forceApprove: false, nowMs: baseMs }),
    (err) => err instanceof CampaignLifecycleError && err.statusCode === 409 && err.blockers.some((x) => x.code === "NO_ELIGIBLE_CONTACTS")
  );
  db.state.contacts.push({
    salon_id: "salon_test",
    phone_e164: "+919800000099",
    display_name: "Pilot Guest",
    eligibility_status: "ELIGIBLE",
    sheet_eligible: true,
    consent_recorded_at: "2026-11-01T00:00:00Z",
    opted_out: false,
    last_contacted_at: null,
  });

  // D8: Graph outage fails closed by default, allowed with forceApprove: true
  graphOk = false;
  await assert.rejects(
    () => worker.approveCampaign("camp_1", { forceApprove: false, nowMs: baseMs }),
    (err) => err instanceof CampaignLifecycleError && err.statusCode === 409 && err.blockers.some((x) => x.code === "GRAPH_API_UNREACHABLE")
  );

  const activeCamp = await worker.approveCampaign("camp_1", { forceApprove: true, nowMs: baseMs });
  assert.equal(activeCamp.status, "ACTIVE");
  assert.equal(activeCamp.pause_alert_sent_at, null);
});

test("EXP-B/D/E: tracked test-send DB 10/hr quota, sender monotonicity, test reaper, alert claim release & queue preview", async () => {
  const cfg = makeTestConfig();
  const db = createInMemoryDb();
  const nowMs = Date.parse("2026-12-04T06:00:00Z");

  db.state.campaigns.push({
    id: "camp_1",
    salon_id: "salon_test",
    name: "Test & Alert",
    status: "ACTIVE",
    daily_limit: 30,
    cooldown_days: 14,
    pilot_mode: true,
    send_start_hour: 10,
    send_end_hour: 19,
    rotation_cursor: 1,
    pause_alert_sent_at: null,
  });
  db.state.posters.push(
    { id: "p_1", salon_id: "salon_test", campaign_id: "camp_1", slot_index: 1, mime_type: "image/png", image_bytes: VALID_PNG, slogan: "S1", meta_media_id: "m1", media_uploaded_at: new Date(nowMs).toISOString() },
    { id: "p_2", salon_id: "salon_test", campaign_id: "camp_1", slot_index: 2, mime_type: "image/png", image_bytes: VALID_PNG, slogan: "S2", meta_media_id: "m2", media_uploaded_at: new Date(nowMs).toISOString() }
  );
  db.state.contacts.push(
    { salon_id: "salon_test", phone_e164: "+919800000010", display_name: "G1", eligibility_status: "ELIGIBLE", sheet_eligible: true, consent_recorded_at: "2026-11-01T00:00:00Z", opted_out: false, last_contacted_at: null },
    { salon_id: "salon_test", phone_e164: "+919800000011", display_name: "G2", eligibility_status: "ELIGIBLE", sheet_eligible: true, consent_recorded_at: "2026-11-01T00:00:00Z", opted_out: false, last_contacted_at: null }
  );

  let failAlert = true;
  let alertCalls = 0;
  let simulateFastWebhookOnTest = false;
  let simulateFastWebhookOnDispatch = false;

  const metaApi = {
    uploadPosterMedia: async () => {
      throw new MetaMediaUploadError("bad image", 400, 100);
    },
    sendMarketingTemplate: async ({ to }) => {
      if (simulateFastWebhookOnTest) {
        const lastTest = db.state.testSends[db.state.testSends.length - 1];
        lastTest.status = "DELIVERED";
        lastTest.wamid = "w_fast_wh_test";
      }
      if (simulateFastWebhookOnDispatch) {
        const lastDisp = db.state.dispatches[db.state.dispatches.length - 1];
        lastDisp.status = "DELIVERED";
        lastDisp.wamid = "w_fast_wh_disp";
      }
      return { ok: true, wamid: `w_${to}` };
    },
    sendAlertTemplate: async () => {
      alertCalls++;
      return failAlert ? { ok: false, errorCode: 500, errorMessage: "transient" } : { ok: true, wamid: "w_alert" };
    },
  };
  const worker = createCampaignWorker({ config: cfg, db, metaApi, sheetsSync: { enqueueSync: async () => {} } });

  // Validation guards + preview
  await assert.rejects(() => worker.sendTestToOwner({ campaignId: "camp_1", slotIndex: "abc", nowMs }), { statusCode: 400 });
  await assert.rejects(() => worker.sendTestToOwner({ campaignId: "camp_1", testPhone: "123", nowMs }), { statusCode: 400 });

  const preview = await worker.getNextDispatchPreview({ nowMs });
  assert.equal(preview.items.length, 2);
  assert.equal(preview.items[0].posterSlot, 2); // rotation_cursor=1 -> poster #2
  assert.equal(preview.items[1].posterSlot, 1);
  assert.match(preview.items[0].maskedPhone, /^\+91\*{4,}0010$/);

  // Fast webhook updating test_send & dispatch to DELIVERED before sender's post-POST UPDATE is NEVER overwritten!
  simulateFastWebhookOnTest = true;
  await worker.sendTestToOwner({ campaignId: "camp_1", slotIndex: 1, testPhone: "9876543219", nowMs });
  assert.equal(db.state.testSends[0].status, "DELIVERED");
  assert.equal(db.state.testSends[0].wamid, "w_fast_wh_test");
  simulateFastWebhookOnTest = false;

  simulateFastWebhookOnDispatch = true;
  await worker.runDispatchTick({ nowMs, ignoreWindow: true });
  assert.equal(db.state.dispatches[0].status, "DELIVERED");
  assert.equal(db.state.dispatches[0].wamid, "w_fast_wh_disp");
  simulateFastWebhookOnDispatch = false;

  // Media upload error on test poster is rescued per poster without throwing 500
  db.state.posters.push({ id: "p_bad", salon_id: "salon_test", campaign_id: "camp_1", slot_index: 3, mime_type: "image/png", image_bytes: VALID_PNG, slogan: "Bad", meta_media_id: null, media_uploaded_at: null });
  const badRes = await worker.sendTestToOwner({ campaignId: "camp_1", slotIndex: 3, nowMs });
  assert.equal(badRes.failed, 1);
  assert.equal(db.state.testSends[db.state.testSends.length - 1].status, "FAILED");

  // Concurrency 10/hr DB quota
  for (let i = 0; i < 8; i++) {
    db.state.testSends.push({ id: `q_${i}`, salon_id: "salon_test", campaign_id: "camp_1", poster_id: "p_1", slot_index: 1, recipient_phone: "+919876543210", status: "ACCEPTED", created_at: new Date(nowMs - 1000).toISOString() });
  }
  await assert.rejects(
    () => worker.sendTestToOwner({ campaignId: "camp_1", slotIndex: 1, nowMs }),
    (err) => err instanceof CampaignLifecycleError && err.statusCode === 429
  );

  // Stale reaper quarantines stale SENDING row in campaign_test_sends
  db.state.testSends.push({ id: "t_stale", salon_id: "salon_test", campaign_id: "camp_1", poster_id: "p_1", slot_index: 1, recipient_phone: "+919876543210", status: "SENDING", wamid: null, sending_started_at: new Date(nowMs - 10 * 60 * 1000).toISOString(), created_at: new Date(nowMs - 10 * 60 * 1000).toISOString() });
  const reaped = await worker.reapStaleSendingDispatches(nowMs);
  assert.equal(reaped, 1);
  assert.equal(db.state.testSends.find((t) => t.id === "t_stale").status, "SENDING_UNKNOWN");

  // notifyOwnerOnPause: !alertRes.ok releases claim, retry succeeds, duplicate skipped, 131042 logs critical only
  const al1 = await worker.notifyOwnerOnPause({ campaignId: "camp_1", reason: "3 STOPs", nowMs });
  assert.equal(al1.ok, false);
  assert.equal(db.state.campaigns[0].pause_alert_sent_at, null);
  failAlert = false;
  const al2 = await worker.notifyOwnerOnPause({ campaignId: "camp_1", reason: "3 STOPs", nowMs });
  assert.equal(al2.ok, true);
  assert.equal(al2.mode, "whatsapp_utility");
  const alDup = await worker.notifyOwnerOnPause({ campaignId: "camp_1", reason: "3 STOPs", nowMs });
  assert.equal(alDup.skipped, "ALREADY_SENT");

  // After pause + resume reset, billing outage emits critical log without WhatsApp call
  await worker.setCampaignStatus({ campaignId: "camp_1", status: "PAUSED", pauseReason: "Temporary pause" });
  await worker.setCampaignStatus({ campaignId: "camp_1", status: "ACTIVE" });
  const callsBeforeOutage = alertCalls;
  const alOutage = await worker.notifyOwnerOnPause({ campaignId: "camp_1", reason: "Billing", errorCode: 131042, nowMs });
  assert.equal(alOutage.mode, "critical_log_only");
  assert.equal(alertCalls, callsBeforeOutage);
});

test("D6 & D3: test-send stages 1 SENDING row at a time and pauses ACTIVE campaign + aborts batch on sync fatal error", async () => {
  const cfg = makeTestConfig();
  const db = createInMemoryDb();
  const nowMs = Date.parse("2026-12-04T06:00:00Z");

  db.state.campaigns.push({
    id: "camp_1",
    salon_id: "salon_test",
    name: "Multi Test",
    status: "ACTIVE",
    daily_limit: 30,
    cooldown_days: 14,
    pilot_mode: true,
    pause_alert_sent_at: null,
  });
  db.state.posters.push(
    { id: "p_1", salon_id: "salon_test", campaign_id: "camp_1", slot_index: 1, mime_type: "image/png", image_bytes: VALID_PNG, slogan: "S1", meta_media_id: "m1", media_uploaded_at: new Date(nowMs).toISOString() },
    { id: "p_2", salon_id: "salon_test", campaign_id: "camp_1", slot_index: 2, mime_type: "image/png", image_bytes: VALID_PNG, slogan: "S2", meta_media_id: "m2", media_uploaded_at: new Date(nowMs).toISOString() },
    { id: "p_3", salon_id: "salon_test", campaign_id: "camp_1", slot_index: 3, mime_type: "image/png", image_bytes: VALID_PNG, slogan: "S3", meta_media_id: "m3", media_uploaded_at: new Date(nowMs).toISOString() }
  );

  let sendCount = 0;
  let maxConcurrentNullWamidSending = 0;
  const worker = createCampaignWorker({
    config: cfg,
    db,
    metaApi: {
      sendMarketingTemplate: async () => {
        sendCount += 1;
        const openSending = db.state.testSends.filter(
          (t) => t.recipient_phone === "+919876500077" && t.wamid === null && (t.status === "SENDING" || t.status === "SENDING_UNKNOWN")
        );
        maxConcurrentNullWamidSending = Math.max(maxConcurrentNullWamidSending, openSending.length);
        if (sendCount === 2) {
          return { ok: false, errorCode: 190, errorMessage: "Invalid OAuth access token", isFatalTemplate: true };
        }
        return { ok: true, wamid: `w_slot_${sendCount}` };
      },
      sendAlertTemplate: async () => ({ ok: true, wamid: "w_alert" }),
    },
  });

  const out = await worker.sendTestToOwner({ campaignId: "camp_1", testPhone: "9876500077", nowMs });
  assert.equal(maxConcurrentNullWamidSending, 1); // D6: never >1 wamid=NULL SENDING row at once
  assert.equal(sendCount, 2); // D3: aborted after slot 2 fatal error (slot 3 never sent)
  assert.equal(out.sent, 1);
  assert.equal(out.failed, 1);
  assert.equal(db.state.campaigns[0].status, "PAUSED");
  assert.match(db.state.campaigns[0].pause_reason, /190/);
});

test("HTTP dual APP_ORIGIN CSRF, GET /api/meta/health, approve 409 blockers, and test-send slotIndex validation", async () => {
  const config = makeTestConfig({
    NODE_ENV: "production",
    ADMIN_PASSWORD: "super-secret-password-123",
    APP_ORIGIN: "https://one.run.app, https://two.run.app/",
  });
  const db = createInMemoryDb();
  db.state.campaigns.push({ id: "c1", salon_id: "salon_test", name: "Draft", status: "DRAFT", daily_limit: 30, cooldown_days: 14, pilot_mode: true });
  db.state.testSends.push({ id: "t1", salon_id: "salon_test", campaign_id: "c1", slot_index: 1, recipient_phone: "+919876543210", status: "DELIVERED", created_at: new Date().toISOString() });

  let refreshArg = null;
  const app = createApp({
    config,
    db,
    sloganAi: { draftSlogan: async () => ({ slogan: "Glow", provider: "gemini" }) },
    sheetsSync: { getHealthStatus: () => ({ lastSyncAt: null, lastSyncError: null }), flushQueue: async () => ({ flushed: 0 }) },
    campaignWorker: {
      runDispatchTick: async () => ({ skipped: "NO_ACTIVE_CAMPAIGN" }),
      getMetaHealth: async ({ forceRefresh }) => {
        refreshArg = forceRefresh;
        return { graphReachable: true, blockers: [], warnings: [], readyToLaunch: true };
      },
      getNextDispatchPreview: async () => ({ campaignId: "c1", campaignName: "Draft", campaignStatus: "DRAFT", items: [] }),
      approveCampaign: async () => {
        throw new CampaignLifecycleError("Billing hold", 409, [{ code: "OBSERVED_131042", message: "Billing issue" }]);
      },
      sendTestToOwner: async () => ({ sent: 1, failed: 0, ambiguous: 0, results: [] }),
    },
    webhookHandler: { handleWebhookPayload: async () => ({ statuses: [], messages: [] }) },
  });

  const server = await new Promise((resolve) => {
    const s = app.listen(0, () => resolve(s));
  });
  const base = `http://127.0.0.1:${server.address().port}`;
  const basicAuth = "Basic " + Buffer.from("admin:super-secret-password-123").toString("base64");
  const httpsHeaders = { Authorization: basicAuth, "X-Forwarded-Proto": "https", "X-Requested-With": "fetch" };

  try {
    // Reject wrong / file / null Origin
    assert.equal((await fetch(`${base}/api/campaigns/c1/test-send`, { method: "POST", headers: { ...httpsHeaders, Origin: "https://evil.com" } })).status, 403);
    assert.equal((await fetch(`${base}/api/campaigns/c1/test-send`, { method: "POST", headers: { ...httpsHeaders, Origin: "file:///etc/passwd" } })).status, 403);
    assert.equal((await fetch(`${base}/api/campaigns/c1/test-send`, { method: "POST", headers: { ...httpsHeaders, Origin: "null" } })).status, 403);

    // Allow both configured origins + reject bad slotIndex (400)
    const rBadSlot = await fetch(`${base}/api/campaigns/c1/test-send`, {
      method: "POST",
      headers: { ...httpsHeaders, Origin: "https://two.run.app", "Content-Type": "application/json" },
      body: JSON.stringify({ slotIndex: "abc" }),
    });
    assert.equal(rBadSlot.status, 400);

    // /api/meta/health?refresh=1
    const rHealth = await fetch(`${base}/api/meta/health?refresh=1`, { headers: httpsHeaders });
    assert.equal(rHealth.status, 200);
    assert.equal(refreshArg, true);

    // /api/campaigns/c1/approve returns 409 JSON blockers
    const rApprove = await fetch(`${base}/api/campaigns/c1/approve`, {
      method: "POST",
      headers: { ...httpsHeaders, Origin: "https://one.run.app", "Content-Type": "application/json" },
      body: JSON.stringify({}),
    });
    assert.equal(rApprove.status, 409);
    const approveJson = await rApprove.json();
    assert.equal(approveJson.blockers[0].code, "OBSERVED_131042");

    // /api/status returns masked recentTestSends & queuePreview
    const rStatus = await fetch(`${base}/api/status`, { headers: httpsHeaders });
    assert.equal(rStatus.status, 200);
    const stJson = await rStatus.json();
    assert.equal(stJson.recentTestSends.length, 1);
    assert.match(stJson.recentTestSends[0].maskedPhone, /^\+91\*{4,}3210$/);
    assert.ok(Array.isArray(stJson.queuePreview.items));
    assert.equal(stJson.weighting.strategy, "round_robin");
    assert.equal(stJson.weighting.active, false);
  } finally {
    server.close();
  }
});

test("TODOS #2: Thompson sampling stays equal round-robin <500 delivered and weights winners >=500 delivered", async () => {
  // Config validation
  assert.throws(() => makeTestConfig({ POSTER_WEIGHTING_MODE: "invalid" }), ConfigStartupError);
  assert.throws(() => makeTestConfig({ POSTER_WEIGHTING_MIN_DELIVERED: "0" }), ConfigStartupError);
  assert.throws(() => makeTestConfig({ POSTER_WEIGHTING_MIN_DELIVERED: "abc" }), ConfigStartupError);
  const cfg = makeTestConfig({ POSTER_WEIGHTING_MODE: "thompson", POSTER_WEIGHTING_MIN_DELIVERED: "500" });
  assert.equal(cfg.posterWeightingMode, "thompson");
  assert.equal(cfg.posterWeightingMinDelivered, 500);

  // Deterministic PRNG (Mulberry32)
  function createSeededRng(seed) {
    let a = seed >>> 0;
    return () => {
      a |= 0;
      a = (a + 0x6d2b79f5) | 0;
      let t = Math.imul(a ^ (a >>> 15), 1 | a);
      t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
      return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
    };
  }

  const posters = [
    { id: "p_1", slot_index: 1, slogan: "S1" },
    { id: "p_2", slot_index: 2, slogan: "S2" },
    { id: "p_3", slot_index: 3, slogan: "S3" },
    { id: "p_4", slot_index: 4, slogan: "S4" },
  ];

  // Below 500 delivered (499 total): strictly round-robin even when poster #3 has huge lead rate
  const underStats = [
    { poster_id: "p_1", delivered: 125, leads: 1 },
    { poster_id: "p_2", delivered: 125, leads: 1 },
    { poster_id: "p_3", delivered: 125, leads: 50 },
    { poster_id: "p_4", delivered: 124, leads: 1 },
  ];
  const underCounts = [0, 0, 0, 0];
  for (let i = 0; i < 40; i++) {
    const sel = selectPosterForDispatch({ posters, statsRows: underStats, rotationCursor: i, rngFn: createSeededRng(42) });
    assert.equal(sel.strategy, "round_robin");
    assert.equal(sel.active, false);
    underCounts[sel.poster.slot_index - 1] += 1;
  }
  assert.deepEqual(underCounts, [10, 10, 10, 10]);

  // At >= 500 delivered: Thompson sampling shifts traffic heavily toward winning poster #3
  const overStats = [
    { poster_id: "p_1", delivered: 125, leads: 2 },
    { poster_id: "p_2", delivered: 125, leads: 3 },
    { poster_id: "p_3", delivered: 125, leads: 35 },
    { poster_id: "p_4", delivered: 125, leads: 2 },
  ];
  const rng = createSeededRng(1337);
  const overCounts = [0, 0, 0, 0];
  for (let i = 0; i < 200; i++) {
    const sel = selectPosterForDispatch({ posters, statsRows: overStats, rotationCursor: i, rngFn: rng });
    assert.equal(sel.strategy, "thompson");
    assert.equal(sel.active, true);
    overCounts[sel.poster.slot_index - 1] += 1;
  }
  assert.ok(overCounts[2] >= 180, `Expected poster #3 to dominate >=180/200 draws, got ${JSON.stringify(overCounts)}`);

  // Explicit round_robin override keeps equal 25% split even above 500 delivered
  const forcedCounts = [0, 0, 0, 0];
  for (let i = 0; i < 20; i++) {
    const sel = selectPosterForDispatch({ posters, statsRows: overStats, rotationCursor: i, mode: "round_robin" });
    assert.equal(sel.strategy, "round_robin");
    assert.equal(sel.active, false);
    forcedCounts[sel.poster.slot_index - 1] += 1;
  }
  assert.deepEqual(forcedCounts, [5, 5, 5, 5]);

  // Worker integration: runDispatchTick uses Thompson sampling once >=500 delivered in DB
  const db = createInMemoryDb();
  const nowMs = Date.parse("2026-12-04T06:00:00Z");
  db.state.campaigns.push({
    id: "camp_1",
    salon_id: "salon_test",
    name: "Thompson Test",
    status: "ACTIVE",
    daily_limit: 50,
    cooldown_days: 14,
    pilot_mode: true,
    send_start_hour: 10,
    send_end_hour: 19,
    rotation_cursor: 0,
  });
  for (let s = 1; s <= 4; s++) {
    db.state.posters.push({
      id: `p_${s}`,
      salon_id: "salon_test",
      campaign_id: "camp_1",
      slot_index: s,
      mime_type: "image/png",
      image_bytes: VALID_PNG,
      slogan: `S${s}`,
      meta_media_id: `m_${s}`,
      media_uploaded_at: new Date(nowMs).toISOString(),
    });
  }
  // Seed 500 historical delivered dispatches with poster #3 winning (40/125 leads vs 1/125)
  for (let s = 1; s <= 4; s++) {
    const leadsTarget = s === 3 ? 40 : 1;
    for (let k = 0; k < 125; k++) {
      db.state.dispatches.push({
        id: `hist_${s}_${k}`,
        salon_id: "salon_test",
        campaign_id: "camp_1",
        poster_id: `p_${s}`,
        customer_phone: `+9199${String(s)}${String(k).padStart(7, "0")}`,
        ist_send_date: "2026-12-01",
        status: "DELIVERED",
        reply_class: k < leadsTarget ? "LEAD_GENERATED" : null,
      });
    }
  }
  for (let i = 0; i < 15; i++) {
    db.state.contacts.push({
      salon_id: "salon_test",
      phone_e164: `+9198765400${String(i).padStart(2, "0")}`,
      display_name: `Guest ${i}`,
      eligibility_status: "ELIGIBLE",
      sheet_eligible: true,
      consent_recorded_at: "2026-11-01T00:00:00Z",
      opted_out: false,
      last_contacted_at: null,
    });
  }

  const worker = createCampaignWorker({
    config: cfg,
    db,
    metaApi: { sendMarketingTemplate: async () => ({ ok: true, wamid: `w_${Math.random()}` }) },
    sheetsSync: { enqueueSync: async () => {} },
    rngFn: createSeededRng(99),
  });

  const preview = await worker.getNextDispatchPreview({ nowMs });
  assert.equal(preview.weighting.active, true);
  assert.equal(preview.weighting.totalDelivered, 500);
  assert.equal(preview.weighting.topSlotIndex, 3);
  assert.equal(preview.items[0].posterSlot, 3);

  let p3Ticks = 0;
  for (let i = 0; i < 10; i++) {
    const tick = await worker.runDispatchTick({ nowMs, ignoreWindow: true });
    assert.equal(tick.dispatched, 1);
    assert.equal(tick.posterStrategy, "thompson");
    if (tick.posterSlot === 3) p3Ticks += 1;
  }
  assert.ok(p3Ticks >= 8, `Expected winner poster #3 in >=8/10 ticks, got ${p3Ticks}`);

  const summary = summarizePosterWeighting({
    funnelRows: [
      { slotIndex: 1, delivered: 125, leads: 1 },
      { slotIndex: 2, delivered: 125, leads: 1 },
      { slotIndex: 3, delivered: 125, leads: 40 },
      { slotIndex: 4, delivered: 125, leads: 1 },
    ],
  });
  assert.equal(summary.active, true);
  assert.equal(summary.topSlotIndex, 3);
});

test("Phase 3.1: setCampaignStatus enforces state-machine guards, 23505 resume conflict, TOCTOU approve & HTTP slot checks", async () => {
  const cfg = makeTestConfig();
  const db = createInMemoryDb();
  const nowMs = Date.now();

  db.state.campaigns.push(
    { id: "c_draft", salon_id: "salon_test", name: "Draft", status: "DRAFT", daily_limit: 30, cooldown_days: 14, pilot_mode: true },
    { id: "c_active", salon_id: "salon_test", name: "Active", status: "ACTIVE", daily_limit: 30, cooldown_days: 14, pilot_mode: true },
    { id: "c_paused", salon_id: "salon_test", name: "Paused", status: "PAUSED", daily_limit: 30, cooldown_days: 14, pilot_mode: true, pause_alert_sent_at: "2026-12-01T00:00:00Z" },
    { id: "c_done", salon_id: "salon_test", name: "Done", status: "COMPLETED", daily_limit: 30, cooldown_days: 14, pilot_mode: true },
    { id: "c_arch", salon_id: "salon_test", name: "Arch", status: "ARCHIVED", daily_limit: 30, cooldown_days: 14, pilot_mode: true }
  );

  const worker = createCampaignWorker({
    config: cfg,
    db,
    metaApi: {
      getMetaHealth: async () => ({
        graphReachable: true,
        wabaIdConfigured: true,
        phone: { status: "CONNECTED", qualityRating: "GREEN", healthStatus: "AVAILABLE", nameStatus: "APPROVED" },
        waba: { accountReviewStatus: "APPROVED" },
        templates: {
          marketing: { name: cfg.marketingTemplateName, language: "en", status: "APPROVED" },
          ownerDigest: { name: cfg.ownerDigestTemplateName, language: "en", status: "APPROVED" },
          alert: { name: cfg.alertTemplateName, language: "en", status: "APPROVED" },
        },
      }),
      uploadPosterMedia: async () => ({ mediaId: "m_ok" }),
    },
    sheetsSync: { enqueueSync: async () => {} },
  });

  // Invalid target / missing campaign
  await assert.rejects(() => worker.setCampaignStatus({ campaignId: "c_draft", status: "BOGUS" }), { statusCode: 400 });
  await assert.rejects(() => worker.setCampaignStatus({ campaignId: "missing", status: "PAUSED" }), { statusCode: 404 });

  // All 8 guarded state-matrix transitions rejected with 409
  await assert.rejects(() => worker.setCampaignStatus({ campaignId: "c_draft", status: "PAUSED" }), { statusCode: 409 });
  await assert.rejects(() => worker.setCampaignStatus({ campaignId: "c_draft", status: "ACTIVE" }), { statusCode: 409 });
  await assert.rejects(() => worker.setCampaignStatus({ campaignId: "c_done", status: "PAUSED" }), { statusCode: 409 });
  await assert.rejects(() => worker.setCampaignStatus({ campaignId: "c_done", status: "ACTIVE" }), { statusCode: 409 });
  await assert.rejects(() => worker.setCampaignStatus({ campaignId: "c_done", status: "ARCHIVED" }), { statusCode: 409 });
  await assert.rejects(() => worker.setCampaignStatus({ campaignId: "c_arch", status: "PAUSED" }), { statusCode: 409 });
  await assert.rejects(() => worker.setCampaignStatus({ campaignId: "c_arch", status: "ACTIVE" }), { statusCode: 409 });

  // PAUSED -> ACTIVE while c_active is still ACTIVE catches PG 23505 as 409
  await assert.rejects(() => worker.setCampaignStatus({ campaignId: "c_paused", status: "ACTIVE", nowMs }), { statusCode: 409 });

  // Archive c_active cleanly (ACTIVE -> ARCHIVED), then resume c_paused (PAUSED -> ACTIVE) sets circuit_reset_at & clears pause_alert_sent_at
  const archRes = await worker.setCampaignStatus({ campaignId: "c_active", status: "ARCHIVED", nowMs });
  assert.equal(archRes.status, "ARCHIVED");
  const resumed = await worker.setCampaignStatus({ campaignId: "c_paused", status: "ACTIVE", nowMs });
  assert.equal(resumed.status, "ACTIVE");
  assert.equal(resumed.pause_alert_sent_at, null);
  assert.equal(resumed.circuit_reset_at, new Date(nowMs).toISOString());

  // Complete c_paused cleanly (ACTIVE -> COMPLETED)
  const completed = await worker.setCampaignStatus({ campaignId: "c_paused", status: "COMPLETED", nowMs });
  assert.equal(completed.status, "COMPLETED");

  // approveCampaign TOCTOU: concurrent poster overwrite clearing meta_media_id before flip -> 409
  db.state.contacts.push({
    salon_id: "salon_test",
    phone_e164: "+919876543210",
    display_name: "Asha",
    eligibility_status: "ELIGIBLE",
    sheet_eligible: true,
    consent_recorded_at: "2026-11-01T00:00:00Z",
    opted_out: false,
    last_contacted_at: null,
  });
  for (let s = 1; s <= 4; s++) {
    db.state.posters.push({
      id: `p_${s}`,
      salon_id: "salon_test",
      campaign_id: "c_draft",
      slot_index: s,
      mime_type: "image/png",
      image_bytes: VALID_PNG,
      slogan: `Slogan ${s}`,
      meta_media_id: `media_${s}`,
      media_uploaded_at: new Date(nowMs).toISOString(),
    });
  }
  const origLock = db.withSalonLock;
  db.withSalonLock = async (salonId, fn) => {
    db.state.posters[0].meta_media_id = null; // Simulated concurrent upload clearing media_id
    return origLock(salonId, fn);
  };
  await assert.rejects(() => worker.approveCampaign("c_draft", { nowMs }), { statusCode: 409 });
  db.withSalonLock = origLock;

  // approveCampaign TOCTOU: last eligible contact opts out before withSalonLock -> 409 NO_ELIGIBLE_CONTACTS (never ReferenceError)
  db.withSalonLock = async (salonId, fn) => {
    db.state.contacts[0].opted_out = true;
    return origLock(salonId, fn);
  };
  await assert.rejects(
    () => worker.approveCampaign("c_draft", { nowMs }),
    (err) => err instanceof CampaignLifecycleError && err.statusCode === 409 && err.blockers?.[0]?.code === "NO_ELIGIBLE_CONTACTS"
  );
  db.withSalonLock = origLock;
  db.state.contacts[0].opted_out = false;

  // HTTP guards: /resume on DRAFT -> 409, /posters/NaN -> 400, production empty APP_ORIGIN -> 403
  const prodCfg = makeTestConfig({ NODE_ENV: "production", ADMIN_PASSWORD: "super-secret-password-123", APP_ORIGIN: "" });
  const app = createApp({
    config: prodCfg,
    db,
    sloganAi: { draftSlogan: async () => ({ slogan: "Ok", provider: "mock" }) },
    sheetsSync: { getHealthStatus: () => ({}), flushQueue: async () => ({ flushed: 0 }) },
    campaignWorker: worker,
    webhookHandler: { handleWebhookPayload: async () => ({}) },
  });
  const server = await new Promise((resolve) => {
    const s = app.listen(0, () => resolve(s));
  });
  const base = `http://127.0.0.1:${server.address().port}`;
  const auth = "Basic " + Buffer.from("admin:super-secret-password-123").toString("base64");
  const hdrs = { Authorization: auth, "X-Forwarded-Proto": "https", "X-Requested-With": "fetch", "Content-Type": "application/json" };
  try {
    // Empty APP_ORIGIN in production rejects POST even without Origin
    const rEmptyOrig = await fetch(`${base}/api/campaigns/c_draft/resume`, { method: "POST", headers: hdrs });
    assert.equal(rEmptyOrig.status, 403);

    // Non-production app checks 409 resume on DRAFT and 400 invalid slot
    const devApp = createApp({
      config: cfg,
      db,
      sloganAi: { draftSlogan: async () => ({ slogan: "Ok", provider: "mock" }) },
      sheetsSync: { getHealthStatus: () => ({}), flushQueue: async () => ({ flushed: 0 }) },
      campaignWorker: worker,
      webhookHandler: { handleWebhookPayload: async () => ({}) },
    });
    const devServer = await new Promise((resolve) => {
      const s = devApp.listen(0, () => resolve(s));
    });
    const devBase = `http://127.0.0.1:${devServer.address().port}`;
    try {
      const rDraftResume = await fetch(`${devBase}/api/campaigns/c_draft/resume`, { method: "POST", headers: hdrs });
      assert.equal(rDraftResume.status, 409);

      const rBadSlotSlogan = await fetch(`${devBase}/api/campaigns/c_draft/posters/notanumber/slogan`, {
        method: "PUT",
        headers: hdrs,
        body: JSON.stringify({ slogan: "Valid slogan" }),
      });
      assert.equal(rBadSlotSlogan.status, 400);

      const rBadSlotRegen = await fetch(`${devBase}/api/campaigns/c_draft/posters/5/regenerate`, {
        method: "POST",
        headers: hdrs,
        body: JSON.stringify({}),
      });
      assert.equal(rBadSlotRegen.status, 400);
    } finally {
      devServer.close();
    }
  } finally {
    server.close();
  }
});

test("Phase 3.2: Meta Health 190/RED isolation vs forceApprove & postMessages missing-wamid ambiguity", async () => {
  const cfg = makeTestConfig({ WABA_ID: "waba_1" });

  // 1. WABA endpoint 500 does NOT mask phone RED or REJECTED marketing template; pagination page 2 fail keeps phone/waba blockers
  const apiPartial = createMetaApi(cfg, {
    fetchImpl: async (url) => {
      if (url.includes(`/${cfg.phoneNumberId}?`)) {
        return { ok: true, status: 200, json: async () => ({ id: cfg.phoneNumberId, status: "CONNECTED", quality_rating: "RED" }) };
      }
      if (url.includes(`/${cfg.wabaId}/message_templates`)) {
        return {
          ok: true,
          status: 200,
          json: async () => ({
            data: [{ name: cfg.marketingTemplateName, language: cfg.marketingTemplateLocale, status: "REJECTED" }],
          }),
        };
      }
      return { ok: false, status: 500, json: async () => ({ error: { message: "WABA timeout" } }) };
    },
  });
  const hPartial = await apiPartial.getMetaHealth({ forceRefresh: true });
  assert.equal(hPartial.graphReachable, false);
  assert.equal(hPartial.phone.qualityRating, "RED");
  assert.equal(hPartial.templates.marketing.status, "REJECTED");

  const db = createInMemoryDb();
  const nowMs = Date.now();
  db.state.campaigns.push({ id: "c1", salon_id: "salon_test", name: "AuthCheck", status: "DRAFT", daily_limit: 30, cooldown_days: 14, pilot_mode: true });
  const wPartial = createCampaignWorker({ config: cfg, db, metaApi: apiPartial });
  const whPartial = await wPartial.getMetaHealth({ nowMs });
  assert.equal(whPartial.blockers.some((b) => b.code === "PHONE_QUALITY_RED" && b.hard === true), true);
  assert.equal(whPartial.blockers.some((b) => b.code === "MARKETING_TEMPLATE_REJECTED" && b.hard === true), true);
  // forceApprove MUST reject hard blockers even when WABA check failed
  await assert.rejects(() => wPartial.approveCampaign("c1", { forceApprove: true, nowMs }), { statusCode: 409 });

  // 1b. Pagination page 2+ 500 error preserves ALREADY fetched PHONE_QUALITY_RED & WABA blockers
  const apiPagedFail = createMetaApi(cfg, {
    fetchImpl: async (url) => {
      if (url.includes(`/${cfg.phoneNumberId}?`)) {
        return { ok: true, status: 200, json: async () => ({ id: cfg.phoneNumberId, status: "CONNECTED", quality_rating: "RED" }) };
      }
      if (url.includes("cursor=p2")) {
        return { ok: false, status: 500, json: async () => ({ error: { message: "Page 2 fail" } }) };
      }
      if (url.includes("/message_templates")) {
        return {
          ok: true,
          status: 200,
          json: async () => ({
            data: [],
            paging: { next: "https://graph.facebook.com/v21.0/waba_1/message_templates?cursor=p2" },
          }),
        };
      }
      return { ok: true, status: 200, json: async () => ({ id: cfg.wabaId, account_review_status: "APPROVED" }) };
    },
  });
  const wPagedFail = createCampaignWorker({ config: cfg, db, metaApi: apiPagedFail });
  const whPagedFail = await wPagedFail.getMetaHealth({ nowMs });
  assert.equal(whPagedFail.graphReachable, false);
  assert.equal(whPagedFail.phone.qualityRating, "RED");
  assert.equal(whPagedFail.blockers.some((b) => b.code === "PHONE_QUALITY_RED" && b.hard === true), true);

  // 2. Meta error 190 / 401 -> hard blocker non-overridable by forceApprove
  const apiAuthErr = createMetaApi(cfg, {
    fetchImpl: async () => ({
      ok: false,
      status: 401,
      json: async () => ({ error: { code: 190, message: "Invalid OAuth 2.0 Access Token" } }),
    }),
  });
  const wAuth = createCampaignWorker({ config: cfg, db, metaApi: apiAuthErr });
  const whAuth = await wAuth.getMetaHealth({ nowMs });
  assert.equal(whAuth.blockers.some((b) => b.code === "META_AUTH_INVALID" && b.hard === true), true);
  await assert.rejects(() => wAuth.approveCampaign("c1", { forceApprove: true, nowMs }), { statusCode: 409 });

  // 3. HTTP 200 missing messages[0].id -> ambiguousNetworkError: true
  const apiMissingWamid = createMetaApi(cfg, {
    fetchImpl: async () => ({ ok: true, status: 200, json: async () => ({ messaging_product: "whatsapp" }) }),
  });
  const sendOut = await apiMissingWamid.sendMarketingTemplate({ to: "+919876543210", customerName: "Asha", slogan: "Glow", mediaId: "m1" });
  assert.equal(sendOut.ok, false);
  assert.equal(sendOut.ambiguousNetworkError, true);
});

test("Phase 3.3: SENDING_UNKNOWN dispatch/test safety, COOLDOWN_PENDING guard, Step 5b fixes & config checks", async () => {
  // Config bounds (Step 5b + SHEETS_SYNC_INTERVAL_MS)
  assert.throws(() => makeTestConfig({ POSTER_WEIGHTING_MIN_DELIVERED: "9007199254740993" }), ConfigStartupError);
  assert.throws(() => makeTestConfig({ SHEETS_SYNC_INTERVAL_MS: "500" }), ConfigStartupError);
  assert.throws(() => makeTestConfig({ SHEETS_SYNC_INTERVAL_MS: "abc" }), ConfigStartupError);
  assert.match(SCHEMA_SQL, /circuit_reset_at\s+TIMESTAMPTZ/);

  // Step 5b: poster-optimizer never hangs on rngFn = () => 0 and handles degenerate inputs safely
  const zeroRng = () => 0;
  assert.equal(Number.isFinite(sampleGamma(0.5, zeroRng)), true);
  assert.equal(sampleGamma(0, zeroRng), 0);
  assert.equal(Number.isFinite(sampleBeta(2, 5, zeroRng)), true);
  assert.equal(selectPosterForDispatch({ posters: [], rngFn: zeroRng }).strategy, "none");
  assert.equal(
    selectPosterForDispatch({ posters: [{ id: "only", slot_index: 1 }], statsRows: [{ slot_index: 1, delivered: 600, leads: 900 }], rngFn: zeroRng }).strategy,
    "round_robin"
  );

  const cfg = makeTestConfig();
  const db = createInMemoryDb();
  const nowMs = Date.now();
  db.state.campaigns.push({
    id: "camp_ambig",
    salon_id: "salon_test",
    name: "Ambig Safety",
    status: "ACTIVE",
    daily_limit: 10,
    cooldown_days: 14,
    pilot_mode: true,
    send_start_hour: 10,
    send_end_hour: 19,
    rotation_cursor: 0,
  });
  db.state.posters.push(
    { id: "p_1", salon_id: "salon_test", campaign_id: "camp_ambig", slot_index: 1, mime_type: "image/png", image_bytes: VALID_PNG, slogan: "S1", meta_media_id: "m1", media_uploaded_at: new Date(nowMs).toISOString() },
    { id: "p_2", salon_id: "salon_test", campaign_id: "camp_ambig", slot_index: 2, mime_type: "image/png", image_bytes: VALID_PNG, slogan: "S2", meta_media_id: "m2", media_uploaded_at: new Date(nowMs).toISOString() }
  );
  // Contact 1 eligible now; Contact 2 in 14-day cooldown
  db.state.contacts.push(
    { salon_id: "salon_test", phone_e164: "+919876500001", display_name: "G1", eligibility_status: "ELIGIBLE", sheet_eligible: true, consent_recorded_at: "2026-11-01T00:00:00Z", opted_out: false, last_contacted_at: null },
    { salon_id: "salon_test", phone_e164: "+919876500002", display_name: "G2", eligibility_status: "ELIGIBLE", sheet_eligible: true, consent_recorded_at: "2026-11-01T00:00:00Z", opted_out: false, last_contacted_at: new Date(nowMs - 2 * 24 * 3600 * 1000).toISOString() }
  );

  let mode = "ambiguous";
  let testSendCalls = 0;
  const worker = createCampaignWorker({
    config: cfg,
    db,
    metaApi: {
      sendMarketingTemplate: async ({ customerName }) => {
        if (customerName === "Owner Preview") {
          testSendCalls += 1;
          return { ok: false, ambiguousNetworkError: true, errorMessage: "socket reset" };
        }
        if (mode === "ambiguous") {
          return { ok: false, ambiguousNetworkError: true, errorMessage: "socket reset" };
        }
        return { ok: true, wamid: "w_ok" };
      },
    },
    sheetsSync: { enqueueSync: async () => {} },
  });

  // 1. Ambiguous runDispatchTick transitions dispatch to SENDING_UNKNOWN immediately and blocks auto-complete
  const t1 = await worker.runDispatchTick({ nowMs, ignoreWindow: true });
  assert.equal(t1.ambiguous, true);
  assert.equal(db.state.dispatches[0].status, "SENDING_UNKNOWN");

  // 2. Subsequent tick with Contact 2 in cooldown skips as COOLDOWN_PENDING (does NOT mark COMPLETED)
  const t2 = await worker.runDispatchTick({ nowMs, ignoreWindow: true });
  assert.equal(t2.skipped, "COOLDOWN_PENDING");
  assert.equal(db.state.campaigns[0].status, "ACTIVE");

  // 3. Even if Contact 2 loses cooldown, unresolved SENDING_UNKNOWN prevents COMPLETED until resolved
  db.state.contacts[1].last_contacted_at = new Date(nowMs - 20 * 24 * 3600 * 1000).toISOString();
  const t3 = await worker.runDispatchTick({ nowMs, ignoreWindow: true });
  assert.equal(t3.ambiguous, true);
  const t4 = await worker.runDispatchTick({ nowMs, ignoreWindow: true });
  assert.equal(t4.skipped, "NO_ELIGIBLE_CONTACTS");
  assert.equal(db.state.campaigns[0].status, "ACTIVE");

  // 4. sendTestToOwner aborts loop on ambiguousNetworkError after slot 1 and marks SENDING_UNKNOWN
  const testOut = await worker.sendTestToOwner({ campaignId: "camp_ambig", testPhone: "9876543299", nowMs });
  assert.equal(testSendCalls, 1);
  assert.equal(testOut.ambiguous, 1);
  assert.equal(db.state.testSends.length, 1);
  assert.equal(db.state.testSends[0].status, "SENDING_UNKNOWN");

  // 5. Concurrent active SENDING test-send for same phone returns 409
  db.state.testSends.push({
    id: "t_inflight",
    salon_id: "salon_test",
    campaign_id: "camp_ambig",
    poster_id: "p_1",
    slot_index: 1,
    recipient_phone: "+919876543299",
    wamid: null,
    status: "SENDING",
    sending_started_at: new Date(nowMs - 1000).toISOString(),
    created_at: new Date(nowMs - 1000).toISOString(),
  });
  await assert.rejects(() => worker.sendTestToOwner({ campaignId: "camp_ambig", slotIndex: 1, testPhone: "9876543299", nowMs }), { statusCode: 409 });

  // 6. Verify createDatabase exposes withTransaction, reaper preserves <5m and wamid!=NULL rows, & resolve completes campaign
  const prodDbHandle = createDatabase("postgresql://localhost:5432/test");
  assert.equal(typeof prodDbHandle.withTransaction, "function");
  assert.equal(typeof prodDbHandle.withSalonLock, "function");

  // Fresh (<5m) and wamid!=NULL SENDING rows are NOT quarantined by reaper
  db.state.dispatches.push(
    { id: "d_fresh_sending", salon_id: "salon_test", campaign_id: "camp_ambig", status: "SENDING", wamid: null, sending_started_at: new Date(nowMs - 30 * 1000).toISOString() },
    { id: "d_has_wamid_sending", salon_id: "salon_test", campaign_id: "camp_ambig", status: "SENDING", wamid: "w_already", sending_started_at: new Date(nowMs - 10 * 60 * 1000).toISOString() }
  );
  const reapedNone = await worker.reapStaleSendingDispatches(nowMs);
  assert.equal(reapedNone, 0);
  assert.equal(db.state.dispatches.find((x) => x.id === "d_fresh_sending").status, "SENDING");
  assert.equal(db.state.dispatches.find((x) => x.id === "d_has_wamid_sending").status, "SENDING");
  db.state.dispatches = db.state.dispatches.filter((x) => x.id !== "d_fresh_sending" && x.id !== "d_has_wamid_sending");

  await worker.resolveUnknownDispatch({ dispatchId: db.state.dispatches[0].id });
  await worker.resolveUnknownDispatch({ dispatchId: db.state.dispatches[1].id });
  const tDone = await worker.runDispatchTick({ nowMs, ignoreWindow: true });
  assert.equal(tDone.completed, true);
  assert.equal(db.state.campaigns[0].status, "COMPLETED");
});

test("F-01: runDispatchTick trips rolling 25% failure circuit breaker on synchronous non-fatal Meta 4xx failures", async () => {
  const cfg = makeTestConfig();
  const db = createInMemoryDb();
  const nowMs = Date.UTC(2026, 11, 23, 6, 0, 0); // 11:30 IST

  db.state.campaigns.push({
    id: "11111111-1111-4111-8111-111111111111",
    salon_id: "salon_test",
    name: "Sync Fail Breaker Test",
    status: "ACTIVE",
    daily_limit: 30,
    cooldown_days: 14,
    pilot_mode: true,
    send_start_hour: 10,
    send_end_hour: 19,
    rotation_cursor: 0,
    circuit_reset_at: null,
  });
  db.state.posters.push({
    id: "22222222-2222-4222-8222-222222222222",
    salon_id: "salon_test",
    campaign_id: "11111111-1111-4111-8111-111111111111",
    slot_index: 1,
    mime_type: "image/jpeg",
    image_bytes: Buffer.from([0xff, 0xd8, 0xff]),
    slogan: "20% off Hydra Facial",
    meta_media_id: "media_1",
    media_uploaded_at: new Date(nowMs).toISOString(),
  });
  for (let i = 1; i <= 5; i++) {
    db.state.contacts.push({
      salon_id: "salon_test",
      phone_e164: `+91987654321${i}`,
      display_name: `Guest ${i}`,
      eligibility_status: "ELIGIBLE",
      sheet_eligible: true,
      consent_recorded_at: new Date(nowMs - 86400000).toISOString(),
      opted_out: false,
      last_contacted_at: null,
      created_at: new Date(nowMs - (10 - i) * 1000).toISOString(),
    });
  }

  const worker = createCampaignWorker({
    config: cfg,
    db,
    metaApi: {
      sendMarketingTemplate: async () => ({
        ok: false,
        status: 400,
        errorCode: 131008,
        errorMessage: "Required parameter is missing",
        isFatalTemplate: false,
        isFrequencyCap: false,
        ambiguousNetworkError: false,
      }),
    },
    sheetsSync: { enqueueSync: async () => {} },
  });

  let lastResult;
  for (let i = 0; i < 5; i++) {
    lastResult = await worker.runDispatchTick({ nowMs, ignoreWindow: true });
  }
  assert.equal(lastResult.circuitTripped, true);
  assert.equal(db.state.campaigns[0].status, "PAUSED");
  assert.match(db.state.campaigns[0].pause_reason, /5\/5 \(100%\) non-131049 failures today/);
});

test("F-03/F-04/F-06: HTTP API validates campaign integer bounds, UUID route params, and multi-proxy x-forwarded-proto", async () => {
  const cfg = makeTestConfig({ isProduction: true, appOrigin: "https://panel.example.com" });
  const baseDb = createInMemoryDb();
  const guardedQuery = async (sql, params) => {
    if (Array.isArray(params) && params.includes("not-a-uuid")) {
      const err = new Error('invalid input syntax for type uuid: "not-a-uuid"');
      err.code = "22P02";
      throw err;
    }
    return baseDb.query(sql, params);
  };
  const db = {
    ...baseDb,
    query: guardedQuery,
    withSalonLock: async (salonId, fn) => baseDb.withSalonLock(salonId, () => fn({ query: guardedQuery })),
  };
  const pg22p02 = () => {
    const err = new Error('invalid input syntax for type uuid: "not-a-uuid"');
    err.code = "22P02";
    return err;
  };
  const app = createApp({
    config: cfg,
    db,
    sloganAi: { draftSlogan: async () => ({ slogan: "Glow", provider: "gemini", warning: null }) },
    sheetsSync: { getHealthStatus: () => ({ lastSyncAt: null, lastSyncError: null }), flushQueue: async () => ({ flushed: 0 }) },
    campaignWorker: {
      approveCampaign: async (id) => {
        if (id === "not-a-uuid") throw pg22p02();
        throw new Error("should not reach worker");
      },
      resolveUnknownDispatch: async ({ dispatchId }) => {
        if (dispatchId === "not-a-uuid") throw pg22p02();
        throw new Error("should not reach worker");
      },
    },
    webhookHandler: { handleWebhookPayload: async () => ({ statuses: [], messages: [] }) },
  });

  const server = await new Promise((resolve) => {
    const s = app.listen(0, () => resolve(s));
  });
  const base = `http://127.0.0.1:${server.address().port}`;
  const basicAuth = "Basic " + Buffer.from("admin:super-secret-password-123").toString("base64");
  const mutHeaders = {
    Authorization: basicAuth,
    "Content-Type": "application/json",
    "X-Requested-With": "fetch",
    Origin: "https://panel.example.com",
    "x-forwarded-proto": "https, http",
  };

  try {
    // F-06: comma-separated x-forwarded-proto starting with https should succeed
    assert.equal(loadConfig({ ...cfg, ADMIN_USER: "admin", ADMIN_PASSWORD: "super-secret-password-123", APP_SECRET: "s", VERIFY_TOKEN: "v", DATABASE_URL: "postgres://localhost/x", PHONE_NUMBER_ID: "1", ACCESS_TOKEN: "t", GOOGLE_SHEET_ID: "g", SHEET_NAME_COL: "Name", SHEET_PHONE_COL: "Phone", CRON_SECRET: "c" }).host, "0.0.0.0");
    assert.equal(loadConfig({ ...cfg, HOST: "127.0.0.1", ADMIN_USER: "admin", ADMIN_PASSWORD: "super-secret-password-123", APP_SECRET: "s", VERIFY_TOKEN: "v", DATABASE_URL: "postgres://localhost/x", PHONE_NUMBER_ID: "1", ACCESS_TOKEN: "t", GOOGLE_SHEET_ID: "g", SHEET_NAME_COL: "Name", SHEET_PHONE_COL: "Phone", CRON_SECRET: "c" }).host, "127.0.0.1");
    const panelRes = await fetch(`${base}/`, {
      headers: { Authorization: basicAuth, "x-forwarded-proto": "https, http" },
    });
    assert.equal(panelRes.status, 200);

    // F-03: float and zero/out-of-range integer bounds rejected with 400
    const floatRes = await fetch(`${base}/api/campaigns`, {
      method: "POST",
      headers: mutHeaders,
      body: JSON.stringify({ name: "Float Test", dailyLimit: 10.5 }),
    });
    assert.equal(floatRes.status, 400);

    const zeroRes = await fetch(`${base}/api/campaigns`, {
      method: "POST",
      headers: mutHeaders,
      body: JSON.stringify({ name: "Zero Test", dailyLimit: 0 }),
    });
    assert.equal(zeroRes.status, 400);

    // F-04: malformed UUID params rejected with 400 before hitting Postgres
    const badCampPut = await fetch(`${base}/api/campaigns/not-a-uuid`, {
      method: "PUT",
      headers: mutHeaders,
      body: JSON.stringify({ name: "X", dailyLimit: 10, cooldownDays: 14, pilotMode: true }),
    });
    assert.equal(badCampPut.status, 400);

    const badApprove = await fetch(`${base}/api/campaigns/not-a-uuid/approve`, {
      method: "POST",
      headers: mutHeaders,
      body: JSON.stringify({}),
    });
    assert.equal(badApprove.status, 400);

    const badPosterImg = await fetch(`${base}/api/posters/not-a-uuid/image`, {
      headers: { Authorization: basicAuth, "x-forwarded-proto": "https" },
    });
    assert.equal(badPosterImg.status, 400);

    const badResolve = await fetch(`${base}/api/dispatches/not-a-uuid/resolve`, {
      method: "POST",
      headers: mutHeaders,
      body: JSON.stringify({ note: "ok" }),
    });
    assert.equal(badResolve.status, 400);
  } finally {
    await new Promise((resolve) => server.close(resolve));
  }
});
