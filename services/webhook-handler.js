"use strict";

const { getIstTodayIso, maskPhone, logEvent } = require("./config");
const { FATAL_TEMPLATE_ERRORS, FREQUENCY_CAP_ERROR } = require("./meta-api");
const { normalizeIndianMobileE164 } = require("./sheets-sync");

// Monotonic forward-only delivery progression
const STATUS_RANK = Object.freeze({
  QUEUED: 0,
  SENDING: 1,
  ACCEPTED: 2,
  DELIVERED: 3,
  READ: 4,
});

const TERMINAL_ERROR_STATUSES = Object.freeze(
  new Set(["FAILED", "CAPPED_131049", "HELD_FOR_QUALITY", "RESOLVED_MANUAL"])
);

// Word-boundary opt-out regex: catches "Please stop" & "wrong number", never false-matches "nonstop"
const OPT_OUT_REGEX = /\b(stop|unsubscribe|opt[\s-]?out|remove me|don'?t message|wrong number)\b/i;

// Explicit negative replies that must NOT be misclassified as LEAD_GENERATED or sent the Aura booking link
const NOT_INTERESTED_REGEX =
  /^\s*(no|nope|nah|no thanks|no thank you|not interested|not now|busy|later|maybe later|skip|pass)[!.\s]*$/i;

const CIRCUIT_BREAKER_DAILY_OPT_OUT_THRESHOLD = 3;
const CIRCUIT_BREAKER_MIN_ATTEMPTS = 5;
const CIRCUIT_BREAKER_FAIL_RATIO = 0.25;

function classifyInboundReply(text, messageType) {
  const clean = String(text || "").trim();
  if (!clean) return "IGNORE";
  if (OPT_OUT_REGEX.test(clean)) return "OPTED_OUT";
  if (messageType === "button") return "LEAD_GENERATED";
  if (NOT_INTERESTED_REGEX.test(clean)) return "NOT_INTERESTED";
  return "LEAD_GENERATED";
}

function extractInboundMessageContent(rawMsg) {
  if (!rawMsg || !rawMsg.type) return { type: "unknown", text: "" };
  if (rawMsg.type === "reaction" || rawMsg.type === "system" || rawMsg.type === "unsupported") {
    return { type: "ignore", text: "" };
  }
  if (rawMsg.type === "text") {
    return { type: "text", text: String(rawMsg.text?.body || "").trim() };
  }
  if (rawMsg.type === "button") {
    const payload = String(rawMsg.button?.payload || rawMsg.button?.text || "").trim();
    return { type: "button", text: payload };
  }
  if (rawMsg.type === "interactive") {
    const reply = rawMsg.interactive?.button_reply || rawMsg.interactive?.list_reply;
    return { type: "button", text: String(reply?.title || reply?.id || "").trim() };
  }
  return { type: "ignore", text: "" };
}

function mapMetaWebhookStatus(rawStatus) {
  const statusStr = String(rawStatus?.status || "").toLowerCase();
  const errorObj = Array.isArray(rawStatus?.errors) && rawStatus.errors[0] ? rawStatus.errors[0] : null;
  const errorCode = errorObj ? Number(errorObj.code) || null : null;
  const errorDetail = errorObj ? String(errorObj.title || errorObj.message || "").slice(0, 400) : null;

  if (statusStr === "sent") return { status: "ACCEPTED", errorCode, errorDetail };
  if (statusStr === "delivered") return { status: "DELIVERED", errorCode, errorDetail };
  if (statusStr === "read") return { status: "READ", errorCode, errorDetail };
  if (statusStr === "held_for_quality_assessment") {
    return { status: "HELD_FOR_QUALITY", errorCode, errorDetail: errorDetail || "held_for_quality_assessment" };
  }
  if (statusStr === "failed") {
    if (errorCode === FREQUENCY_CAP_ERROR) {
      return { status: "CAPPED_131049", errorCode, errorDetail: errorDetail || "Per-user marketing frequency cap" };
    }
    return { status: "FAILED", errorCode, errorDetail: errorDetail || "Delivery failed" };
  }
  return null;
}

function createWebhookHandler({ config, db, metaApi, campaignWorker, sheetsSync }) {
  async function claimDedupEvent(dedupKey, eventType, payload, { wamid = null, customerPhone = null } = {}) {
    const res = await db.query(
      `INSERT INTO campaign_events (salon_id, dedup_key, event_type, wamid, customer_phone, payload)
       VALUES ($1, $2, $3, $4, $5, $6)
       ON CONFLICT (dedup_key) DO NOTHING
       RETURNING id`,
      [config.salonId, dedupKey, eventType, wamid, customerPhone, JSON.stringify(payload || {})]
    );
    return Boolean(res.rows && res.rows.length > 0);
  }

  async function evaluateCircuitBreaker(campaignId, nowMs = Date.now()) {
    if (!campaignId) return false;
    const todayIst = getIstTodayIso(nowMs);

    const statsRes = await db.query(
      `SELECT
         COUNT(*)::int AS attempts,
         COUNT(*) FILTER (WHERE status = 'FAILED' AND COALESCE(meta_error_detail, '') != 'OPTED_OUT_PRE_SEND')::int AS hard_fails,
         COUNT(*) FILTER (WHERE reply_class = 'OPTED_OUT')::int AS opt_outs
       FROM campaign_dispatches
       WHERE salon_id = $1 AND campaign_id = $2 AND ist_send_date = $3`,
      [config.salonId, campaignId, todayIst]
    );
    const row = statsRes.rows?.[0];
    if (!row) return false;

    const attempts = Number(row.attempts || 0);
    const hardFails = Number(row.hard_fails || 0);
    const optOuts = Number(row.opt_outs || 0);

    let tripReason = null;
    if (optOuts >= CIRCUIT_BREAKER_DAILY_OPT_OUT_THRESHOLD) {
      tripReason = `Circuit breaker: ${optOuts} explicit STOP opt-outs today (threshold ${CIRCUIT_BREAKER_DAILY_OPT_OUT_THRESHOLD})`;
    } else if (attempts >= CIRCUIT_BREAKER_MIN_ATTEMPTS && hardFails / attempts >= CIRCUIT_BREAKER_FAIL_RATIO) {
      tripReason = `Circuit breaker: ${hardFails}/${attempts} (${Math.round((hardFails / attempts) * 100)}%) non-131049 failures today`;
    }

    if (tripReason) {
      await campaignWorker.setCampaignStatus({
        campaignId,
        status: "PAUSED",
        pauseReason: tripReason,
      });
      await claimDedupEvent(`circuit:rolling:${campaignId}:${todayIst}:${optOuts}:${hardFails}`, "CIRCUIT_TRIP", {
        campaignId,
        tripReason,
        attempts,
        hardFails,
        optOuts,
      });
      return true;
    }
    return false;
  }

  async function handleStatusUpdate(rawStatus, nowMs = Date.now()) {
    const wamid = rawStatus?.id;
    const mapped = mapMetaWebhookStatus(rawStatus);
    if (!wamid || !mapped) return { ignored: true };

    const dedupKey = `st:${wamid}:${rawStatus.status}:${rawStatus.timestamp || "0"}`;
    const isNew = await claimDedupEvent(dedupKey, "STATUS_UPDATE", rawStatus, { wamid });
    if (!isNew) return { duplicate: true };

    // 1. Primary lookup by wamid
    let dispRes = await db.query(
      `SELECT id, campaign_id, customer_phone, status, wamid
       FROM campaign_dispatches
       WHERE salon_id = $1 AND wamid = $2`,
      [config.salonId, wamid]
    );
    let dispatch = dispRes.rows?.[0] || null;

    // 2. Codex High #4: SENDING_UNKNOWN reconciliation via recipient_id when wamid was lost in crash
    if (!dispatch && rawStatus.recipient_id) {
      const norm = normalizeIndianMobileE164(rawStatus.recipient_id);
      if (norm.valid) {
        const recRes = await db.query(
          `SELECT id, campaign_id, customer_phone, status, wamid
           FROM campaign_dispatches
           WHERE salon_id = $1
             AND customer_phone = $2
             AND wamid IS NULL
             AND status IN ('SENDING', 'SENDING_UNKNOWN')
             AND created_at > NOW() - INTERVAL '24 hours'
           ORDER BY created_at DESC
           LIMIT 1`,
          [config.salonId, norm.phoneE164]
        );
        dispatch = recRes.rows?.[0] || null;
        if (dispatch) {
          await db.query(
            `UPDATE campaign_dispatches SET wamid = $2, updated_at = NOW() WHERE id = $1 AND wamid IS NULL`,
            [dispatch.id, wamid]
          );
          logEvent("info", "dispatch_reconciled_unknown_wamid", {
            dispatchId: dispatch.id,
            wamid,
            maskedPhone: maskPhone(dispatch.customer_phone),
          });
        }
      }
    }

    if (!dispatch) {
      return { unmatched: true, wamid };
    }

    const currentStatus = dispatch.status;
    const nextStatus = mapped.status;

    // Monotonic status guard: never downgrade READ -> DELIVERED, and never overwrite terminal error with stale earlier status
    const currentIsTerminal = TERMINAL_ERROR_STATUSES.has(currentStatus);
    const nextIsTerminal = TERMINAL_ERROR_STATUSES.has(nextStatus);
    if (currentIsTerminal) {
      return { stale: true, currentStatus, nextStatus };
    }
    if (
      !nextIsTerminal &&
      currentStatus in STATUS_RANK &&
      nextStatus in STATUS_RANK &&
      STATUS_RANK[nextStatus] <= STATUS_RANK[currentStatus]
    ) {
      return { stale: true, currentStatus, nextStatus };
    }

    await db.query(
      `UPDATE campaign_dispatches
       SET status = $2,
           meta_error_code = COALESCE($3, meta_error_code),
           meta_error_detail = COALESCE($4, meta_error_detail),
           updated_at = NOW()
       WHERE id = $1`,
      [dispatch.id, nextStatus, mapped.errorCode, mapped.errorDetail]
    );

    if (sheetsSync) await sheetsSync.enqueueSync(dispatch.customer_phone);

    // Immediate circuit breaker on held_for_quality_assessment or fatal template/auth error codes
    if (nextStatus === "HELD_FOR_QUALITY" || (mapped.errorCode && FATAL_TEMPLATE_ERRORS.has(mapped.errorCode))) {
      const reason =
        nextStatus === "HELD_FOR_QUALITY"
          ? "Circuit breaker: Meta held_for_quality_assessment pacing triggered"
          : `Circuit breaker: Meta webhook fatal error ${mapped.errorCode} (${mapped.errorDetail})`;
      await campaignWorker.setCampaignStatus({
        campaignId: dispatch.campaign_id,
        status: "PAUSED",
        pauseReason: reason,
      });
      await claimDedupEvent(`circuit:webhook:${dispatch.id}:${nextStatus}`, "CIRCUIT_TRIP", {
        campaignId: dispatch.campaign_id,
        reason,
      });
      return { updated: true, nextStatus, circuitTripped: true };
    }

    await evaluateCircuitBreaker(dispatch.campaign_id, nowMs);
    return { updated: true, nextStatus };
  }

  async function handleInboundMessage(rawMsg, nowMs = Date.now()) {
    const msgId = rawMsg?.id;
    const extracted = extractInboundMessageContent(rawMsg);
    if (!msgId || extracted.type === "ignore" || !extracted.text) {
      return { ignored: true };
    }

    const norm = normalizeIndianMobileE164(rawMsg.from);
    if (!norm.valid) return { ignored: true, reason: "INVALID_SENDER" };
    const senderPhone = norm.phoneE164;

    const classification = classifyInboundReply(extracted.text, extracted.type);
    if (classification === "IGNORE") return { ignored: true };

    const dedupKey = `in:${msgId}`;
    const eventType =
      classification === "OPTED_OUT"
        ? "INBOUND_STOP"
        : classification === "NOT_INTERESTED"
          ? "INBOUND_NOT_INTERESTED"
          : "INBOUND_LEAD";
    const isNew = await claimDedupEvent(dedupKey, eventType, rawMsg, {
      wamid: msgId,
      customerPhone: senderPhone,
    });
    if (!isNew) return { duplicate: true };

    // Correlate dispatch: (1) exact Meta context.id === dispatch.wamid first, (2) fallback to latest delivered/accepted dispatch within 30d
    let dispatch = null;
    const contextWamid = rawMsg.context?.id || null;
    if (contextWamid) {
      const ctxRes = await db.query(
        `SELECT id, campaign_id, poster_id, customer_phone, handoff_sent_at
         FROM campaign_dispatches
         WHERE salon_id = $1 AND wamid = $2`,
        [config.salonId, contextWamid]
      );
      dispatch = ctxRes.rows?.[0] || null;
    }

    if (!dispatch) {
      const recentRes = await db.query(
        `SELECT id, campaign_id, poster_id, customer_phone, handoff_sent_at
         FROM campaign_dispatches
         WHERE salon_id = $1
           AND customer_phone = $2
           AND status IN ('ACCEPTED', 'DELIVERED', 'READ')
           AND created_at > NOW() - INTERVAL '30 days'
         ORDER BY created_at DESC
         LIMIT 1`,
        [config.salonId, senderPhone]
      );
      dispatch = recentRes.rows?.[0] || null;
    }

    // 1. OPTED_OUT (applies to BOTH matched and unmatched senders!)
    if (classification === "OPTED_OUT") {
      await db.query(
        `INSERT INTO campaign_contacts (salon_id, phone_e164, display_name, opted_out, opted_out_at, last_reply_class, last_reply_text, updated_at)
         VALUES ($1, $2, 'Valued Guest', TRUE, NOW(), 'OPTED_OUT', $3, NOW())
         ON CONFLICT (salon_id, phone_e164) DO UPDATE
         SET opted_out = TRUE,
             opted_out_at = COALESCE(campaign_contacts.opted_out_at, NOW()),
             last_reply_class = 'OPTED_OUT',
             last_reply_text = EXCLUDED.last_reply_text,
             updated_at = NOW()`,
        [config.salonId, senderPhone, extracted.text.slice(0, 300)]
      );

      if (dispatch) {
        await db.query(
          `UPDATE campaign_dispatches SET reply_class = 'OPTED_OUT', updated_at = NOW() WHERE id = $1`,
          [dispatch.id]
        );
      }
      if (sheetsSync) await sheetsSync.enqueueSync(senderPhone);

      // R3-1 fix: Send 1 polite opt-out confirmation inside the free 24h window
      try {
        await metaApi.sendTextReply({
          to: senderPhone,
          text: `You have been unsubscribed from ${config.salonName} promotional messages. We will not send you further offers.`,
        });
      } catch (err) {
        logEvent("warn", "opt_out_confirmation_failed", {
          maskedPhone: maskPhone(senderPhone),
          error: err.message,
        });
      }

      if (dispatch) {
        await evaluateCircuitBreaker(dispatch.campaign_id, nowMs);
      }
      return { classification: "OPTED_OUT", matched: Boolean(dispatch) };
    }

    // Unmatched non-STOP reply: already logged in campaign_events, do NOT mark lead or spam
    if (!dispatch) {
      return { classification, matched: false };
    }

    // 2. NOT_INTERESTED (Codex High #5: never misclassify as lead, never send Aura link)
    if (classification === "NOT_INTERESTED") {
      await db.query(
        `UPDATE campaign_dispatches
         SET reply_class = 'NOT_INTERESTED', lead_reply_text = $2, updated_at = NOW()
         WHERE id = $1`,
        [dispatch.id, extracted.text.slice(0, 300)]
      );
      await db.query(
        `UPDATE campaign_contacts
         SET last_reply_class = 'NOT_INTERESTED', last_reply_text = $3, updated_at = NOW()
         WHERE salon_id = $1 AND phone_e164 = $2`,
        [config.salonId, senderPhone, extracted.text.slice(0, 300)]
      );
      if (sheetsSync) await sheetsSync.enqueueSync(senderPhone);
      return { classification: "NOT_INTERESTED", matched: true, handoffSent: false };
    }

    // 3. LEAD_GENERATED + EXP-1 Warm-Lead Auto-Handoff Reply (max 1 per dispatch)
    await db.query(
      `UPDATE campaign_dispatches
       SET reply_class = 'LEAD_GENERATED',
           lead_generated_at = COALESCE(lead_generated_at, NOW()),
           lead_reply_text = $2,
           updated_at = NOW()
       WHERE id = $1`,
      [dispatch.id, extracted.text.slice(0, 300)]
    );
    await db.query(
      `UPDATE campaign_contacts
       SET last_lead_at = NOW(),
           last_reply_class = 'LEAD_GENERATED',
           last_reply_text = $3,
           updated_at = NOW()
       WHERE salon_id = $1 AND phone_e164 = $2`,
      [config.salonId, senderPhone, extracted.text.slice(0, 300)]
    );
    if (sheetsSync) await sheetsSync.enqueueSync(senderPhone);

    // Atomic guard: send at most ONE Aura booking handoff reply per dispatch
    let handoffSent = false;
    if (config.auraBookingPhone) {
      const claimHandoff = await db.query(
        `UPDATE campaign_dispatches
         SET handoff_sent_at = NOW()
         WHERE id = $1 AND handoff_sent_at IS NULL
         RETURNING id`,
        [dispatch.id]
      );
      if (claimHandoff.rows && claimHandoff.rows.length > 0) {
        const prefill = encodeURIComponent(config.auraBookingPrefill);
        const bookingLink = `https://wa.me/${config.auraBookingPhone}?text=${prefill}`;
        try {
          const replyRes = await metaApi.sendTextReply({
            to: senderPhone,
            text: `Thank you for your interest in ${config.salonName}! Tap below to book your appointment directly with our booking concierge:\n${bookingLink}`,
          });
          handoffSent = Boolean(replyRes.ok);
        } catch (err) {
          logEvent("warn", "warm_handoff_reply_failed", {
            dispatchId: dispatch.id,
            maskedPhone: maskPhone(senderPhone),
            error: err.message,
          });
        }
      }
    }

    return { classification: "LEAD_GENERATED", matched: true, handoffSent };
  }

  async function handleWebhookPayload(body, nowMs = Date.now()) {
    const results = { statuses: [], messages: [] };
    if (!body || body.object !== "whatsapp_business_account" || !Array.isArray(body.entry)) {
      return results;
    }

    for (const entry of body.entry) {
      for (const change of entry.changes || []) {
        const value = change?.value;
        if (!value) continue;

        if (Array.isArray(value.statuses)) {
          for (const st of value.statuses) {
            results.statuses.push(await handleStatusUpdate(st, nowMs));
          }
        }
        if (Array.isArray(value.messages)) {
          for (const msg of value.messages) {
            results.messages.push(await handleInboundMessage(msg, nowMs));
          }
        }
      }
    }

    return results;
  }

  return {
    handleStatusUpdate,
    handleInboundMessage,
    handleWebhookPayload,
    evaluateCircuitBreaker,
  };
}

module.exports = {
  STATUS_RANK,
  OPT_OUT_REGEX,
  NOT_INTERESTED_REGEX,
  classifyInboundReply,
  extractInboundMessageContent,
  mapMetaWebhookStatus,
  createWebhookHandler,
};
