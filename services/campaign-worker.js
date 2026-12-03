"use strict";

const { getIstTodayIso, isWithinIstWindow, maskPhone, logEvent } = require("./config");
const { sanitizeTemplateParam } = require("./meta-api");

const MEDIA_REFRESH_MAX_AGE_MS = 25 * 24 * 60 * 60 * 1000; // Refresh before Meta's 30-day TTL
const STALE_SENDING_MS = 5 * 60 * 1000; // Quarantine SENDING -> SENDING_UNKNOWN after 5 min
const TEST_SEND_MAX_PER_HOUR = 10;

class CampaignLifecycleError extends Error {
  constructor(message, statusCode = 400) {
    super(message);
    this.name = "CampaignLifecycleError";
    this.statusCode = statusCode;
  }
}

function createCampaignWorker({ config, db, metaApi, sheetsSync }) {
  const testSendTimestamps = [];

  async function setCampaignStatus({ campaignId, status, pauseReason = null, queryable = db }) {
    const validStatuses = new Set(["DRAFT", "ACTIVE", "PAUSED", "COMPLETED", "ARCHIVED"]);
    if (!validStatuses.has(status)) {
      throw new CampaignLifecycleError(`Invalid campaign status: ${status}`, 400);
    }

    const res = await queryable.query(
      `UPDATE campaigns
       SET status = $3,
           pause_reason = $4,
           completed_at = CASE WHEN $3 = 'COMPLETED' THEN NOW() ELSE completed_at END,
           updated_at = NOW()
       WHERE salon_id = $1 AND id = $2
       RETURNING *`,
      [config.salonId, campaignId, status, status === "PAUSED" ? pauseReason : null]
    );

    if (!res.rows || res.rows.length === 0) {
      throw new CampaignLifecycleError("Campaign not found", 404);
    }

    logEvent("info", "campaign_status_changed", {
      salonId: config.salonId,
      campaignId,
      status,
      pauseReason,
    });
    return res.rows[0];
  }

  async function recordEvent(eventType, dedupKey, payload, { wamid = null, customerPhone = null } = {}) {
    await db.query(
      `INSERT INTO campaign_events (salon_id, dedup_key, event_type, wamid, customer_phone, payload)
       VALUES ($1, $2, $3, $4, $5, $6)
       ON CONFLICT (dedup_key) DO NOTHING`,
      [config.salonId, dedupKey, eventType, wamid, customerPhone, JSON.stringify(payload || {})]
    );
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

  /**
   * 1-Click Approve: validates all 4 posters + Meta 132018 slogans, uploads/verifies media_ids,
   * locks creatives, and atomically transitions DRAFT -> ACTIVE.
   */
  async function approveCampaign(campaignId, nowMs = Date.now()) {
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
      await ensureFreshMediaId(p.id, nowMs);
    }

    try {
      const updated = await db.query(
        `UPDATE campaigns
         SET status = 'ACTIVE', approved_at = NOW(), pause_reason = NULL, updated_at = NOW()
         WHERE salon_id = $1 AND id = $2 AND status = 'DRAFT'
         RETURNING *`,
        [config.salonId, campaignId]
      );
      if (!updated.rows || updated.rows.length === 0) {
        throw new CampaignLifecycleError("Campaign was already approved or modified", 409);
      }
      logEvent("info", "campaign_approved", { salonId: config.salonId, campaignId });
      return updated.rows[0];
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
   * Crash-safety stale reaper: rows stuck in SENDING > 5 min without wamid become SENDING_UNKNOWN.
   * Never blindly retried! Reconciled automatically by webhook recipient_id or manually via Control Panel.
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
    return rows.length;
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

      const contactRes = await client.query(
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
         LIMIT 1`,
        [config.salonId, Boolean(campaign.pilot_mode), cooldownCutoffIso, campaign.id]
      );

      const contact = contactRes.rows?.[0];
      if (!contact) {
        const inflightRes = await client.query(
          `SELECT COUNT(*)::int AS cnt FROM campaign_dispatches
           WHERE campaign_id = $1 AND status IN ('QUEUED','SENDING')`,
          [campaign.id]
        );
        if (Number(inflightRes.rows?.[0]?.cnt || 0) === 0) {
          await setCampaignStatus({
            campaignId: campaign.id,
            status: "COMPLETED",
            queryable: client,
          });
          return { completed: true, campaignId: campaign.id };
        }
        return { skipped: "NO_ELIGIBLE_CONTACTS", campaignId: campaign.id };
      }

      // Campaign-level persistent round-robin cursor across days (R3-2 fix)
      const cursor = Number(campaign.rotation_cursor || 0);
      const chosenPoster = posters[cursor % posters.length];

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
        contact,
        dispatch: dispRes.rows[0],
        todayCountAfterClaim: todayCount + 1,
      };
    });

    if (!claim || !claim.claimed) {
      return claim;
    }

    const { campaign, poster, contact, dispatch } = claim;

    // Ensure fresh Meta media_id (EXP-4: auto-refresh if > 25 days old)
    let mediaId;
    try {
      const fresh = await ensureFreshMediaId(poster.id, nowMs);
      mediaId = fresh.mediaId;
    } catch (err) {
      await db.query(
        `UPDATE campaign_dispatches
         SET status = 'FAILED', meta_error_code = $2, meta_error_detail = $3, updated_at = NOW()
         WHERE id = $1`,
        [dispatch.id, err.errorCode || null, `Media refresh failed: ${err.message}`.slice(0, 500)]
      );
      await setCampaignStatus({
        campaignId: campaign.id,
        status: "PAUSED",
        pauseReason: `Poster #${poster.slot_index} Meta media upload failed: ${err.message}`,
      });
      await recordEvent("CIRCUIT_TRIP", `circuit:media:${dispatch.id}`, {
        reason: "MEDIA_UPLOAD_FAILED",
        error: err.message,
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
         WHERE id = $1`,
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
         SET status = 'ACCEPTED', wamid = $2, updated_at = NOW()
         WHERE id = $1`,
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
        wamid: sendResult.wamid,
        maskedPhone: maskPhone(contact.phone_e164),
      });
      return {
        dispatched: 1,
        dispatchId: dispatch.id,
        wamid: sendResult.wamid,
        posterSlot: poster.slot_index,
      };
    }

    if (sendResult.ambiguousNetworkError) {
      // Leave in SENDING so stale reaper quarantines as SENDING_UNKNOWN (NEVER blind retry)
      return {
        dispatched: 0,
        ambiguous: true,
        dispatchId: dispatch.id,
        error: sendResult.errorMessage,
      };
    }

    // Definitive Meta API error
    const nextStatus = sendResult.isFrequencyCap ? "CAPPED_131049" : "FAILED";
    await db.query(
      `UPDATE campaign_dispatches
       SET status = $2, meta_error_code = $3, meta_error_detail = $4, updated_at = NOW()
       WHERE id = $1`,
      [dispatch.id, nextStatus, sendResult.errorCode, sendResult.errorMessage]
    );
    if (sheetsSync) await sheetsSync.enqueueSync(contact.phone_e164);

    if (sendResult.isFatalTemplate) {
      const reason = `Circuit breaker tripped on Meta error ${sendResult.errorCode}: ${sendResult.errorMessage}`;
      await setCampaignStatus({
        campaignId: campaign.id,
        status: "PAUSED",
        pauseReason: reason,
      });
      await recordEvent("CIRCUIT_TRIP", `circuit:meta:${dispatch.id}`, {
        errorCode: sendResult.errorCode,
        errorMessage: sendResult.errorMessage,
      });
      return { dispatched: 0, circuitTripped: true, errorCode: sendResult.errorCode };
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
   * EXP-3: Send Test to Owner's Phone before 1-Click Approve.
   * Never mutates campaign_dispatches or daily quota. Rate-limited to 10/hour.
   */
  async function sendTestToOwner({ campaignId, slotIndex = null, ownerPhone = config.ownerWhatsappPhone, nowMs = Date.now() }) {
    if (!ownerPhone) {
      throw new CampaignLifecycleError("OWNER_WHATSAPP_PHONE is not configured", 400);
    }

    const oneHourAgo = nowMs - 60 * 60 * 1000;
    while (testSendTimestamps.length > 0 && testSendTimestamps[0] < oneHourAgo) {
      testSendTimestamps.shift();
    }
    if (testSendTimestamps.length >= TEST_SEND_MAX_PER_HOUR) {
      throw new CampaignLifecycleError("Test-send rate limit reached (max 10 per hour)", 429);
    }

    const params = [config.salonId, campaignId];
    let sql = `SELECT id, slot_index, slogan FROM campaign_posters WHERE salon_id = $1 AND campaign_id = $2`;
    if (slotIndex !== null && slotIndex !== undefined) {
      sql += ` AND slot_index = $3`;
      params.push(Number(slotIndex));
    }
    sql += ` ORDER BY slot_index ASC`;

    const postersRes = await db.query(sql, params);
    const posters = postersRes.rows || [];
    if (posters.length === 0) {
      throw new CampaignLifecycleError("No uploaded posters found for test-send", 400);
    }

    const results = [];
    for (const poster of posters) {
      const cleanSlogan = sanitizeTemplateParam(poster.slogan, {
        maxLength: 160,
        fieldName: `Poster #${poster.slot_index} slogan`,
      });
      const { mediaId } = await ensureFreshMediaId(poster.id, nowMs);
      const sendRes = await metaApi.sendMarketingTemplate({
        to: ownerPhone,
        customerName: "Owner Preview",
        slogan: cleanSlogan,
        mediaId,
      });
      testSendTimestamps.push(nowMs);
      results.push({
        slotIndex: poster.slot_index,
        ok: sendRes.ok,
        wamid: sendRes.wamid,
        errorCode: sendRes.errorCode,
        errorMessage: sendRes.errorMessage,
      });
    }

    await recordEvent("TEST_SEND", `test:${campaignId}:${nowMs}`, {
      campaignId,
      results,
    });
    return { sent: results.filter((r) => r.ok).length, results };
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
    approveCampaign,
    reapStaleSendingDispatches,
    resolveUnknownDispatch,
    runDispatchTick,
    sendTestToOwner,
    sendOwnerDigest,
  };
}

module.exports = {
  MEDIA_REFRESH_MAX_AGE_MS,
  STALE_SENDING_MS,
  TEST_SEND_MAX_PER_HOUR,
  CampaignLifecycleError,
  createCampaignWorker,
};
