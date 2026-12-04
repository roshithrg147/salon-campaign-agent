"use strict";

const test = require("node:test");
const assert = require("node:assert/strict");

const { loadConfig, getIstTodayIso } = require("../services/config");
const { classifyInboundReply, createWebhookHandler } = require("../services/webhook-handler");

function makeConfig() {
  return loadConfig(
    {
      SALON_ID: "salon_test",
      SALON_NAME: "Natural's Unisex Salon",
      AURA_BOOKING_PHONE: "919999888877",
      AURA_BOOKING_PREFILL: "Hi, I want to book!",
    },
    { skipValidation: true }
  );
}

function createWebhookMockDb(nowMs) {
  const state = {
    campaigns: [{ id: "camp_1", salon_id: "salon_test", status: "ACTIVE", pause_reason: null }],
    contacts: [
      { salon_id: "salon_test", phone_e164: "+919876543210", opted_out: false, last_reply_class: null },
      { salon_id: "salon_test", phone_e164: "+919876543211", opted_out: false, last_reply_class: null },
      { salon_id: "salon_test", phone_e164: "+919876543212", opted_out: false, last_reply_class: null },
    ],
    dispatches: [
      {
        id: "d1",
        salon_id: "salon_test",
        campaign_id: "camp_1",
        poster_id: "p1",
        customer_phone: "+919876543210",
        ist_send_date: getIstTodayIso(nowMs),
        status: "ACCEPTED",
        wamid: "wamid_1",
        reply_class: null,
        handoff_sent_at: null,
        created_at: new Date(nowMs - 60000).toISOString(),
      },
      {
        id: "d_unknown",
        salon_id: "salon_test",
        campaign_id: "camp_1",
        poster_id: "p2",
        customer_phone: "+919876543211",
        ist_send_date: getIstTodayIso(nowMs),
        status: "SENDING_UNKNOWN",
        wamid: null,
        reply_class: null,
        handoff_sent_at: null,
        created_at: new Date(nowMs - 120000).toISOString(),
      },
      {
        id: "d_no",
        salon_id: "salon_test",
        campaign_id: "camp_1",
        poster_id: "p1",
        customer_phone: "+919876543212",
        ist_send_date: getIstTodayIso(nowMs),
        status: "DELIVERED",
        wamid: "wamid_no",
        reply_class: null,
        handoff_sent_at: null,
        created_at: new Date(nowMs - 60000).toISOString(),
      },
    ],
    testSends: [],
    events: [],
  };

  async function query(sql, params = []) {
    const s = sql.replace(/\s+/g, " ").trim();

    if (s.startsWith("INSERT INTO campaign_events")) {
      const [salonId, dedupKey] = params;
      if (state.events.some((e) => e.salon_id === salonId && e.dedup_key === dedupKey)) return { rows: [] };
      const ev = { id: state.events.length + 1, salon_id: salonId, dedup_key: dedupKey, event_type: params[2], wamid: params[3], customer_phone: params[4] };
      state.events.push(ev);
      return { rows: [{ id: ev.id }] };
    }

    if (s.includes("FROM campaign_dispatches WHERE salon_id = $1 AND wamid = $2")) {
      const d = state.dispatches.find((x) => x.salon_id === params[0] && x.wamid === params[1]);
      return { rows: d ? [{ ...d }] : [] };
    }

    if (s.includes("FROM campaign_test_sends WHERE salon_id = $1 AND wamid = $2")) {
      const t = state.testSends.find((x) => x.salon_id === params[0] && x.wamid === params[1]);
      return { rows: t ? [{ ...t }] : [] };
    }

    if (s.includes("FROM campaigns WHERE salon_id = $1 AND status = 'ACTIVE' LIMIT 1")) {
      const c = state.campaigns.find((x) => x.salon_id === params[0] && x.status === "ACTIVE");
      return { rows: c ? [{ id: c.id }] : [] };
    }

    if (s.includes("FROM campaign_dispatches WHERE salon_id = $1") && s.includes("AND wamid IS NULL AND status IN ('SENDING', 'SENDING_UNKNOWN')")) {
      const rows = state.dispatches
        .filter(
          (x) =>
            x.salon_id === params[0] &&
            x.customer_phone === params[1] &&
            x.wamid === null &&
            (x.status === "SENDING" || x.status === "SENDING_UNKNOWN")
        )
        .slice(0, 2)
        .map((x) => ({ ...x, phone: x.customer_phone }));
      return { rows };
    }

    if (s.startsWith("UPDATE campaign_dispatches SET wamid = $2")) {
      const d = state.dispatches.find((x) => x.id === params[0]);
      if (d && d.wamid === null) d.wamid = params[1];
      return { rows: [] };
    }

    if (s.includes("FROM campaign_test_sends WHERE salon_id = $1") && s.includes("AND wamid IS NULL AND status IN ('SENDING', 'SENDING_UNKNOWN')")) {
      const rows = state.testSends
        .filter(
          (x) =>
            x.salon_id === params[0] &&
            x.recipient_phone === params[1] &&
            x.wamid === null &&
            (x.status === "SENDING" || x.status === "SENDING_UNKNOWN")
        )
        .slice(0, 2)
        .map((x) => ({ ...x, phone: x.recipient_phone }));
      return { rows };
    }

    if (s.startsWith("UPDATE campaign_test_sends SET wamid = $2")) {
      const t = state.testSends.find((x) => x.id === params[0]);
      if (t && t.wamid === null) t.wamid = params[1];
      return { rows: [] };
    }

    if (s.startsWith("UPDATE campaign_test_sends SET status = $2")) {
      const t = state.testSends.find((x) => x.id === params[0]);
      if (!t) return { rows: [] };
      const terminal = new Set(["FAILED", "CAPPED_131049", "HELD_FOR_QUALITY", "RESOLVED_MANUAL"]);
      if (terminal.has(t.status)) return { rows: [] };
      const rank = { QUEUED: 0, SENDING: 1, SENDING_UNKNOWN: 1, ACCEPTED: 2, DELIVERED: 3, READ: 4 };
      const nextIsTerminal = params.length >= 5 ? Boolean(params[4]) : terminal.has(params[1]);
      const nextRank = params.length >= 6 ? Number(params[5]) : rank[params[1]] ?? 99;
      const curRank = rank[t.status] ?? 99;
      if (!nextIsTerminal && curRank >= nextRank) return { rows: [] };
      t.status = params[1];
      t.meta_error_code = params[2] ?? t.meta_error_code;
      t.meta_error_detail = params[3] ?? t.meta_error_detail;
      return { rows: [{ id: t.id, status: t.status }] };
    }

    if (s.startsWith("UPDATE campaign_dispatches SET status = $2")) {
      const d = state.dispatches.find((x) => x.id === params[0]);
      if (!d) return { rows: [] };
      const terminal = new Set(["FAILED", "CAPPED_131049", "HELD_FOR_QUALITY", "RESOLVED_MANUAL"]);
      if (terminal.has(d.status)) return { rows: [] };
      const rank = { QUEUED: 0, SENDING: 1, SENDING_UNKNOWN: 1, ACCEPTED: 2, DELIVERED: 3, READ: 4 };
      const nextIsTerminal = params.length >= 5 ? Boolean(params[4]) : terminal.has(params[1]);
      const nextRank = params.length >= 6 ? Number(params[5]) : rank[params[1]] ?? 99;
      const curRank = rank[d.status] ?? 99;
      if (!nextIsTerminal && curRank >= nextRank) return { rows: [] };
      d.status = params[1];
      d.meta_error_code = params[2] ?? d.meta_error_code;
      d.meta_error_detail = params[3] ?? d.meta_error_detail;
      return { rows: [{ id: d.id, status: d.status }] };
    }

    if (s.includes("AND status IN ('ACCEPTED', 'DELIVERED', 'READ')")) {
      const d = state.dispatches.find(
        (x) =>
          x.salon_id === params[0] &&
          x.customer_phone === params[1] &&
          ["ACCEPTED", "DELIVERED", "READ"].includes(x.status)
      );
      return { rows: d ? [{ ...d }] : [] };
    }

    if (s.startsWith("INSERT INTO campaign_contacts")) {
      const [salonId, phone, replyText] = params;
      let c = state.contacts.find((x) => x.salon_id === salonId && x.phone_e164 === phone);
      if (!c) {
        c = { salon_id: salonId, phone_e164: phone, opted_out: true, last_reply_class: "OPTED_OUT", last_reply_text: replyText };
        state.contacts.push(c);
      } else {
        c.opted_out = true;
        c.last_reply_class = "OPTED_OUT";
        c.last_reply_text = replyText;
      }
      return { rows: [] };
    }

    if (s.startsWith("UPDATE campaign_dispatches SET reply_class = 'OPTED_OUT'")) {
      const d = state.dispatches.find((x) => x.id === params[0]);
      if (d) d.reply_class = "OPTED_OUT";
      return { rows: [] };
    }

    if (s.startsWith("UPDATE campaign_dispatches SET reply_class = 'NOT_INTERESTED'")) {
      const d = state.dispatches.find((x) => x.id === params[0]);
      if (d) {
        d.reply_class = "NOT_INTERESTED";
        d.lead_reply_text = params[1];
      }
      return { rows: [] };
    }

    if (s.startsWith("UPDATE campaign_contacts SET last_reply_class = 'NOT_INTERESTED'")) {
      const c = state.contacts.find((x) => x.salon_id === params[0] && x.phone_e164 === params[1]);
      if (c) {
        c.last_reply_class = "NOT_INTERESTED";
        c.last_reply_text = params[2];
      }
      return { rows: [] };
    }

    if (s.startsWith("UPDATE campaign_dispatches SET reply_class = 'LEAD_GENERATED'")) {
      const d = state.dispatches.find((x) => x.id === params[0]);
      if (d) {
        d.reply_class = "LEAD_GENERATED";
        d.lead_generated_at = d.lead_generated_at || new Date().toISOString();
        d.lead_reply_text = params[1];
      }
      return { rows: [] };
    }

    if (s.startsWith("UPDATE campaign_contacts SET last_lead_at = NOW()")) {
      const c = state.contacts.find((x) => x.salon_id === params[0] && x.phone_e164 === params[1]);
      if (c) {
        c.last_reply_class = "LEAD_GENERATED";
        c.last_reply_text = params[2];
      }
      return { rows: [] };
    }

    if (s.startsWith("UPDATE campaign_dispatches SET handoff_sent_at = NOW() WHERE id = $1 AND handoff_sent_at IS NULL")) {
      const d = state.dispatches.find((x) => x.id === params[0] && x.handoff_sent_at === null);
      if (!d) return { rows: [] };
      d.handoff_sent_at = new Date().toISOString();
      return { rows: [{ id: d.id }] };
    }

    if (s.includes("COUNT(*) FILTER (WHERE reply_class = 'OPTED_OUT')::int AS opt_outs")) {
      const todays = state.dispatches.filter(
        (d) => d.salon_id === params[0] && d.campaign_id === params[1] && d.ist_send_date === params[2]
      );
      return {
        rows: [
          {
            attempts: todays.length,
            hard_fails: todays.filter((d) => d.status === "FAILED" && d.meta_error_detail !== "OPTED_OUT_PRE_SEND").length,
            opt_outs: todays.filter((d) => d.reply_class === "OPTED_OUT").length,
          },
        ],
      };
    }

    return { rows: [] };
  }

  return { state, query };
}

