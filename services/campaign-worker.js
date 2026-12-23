"use strict";

const { getIstDateParts, getIstTodayIso, isWithinIstWindow, maskPhone, logEvent } = require("./config");
const { FATAL_ACCOUNT_OUTAGE_ERRORS, sanitizeTemplateParam } = require("./meta-api");
const { normalizeIndianMobileE164 } = require("./sheets-sync");
const { selectPosterForDispatch, summarizePosterWeighting } = require("./poster-optimizer");

const MEDIA_REFRESH_MAX_AGE_MS = 25 * 24 * 60 * 60 * 1000; // Refresh before Meta's 30-day TTL
const STALE_SENDING_MS = 5 * 60 * 1000; // Quarantine SENDING -> SENDING_UNKNOWN after 5 min
const TEST_SEND_MAX_PER_HOUR = 10;
const UNVERIFIED_GRAPH_CODES = Object.freeze(new Set(["GRAPH_API_UNREACHABLE", "NO_WABA_ID"]));
const ALLOWED_STATUS_TRANSITIONS = Object.freeze({
  PAUSED: Object.freeze(["ACTIVE"]),
  ACTIVE: Object.freeze(["PAUSED"]),
  COMPLETED: Object.freeze(["ACTIVE"]),
  ARCHIVED: Object.freeze(["DRAFT", "ACTIVE", "PAUSED"]),
});
const QUEUE_PREVIEW_LIMIT = 15;
const CIRCUIT_BREAKER_DAILY_OPT_OUT_THRESHOLD = 3;
const CIRCUIT_BREAKER_MIN_ATTEMPTS = 5;
const CIRCUIT_BREAKER_FAIL_RATIO = 0.25;

class CampaignLifecycleError extends Error {
  constructor(message, statusCode = 400, blockers = null) {
    super(message);
    this.name = "CampaignLifecycleError";
    this.statusCode = statusCode;
    if (blockers) this.blockers = blockers;
  }
}

