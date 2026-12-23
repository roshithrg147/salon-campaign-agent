"use strict";

const { getIstTodayIso, maskPhone, logEvent } = require("./config");
const { FATAL_TEMPLATE_ERRORS, FREQUENCY_CAP_ERROR } = require("./meta-api");
const { normalizeIndianMobileE164 } = require("./sheets-sync");

// Monotonic forward-only delivery progression
const STATUS_RANK = Object.freeze({
  QUEUED: 0,
  SENDING: 1,
  SENDING_UNKNOWN: 1,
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
  const baseMsg = errorObj ? String(errorObj.title || errorObj.message || "").trim() : "";
  const extraDetail = errorObj?.error_data?.details ? String(errorObj.error_data.details).trim() : "";
  const combinedDetail = [baseMsg, extraDetail].filter(Boolean).join(" — ").slice(0, 400);
  const errorDetail = errorObj ? combinedDetail || null : null;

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

function normalizeWebhookPhoneE164(raw) {
  const direct = normalizeIndianMobileE164(raw);
  if (direct.valid) return direct;
  if (raw === null || raw === undefined) return direct;
  const stripped = String(raw).trim().replace(/[\s\-().]+/g, "");
  if (/^[1-9]\d{9,14}$/.test(stripped) && !stripped.startsWith("91") && !(stripped.length === 10 && /^[6-9]/.test(stripped))) {
    return normalizeIndianMobileE164(`+${stripped}`);
  }
  return direct;
}

function createWebhookHandler({ config, db, metaApi, campaignWorker, sheetsSync }) {
  async function withOptionalTx(fn) {
    if (typeof db.withTransaction === "function") {
      return db.withTransaction(fn);
    }
    return fn(db);
  }

  async function claimDedupEvent(dedupKey, eventType, payload, { wamid = null, customerPhone = null } = {}, queryable = db) {
    const res = await queryable.query(
      `INSERT INTO campaign_events (salon_id, dedup_key, event_type, wamid, customer_phone, payload)
       VALUES ($1, $2, $3, $4, $5, $6)
       ON CONFLICT (salon_id, dedup_key) DO NOTHING
       RETURNING id`,
      [config.salonId, dedupKey, eventType, wamid, customerPhone, JSON.stringify(payload || {})]
    );
    return Boolean(res.rows && res.rows.length > 0);
  }

  async function pauseCampaignOnCircuitTrip({ campaignId, reason, errorCode = null, dedupKey, payload = {}, nowMs = Date.now() }) {
    try {
      await campaignWorker.setCampaignStatus({
        campaignId,
        status: "PAUSED",
        pauseReason: reason,
        nowMs,
      });
    } catch (err) {
      if (err?.statusCode === 409) {
        return false;
      }
      throw err;
    }
    await campaignWorker.notifyOwnerOnPause?.({
      campaignId,
      reason,
      errorCode,
      nowMs,
    });
    if (dedupKey) {
      await claimDedupEvent(dedupKey, "CIRCUIT_TRIP", payload);
    }
    return true;
  }

  async function evaluateCircuitBreaker(campaignId, nowMs = Date.now()) {
    if (!campaignId) return false;
    const todayIst = getIstTodayIso(nowMs);

    const campRes = await db.query(
      `SELECT status, circuit_reset_at
       FROM campaigns
       WHERE salon_id = $1 AND id = $2`,
      [config.salonId, campaignId]
    );
    const camp = campRes.rows?.[0];
    if (!camp || camp.status !== "ACTIVE") {
      return false;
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
      return pauseCampaignOnCircuitTrip({
        campaignId,
        reason: tripReason,
        errorCode: null,
        dedupKey: `circuit:rolling:${campaignId}:${todayIst}:${optOuts}:${hardFails}`,
        payload: {
          campaignId,
          tripReason,
          attempts,
          hardFails,
          optOuts,
        },
        nowMs,
      });
    }
    return false;
  }

  function isStaleTransition(currentStatus, nextStatus) {
    const currentIsTerminal = TERMINAL_ERROR_STATUSES.has(currentStatus);
    const nextIsTerminal = TERMINAL_ERROR_STATUSES.has(nextStatus);
    if (currentIsTerminal) return true;
    if (
      !nextIsTerminal &&
      currentStatus in STATUS_RANK &&
      nextStatus in STATUS_RANK &&
      STATUS_RANK[nextStatus] <= STATUS_RANK[currentStatus]
    ) {
      return true;
    }
    return false;
  }

  async function applyMonotonicStatusUpdate(tableName, rowId, mapped, queryable = db) {
    const nextIsTerminal = TERMINAL_ERROR_STATUSES.has(mapped.status);
    const nextRank = STATUS_RANK[mapped.status] ?? 99;
    const res = await queryable.query(
      `UPDATE ${tableName}
       SET status = $2,
           meta_error_code = COALESCE($3, meta_error_code),
           meta_error_detail = COALESCE($4, meta_error_detail),
           updated_at = NOW()
       WHERE id = $1
         AND status NOT IN ('FAILED', 'CAPPED_131049', 'HELD_FOR_QUALITY', 'RESOLVED_MANUAL')
         AND (
           $5::boolean = TRUE
           OR (
             CASE status
               WHEN 'QUEUED' THEN 0
               WHEN 'SENDING' THEN 1
               WHEN 'SENDING_UNKNOWN' THEN 1
               WHEN 'ACCEPTED' THEN 2
               WHEN 'DELIVERED' THEN 3
               WHEN 'READ' THEN 4
               ELSE 99
             END
           ) < $6::integer
         )
       RETURNING id, status`,
      [rowId, mapped.status, mapped.errorCode, mapped.errorDetail, nextIsTerminal, nextRank]
    );
    return res.rows || [];
  }

  async function lookupByWamid(wamid, queryable = db) {
    const dispRes = await queryable.query(
      `SELECT id, campaign_id, customer_phone, status, wamid
       FROM campaign_dispatches
       WHERE salon_id = $1 AND wamid = $2`,
      [config.salonId, wamid]
    );
    if (dispRes.rows?.[0]) {
      return { dispatch: dispRes.rows[0], testSend: null };
    }
    const testRes = await queryable.query(
      `SELECT id, campaign_id, recipient_phone, status, wamid
       FROM campaign_test_sends
       WHERE salon_id = $1 AND wamid = $2`,
      [config.salonId, wamid]
    );
    return { dispatch: null, testSend: testRes.rows?.[0] || null };
  }

  async function reconcileByRecipientId({ wamid, rawRecipientId, nowMs = Date.now() }) {
    if (!rawRecipientId) return null;
    const norm = normalizeWebhookPhoneE164(rawRecipientId);
    if (!norm.valid) return null;

    const cutoffIso = new Date(nowMs - 24 * 60 * 60 * 1000).toISOString();
    const [dispRes, testRes] = await Promise.all([
      db.query(
        `SELECT id, campaign_id, customer_phone AS phone, status, wamid
         FROM campaign_dispatches
         WHERE salon_id = $1
           AND customer_phone = $2
           AND wamid IS NULL
           AND status IN ('SENDING', 'SENDING_UNKNOWN')
           AND created_at > $3::timestamptz
         ORDER BY created_at DESC
         LIMIT 2`,
        [config.salonId, norm.phoneE164, cutoffIso]
      ),
      db.query(
        `SELECT id, campaign_id, recipient_phone AS phone, status, wamid
         FROM campaign_test_sends
         WHERE salon_id = $1
           AND recipient_phone = $2
           AND wamid IS NULL
           AND status IN ('SENDING', 'SENDING_UNKNOWN')
           AND created_at > $3::timestamptz
         ORDER BY created_at DESC
         LIMIT 2`,
        [config.salonId, norm.phoneE164, cutoffIso]
      ),
    ]);

    const dispRows = dispRes.rows || [];
    const testRows = testRes.rows || [];
    const totalCandidates = dispRows.length + testRows.length;
    if (totalCandidates === 0) return null;

    if (totalCandidates > 1) {
      const table = dispRows.length > 0 && testRows.length > 0
        ? "cross_table"
        : dispRows.length > 0
          ? "campaign_dispatches"
          : "campaign_test_sends";
      logEvent("warn", "ambiguous_recipient_id_reconciliation", {
        salonId: config.salonId,
        table,
        candidateCount: totalCandidates,
        wamid,
        maskedPhone: maskPhone(norm.phoneE164),
      });
      return null;
    }

    const isTestSend = testRows.length === 1;
    const row = isTestSend ? testRows[0] : dispRows[0];
    const tableName = isTestSend ? "campaign_test_sends" : "campaign_dispatches";
    const phone = row.phone || row.customer_phone || row.recipient_phone || norm.phoneE164;

    let claimRes;
    try {
      claimRes = await db.query(
        `UPDATE ${tableName}
         SET wamid = $2, updated_at = NOW()
         WHERE id = $1 AND wamid IS NULL
         RETURNING id`,
        [row.id, wamid]
      );
    } catch (err) {
      if (err?.code === "23505") {
        return null;
      }
      throw err;
    }
    if (!claimRes.rows || claimRes.rows.length === 0) {
      return null;
    }

    logEvent("info", isTestSend ? "test_send_reconciled_unknown_wamid" : "dispatch_reconciled_unknown_wamid", {
      dispatchId: row.id,
      table: tableName,
      wamid,
      maskedPhone: maskPhone(phone),
    });
    return isTestSend
      ? { dispatch: null, testSend: { ...row, recipient_phone: phone, wamid } }
      : { dispatch: { ...row, customer_phone: phone, wamid }, testSend: null };
  }

  async function handleStatusUpdate(rawStatus, nowMs = Date.now()) {
    const wamid = rawStatus?.id;
    const mapped = mapMetaWebhookStatus(rawStatus);
    if (!wamid || !mapped) return { ignored: true };

    const dedupKey = `st:${wamid}:${rawStatus.status}:${rawStatus.timestamp || "0"}`;
    let { dispatch, testSend } = await lookupByWamid(wamid);

    if (!dispatch && !testSend) {
      const reconciled = await reconcileByRecipientId({
        wamid,
        rawRecipientId: rawStatus.recipient_id,
        nowMs,
      });
      if (reconciled) {
        dispatch = reconciled.dispatch;
        testSend = reconciled.testSend;
      } else {
        const retryLookup = await lookupByWamid(wamid);
        dispatch = retryLookup.dispatch;
        testSend = retryLookup.testSend;
      }
    }

    if (!dispatch && !testSend) {
      return { unmatched: true, wamid };
    }

    const nowIso = new Date(nowMs).toISOString();
    const txResult = await withOptionalTx(async (tx) => {
      const isNew = await claimDedupEvent(dedupKey, "STATUS_UPDATE", rawStatus, { wamid }, tx);
      if (!isNew) return { duplicate: true };

      if (testSend) {
        if (isStaleTransition(testSend.status, mapped.status)) {
          return { stale: true, isTestSend: true, currentStatus: testSend.status, nextStatus: mapped.status };
        }
        const updatedTestRows = await applyMonotonicStatusUpdate("campaign_test_sends", testSend.id, mapped, tx);
        if (updatedTestRows.length === 0) {
          return { stale: true, isTestSend: true, currentStatus: testSend.status, nextStatus: mapped.status };
        }
        return { outcome: "updated", isTestSend: true, nextStatus: mapped.status };
      }

      const currentStatus = dispatch.status;
      const nextStatus = mapped.status;
      if (isStaleTransition(currentStatus, nextStatus)) {
        return { stale: true, currentStatus, nextStatus };
      }

      const updatedRows = await applyMonotonicStatusUpdate("campaign_dispatches", dispatch.id, mapped, tx);
      if (updatedRows.length === 0) {
        return { stale: true, currentStatus, nextStatus };
      }

      if (nextStatus === "ACCEPTED" || nextStatus === "DELIVERED" || nextStatus === "READ") {
        await tx.query(
          `UPDATE campaign_contacts
           SET last_contacted_at = COALESCE(last_contacted_at, $3::timestamptz),
               updated_at = NOW()
           WHERE salon_id = $1 AND phone_e164 = $2`,
          [config.salonId, dispatch.customer_phone, nowIso]
        );
      }

      return { outcome: "updated", isTestSend: false, currentStatus, nextStatus };
    });

    if (txResult.duplicate || txResult.stale) {
      return txResult;
    }

    if (txResult.isTestSend) {
      if (mapped.status === "HELD_FOR_QUALITY" || (mapped.errorCode && FATAL_TEMPLATE_ERRORS.has(mapped.errorCode))) {
        const activeRes = await db.query(
          `SELECT id FROM campaigns WHERE salon_id = $1 AND status = 'ACTIVE' LIMIT 1`,
          [config.salonId]
        );
        const activeCampaign = activeRes.rows?.[0];
        if (activeCampaign) {
          const reason =
            mapped.status === "HELD_FOR_QUALITY"
              ? "Circuit breaker: Meta held_for_quality_assessment pacing triggered on test-send"
              : `Circuit breaker: Meta webhook fatal error ${mapped.errorCode} (${mapped.errorDetail}) on test-send`;
          const tripped = await pauseCampaignOnCircuitTrip({
            campaignId: activeCampaign.id,
            reason,
            errorCode: mapped.errorCode,
            dedupKey: `circuit:test_webhook:${testSend.id}:${mapped.status}`,
            payload: { campaignId: activeCampaign.id, reason },
            nowMs,
          });
          if (tripped) {
            return { updated: true, isTestSend: true, nextStatus: mapped.status, circuitTripped: true };
          }
        }
      }

      return { updated: true, isTestSend: true, nextStatus: mapped.status };
    }

    if (sheetsSync) await sheetsSync.enqueueSync(dispatch.customer_phone);

    const nextStatus = txResult.nextStatus;
    if (nextStatus === "HELD_FOR_QUALITY" || (mapped.errorCode && FATAL_TEMPLATE_ERRORS.has(mapped.errorCode))) {
      const reason =
        nextStatus === "HELD_FOR_QUALITY"
          ? "Circuit breaker: Meta held_for_quality_assessment pacing triggered"
          : `Circuit breaker: Meta webhook fatal error ${mapped.errorCode} (${mapped.errorDetail})`;
      const tripped = await pauseCampaignOnCircuitTrip({
        campaignId: dispatch.campaign_id,
        reason,
        errorCode: mapped.errorCode,
        dedupKey: `circuit:webhook:${dispatch.id}:${nextStatus}`,
        payload: { campaignId: dispatch.campaign_id, reason },
        nowMs,
      });
      if (tripped) {
        return { updated: true, nextStatus, circuitTripped: true };
      }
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

    const norm = normalizeWebhookPhoneE164(rawMsg.from);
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
    const cutoff30dIso = new Date(nowMs - 30 * 24 * 60 * 60 * 1000).toISOString();

    const txOutcome = await withOptionalTx(async (tx) => {
      const isNew = await claimDedupEvent(dedupKey, eventType, rawMsg, {
        wamid: msgId,
        customerPhone: senderPhone,
      }, tx);
      if (!isNew) return { duplicate: true };

      let dispatch = null;
      const contextWamid = rawMsg.context?.id || null;
      if (contextWamid) {
        const ctxRes = await tx.query(
          `SELECT id, campaign_id, poster_id, customer_phone, reply_class, handoff_sent_at
           FROM campaign_dispatches
           WHERE salon_id = $1 AND wamid = $2`,
          [config.salonId, contextWamid]
        );
        dispatch = ctxRes.rows?.[0] || null;
      }

      if (!dispatch) {
        const recentRes = await tx.query(
          `SELECT id, campaign_id, poster_id, customer_phone, reply_class, handoff_sent_at
           FROM campaign_dispatches
           WHERE salon_id = $1
             AND customer_phone = $2
             AND status IN ('ACCEPTED', 'DELIVERED', 'READ')
             AND created_at > $3::timestamptz
           ORDER BY created_at DESC
           LIMIT 1`,
          [config.salonId, senderPhone, cutoff30dIso]
        );
        dispatch = recentRes.rows?.[0] || null;
      }

      if (classification === "OPTED_OUT") {
        await tx.query(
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
          await tx.query(
            `UPDATE campaign_dispatches SET reply_class = 'OPTED_OUT', updated_at = NOW() WHERE id = $1`,
            [dispatch.id]
          );
        }
        return { mode: "OPTED_OUT", dispatch };
      }

      // Suppress replies from already opted-out contacts so they never flip to LEAD_GENERATED or get Aura links
      const optCheckRes = await tx.query(
        `SELECT opted_out FROM campaign_contacts WHERE salon_id = $1 AND phone_e164 = $2`,
        [config.salonId, senderPhone]
      );
      if (optCheckRes.rows?.[0]?.opted_out === true || dispatch?.reply_class === "OPTED_OUT") {
        return { mode: "OPTED_OUT_SUPPRESSED", dispatch };
      }

      if (!dispatch) {
        return { mode: "UNMATCHED" };
      }

      if (classification === "NOT_INTERESTED") {
        await tx.query(
          `UPDATE campaign_dispatches
           SET reply_class = 'NOT_INTERESTED', lead_reply_text = $2, updated_at = NOW()
           WHERE id = $1`,
          [dispatch.id, extracted.text.slice(0, 300)]
        );
        await tx.query(
          `UPDATE campaign_contacts
           SET last_reply_class = 'NOT_INTERESTED', last_reply_text = $3, updated_at = NOW()
           WHERE salon_id = $1 AND phone_e164 = $2`,
          [config.salonId, senderPhone, extracted.text.slice(0, 300)]
        );
        return { mode: "NOT_INTERESTED", dispatch };
      }

      await tx.query(
        `UPDATE campaign_dispatches
         SET reply_class = 'LEAD_GENERATED',
             lead_generated_at = COALESCE(lead_generated_at, NOW()),
             lead_reply_text = $2,
             updated_at = NOW()
         WHERE id = $1`,
        [dispatch.id, extracted.text.slice(0, 300)]
      );
      await tx.query(
        `UPDATE campaign_contacts
         SET last_lead_at = NOW(),
             last_reply_class = 'LEAD_GENERATED',
             last_reply_text = $3,
             updated_at = NOW()
         WHERE salon_id = $1 AND phone_e164 = $2`,
        [config.salonId, senderPhone, extracted.text.slice(0, 300)]
      );
      return { mode: "LEAD_GENERATED", dispatch };
    });

    if (txOutcome.duplicate) return { duplicate: true };

    if (txOutcome.mode === "OPTED_OUT") {
      if (sheetsSync) await sheetsSync.enqueueSync(senderPhone);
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
      if (txOutcome.dispatch) {
        await evaluateCircuitBreaker(txOutcome.dispatch.campaign_id, nowMs);
      }
      return { classification: "OPTED_OUT", matched: Boolean(txOutcome.dispatch) };
    }

    if (txOutcome.mode === "OPTED_OUT_SUPPRESSED") {
      return {
        classification: "OPTED_OUT_SUPPRESSED",
        matched: Boolean(txOutcome.dispatch),
        handoffSent: false,
      };
    }

    if (txOutcome.mode === "UNMATCHED") {
      return { classification, matched: false };
    }

    if (txOutcome.mode === "NOT_INTERESTED") {
      if (sheetsSync) await sheetsSync.enqueueSync(senderPhone);
      return { classification: "NOT_INTERESTED", matched: true, handoffSent: false };
    }

    const dispatch = txOutcome.dispatch;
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
    const results = { statuses: [], messages: [], ignoredChanges: 0 };
    if (!body || body.object !== "whatsapp_business_account" || !Array.isArray(body.entry)) {
      return results;
    }

    for (const entry of body.entry) {
      const entryId = entry?.id ? String(entry.id) : "";
      for (const change of entry.changes || []) {
        const value = change?.value;
        if (!value) continue;

        const incomingPhoneId = value?.metadata?.phone_number_id
          ? String(value.metadata.phone_number_id)
          : "";
        const hasMessageOrStatus = Array.isArray(value.statuses) || Array.isArray(value.messages);
        if (hasMessageOrStatus) {
          if (!incomingPhoneId || (config.phoneNumberId && incomingPhoneId !== String(config.phoneNumberId))) {
            results.ignoredChanges += 1;
            logEvent(
              "info",
              incomingPhoneId ? "webhook_ignored_other_phone_number_id" : "webhook_ignored_missing_phone_number_id",
              {
                expectedPhoneNumberId: config.phoneNumberId || null,
                incomingPhoneNumberId: incomingPhoneId || null,
              }
            );
            continue;
          }
        } else if (incomingPhoneId) {
          if (config.phoneNumberId && incomingPhoneId !== String(config.phoneNumberId)) {
            results.ignoredChanges += 1;
            logEvent("info", "webhook_ignored_other_phone_number_id", {
              expectedPhoneNumberId: config.phoneNumberId,
              incomingPhoneNumberId: incomingPhoneId,
            });
            continue;
          }
        } else if (!config.wabaId || entryId !== String(config.wabaId)) {
          results.ignoredChanges += 1;
          logEvent("info", "webhook_ignored_unverified_waba", {
            entryId: entryId || null,
            configuredWabaId: config.wabaId || null,
          });
          continue;
        }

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
  normalizeWebhookPhoneE164,
  classifyInboundReply,
  extractInboundMessageContent,
  mapMetaWebhookStatus,
  createWebhookHandler,
};