test("3-way inbound classifier separates OPTED_OUT, NOT_INTERESTED, and LEAD_GENERATED accurately", () => {
  assert.equal(classifyInboundReply("Please stop messaging", "text"), "OPTED_OUT");
  assert.equal(classifyInboundReply("wrong number", "text"), "OPTED_OUT");
  assert.equal(classifyInboundReply("nonstop glow offer please!", "text"), "LEAD_GENERATED");
  assert.equal(classifyInboundReply("No thanks", "text"), "NOT_INTERESTED");
  assert.equal(classifyInboundReply("Not interested.", "text"), "NOT_INTERESTED");
  assert.equal(classifyInboundReply("CAMPAIGN_INTERESTED", "button"), "LEAD_GENERATED");
  assert.equal(classifyInboundReply("How much for the hair spa?", "text"), "LEAD_GENERATED");
});

test("Status webhooks enforce monotonic progression, reconcile SENDING_UNKNOWN via recipient_id, and trip circuit breaker", async () => {
  const nowMs = Date.parse("2026-12-03T08:00:00Z");
  const config = makeConfig();
  const db = createWebhookMockDb(nowMs);
  const pausedReasons = [];
  const queuedSyncs = [];

  const handler = createWebhookHandler({
    config,
    db,
    metaApi: { sendTextReply: async () => ({ ok: true }) },
    campaignWorker: {
      setCampaignStatus: async ({ pauseReason }) => {
        pausedReasons.push(pauseReason);
      },
    },
    sheetsSync: { enqueueSync: async (ph) => queuedSyncs.push(ph) },
  });

  // 1. Out-of-order: READ arrives first, then DELIVERED -> must stay READ!
  await handler.handleStatusUpdate({ id: "wamid_1", status: "read", timestamp: "100" }, nowMs);
  assert.equal(db.state.dispatches[0].status, "READ");
  const stale = await handler.handleStatusUpdate({ id: "wamid_1", status: "delivered", timestamp: "99" }, nowMs);
  assert.equal(stale.stale, true);
  assert.equal(db.state.dispatches[0].status, "READ");

  // 2. Duplicate status event ignored
  const dup = await handler.handleStatusUpdate({ id: "wamid_1", status: "read", timestamp: "100" }, nowMs);
  assert.equal(dup.duplicate, true);

  // 3. Codex High #4: SENDING_UNKNOWN reconciled via recipient_id when wamid was NULL
  const rec = await handler.handleStatusUpdate(
    { id: "wamid_late_recovered", status: "delivered", recipient_id: "919876543211", timestamp: "105" },
    nowMs
  );
  assert.equal(rec.updated, true);
  assert.equal(db.state.dispatches[1].wamid, "wamid_late_recovered");
  assert.equal(db.state.dispatches[1].status, "DELIVERED");

  // 4. Error 131049 marks CAPPED_131049 without tripping fatal circuit breaker
  await handler.handleStatusUpdate(
    { id: "wamid_no", status: "failed", timestamp: "110", errors: [{ code: 131049, title: "Frequency cap" }] },
    nowMs
  );
  assert.equal(db.state.dispatches[2].status, "CAPPED_131049");
  assert.equal(pausedReasons.length, 0);

  // 5. held_for_quality_assessment trips circuit breaker immediately
  db.state.dispatches[0].status = "ACCEPTED";
  await handler.handleStatusUpdate({ id: "wamid_1", status: "held_for_quality_assessment", timestamp: "120" }, nowMs);
  assert.equal(db.state.dispatches[0].status, "HELD_FOR_QUALITY");
  assert.equal(pausedReasons.length, 1);
  assert.match(pausedReasons[0], /held_for_quality_assessment/);
});