function createCampaignWorker({ config, db, metaApi, sheetsSync, rngFn = Math.random }) {
  async function setCampaignStatus({ campaignId, status, pauseReason = null, queryable = db, nowMs = Date.now() }) {
    const allowedFrom = ALLOWED_STATUS_TRANSITIONS[status];
    if (!allowedFrom) {
      throw new CampaignLifecycleError(`Invalid campaign status transition target: ${status}`, 400);
    }

    const nowIso = new Date(nowMs).toISOString();
    let res;
    try {
      res = await queryable.query(
        `UPDATE campaigns
         SET status = $3,
             pause_reason = $4,
             pause_alert_sent_at = CASE WHEN $3 = 'ACTIVE' THEN NULL ELSE pause_alert_sent_at END,
             circuit_reset_at = CASE WHEN $3 = 'ACTIVE' THEN $6::timestamptz ELSE circuit_reset_at END,
             completed_at = CASE WHEN $3 = 'COMPLETED' THEN $6::timestamptz ELSE completed_at END,
             updated_at = NOW()
         WHERE salon_id = $1 AND id = $2 AND status = ANY($5::text[])
         RETURNING *`,
        [config.salonId, campaignId, status, status === "PAUSED" ? pauseReason : null, allowedFrom, nowIso]
      );
    } catch (err) {
      if (err.code === "23505") {
        throw new CampaignLifecycleError(
          "Another campaign is already ACTIVE for this salon. Archive or complete it first.",
          409
        );
      }
      throw err;
    }

    if (!res.rows || res.rows.length === 0) {
      const existingRes = await queryable.query(
        `SELECT status FROM campaigns WHERE salon_id = $1 AND id = $2`,
        [config.salonId, campaignId]
      );
      const existing = existingRes.rows?.[0];
      if (!existing) {
        throw new CampaignLifecycleError("Campaign not found", 404);
      }
      throw new CampaignLifecycleError(
        `Invalid campaign transition from ${existing.status} to ${status}`,
        409
      );
    }

    logEvent("info", "campaign_status_changed", {
      salonId: config.salonId,
      campaignId,
      status,
      pauseReason,
    });
    return res.rows[0];
  }

  async function tripCircuitBreaker({ campaignId, reason, errorCode = null, dedupKey, payload = {}, nowMs = Date.now() }) {
    try {
      await setCampaignStatus({
        campaignId,
        status: "PAUSED",
        pauseReason: reason,
        nowMs,
      });
    } catch (err) {
      if (err instanceof CampaignLifecycleError && err.statusCode === 409) {
        return { tripped: false, alreadyChanged: true };
      }
      throw err;
    }
    await notifyOwnerOnPause({
      campaignId,
      reason,
      errorCode,
      nowMs,
    });
    if (dedupKey) {
      await recordEvent("CIRCUIT_TRIP", dedupKey, payload);
    }
    return { tripped: true };
  }

  async function evaluateRollingCircuitBreaker(campaignId, nowMs = Date.now()) {
    if (!campaignId) return { tripped: false };
    const todayIst = getIstTodayIso(nowMs);
    const campRes = await db.query(
      `SELECT status, circuit_reset_at
       FROM campaigns
       WHERE salon_id = $1 AND id = $2`,
      [config.salonId, campaignId]
    );
    const camp = campRes.rows?.[0];
    if (!camp || camp.status !== "ACTIVE") {
      return { tripped: false };
    }
    const resetCutoffIso = camp.circuit_reset_at ? new Date(camp.circuit_reset_at).toISOString() : null;

    const statsRes = await db.query(
      `SELECT
         COUNT(*)::int AS attempts,
         COUNT(*) FILTER (WHERE status = 'FAILED' AND COALESCE(meta_error_detail, '') != 'OPTED_OUT_PRE_SEND')::int AS hard_fails,
         COUNT(*) FILTER (WHERE reply_class = 'OPTED_OUT')::int AS opt_outs
       FROM campaign_dispatches
       WHERE salon_id = $1
         AND campaign_id = $2
         AND ist_send_date = $3
         AND ($4::timestamptz IS NULL OR created_at >= $4::timestamptz)`,
      [config.salonId, campaignId, todayIst, resetCutoffIso]
    );
    const row = statsRes.rows?.[0];
    if (!row) return { tripped: false };

    const attempts = Number(row.attempts || 0);
    const hardFails = Number(row.hard_fails || 0);
    const optOuts = Number(row.opt_outs || 0);

    let tripReason = null;
    if (optOuts >= CIRCUIT_BREAKER_DAILY_OPT_OUT_THRESHOLD) {
      tripReason = `Circuit breaker: ${optOuts} explicit STOP opt-outs today (threshold ${CIRCUIT_BREAKER_DAILY_OPT_OUT_THRESHOLD})`;
    } else if (attempts >= CIRCUIT_BREAKER_MIN_ATTEMPTS && hardFails / attempts >= CIRCUIT_BREAKER_FAIL_RATIO) {
      tripReason = `Circuit breaker: ${hardFails}/${attempts} (${Math.round((hardFails / attempts) * 100)}%) non-131049 failures today`;
    }

    if (!tripReason) return { tripped: false };
    return tripCircuitBreaker({
      campaignId,
      reason: tripReason,
      errorCode: null,
      dedupKey: `circuit:rolling:${campaignId}:${todayIst}:${optOuts}:${hardFails}`,
      payload: { campaignId, tripReason, attempts, hardFails, optOuts },
      nowMs,
    });
  }

  async function recordEvent(eventType, dedupKey, payload, { wamid = null, customerPhone = null } = {}) {
    await db.query(
      `INSERT INTO campaign_events (salon_id, dedup_key, event_type, wamid, customer_phone, payload)
       VALUES ($1, $2, $3, $4, $5, $6)
       ON CONFLICT (salon_id, dedup_key) DO NOTHING`,
      [config.salonId, dedupKey, eventType, wamid, customerPhone, JSON.stringify(payload || {})]
    );
  }

  /**
   * Non-circular automatic pause alerting (EXP-D / D5).
   * - Atomic pause_alert_sent_at claim guarantees at most 1 alert per active pause cycle.
   * - Account/billing outages [10,190,131031,131042] emit CRITICAL Cloud Logging only (never circular WhatsApp).
   * - Other auto-pauses send salon_campaign_alert_v1 and release claim if sendAlertTemplate returns !ok or throws.
   */
  async function notifyOwnerOnPause({ campaignId, reason, errorCode = null, nowMs = Date.now() }) {
    if (!campaignId) return { skipped: "NO_CAMPAIGN_ID" };
    const claimRes = await db.query(
      `UPDATE campaigns
       SET pause_alert_sent_at = NOW()
       WHERE salon_id = $1 AND id = $2 AND pause_alert_sent_at IS NULL
       RETURNING id, name`,
      [config.salonId, campaignId]
    );
    const claimed = claimRes.rows?.[0];
    if (!claimed) {
      return { skipped: "ALREADY_SENT" };
    }

    const codeNum = Number(errorCode) || null;
    if (codeNum && FATAL_ACCOUNT_OUTAGE_ERRORS.has(codeNum)) {
      logEvent("critical", "owner_alert_out_of_band_required", {
        salonId: config.salonId,
        campaignId,
        campaignName: claimed.name,
        errorCode: codeNum,
        reason,
      });
      return { ok: true, mode: "critical_log_only", errorCode: codeNum };
    }

    if (!config.ownerWhatsappPhone) {
      logEvent("warn", "owner_pause_alert_skipped_no_phone", {
        salonId: config.salonId,
        campaignId,
        errorCode: codeNum,
      });
      return { skipped: "NO_OWNER_PHONE" };
    }

    async function releaseClaim() {
      await db.query(
        `UPDATE campaigns SET pause_alert_sent_at = NULL WHERE salon_id = $1 AND id = $2`,
        [config.salonId, campaignId]
      );
    }

    const parts = getIstDateParts(0, nowMs);
    const timeIst = `${parts.iso} ${String(parts.hour).padStart(2, "0")}:${String(parts.minute).padStart(2, "0")} IST`;
    try {
      const alertRes = await metaApi.sendAlertTemplate({
        to: config.ownerWhatsappPhone,
        campaignName: claimed.name,
        reason,
        errorCode: codeNum || "PAUSED",
        timeIst,
      });
      if (!alertRes || !alertRes.ok) {
        await releaseClaim();
        logEvent("warn", "owner_pause_alert_failed", {
          salonId: config.salonId,
          campaignId,
          errorCode: alertRes?.errorCode || null,
          error: alertRes?.errorMessage || "Alert template send failed",
        });
        return { ok: false, errorCode: alertRes?.errorCode || null };
      }
      logEvent("info", "owner_pause_alert_sent", {
        salonId: config.salonId,
        campaignId,
        wamid: alertRes.wamid,
      });
      return { ok: true, mode: "whatsapp_utility", wamid: alertRes.wamid };
    } catch (err) {
      await releaseClaim();
      logEvent("warn", "owner_pause_alert_failed", {
        salonId: config.salonId,
        campaignId,
        error: err.message,
      });
      return { ok: false, error: err.message };
    }
  }

  /**
   * EXP-4: Ensures a poster has a fresh Meta media_id (auto re-uploads from Postgres BYTEA if null or > 25 days old).
   */
  async function ensureFreshMediaId(posterId, nowMs = Date.now()) {
    const metaRes = await db.query(
      `SELECT id, slot_index, mime_type, meta_media_id, media_uploaded_at
       FROM campaign_posters
       WHERE salon_id = $1 AND id = $2`,
      [config.salonId, posterId]
    );
    const poster = metaRes.rows?.[0];
    if (!poster) {
      throw new CampaignLifecycleError("Poster not found", 404);
    }

    const uploadedAtMs = poster.media_uploaded_at ? new Date(poster.media_uploaded_at).getTime() : 0;
    const isFresh = Boolean(poster.meta_media_id) && uploadedAtMs > 0 && nowMs - uploadedAtMs < MEDIA_REFRESH_MAX_AGE_MS;

    if (isFresh) {
      return { mediaId: poster.meta_media_id, refreshed: false };
    }

    // Fetch BYTEA only when an upload/refresh is actually required
    const bytesRes = await db.query(
      `SELECT image_bytes FROM campaign_posters WHERE salon_id = $1 AND id = $2`,
      [config.salonId, posterId]
    );
    const imageBytes = bytesRes.rows?.[0]?.image_bytes;
    if (!imageBytes || imageBytes.length === 0) {
      throw new CampaignLifecycleError(`Poster #${poster.slot_index} image bytes missing`, 500);
    }

    const ext = poster.mime_type === "image/png" ? "png" : "jpg";
    const uploaded = await metaApi.uploadPosterMedia({
      buffer: imageBytes,
      mimeType: poster.mime_type,
      filename: `poster-${poster.slot_index}.${ext}`,
    });

    await db.query(
      `UPDATE campaign_posters
       SET meta_media_id = $3, media_uploaded_at = $4
       WHERE salon_id = $1 AND id = $2`,
      [config.salonId, posterId, uploaded.mediaId, new Date(nowMs).toISOString()]
    );

    logEvent("info", "poster_media_refreshed", {
      salonId: config.salonId,
      posterId,
      slotIndex: poster.slot_index,
      mediaId: uploaded.mediaId,
    });
    return { mediaId: uploaded.mediaId, refreshed: true };
  }

  async function hasRecentDeliveryProof(sinceIso) {
    const proofRes = await db.query(
      `SELECT EXISTS (
         SELECT 1 FROM campaign_dispatches
         WHERE salon_id = $1 AND created_at > $2 AND status IN ('DELIVERED', 'READ')
         UNION ALL
         SELECT 1 FROM campaign_test_sends
         WHERE salon_id = $1 AND created_at > $2 AND status IN ('DELIVERED', 'READ')
       ) AS cleared`,
      [config.salonId, sinceIso]
    );
    return proofRes.rows?.[0]?.cleared === true;
  }

  /**
   * Fresh Postgres-backed account outage blocker check (EXP-A / D2).
   * Clears ONLY when a newer send attempt (created_at > blocker.created_at) achieves DELIVERED or READ.
   */
  async function getObservedBlocker(nowMs = Date.now()) {
    const cutoffIso = new Date(nowMs - 24 * 60 * 60 * 1000).toISOString();
    const blockerRes = await db.query(
      `SELECT source, id, status, meta_error_code, meta_error_detail, created_at
       FROM (
         SELECT 'dispatch' AS source, id, status, meta_error_code, meta_error_detail, created_at
         FROM campaign_dispatches
         WHERE salon_id = $1
           AND status = 'FAILED'
           AND meta_error_code IN (10, 190, 131031, 131042)
           AND created_at > $2::timestamptz
         UNION ALL
         SELECT 'test_send' AS source, id, status, meta_error_code, meta_error_detail, created_at
         FROM campaign_test_sends
         WHERE salon_id = $1
           AND status = 'FAILED'
           AND meta_error_code IN (10, 190, 131031, 131042)
           AND created_at > $2::timestamptz
       ) blockers
       ORDER BY created_at DESC
       LIMIT 1`,
      [config.salonId, cutoffIso]
    );
    const blocker = blockerRes.rows?.[0];
    if (!blocker) return null;

    if (await hasRecentDeliveryProof(blocker.created_at)) {
      return null;
    }

    return {
      code: Number(blocker.meta_error_code),
      detail: blocker.meta_error_detail || null,
      source: blocker.source,
      detectedAt: blocker.created_at,
    };
  }

  /**
   * Merge cached Meta Graph health with live Postgres observedBlocker and compute blockers + warnings.
   */
  async function getMetaHealth({ forceRefresh = false, nowMs = Date.now() } = {}) {
    const [graph, observedBlocker] = await Promise.all([
      typeof metaApi?.getMetaHealth === "function"
        ? metaApi.getMetaHealth({ forceRefresh })
        : Promise.resolve({
            graphReachable: false,
            graphError: { code: null, message: "Meta health inspection unavailable" },
            wabaIdConfigured: Boolean(config.wabaId),
            checkedAt: new Date().toISOString(),
            cached: false,
            cooldownSkipped: false,
            phone: null,
            waba: null,
            templates: {
              marketing: { name: config.marketingTemplateName, language: config.marketingTemplateLocale, status: "UNKNOWN" },
              ownerDigest: { name: config.ownerDigestTemplateName, language: config.ownerDigestTemplateLocale, status: "UNKNOWN" },
              alert: { name: config.alertTemplateName || "salon_campaign_alert_v1", language: config.alertTemplateLocale || "en", status: "UNKNOWN" },
            },
          }),
      getObservedBlocker(nowMs),
    ]);

    const blockers = [];
    const warnings = [];

    if (observedBlocker) {
      blockers.push({
        code: `OBSERVED_${observedBlocker.code}`,
        metaErrorCode: observedBlocker.code,
        hard: true,
        message:
          observedBlocker.code === 131042
            ? "Meta Business billing/eligibility error (131042) observed within 24h: configure payment in Meta Business Suite and verify a test message reaches DELIVERED."
            : `Meta account blocker (Error ${observedBlocker.code}) observed within 24h: ${observedBlocker.detail || "check Meta credentials/permissions"}.`,
      });
    }

    if (graph.phone) {
      const phoneStatus = String(graph.phone?.status || "").toUpperCase();
      if (phoneStatus && phoneStatus !== "CONNECTED") {
        blockers.push({
          code: `PHONE_STATUS_${phoneStatus}`,
          hard: true,
          message: `WhatsApp Phone status is ${phoneStatus} (expected CONNECTED).`,
        });
      }
      if (graph.phone?.qualityRating === "RED") {
        blockers.push({
          code: "PHONE_QUALITY_RED",
          hard: true,
          message: "WhatsApp Phone quality rating is RED.",
        });
      } else if (graph.phone?.qualityRating === "YELLOW") {
        warnings.push({
          code: "PHONE_QUALITY_YELLOW",
          message: "WhatsApp Phone quality rating is YELLOW.",
        });
      }

      const phoneHealthStatus = String(graph.phone?.healthStatus || "").toUpperCase();
      const phoneNameStatus = String(graph.phone?.nameStatus || "").toUpperCase();
      const isLimitedHealth = phoneHealthStatus === "LIMITED";
      const isUnapprovedName =
        Boolean(phoneNameStatus) && phoneNameStatus !== "UNKNOWN" && phoneNameStatus !== "APPROVED";

      if (phoneHealthStatus === "BLOCKED") {
        blockers.push({
          code: "PHONE_HEALTH_BLOCKED",
          hard: true,
          message: "WhatsApp Phone health_status is BLOCKED; Meta is currently rejecting sends from this number.",
        });
      } else if (isLimitedHealth || isUnapprovedName) {
        const proofCutoffIso = new Date(nowMs - 24 * 60 * 60 * 1000).toISOString();
        const hasProof = await hasRecentDeliveryProof(proofCutoffIso);
        const detail = `Phone health=${phoneHealthStatus || "UNKNOWN"}, display name=${phoneNameStatus || "UNKNOWN"}`;
        if (hasProof) {
          warnings.push({
            code: "PHONE_LIMITED_VERIFIED",
            message: `${detail} — recent DELIVERED/READ proof verified within 24h.`,
          });
        } else {
          blockers.push({
            code: "PHONE_LIMITED_NO_DELIVERY_PROOF",
            hard: true,
            message: `${detail}; send a test preview and confirm DELIVERED status within 24h before approving.`,
          });
        }
      }
    }

    if (!graph.wabaIdConfigured) {
      if (graph.graphReachable) {
        blockers.push({
          code: "NO_WABA_ID",
          hard: false,
          message: "WABA_ID is not configured; marketing template approval cannot be verified.",
        });
      }
    } else {
      if (graph.waba) {
        const wabaStatus = String(graph.waba?.accountReviewStatus || "").toUpperCase();
        if (wabaStatus && wabaStatus !== "APPROVED") {
          blockers.push({
            code: `WABA_REVIEW_${wabaStatus}`,
            hard: true,
            message: `WhatsApp Business Account review status is ${wabaStatus} (expected APPROVED).`,
          });
        }
      }
      const mktStatus = String(graph.templates?.marketing?.status || "").toUpperCase();
      if (mktStatus && mktStatus !== "UNKNOWN" && mktStatus !== "APPROVED") {
        blockers.push({
          code: `MARKETING_TEMPLATE_${mktStatus}`,
          hard: true,
          message: `Marketing template '${graph.templates?.marketing?.name}' (${graph.templates?.marketing?.language}) status is ${mktStatus}.`,
        });
      } else if (graph.graphReachable && (!mktStatus || mktStatus === "UNKNOWN")) {
        blockers.push({
          code: `MARKETING_TEMPLATE_${mktStatus || "UNKNOWN"}`,
          hard: true,
          message: `Marketing template '${graph.templates?.marketing?.name}' (${graph.templates?.marketing?.language}) status is ${mktStatus || "UNKNOWN"}.`,
        });
      }
      const digestStatus = String(graph.templates?.ownerDigest?.status || "").toUpperCase();
      if (digestStatus && digestStatus !== "UNKNOWN" && digestStatus !== "APPROVED") {
        warnings.push({
          code: `OWNER_DIGEST_TEMPLATE_${digestStatus}`,
          message: `Owner digest template '${graph.templates?.ownerDigest?.name}' is ${digestStatus}.`,
        });
      }
      const alertStatus = String(graph.templates?.alert?.status || "").toUpperCase();
      if (alertStatus && alertStatus !== "UNKNOWN" && alertStatus !== "APPROVED") {
        warnings.push({
          code: `ALERT_TEMPLATE_${alertStatus}`,
          message: `Owner pause alert template '${graph.templates?.alert?.name}' is ${alertStatus}.`,
        });
      }
    }

    if (!graph.graphReachable) {
      const graphCode = Number(graph.graphError?.code) || null;
      const isHardAuthOrOutage =
        Boolean(graphCode) &&
        (FATAL_ACCOUNT_OUTAGE_ERRORS.has(graphCode) || graphCode === 401 || graphCode === 403);
      blockers.push(
        isHardAuthOrOutage
          ? {
              code: graphCode === 190 || graphCode === 401 ? "META_AUTH_INVALID" : "META_PERMISSION_OR_OUTAGE",
              metaErrorCode: graphCode,
              hard: true,
              message: `Meta Graph auth/account error (${graphCode}): ${graph.graphError?.message || "Credential or permission check failed"}.`,
            }
          : {
              code: "GRAPH_API_UNREACHABLE",
              hard: false,
              message: `Meta Graph API check failed: ${graph.graphError?.message || "Unreachable"}.`,
            }
      );
    }

    return {
      ...graph,
      marketingApiMode: config.metaMarketingApiMode || "standard",
      observedBlocker,
      blockers,
      warnings,
      readyToLaunch: blockers.length === 0,
    };
  }

  /**
   * 1-Click Approve: runs Pre-Flight Meta health gate (D8 fail-closed by default), validates all 4 posters
   * + Meta 132018 slogans, uploads/verifies media_ids, and atomically transitions DRAFT -> ACTIVE.
   */
  async function approveCampaign(campaignId, optionsOrNowMs = Date.now()) {
    const opts =
      typeof optionsOrNowMs === "number"
        ? { nowMs: optionsOrNowMs, forceApprove: false }
        : {
            nowMs: optionsOrNowMs?.nowMs ?? Date.now(),
            forceApprove: Boolean(optionsOrNowMs?.forceApprove),
          };

    const campRes = await db.query(
      `SELECT * FROM campaigns WHERE salon_id = $1 AND id = $2`,
      [config.salonId, campaignId]
    );
    const campaign = campRes.rows?.[0];
    if (!campaign) throw new CampaignLifecycleError("Campaign not found", 404);
    if (campaign.status !== "DRAFT") {
      throw new CampaignLifecycleError(
        `Campaign is ${campaign.status}; only DRAFT campaigns can be approved`,
        409
      );
    }

    const health = await getMetaHealth({ nowMs: opts.nowMs });
    const hardBlockers = health.blockers.filter((b) => !UNVERIFIED_GRAPH_CODES.has(b.code));
    const unverifiedBlockers = health.blockers.filter((b) => UNVERIFIED_GRAPH_CODES.has(b.code));
    if (hardBlockers.length > 0) {
      throw new CampaignLifecycleError(
        hardBlockers.map((b) => b.message).join(" | "),
        409,
        health.blockers
      );
    }
    if (unverifiedBlockers.length > 0 && !opts.forceApprove) {
      throw new CampaignLifecycleError(
        unverifiedBlockers.map((b) => b.message).join(" | "),
        409,
        health.blockers
      );
    }
    if (unverifiedBlockers.length > 0 && opts.forceApprove) {
      logEvent("warn", "campaign_approve_forced_unverified_graph", {
        salonId: config.salonId,
        campaignId,
        unverifiedCodes: unverifiedBlockers.map((b) => b.code),
      });
    }

    const noEligibleMsg =
      "No eligible consented contacts ready for dispatch; mark Campaign_Eligible = YES in Google Sheets and sync first.";
    const throwNoEligible = () => {
      throw new CampaignLifecycleError(noEligibleMsg, 409, [
        { code: "NO_ELIGIBLE_CONTACTS", hard: true, message: noEligibleMsg },
      ]);
    };

    const cooldownCutoffIso = new Date(
      opts.nowMs - Number(campaign.cooldown_days || 14) * 24 * 60 * 60 * 1000
    ).toISOString();
    const eligiblePreview = await fetchEligibleContacts(db, {
      campaign,
      cooldownCutoffIso,
      limit: 1,
    });
    if (eligiblePreview.length === 0) {
      throwNoEligible();
    }

    const postersRes = await db.query(
      `SELECT id, slot_index, slogan FROM campaign_posters
       WHERE salon_id = $1 AND campaign_id = $2
       ORDER BY slot_index ASC`,
      [config.salonId, campaignId]
    );
    const posters = postersRes.rows || [];
    if (posters.length !== 4) {
      throw new CampaignLifecycleError(
        `All 4 posters must be uploaded before approving (currently ${posters.length}/4)`,
        400
      );
    }

    for (const p of posters) {
      const clean = sanitizeTemplateParam(p.slogan, {
        maxLength: 160,
        fieldName: `Poster #${p.slot_index} slogan`,
      });
      await db.query(
        `UPDATE campaign_posters SET slogan = $3 WHERE salon_id = $1 AND id = $2`,
        [config.salonId, p.id, clean]
      );
      await ensureFreshMediaId(p.id, opts.nowMs);
    }

    try {
      const approveFn = async (client) => {
        const liveCampRes = await client.query(
          `SELECT * FROM campaigns WHERE salon_id = $1 AND id = $2`,
          [config.salonId, campaignId]
        );
        const liveCampaign = liveCampRes.rows?.[0];
        if (!liveCampaign || liveCampaign.status !== "DRAFT") {
          throw new CampaignLifecycleError("Campaign was already approved or modified", 409);
        }
        const liveCooldownIso = new Date(
          opts.nowMs - Number(liveCampaign.cooldown_days || 14) * 24 * 60 * 60 * 1000
        ).toISOString();
        const liveEligible = await fetchEligibleContacts(client, {
          campaign: liveCampaign,
          cooldownCutoffIso: liveCooldownIso,
          limit: 1,
        });
        if (liveEligible.length === 0) {
          throwNoEligible();
        }
        const recheckPostersRes = await client.query(
          `SELECT id, slot_index, slogan, meta_media_id FROM campaign_posters
           WHERE salon_id = $1 AND campaign_id = $2
           ORDER BY slot_index ASC`,
          [config.salonId, campaignId]
        );
        const rechecked = recheckPostersRes.rows || posters;
        if (rechecked.length !== 4) {
          throw new CampaignLifecycleError(
            `All 4 posters must be uploaded before approving (currently ${rechecked.length}/4)`,
            400
          );
        }
        for (const rp of rechecked) {
          sanitizeTemplateParam(rp.slogan, {
            maxLength: 160,
            fieldName: `Poster #${rp.slot_index} slogan`,
          });
          if (!rp.meta_media_id && typeof metaApi?.uploadPosterMedia === "function") {
            throw new CampaignLifecycleError(
              `Poster #${rp.slot_index} was modified during approval; please retry Approve.`,
              409
            );
          }
        }
        const updated = await client.query(
          `UPDATE campaigns
           SET status = 'ACTIVE',
               approved_at = NOW(),
               pause_reason = NULL,
               pause_alert_sent_at = NULL,
               updated_at = NOW()
           WHERE salon_id = $1 AND id = $2 AND status = 'DRAFT'
           RETURNING *`,
          [config.salonId, campaignId]
        );
        if (!updated.rows || updated.rows.length === 0) {
          throw new CampaignLifecycleError("Campaign was already approved or modified", 409);
        }
        return updated.rows[0];
      };
      const approvedRow =
        typeof db.withSalonLock === "function"
          ? await db.withSalonLock(config.salonId, approveFn)
          : await approveFn(db);
      logEvent("info", "campaign_approved", { salonId: config.salonId, campaignId });
      return approvedRow;
    } catch (err) {
      if (err.code === "23505") {
        throw new CampaignLifecycleError(
          "Another campaign is already ACTIVE for this salon. Archive or complete it first.",
          409
        );
      }
      throw err;
    }
  }

  /**
   * Crash-safety stale reaper: rows stuck in SENDING > 5 min without wamid become SENDING_UNKNOWN
   * across both campaign_dispatches and campaign_test_sends.
   */
  async function reapStaleSendingDispatches(nowMs = Date.now()) {
    const cutoffIso = new Date(nowMs - STALE_SENDING_MS).toISOString();
    const res = await db.query(
      `UPDATE campaign_dispatches
       SET status = 'SENDING_UNKNOWN',
           meta_error_detail = COALESCE(meta_error_detail, 'Worker crashed or timed out before Meta ACK'),
           updated_at = NOW()
       WHERE salon_id = $1
         AND status = 'SENDING'
         AND wamid IS NULL
         AND sending_started_at < $2
       RETURNING id, customer_phone`,
      [config.salonId, cutoffIso]
    );
    const rows = res.rows || [];
    for (const r of rows) {
      logEvent("warn", "dispatch_quarantined_sending_unknown", {
        salonId: config.salonId,
        dispatchId: r.id,
        maskedPhone: maskPhone(r.customer_phone),
      });
      if (sheetsSync) await sheetsSync.enqueueSync(r.customer_phone);
    }

    const testRes = await db.query(
      `UPDATE campaign_test_sends
       SET status = 'SENDING_UNKNOWN',
           meta_error_detail = COALESCE(meta_error_detail, 'Worker crashed or timed out before Meta ACK'),
           updated_at = NOW()
       WHERE salon_id = $1
         AND status = 'SENDING'
         AND wamid IS NULL
         AND sending_started_at < $2
       RETURNING id, recipient_phone`,
      [config.salonId, cutoffIso]
    );
    const testRows = testRes.rows || [];
    for (const tr of testRows) {
      logEvent("warn", "test_send_quarantined_sending_unknown", {
        salonId: config.salonId,
        testSendId: tr.id,
        maskedPhone: maskPhone(tr.recipient_phone),
      });
    }

    return rows.length + testRows.length;
  }

  async function resolveUnknownDispatch({ dispatchId, note = "Verified manually by operator" }) {
    const res = await db.query(
      `UPDATE campaign_dispatches
       SET status = 'RESOLVED_MANUAL',
           resolved_note = $3,
           updated_at = NOW()
       WHERE salon_id = $1 AND id = $2 AND status = 'SENDING_UNKNOWN'
       RETURNING *`,
      [config.salonId, dispatchId, String(note).slice(0, 300)]
    );
    const row = res.rows?.[0];
    if (!row) {
      throw new CampaignLifecycleError("Dispatch not found or not in SENDING_UNKNOWN state", 404);
    }
    await recordEvent("MANUAL_RESOLVE", `resolve:${dispatchId}:${Date.now()}`, {
      dispatchId,
      note,
    }, { customerPhone: row.customer_phone });
    if (sheetsSync) await sheetsSync.enqueueSync(row.customer_phone);
    return row;
  }

  async function fetchEligibleContacts(queryable, { campaign, cooldownCutoffIso, limit }) {
    const res = await queryable.query(
      `SELECT c.phone_e164, c.display_name
       FROM campaign_contacts c
       WHERE c.salon_id = $1
         AND c.eligibility_status = 'ELIGIBLE'
         AND c.opted_out = FALSE
         AND c.consent_recorded_at IS NOT NULL
         AND ($2::boolean = FALSE OR c.sheet_eligible = TRUE)
         AND (c.last_contacted_at IS NULL OR c.last_contacted_at < $3::timestamptz)
         AND NOT EXISTS (
           SELECT 1 FROM campaign_dispatches d
           WHERE d.campaign_id = $4 AND d.customer_phone = c.phone_e164
         )
       ORDER BY c.last_contacted_at ASC NULLS FIRST, c.created_at ASC
       LIMIT $5`,
      [config.salonId, Boolean(campaign.pilot_mode), cooldownCutoffIso, campaign.id, limit]
    );
    return res.rows || [];
  }

  async function fetchPosterDispatchStats(queryable, campaignId) {
    const statsRes = await queryable.query(
      `SELECT poster_id,
              COUNT(*) FILTER (WHERE status IN ('DELIVERED', 'READ'))::int AS delivered,
              COUNT(*) FILTER (WHERE status IN ('DELIVERED', 'READ') AND reply_class = 'LEAD_GENERATED')::int AS leads
       FROM campaign_dispatches
       WHERE salon_id = $1 AND campaign_id = $2
       GROUP BY poster_id`,
      [config.salonId, campaignId]
    );
    return statsRes.rows || [];
  }

  /**
   * Read-only Next Dispatch Queue Preview (EXP-E / D6): next up to 15 eligible consented contacts + projected poster slots.
   */
  async function getNextDispatchPreview({ limit = QUEUE_PREVIEW_LIMIT, nowMs = Date.now() } = {}) {
    const boundedLimit = Math.min(Math.max(Number(limit) || QUEUE_PREVIEW_LIMIT, 1), QUEUE_PREVIEW_LIMIT);
    const campRes = await db.query(
      `SELECT id, name, status, pilot_mode, cooldown_days, rotation_cursor
       FROM campaigns
       WHERE salon_id = $1 AND status IN ('ACTIVE','PAUSED','DRAFT')
       ORDER BY CASE status WHEN 'ACTIVE' THEN 0 WHEN 'PAUSED' THEN 1 ELSE 2 END, updated_at DESC
       LIMIT 1`,
      [config.salonId]
    );
    const campaign = campRes.rows?.[0];
    if (!campaign) {
      return { campaignId: null, campaignName: null, campaignStatus: null, items: [] };
    }

    const postersRes = await db.query(
      `SELECT id, slot_index, slogan FROM campaign_posters
       WHERE salon_id = $1 AND campaign_id = $2
       ORDER BY slot_index ASC`,
      [config.salonId, campaign.id]
    );
    const posters = postersRes.rows || [];
    const cooldownCutoffIso = new Date(
      nowMs - Number(campaign.cooldown_days || 14) * 24 * 60 * 60 * 1000
    ).toISOString();

    const contacts = await fetchEligibleContacts(db, {
      campaign,
      cooldownCutoffIso,
      limit: boundedLimit,
    });
    const baseCursor = Number(campaign.rotation_cursor || 0);
    const statsRows = posters.length > 1 ? await fetchPosterDispatchStats(db, campaign.id) : [];
    const weighting = summarizePosterWeighting({
      funnelRows: posters.map((p) => {
        const stat = statsRows.find((r) => String(r.poster_id) === String(p.id));
        return {
          slotIndex: p.slot_index,
          delivered: Number(stat?.delivered || 0),
          leads: Number(stat?.leads || 0),
        };
      }),
      mode: config.posterWeightingMode || "thompson",
      minDelivered: config.posterWeightingMinDelivered || 500,
    });
    const topPoster = weighting.active && weighting.topSlotIndex
      ? posters.find((p) => Number(p.slot_index) === Number(weighting.topSlotIndex)) || posters[0]
      : null;

    const items = contacts.map((contact, idx) => {
      const projectedPoster =
        posters.length > 0
          ? weighting.active && topPoster
            ? topPoster
            : posters[(baseCursor + idx) % posters.length]
          : null;
      return {
        maskedPhone: maskPhone(contact.phone_e164),
        displayName: contact.display_name || "Valued Guest",
        posterSlot: projectedPoster ? projectedPoster.slot_index : null,
        posterSlogan: projectedPoster ? projectedPoster.slogan : null,
        isWeighted: Boolean(weighting.active),
      };
    });

    return {
      campaignId: campaign.id,
      campaignName: campaign.name,
      campaignStatus: campaign.status,
      weighting,
      items,
    };
  }

  /**
   * Staggered IST Drip Tick (POST /internal/dispatch-tick).
   * - Serializes daily quota & persistent rotation_cursor under pg_advisory_xact_lock.
   * - Requires ALL eligibility gates: sheet_eligible, consent_recorded_at IS NOT NULL, opted_out = FALSE, cooldown.
   * - Performs pre-POST opted_out re-check immediately before calling Meta API (Codex Critical #1).
   */
  async function runDispatchTick({ nowMs = Date.now(), ignoreWindow = false } = {}) {
    await reapStaleSendingDispatches(nowMs);
    const todayIst = getIstTodayIso(nowMs);

    const claim = await db.withSalonLock(config.salonId, async (client) => {
      const campRes = await client.query(
        `SELECT * FROM campaigns WHERE salon_id = $1 AND status = 'ACTIVE' LIMIT 1`,
        [config.salonId]
      );
      const campaign = campRes.rows?.[0];
      if (!campaign) {
        return { skipped: "NO_ACTIVE_CAMPAIGN" };
      }

      if (!ignoreWindow && !isWithinIstWindow(campaign.send_start_hour, campaign.send_end_hour, nowMs)) {
        return { skipped: "OUTSIDE_IST_WINDOW", campaignId: campaign.id };
      }

      const countRes = await client.query(
        `SELECT COUNT(*)::int AS cnt
         FROM campaign_dispatches
         WHERE salon_id = $1 AND ist_send_date = $2`,
        [config.salonId, todayIst]
      );
      const todayCount = Number(countRes.rows?.[0]?.cnt || 0);
      if (todayCount >= campaign.daily_limit) {
        return {
          skipped: "DAILY_QUOTA_REACHED",
          campaignId: campaign.id,
          todayCount,
          dailyLimit: campaign.daily_limit,
        };
      }

      const postersRes = await client.query(
        `SELECT id, slot_index, slogan FROM campaign_posters
         WHERE salon_id = $1 AND campaign_id = $2
         ORDER BY slot_index ASC`,
        [config.salonId, campaign.id]
      );
      const posters = postersRes.rows || [];
      if (posters.length === 0) {
        return { skipped: "NO_POSTERS", campaignId: campaign.id };
      }

      const cooldownCutoffIso = new Date(
        nowMs - campaign.cooldown_days * 24 * 60 * 60 * 1000
      ).toISOString();

      const eligibleContacts = await fetchEligibleContacts(client, {
        campaign,
        cooldownCutoffIso,
        limit: 1,
      });
      const contact = eligibleContacts[0];
      if (!contact) {
        const inflightRes = await client.query(
          `SELECT COUNT(*)::int AS cnt FROM campaign_dispatches
           WHERE campaign_id = $1 AND status IN ('QUEUED','SENDING','SENDING_UNKNOWN')`,
          [campaign.id]
        );
        const cooldownRes = await client.query(
          `SELECT COUNT(*)::int AS cnt
           FROM campaign_contacts c
           WHERE c.salon_id = $1
             AND c.eligibility_status = 'ELIGIBLE'
             AND c.opted_out = FALSE
             AND c.consent_recorded_at IS NOT NULL
             AND ($2::boolean = FALSE OR c.sheet_eligible = TRUE)
             AND NOT EXISTS (
               SELECT 1 FROM campaign_dispatches d
               WHERE d.campaign_id = $3 AND d.customer_phone = c.phone_e164
             )`,
          [config.salonId, Boolean(campaign.pilot_mode), campaign.id]
        );
        const cooldownPending = Number(cooldownRes.rows?.[0]?.cnt || 0);
        if (Number(inflightRes.rows?.[0]?.cnt || 0) === 0 && cooldownPending === 0) {
          await setCampaignStatus({
            campaignId: campaign.id,
            status: "COMPLETED",
            queryable: client,
            nowMs,
          });
          return { completed: true, campaignId: campaign.id };
        }
        return {
          skipped: cooldownPending > 0 ? "COOLDOWN_PENDING" : "NO_ELIGIBLE_CONTACTS",
          campaignId: campaign.id,
        };
      }

      // Campaign-level persistent round-robin cursor across days (R3-2 fix),
      // transitioning to Beta-Bernoulli Thompson sampling once delivered >= threshold (TODOS #2).
      const cursor = Number(campaign.rotation_cursor || 0);
      const posterStatsRows =
        posters.length > 1 && (config.posterWeightingMode || "thompson") === "thompson"
          ? await fetchPosterDispatchStats(client, campaign.id)
          : [];
      const selection = selectPosterForDispatch({
        posters,
        statsRows: posterStatsRows,
        rotationCursor: cursor,
        mode: config.posterWeightingMode || "thompson",
        minDelivered: config.posterWeightingMinDelivered || 500,
        rngFn,
      });
      const chosenPoster = selection.poster;

      await client.query(
        `UPDATE campaigns SET rotation_cursor = rotation_cursor + 1, updated_at = NOW() WHERE id = $1`,
        [campaign.id]
      );

      const dispRes = await client.query(
        `INSERT INTO campaign_dispatches (
           salon_id, campaign_id, poster_id, customer_phone, ist_send_date, status, sending_started_at
         )
         VALUES ($1, $2, $3, $4, $5, 'SENDING', $6)
         RETURNING *`,
        [
          config.salonId,
          campaign.id,
          chosenPoster.id,
          contact.phone_e164,
          todayIst,
          new Date(nowMs).toISOString(),
        ]
      );

      return {
        claimed: true,
        campaign,
        poster: chosenPoster,
        posterStrategy: selection.strategy,
        contact,
        dispatch: dispRes.rows[0],
        todayCountAfterClaim: todayCount + 1,
      };
    });

    if (!claim || !claim.claimed) {
      return claim;
    }

    const { campaign, poster, posterStrategy, contact, dispatch } = claim;

    // Ensure fresh Meta media_id (EXP-4: auto-refresh if > 25 days old)
    let mediaId;
    try {
      const fresh = await ensureFreshMediaId(poster.id, nowMs);
      mediaId = fresh.mediaId;
    } catch (err) {
      const pauseReason = `Poster #${poster.slot_index} Meta media upload failed: ${err.message}`;
      await db.query(
        `UPDATE campaign_dispatches
         SET status = 'FAILED',
             meta_error_code = COALESCE(meta_error_code, $2),
             meta_error_detail = COALESCE(meta_error_detail, $3),
             updated_at = NOW()
         WHERE id = $1 AND status IN ('SENDING', 'SENDING_UNKNOWN')`,
        [dispatch.id, err.errorCode || null, `Media refresh failed: ${err.message}`.slice(0, 500)]
      );
      await tripCircuitBreaker({
        campaignId: campaign.id,
        reason: pauseReason,
        errorCode: err.errorCode || null,
        dedupKey: `circuit:media:${dispatch.id}`,
        payload: {
          reason: "MEDIA_UPLOAD_FAILED",
          error: err.message,
        },
        nowMs,
      });
      if (sheetsSync) await sheetsSync.enqueueSync(contact.phone_e164);
      return { dispatched: 0, circuitTripped: true, error: err.message };
    }

    // Codex Critical #1: Immediate pre-POST opted_out re-check before calling Meta API
    const optCheck = await db.query(
      `SELECT opted_out FROM campaign_contacts WHERE salon_id = $1 AND phone_e164 = $2`,
      [config.salonId, contact.phone_e164]
    );
    if (optCheck.rows?.[0]?.opted_out === true) {
      await db.query(
        `UPDATE campaign_dispatches
         SET status = 'FAILED', meta_error_detail = 'OPTED_OUT_PRE_SEND', updated_at = NOW()
         WHERE id = $1 AND status IN ('SENDING', 'SENDING_UNKNOWN')`,
        [dispatch.id]
      );
      if (sheetsSync) await sheetsSync.enqueueSync(contact.phone_e164);
      logEvent("info", "dispatch_aborted_opted_out_pre_send", {
        dispatchId: dispatch.id,
        maskedPhone: maskPhone(contact.phone_e164),
      });
      return { dispatched: 0, skipped: "OPTED_OUT_PRE_SEND", dispatchId: dispatch.id };
    }

    // Outbound Meta Graph API call
    const sendResult = await metaApi.sendMarketingTemplate({
      to: contact.phone_e164,
      customerName: contact.display_name,
      slogan: poster.slogan,
      mediaId,
    });

    if (sendResult.ok) {
      await db.query(
        `UPDATE campaign_dispatches
         SET status = 'ACCEPTED', wamid = COALESCE(wamid, $2), updated_at = NOW()
         WHERE id = $1 AND status IN ('SENDING', 'SENDING_UNKNOWN')`,
        [dispatch.id, sendResult.wamid]
      );
      await db.query(
        `UPDATE campaign_contacts
         SET last_contacted_at = $3, updated_at = NOW()
         WHERE salon_id = $1 AND phone_e164 = $2`,
        [config.salonId, contact.phone_e164, new Date(nowMs).toISOString()]
      );
      if (sheetsSync) await sheetsSync.enqueueSync(contact.phone_e164);
      logEvent("info", "dispatch_accepted", {
        salonId: config.salonId,
        campaignId: campaign.id,
        dispatchId: dispatch.id,
        posterSlot: poster.slot_index,
        posterStrategy,
        wamid: sendResult.wamid,
        maskedPhone: maskPhone(contact.phone_e164),
      });
      return {
        dispatched: 1,
        dispatchId: dispatch.id,
        wamid: sendResult.wamid,
        posterSlot: poster.slot_index,
        posterStrategy,
      };
    }

    if (sendResult.ambiguousNetworkError) {
      // Transition monotonically to SENDING_UNKNOWN immediately (never overwrite fast webhooks; NEVER blind retry)
      await db.query(
        `UPDATE campaign_dispatches
         SET status = 'SENDING_UNKNOWN',
             meta_error_detail = COALESCE(meta_error_detail, $2),
             updated_at = NOW()
         WHERE id = $1 AND status = 'SENDING'`,
        [dispatch.id, sendResult.errorMessage || "Ambiguous network error"]
      );
      return {
        dispatched: 0,
        ambiguous: true,
        dispatchId: dispatch.id,
        error: sendResult.errorMessage,
      };
    }

    // Definitive Meta API error (guarded against fast concurrent webhook terminal/delivered transitions)
    const nextStatus = sendResult.isFrequencyCap ? "CAPPED_131049" : "FAILED";
    await db.query(
      `UPDATE campaign_dispatches
       SET status = $2,
           meta_error_code = COALESCE(meta_error_code, $3),
           meta_error_detail = COALESCE(meta_error_detail, $4),
           updated_at = NOW()
       WHERE id = $1 AND status IN ('SENDING', 'SENDING_UNKNOWN')`,
      [dispatch.id, nextStatus, sendResult.errorCode, sendResult.errorMessage]
    );
    if (sheetsSync) await sheetsSync.enqueueSync(contact.phone_e164);

    if (sendResult.isFatalTemplate) {
      const reason = `Circuit breaker tripped on Meta error ${sendResult.errorCode}: ${sendResult.errorMessage}`;
      await tripCircuitBreaker({
        campaignId: campaign.id,
        reason,
        errorCode: sendResult.errorCode,
        dedupKey: `circuit:meta:${dispatch.id}`,
        payload: {
          errorCode: sendResult.errorCode,
          errorMessage: sendResult.errorMessage,
        },
        nowMs,
      });
      return { dispatched: 0, circuitTripped: true, errorCode: sendResult.errorCode };
    }

    if (!sendResult.isFrequencyCap) {
      const rollingTrip = await evaluateRollingCircuitBreaker(campaign.id, nowMs);
      if (rollingTrip.tripped) {
        return {
          dispatched: 0,
          circuitTripped: true,
          failed: true,
          status: nextStatus,
          errorCode: sendResult.errorCode,
          errorMessage: sendResult.errorMessage,
        };
      }
    }

    return {
      dispatched: 0,
      failed: true,
      status: nextStatus,
      errorCode: sendResult.errorCode,
      errorMessage: sendResult.errorMessage,
    };
  }

  /**
   * EXP-3 / EXP-B: Send Tracked Test to Owner or Custom Phone before 1-Click Approve.
   * Never mutates campaign_dispatches or daily quota. Durable Postgres 10/hr quota + pre-POST 'SENDING'.
   */
  async function sendTestToOwner({
    campaignId,
    slotIndex = null,
    testPhone = null,
    ownerPhone = config.ownerWhatsappPhone,
    nowMs = Date.now(),
  }) {
    const rawTarget = testPhone !== null && testPhone !== undefined && String(testPhone).trim() !== ""
      ? testPhone
      : ownerPhone;
    if (!rawTarget) {
      throw new CampaignLifecycleError("OWNER_WHATSAPP_PHONE is not configured", 400);
    }

    const phoneNorm = normalizeIndianMobileE164(rawTarget);
    if (!phoneNorm.valid) {
      throw new CampaignLifecycleError(
        "Invalid test phone number (must be a valid 10-digit Indian mobile or E.164)",
        400
      );
    }

    let parsedSlot = null;
    if (slotIndex !== null && slotIndex !== undefined && String(slotIndex).trim() !== "") {
      parsedSlot = Number(slotIndex);
      if (!Number.isInteger(parsedSlot) || parsedSlot < 1 || parsedSlot > 4) {
        throw new CampaignLifecycleError("slotIndex must be an integer between 1 and 4", 400);
      }
    }

    const prepared = await db.withSalonLock(config.salonId, async (client) => {
      const params = [config.salonId, campaignId];
      let sql = `SELECT id, slot_index, slogan FROM campaign_posters WHERE salon_id = $1 AND campaign_id = $2`;
      if (parsedSlot !== null) {
        sql += ` AND slot_index = $3`;
        params.push(parsedSlot);
      }
      sql += ` ORDER BY slot_index ASC`;

      const postersRes = await client.query(sql, params);
      const posters = postersRes.rows || [];
      if (posters.length === 0) {
        throw new CampaignLifecycleError("No uploaded posters found for test-send", 400);
      }

      const items = posters.map((poster) => ({
        poster,
        cleanSlogan: sanitizeTemplateParam(poster.slogan, {
          maxLength: 160,
          fieldName: `Poster #${poster.slot_index} slogan`,
        }),
      }));

      const oneHourAgoIso = new Date(nowMs - 60 * 60 * 1000).toISOString();
      const quotaRes = await client.query(
        `SELECT COUNT(*)::int AS cnt FROM campaign_test_sends WHERE salon_id = $1 AND created_at > $2`,
        [config.salonId, oneHourAgoIso]
      );
      const recentCount = Number(quotaRes.rows?.[0]?.cnt || 0);
      if (recentCount + items.length > TEST_SEND_MAX_PER_HOUR) {
        throw new CampaignLifecycleError(
          `Test-send rate limit reached (max ${TEST_SEND_MAX_PER_HOUR} per hour; ${recentCount} used)`,
          429
        );
      }
      return items;
    });

    const results = [];
    for (let i = 0; i < prepared.length; i += 1) {
      const item = prepared[i];
      const oneHourAgoIso = new Date(nowMs - 60 * 60 * 1000).toISOString();
      const stagedItem = await db.withSalonLock(config.salonId, async (client) => {
        const quotaRes = await client.query(
          `SELECT COUNT(*)::int AS cnt FROM campaign_test_sends WHERE salon_id = $1 AND created_at > $2`,
          [config.salonId, oneHourAgoIso]
        );
        const recentCount = Number(quotaRes.rows?.[0]?.cnt || 0);
        if (recentCount >= TEST_SEND_MAX_PER_HOUR) {
          throw new CampaignLifecycleError(
            `Test-send rate limit reached (max ${TEST_SEND_MAX_PER_HOUR} per hour; ${recentCount} used)`,
            429
          );
        }
        const activeSendingRes = await client.query(
          `SELECT COUNT(*)::int AS cnt FROM campaign_test_sends
           WHERE salon_id = $1 AND recipient_phone = $2 AND status = 'SENDING' AND wamid IS NULL AND sending_started_at > $3`,
          [config.salonId, phoneNorm.phoneE164, new Date(nowMs - STALE_SENDING_MS).toISOString()]
        );
        if (Number(activeSendingRes.rows?.[0]?.cnt || 0) > 0) {
          throw new CampaignLifecycleError(
            "A test preview send is already in flight for this phone; wait a moment and retry.",
            409
          );
        }
        const nowIso = new Date(nowMs).toISOString();
        const insRes = await client.query(
          `INSERT INTO campaign_test_sends (
             salon_id, campaign_id, poster_id, slot_index, recipient_phone, status, sending_started_at, created_at, updated_at
           )
           VALUES ($1, $2, $3, $4, $5, 'SENDING', $6, $6, $6)
           RETURNING *`,
          [config.salonId, campaignId, item.poster.id, item.poster.slot_index, phoneNorm.phoneE164, nowIso]
        );
        return {
          ...item,
          testSendId: insRes.rows?.[0]?.id || null,
        };
      });

      let mediaId;
      try {
        const fresh = await ensureFreshMediaId(stagedItem.poster.id, nowMs);
        mediaId = fresh.mediaId;
      } catch (err) {
        const detail = `Media upload failed: ${err.message}`.slice(0, 400);
        if (stagedItem.testSendId) {
          await db.query(
            `UPDATE campaign_test_sends
             SET status = 'FAILED',
                 meta_error_code = COALESCE(meta_error_code, $2),
                 meta_error_detail = COALESCE(meta_error_detail, $3),
                 updated_at = NOW()
             WHERE id = $1 AND status IN ('SENDING', 'SENDING_UNKNOWN')`,
            [stagedItem.testSendId, err.errorCode || null, detail]
          );
        }
        results.push({
          id: stagedItem.testSendId,
          slotIndex: stagedItem.poster.slot_index,
          ok: false,
          ambiguous: false,
          status: "FAILED",
          wamid: null,
          errorCode: err.errorCode || null,
          errorMessage: detail,
        });
        continue;
      }

      const sendRes = await metaApi.sendMarketingTemplate({
        to: phoneNorm.phoneE164,
        customerName: "Owner Preview",
        slogan: stagedItem.cleanSlogan,
        mediaId,
      });

      if (sendRes.ok) {
        if (stagedItem.testSendId) {
          await db.query(
            `UPDATE campaign_test_sends
             SET status = 'ACCEPTED', wamid = COALESCE(wamid, $2), updated_at = NOW()
             WHERE id = $1 AND status IN ('SENDING', 'SENDING_UNKNOWN')`,
            [stagedItem.testSendId, sendRes.wamid]
          );
        }
        results.push({
          id: stagedItem.testSendId,
          slotIndex: stagedItem.poster.slot_index,
          ok: true,
          ambiguous: false,
          status: "ACCEPTED",
          wamid: sendRes.wamid,
          errorCode: null,
          errorMessage: null,
        });
      } else if (sendRes.ambiguousNetworkError) {
        if (stagedItem.testSendId) {
          await db.query(
            `UPDATE campaign_test_sends
             SET status = 'SENDING_UNKNOWN',
                 meta_error_detail = COALESCE(meta_error_detail, $2),
                 updated_at = NOW()
             WHERE id = $1 AND status = 'SENDING'`,
            [stagedItem.testSendId, sendRes.errorMessage || "Ambiguous network error"]
          );
        }
        results.push({
          id: stagedItem.testSendId,
          slotIndex: stagedItem.poster.slot_index,
          ok: false,
          ambiguous: true,
          status: "SENDING_UNKNOWN",
          wamid: null,
          errorCode: null,
          errorMessage: sendRes.errorMessage,
        });
        break;
      } else {
        const nextStatus = sendRes.isFrequencyCap ? "CAPPED_131049" : "FAILED";
        if (stagedItem.testSendId) {
          await db.query(
            `UPDATE campaign_test_sends
             SET status = $2,
                 meta_error_code = COALESCE(meta_error_code, $3),
                 meta_error_detail = COALESCE(meta_error_detail, $4),
                 updated_at = NOW()
             WHERE id = $1 AND status IN ('SENDING', 'SENDING_UNKNOWN')`,
            [stagedItem.testSendId, nextStatus, sendRes.errorCode, sendRes.errorMessage]
          );
        }
        results.push({
          id: stagedItem.testSendId,
          slotIndex: stagedItem.poster.slot_index,
          ok: false,
          ambiguous: false,
          status: nextStatus,
          wamid: null,
          errorCode: sendRes.errorCode,
          errorMessage: sendRes.errorMessage,
        });

        if (sendRes.isFatalTemplate) {
          const activeRes = await db.query(
            `SELECT id FROM campaigns WHERE salon_id = $1 AND status = 'ACTIVE' LIMIT 1`,
            [config.salonId]
          );
          const activeCampaign = activeRes.rows?.[0];
          if (activeCampaign) {
            const reason = `Circuit breaker tripped on Meta error ${sendRes.errorCode}: ${sendRes.errorMessage}`;
            await tripCircuitBreaker({
              campaignId: activeCampaign.id,
              reason,
              errorCode: sendRes.errorCode,
              dedupKey: `circuit:test_sync:${stagedItem.testSendId || campaignId}`,
              payload: {
                campaignId: activeCampaign.id,
                errorCode: sendRes.errorCode,
                errorMessage: sendRes.errorMessage,
              },
              nowMs,
            });
          }
          break;
        }
      }
    }

    await recordEvent("TEST_SEND", `test:${campaignId}:${nowMs}`, {
      campaignId,
      maskedRecipient: maskPhone(phoneNorm.phoneE164),
      results,
    });
    return {
      sent: results.filter((r) => r.ok).length,
      failed: results.filter((r) => !r.ok && !r.ambiguous).length,
      ambiguous: results.filter((r) => r.ambiguous).length,
      maskedRecipient: maskPhone(phoneNorm.phoneE164),
      results,
    };
  }

  /**
   * EXP-2: Daily 9 PM IST Owner WhatsApp Digest.
   */
  async function sendOwnerDigest({ ownerPhone = config.ownerWhatsappPhone, nowMs = Date.now() } = {}) {
    if (!ownerPhone) {
      logEvent("warn", "owner_digest_skipped_no_phone", { salonId: config.salonId });
      return { skipped: "NO_OWNER_PHONE" };
    }

    const todayIst = getIstTodayIso(nowMs);
    const statsRes = await db.query(
      `SELECT
         COUNT(*)::int AS attempts,
         COUNT(*) FILTER (WHERE status IN ('DELIVERED','READ'))::int AS delivered,
         COUNT(*) FILTER (WHERE status = 'READ')::int AS read_cnt,
         COUNT(*) FILTER (WHERE status = 'CAPPED_131049')::int AS capped,
         COUNT(*) FILTER (WHERE status = 'SENDING_UNKNOWN')::int AS unknown_cnt,
         COUNT(*) FILTER (WHERE reply_class = 'LEAD_GENERATED')::int AS leads
       FROM campaign_dispatches
       WHERE salon_id = $1 AND ist_send_date = $2`,
      [config.salonId, todayIst]
    );
    const stats = statsRes.rows?.[0] || {
      attempts: 0,
      delivered: 0,
      read_cnt: 0,
      capped: 0,
      unknown_cnt: 0,
      leads: 0,
    };

    const topPosterRes = await db.query(
      `SELECT p.slot_index, COUNT(*) FILTER (WHERE d.reply_class = 'LEAD_GENERATED')::int AS leads
       FROM campaign_dispatches d
       JOIN campaign_posters p ON p.id = d.poster_id
       WHERE d.salon_id = $1 AND d.ist_send_date = $2
       GROUP BY p.slot_index
       ORDER BY leads DESC, p.slot_index ASC
       LIMIT 1`,
      [config.salonId, todayIst]
    );
    const top = topPosterRes.rows?.[0];
    const topPosterLabel = top && top.leads > 0 ? `Poster #${top.slot_index} (${top.leads} leads)` : "None yet";

    const campRes = await db.query(
      `SELECT status, pause_reason FROM campaigns
       WHERE salon_id = $1 AND status IN ('ACTIVE','PAUSED')
       ORDER BY updated_at DESC LIMIT 1`,
      [config.salonId]
    );
    const camp = campRes.rows?.[0];
    const statusLabel = camp
      ? camp.status === "PAUSED"
        ? `PAUSED (${String(camp.pause_reason || "manual").slice(0, 60)})`
        : camp.status
      : "IDLE";

    const sendRes = await metaApi.sendOwnerDigestTemplate({
      to: ownerPhone,
      params: [
        todayIst,
        String(stats.attempts),
        String(stats.delivered),
        String(stats.capped),
        String(stats.leads),
        topPosterLabel,
        statusLabel,
      ],
    });

    await recordEvent("OWNER_DIGEST", `digest:${config.salonId}:${todayIst}`, {
      todayIst,
      stats,
      topPosterLabel,
      statusLabel,
      ok: sendRes.ok,
      errorCode: sendRes.errorCode,
    });

    if (!sendRes.ok) {
      logEvent("warn", "owner_digest_send_failed", {
        salonId: config.salonId,
        errorCode: sendRes.errorCode,
        errorMessage: sendRes.errorMessage,
      });
    }
    return { ok: sendRes.ok, todayIst, stats, topPosterLabel, statusLabel };
  }

  return {
    setCampaignStatus,
    ensureFreshMediaId,
    getObservedBlocker,
    getMetaHealth,
    approveCampaign,
    reapStaleSendingDispatches,
    resolveUnknownDispatch,
    getNextDispatchPreview,
    runDispatchTick,
    sendTestToOwner,
    sendOwnerDigest,
    notifyOwnerOnPause,
  };
}

module.exports = {
  MEDIA_REFRESH_MAX_AGE_MS,
  STALE_SENDING_MS,
  TEST_SEND_MAX_PER_HOUR,
  UNVERIFIED_GRAPH_CODES,
  QUEUE_PREVIEW_LIMIT,
  CampaignLifecycleError,
  createCampaignWorker,
};