test("Inbound webhooks handle Quick Reply LEAD + single EXP-1 handoff, NOT_INTERESTED, reactions, and matched/unmatched STOP", async () => {
  const nowMs = Date.parse("2026-12-03T08:00:00Z");
  const config = makeConfig();
  const db = createWebhookMockDb(nowMs);
  const sentReplies = [];

  const handler = createWebhookHandler({
    config,
    db,
    metaApi: {
      sendTextReply: async (args) => {
        sentReplies.push(args);
        return { ok: true };
      },
    },
    campaignWorker: { setCampaignStatus: async () => {} },
    sheetsSync: { enqueueSync: async () => {} },
  });

  // 1. Reaction ignored
  const react = await handler.handleInboundMessage({ id: "m_react", from: "919876543210", type: "reaction" }, nowMs);
  assert.equal(react.ignored, true);

  // 2. Quick Reply button tap -> LEAD_GENERATED + 1 EXP-1 wa.me handoff
  const btn = await handler.handleInboundMessage(
    {
      id: "m_btn",
      from: "919876543210",
      type: "button",
      context: { id: "wamid_1" },
      button: { payload: "CAMPAIGN_INTERESTED", text: "I'm Interested" },
    },
    nowMs
  );
  assert.equal(btn.classification, "LEAD_GENERATED");
  assert.equal(btn.handoffSent, true);
  assert.equal(sentReplies.length, 1);
  assert.match(sentReplies[0].text, /https:\/\/wa\.me\/919999888877\?text=/);

  // 3. Second text from same lead does NOT send duplicate Aura link!
  const text2 = await handler.handleInboundMessage(
    { id: "m_t2", from: "919876543210", type: "text", text: { body: "Is Sunday open?" } },
    nowMs
  );
  assert.equal(text2.handoffSent, false);
  assert.equal(sentReplies.length, 1);

  // 4. "No thanks" -> NOT_INTERESTED, ZERO Aura handoff!
  const neg = await handler.handleInboundMessage(
    { id: "m_no", from: "919876543212", type: "text", context: { id: "wamid_no" }, text: { body: "No thanks" } },
    nowMs
  );
  assert.equal(neg.classification, "NOT_INTERESTED");
  assert.equal(neg.handoffSent, false);
  assert.equal(db.state.dispatches[2].reply_class, "NOT_INTERESTED");
  assert.equal(sentReplies.length, 1);

  // 5. Unmatched sender sends STOP -> still persisted as opted_out = true + 1 polite confirmation!
  const unmStop = await handler.handleInboundMessage(
    { id: "m_stop_unm", from: "919811122233", type: "text", text: { body: "Please stop" } },
    nowMs
  );
  assert.equal(unmStop.classification, "OPTED_OUT");
  assert.equal(unmStop.matched, false);
  const unmContact = db.state.contacts.find((c) => c.phone_e164 === "+919811122233");
  assert.equal(unmContact.opted_out, true);
  assert.equal(sentReplies.length, 2);
  assert.match(sentReplies[1].text, /unsubscribed/i);
});

test("Fail-closed webhook WABA/phone_number_id isolation, ambiguous recipient_id refusal & error_data.details", async () => {
  const nowMs = Date.parse("2026-12-04T06:00:00Z");
  const configNoWaba = loadConfig({ SALON_ID: "salon_test", PHONE_NUMBER_ID: "PN_CAMP" }, { skipValidation: true });
  const db1 = createWebhookMockDb(nowMs);
  const handlerNoWaba = createWebhookHandler({ config: configNoWaba, db: db1, metaApi: {}, campaignWorker: { setCampaignStatus: async () => {} } });

  // Co-subscribed app (PN_AURA) + metadata-less WABA event when WABA_ID unset -> dropped with 0 DB writes
  const ignored = await handlerNoWaba.handleWebhookPayload({
    object: "whatsapp_business_account",
    entry: [
      { id: "WABA_CAMP", changes: [{ value: { metadata: { phone_number_id: "PN_AURA" }, statuses: [{ id: "w_other", status: "sent" }] } }] },
      { id: "WABA_CAMP", changes: [{ value: { statuses: [{ id: "w_meta", status: "sent" }] } }] },
    ],
  }, nowMs);
  assert.equal(ignored.ignoredChanges, 2);
  assert.equal(db1.state.events.length, 0);

  // With WABA_ID configured, metadata-less statuses/messages MUST still be dropped (D5), while non-message WABA events pass
  const configWaba = loadConfig({ SALON_ID: "salon_test", PHONE_NUMBER_ID: "PN_CAMP", WABA_ID: "WABA_CAMP" }, { skipValidation: true });
  const db2 = createWebhookMockDb(nowMs);
  db2.state.testSends.push(
    { id: "t_a", salon_id: "salon_test", campaign_id: "camp_1", recipient_phone: "+919876500001", status: "SENDING", wamid: null, created_at: new Date(nowMs).toISOString() },
    { id: "t_b", salon_id: "salon_test", campaign_id: "camp_1", recipient_phone: "+919876500001", status: "SENDING", wamid: null, created_at: new Date(nowMs).toISOString() },
    { id: "t_c", salon_id: "salon_test", campaign_id: "camp_1", recipient_phone: "+919876500002", status: "ACCEPTED", wamid: "w_det", created_at: new Date(nowMs).toISOString() }
  );
  const handlerWaba = createWebhookHandler({ config: configWaba, db: db2, metaApi: {}, campaignWorker: { setCampaignStatus: async () => {} } });

  const ignoredMissingPhone = await handlerWaba.handleWebhookPayload({
    object: "whatsapp_business_account",
    entry: [
      { id: "WABA_CAMP", changes: [{ value: { statuses: [{ id: "w_det", status: "delivered" }] } }] },
      { id: "WABA_CAMP", changes: [{ value: { messages: [{ id: "m_no_meta", from: "919876500002", type: "text", text: { body: "STOP" } }] } }] },
    ],
  }, nowMs);
  assert.equal(ignoredMissingPhone.ignoredChanges, 2);
  assert.equal(db2.state.events.length, 0);

  // Ambiguous recipient_id reconciliation (>=2 SENDING rows for same phone) refuses guess
  const ambigRes = await handlerWaba.handleStatusUpdate({ id: "w_unknown_2", status: "delivered", recipient_id: "919876500001", timestamp: "300" }, nowMs);
  assert.equal(ambigRes.unmatched, true);
  assert.equal(db2.state.testSends[0].wamid, null);
  assert.equal(db2.state.testSends[1].wamid, null);

  // error_data.details captured on failure
  const detRes = await handlerWaba.handleStatusUpdate(
    { id: "w_det", status: "failed", timestamp: "301", errors: [{ code: 131026, title: "Message undeliverable", error_data: { details: "Target not on WhatsApp" } }] },
    nowMs
  );
  assert.equal(detRes.isTestSend, true);
  assert.match(db2.state.testSends[2].meta_error_detail, /Target not on WhatsApp/);
});

test("Test-send isolation vs ACTIVE campaign pause on 131042, 131026 non-fatal exclusion, and concurrent SQL rank guard", async () => {
  const nowMs = Date.parse("2026-12-04T06:00:00Z");
  const config = loadConfig({ SALON_ID: "salon_test", PHONE_NUMBER_ID: "PN_CAMP", WABA_ID: "WABA_CAMP" }, { skipValidation: true });
  const db = createWebhookMockDb(nowMs);
  db.state.campaigns.push({ id: "camp_draft", salon_id: "salon_test", status: "DRAFT", pause_reason: null });
  db.state.testSends.push({ id: "t_draft", salon_id: "salon_test", campaign_id: "camp_draft", recipient_phone: "+919876500010", status: "ACCEPTED", wamid: "w_test_131042", created_at: new Date(nowMs).toISOString() });

  const pauses = [];
  const alerts = [];
  const syncs = [];
  const handler = createWebhookHandler({
    config,
    db,
    metaApi: {},
    campaignWorker: {
      setCampaignStatus: async (arg) => pauses.push(arg),
      notifyOwnerOnPause: async (arg) => alerts.push(arg),
    },
    sheetsSync: { enqueueSync: async (p) => syncs.push(p) },
  });

  // 131026 on customer dispatch does NOT pause campaign
  db.state.dispatches[0].wamid = "w_131026";
  await handler.handleStatusUpdate({ id: "w_131026", status: "failed", timestamp: "100", errors: [{ code: 131026, title: "Undeliverable" }] }, nowMs);
  assert.equal(pauses.length, 0);

  // Concurrent webhook race between SELECT ('ACCEPTED') and SQL rank UPDATE ('READ' committed in parallel)
  const origQuery = db.query;
  db.query = async (sql, params) => {
    if (sql.replace(/\s+/g, " ").includes("UPDATE campaign_dispatches SET status = $2")) {
      db.state.dispatches[0].status = "READ"; // Another worker upgraded to READ just before our UPDATE!
      db.state.dispatches[0].wamid = "w_race";
    }
    return origQuery(sql, params);
  };
  db.state.dispatches[0].status = "ACCEPTED";
  db.state.dispatches[0].wamid = "w_race";
  const raceRes = await handler.handleStatusUpdate({ id: "w_race", status: "delivered", timestamp: "150" }, nowMs);
  assert.equal(raceRes.stale, true);
  assert.equal(db.state.dispatches[0].status, "READ");
  db.query = origQuery;

  // Test-send 131042 skips customer sheetsSync and pauses ACTIVE camp_1 (not DRAFT camp_draft!)
  const fatalRes = await handler.handleWebhookPayload({
    object: "whatsapp_business_account",
    entry: [{
      id: "WABA_CAMP",
      changes: [{
        value: {
          metadata: { phone_number_id: "PN_CAMP" },
          statuses: [{ id: "w_test_131042", status: "failed", timestamp: "200", errors: [{ code: 131042, title: "Business eligibility payment issue" }] }],
        },
      }],
    }],
  }, nowMs);
  assert.equal(fatalRes.statuses[0].circuitTripped, true);
  assert.equal(pauses.length, 1);
  assert.equal(pauses[0].campaignId, "camp_1");
  assert.equal(alerts.length, 1);
  assert.equal(alerts[0].errorCode, 131042);
  assert.equal(syncs.some((p) => p === "+919876500010"), false);
});
