"use strict";

const test = require("node:test");
const assert = require("node:assert/strict");

const { loadConfig, getIstTodayIso } = require("../services/config");
const { classifyInboundReply, normalizeWebhookPhoneE164, createWebhookHandler } = require("../services/webhook-handler");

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
    campaigns: [{ id: "camp_1", salon_id: "salon_test", status: "ACTIVE", pause_reason: null, circuit_reset_at: null }],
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

    if (s.startsWith("SELECT status, circuit_reset_at FROM campaigns WHERE salon_id = $1 AND id = $2")) {
      const c = state.campaigns.find((x) => x.salon_id === params[0] && x.id === params[1]);
      return { rows: c ? [{ status: c.status, circuit_reset_at: c.circuit_reset_at || null }] : [] };
    }

    if (s.startsWith("SELECT opted_out FROM campaign_contacts WHERE salon_id = $1 AND phone_e164 = $2")) {
      const c = state.contacts.find((x) => x.salon_id === params[0] && x.phone_e164 === params[1]);
      return { rows: c ? [{ opted_out: Boolean(c.opted_out) }] : [] };
    }

    if (s.includes("FROM campaign_dispatches WHERE salon_id = $1") && s.includes("AND wamid IS NULL AND status IN ('SENDING', 'SENDING_UNKNOWN')")) {
      const cutoffMs = params[2] ? new Date(params[2]).getTime() : 0;
      const rows = state.dispatches
        .filter(
          (x) =>
            x.salon_id === params[0] &&
            x.customer_phone === params[1] &&
            x.wamid === null &&
            (x.status === "SENDING" || x.status === "SENDING_UNKNOWN") &&
            new Date(x.created_at || 0).getTime() > cutoffMs
        )
        .sort((a, b) => new Date(b.created_at || 0).getTime() - new Date(a.created_at || 0).getTime())
        .slice(0, 2)
        .map((x) => ({ ...x, phone: x.customer_phone }));
      return { rows };
    }

    if (s.startsWith("UPDATE campaign_dispatches SET wamid = $2")) {
      const d = state.dispatches.find((x) => x.id === params[0] && x.wamid === null);
      if (!d) return { rows: [] };
      d.wamid = params[1];
      return { rows: [{ id: d.id }] };
    }

    if (s.includes("FROM campaign_test_sends WHERE salon_id = $1") && s.includes("AND wamid IS NULL AND status IN ('SENDING', 'SENDING_UNKNOWN')")) {
      const cutoffMs = params[2] ? new Date(params[2]).getTime() : 0;
      const rows = state.testSends
        .filter(
          (x) =>
            x.salon_id === params[0] &&
            x.recipient_phone === params[1] &&
            x.wamid === null &&
            (x.status === "SENDING" || x.status === "SENDING_UNKNOWN") &&
            new Date(x.created_at || 0).getTime() > cutoffMs
        )
        .sort((a, b) => new Date(b.created_at || 0).getTime() - new Date(a.created_at || 0).getTime())
        .slice(0, 2)
        .map((x) => ({ ...x, phone: x.recipient_phone }));
      return { rows };
    }

    if (s.startsWith("UPDATE campaign_test_sends SET wamid = $2")) {
      const t = state.testSends.find((x) => x.id === params[0] && x.wamid === null);
      if (!t) return { rows: [] };
      t.wamid = params[1];
      return { rows: [{ id: t.id }] };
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
      const cutoffMs = params[2] ? new Date(params[2]).getTime() : 0;
      const matches = state.dispatches
        .filter(
          (x) =>
            x.salon_id === params[0] &&
            x.customer_phone === params[1] &&
            ["ACCEPTED", "DELIVERED", "READ"].includes(x.status) &&
            new Date(x.created_at || 0).getTime() > cutoffMs
        )
        .sort((a, b) => new Date(b.created_at || 0).getTime() - new Date(a.created_at || 0).getTime());
      return { rows: matches.length ? [{ ...matches[0] }] : [] };
    }

    if (s.startsWith("UPDATE campaign_contacts SET last_contacted_at = COALESCE(last_contacted_at")) {
      const c = state.contacts.find((x) => x.salon_id === params[0] && x.phone_e164 === params[1]);
      if (c && !c.last_contacted_at) {
        c.last_contacted_at = params[2];
      }
      return { rows: [] };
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
      const resetMs = params[3] ? new Date(params[3]).getTime() : null;
      const todays = state.dispatches.filter(
        (d) =>
          d.salon_id === params[0] &&
          d.campaign_id === params[1] &&
          d.ist_send_date === params[2] &&
          (resetMs === null || new Date(d.created_at || 0).getTime() >= resetMs)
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

  const mockDb = { state, query };
  mockDb.withTransaction = async function withTransaction(fn) {
    const snap = JSON.stringify(state);
    try {
      return await fn({ query: (...args) => mockDb.query(...args) });
    } catch (err) {
      const restored = JSON.parse(snap);
      state.campaigns = restored.campaigns;
      state.contacts = restored.contacts;
      state.dispatches = restored.dispatches;
      state.testSends = restored.testSends;
      state.events = restored.events;
      throw err;
    }
  };

  return mockDb;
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

test("Phase 3.4: Webhook TTL boundaries (24h reconcile & 30d inbound), TX dedup rollback, watermark resume, opt-out suppression & international E.164", async () => {
  const nowMs = Date.now();
  const config = loadConfig({ SALON_ID: "salon_test", PHONE_NUMBER_ID: "PN_CAMP", WABA_ID: "WABA_CAMP", AURA_BOOKING_PHONE: "919999888877" }, { skipValidation: true });
  const db = createWebhookMockDb(nowMs);
  db.state.dispatches = [];
  db.state.contacts = [
    { salon_id: "salon_test", phone_e164: "+919876543210", opted_out: false, last_reply_class: null, last_contacted_at: null },
    { salon_id: "salon_test", phone_e164: "+919876543211", opted_out: false, last_reply_class: null, last_contacted_at: null },
    { salon_id: "salon_test", phone_e164: "+919876543212", opted_out: true, last_reply_class: "OPTED_OUT", last_contacted_at: null },
    { salon_id: "salon_test", phone_e164: "+447911123456", opted_out: false, last_reply_class: null, last_contacted_at: null },
  ];

  // 1. E.164 normalization without '+' preserves valid international Meta phones while rejecting landlines/short numbers
  assert.equal(normalizeWebhookPhoneE164("447911123456").phoneE164, "+447911123456");
  assert.equal(normalizeWebhookPhoneE164("14155551234").phoneE164, "+14155551234");
  assert.equal(normalizeWebhookPhoneE164("0221234567").valid, false);
  assert.equal(normalizeWebhookPhoneE164("12345").valid, false);
  assert.equal(normalizeWebhookPhoneE164("911234567890").valid, false);

  const pauses = [];
  const replies = [];
  const handler = createWebhookHandler({
    config,
    db,
    metaApi: { sendTextReply: async (r) => { replies.push(r); return { ok: true }; } },
    campaignWorker: {
      setCampaignStatus: async ({ campaignId, status, pauseReason, nowMs: ts }) => {
        const c = db.state.campaigns.find((x) => x.id === campaignId);
        if (c.status === "PAUSED" && status === "PAUSED") {
          const e = new Error("Already paused");
          e.statusCode = 409;
          throw e;
        }
        c.status = status;
        c.pause_reason = pauseReason;
        if (status === "ACTIVE") c.circuit_reset_at = new Date(ts || nowMs).toISOString();
        pauses.push({ campaignId, status, pauseReason });
      },
      notifyOwnerOnPause: async () => {},
    },
    sheetsSync: { enqueueSync: async () => {} },
  });

  // 2. 24h reconciliation TTL boundary: >24h excluded, <=24h reconciled + sets last_contacted_at
  db.state.dispatches.push(
    { id: "d_old", salon_id: "salon_test", campaign_id: "camp_1", customer_phone: "+919876543210", status: "SENDING_UNKNOWN", wamid: null, created_at: new Date(nowMs - (24 * 3600 + 60) * 1000).toISOString() },
    { id: "d_fresh", salon_id: "salon_test", campaign_id: "camp_1", customer_phone: "+919876543211", status: "SENDING_UNKNOWN", wamid: null, created_at: new Date(nowMs - (23 * 3600 + 50 * 60) * 1000).toISOString() }
  );
  const oldRec = await handler.handleStatusUpdate({ id: "w_old_miss", status: "delivered", recipient_id: "919876543210", timestamp: "100" }, nowMs);
  assert.equal(oldRec.unmatched, true);
  // Unmatched webhook did NOT pollute dedup events
  assert.equal(db.state.events.length, 0);

  const freshRec = await handler.handleStatusUpdate({ id: "w_fresh_ok", status: "delivered", recipient_id: "919876543211", timestamp: "101" }, nowMs);
  assert.equal(freshRec.updated, true);
  assert.equal(db.state.dispatches[1].wamid, "w_fresh_ok");
  assert.ok(db.state.contacts[1].last_contacted_at);

  // 3. Transient DB error inside TX rolls back claimDedupEvent so retry succeeds
  let failOnce = true;
  const origQuery = db.query;
  db.query = async (sql, params) => {
    if (failOnce && sql.replace(/\s+/g, " ").includes("UPDATE campaign_dispatches SET status = $2")) {
      failOnce = false;
      throw new Error("transient DB failure");
    }
    return origQuery(sql, params);
  };
  await assert.rejects(() => handler.handleStatusUpdate({ id: "w_fresh_ok", status: "read", timestamp: "102" }, nowMs));
  db.query = origQuery;
  const retryAfterRollback = await handler.handleStatusUpdate({ id: "w_fresh_ok", status: "read", timestamp: "102" }, nowMs);
  assert.equal(retryAfterRollback.updated, true);
  assert.equal(db.state.dispatches[1].status, "READ");

  // 4. Cross-table recipient_id ambiguity (same phone open in dispatches & testSends) refuses guess
  db.state.dispatches.push({ id: "d_dup", salon_id: "salon_test", campaign_id: "camp_1", customer_phone: "+447911123456", status: "SENDING", wamid: null, created_at: new Date(nowMs - 1000).toISOString() });
  db.state.testSends.push({ id: "t_dup", salon_id: "salon_test", campaign_id: "camp_1", recipient_phone: "+447911123456", status: "SENDING", wamid: null, created_at: new Date(nowMs - 500).toISOString() });
  const crossAmbig = await handler.handleStatusUpdate({ id: "w_cross", status: "delivered", recipient_id: "447911123456", timestamp: "103" }, nowMs);
  assert.equal(crossAmbig.unmatched, true);

  // 5. Inbound 30d TTL boundary (>30d unmatched, 29d matched)
  db.state.dispatches.push(
    { id: "d_31d", salon_id: "salon_test", campaign_id: "camp_1", customer_phone: "+919876543210", status: "DELIVERED", wamid: "w_31d", reply_class: null, handoff_sent_at: null, created_at: new Date(nowMs - 31 * 24 * 3600 * 1000).toISOString() }
  );
  const in31d = await handler.handleInboundMessage({ id: "in_31d", from: "919876543210", type: "text", text: { body: "Interested!" } }, nowMs);
  assert.equal(in31d.matched, false);

  db.state.dispatches.push(
    { id: "d_29d", salon_id: "salon_test", campaign_id: "camp_1", customer_phone: "+919876543210", status: "DELIVERED", wamid: "w_29d", reply_class: null, handoff_sent_at: null, created_at: new Date(nowMs - 29 * 24 * 3600 * 1000).toISOString() }
  );
  const in29d = await handler.handleInboundMessage({ id: "in_29d", from: "919876543210", type: "text", text: { body: "Interested!" } }, nowMs);
  assert.equal(in29d.matched, true);
  assert.equal(in29d.handoffSent, true);

  // 6. Opted-out contact sending follow-up message is suppressed cleanly (0 Aura links)
  db.state.dispatches.push(
    { id: "d_opt", salon_id: "salon_test", campaign_id: "camp_1", customer_phone: "+919876543212", status: "DELIVERED", wamid: "w_opt", reply_class: "OPTED_OUT", handoff_sent_at: null, created_at: new Date(nowMs - 1000).toISOString() }
  );
  const repliesBefore = replies.length;
  const optFollowup = await handler.handleInboundMessage({ id: "in_opt_f", from: "919876543212", context: { id: "w_opt" }, type: "text", text: { body: "When are you open?" } }, nowMs);
  assert.equal(optFollowup.classification, "OPTED_OUT_SUPPRESSED");
  assert.equal(optFollowup.handoffSent, false);
  assert.equal(replies.length, repliesBefore);

  // 7. International UK STOP processed accurately
  const ukStop = await handler.handleInboundMessage({ id: "in_uk_stop", from: "447911123456", type: "text", text: { body: "STOP" } }, nowMs);
  assert.equal(ukStop.classification, "OPTED_OUT");
  assert.equal(db.state.contacts[3].opted_out, true);

  // 8. Circuit breaker watermark prevents infinite re-pause loop after Resume on same IST day
  const todayIso = getIstTodayIso(nowMs);
  db.state.dispatches.push(
    { id: "cb_1", salon_id: "salon_test", campaign_id: "camp_1", customer_phone: "+919876543291", ist_send_date: todayIso, status: "DELIVERED", reply_class: "OPTED_OUT", created_at: new Date(nowMs - 60000).toISOString() },
    { id: "cb_2", salon_id: "salon_test", campaign_id: "camp_1", customer_phone: "+919876543292", ist_send_date: todayIso, status: "DELIVERED", reply_class: "OPTED_OUT", created_at: new Date(nowMs - 50000).toISOString() },
    { id: "cb_3", salon_id: "salon_test", campaign_id: "camp_1", customer_phone: "+919876543293", ist_send_date: todayIso, status: "DELIVERED", reply_class: "OPTED_OUT", created_at: new Date(nowMs - 40000).toISOString() }
  );
  const tripped1 = await handler.evaluateCircuitBreaker("camp_1", nowMs - 30000);
  assert.equal(tripped1, true);
  assert.equal(db.state.campaigns[0].status, "PAUSED");

  // Operator resumes at nowMs - 10000
  db.state.campaigns[0].status = "ACTIVE";
  db.state.campaigns[0].circuit_reset_at = new Date(nowMs - 10000).toISOString();
  const pausesAfterResumeBefore = pauses.length;
  const postResumeCheck = await handler.evaluateCircuitBreaker("camp_1", nowMs);
  assert.equal(postResumeCheck, false);
  assert.equal(pauses.length, pausesAfterResumeBefore);

  // 9. Happy-path single test_send SENDING_UNKNOWN reconciliation + 409 swallow when already PAUSED + 23505 claim recovery
  db.state.campaigns[0].status = "PAUSED";
  db.state.testSends.push({
    id: "t_solo",
    salon_id: "salon_test",
    campaign_id: "camp_1",
    recipient_phone: "+919876543288",
    status: "SENDING_UNKNOWN",
    wamid: null,
    created_at: new Date(nowMs - 5000).toISOString(),
  });
  const testSoloRes = await handler.handleStatusUpdate(
    { id: "w_solo_fatal", status: "failed", recipient_id: "919876543288", timestamp: "500", errors: [{ code: 190, title: "Bad token" }] },
    nowMs
  );
  assert.equal(testSoloRes.updated, true);
  assert.equal(testSoloRes.isTestSend, true);
  assert.equal(db.state.testSends.find((x) => x.id === "t_solo").wamid, "w_solo_fatal");
  assert.equal(testSoloRes.circuitTripped, undefined); // Already PAUSED -> 409 swallowed safely without throwing

  // PG 23505 race on wamid claim returns null gracefully & falls back to lookupByWamid
  db.state.dispatches.push({
    id: "d_race_dup",
    salon_id: "salon_test",
    campaign_id: "camp_1",
    customer_phone: "+919876543277",
    status: "SENDING_UNKNOWN",
    wamid: null,
    created_at: new Date(nowMs - 2000).toISOString(),
  });
  const origQuery2 = db.query;
  db.query = async (sql, params) => {
    if (sql.replace(/\s+/g, " ").includes("UPDATE campaign_dispatches SET wamid = $2")) {
      const target = db.state.dispatches.find((x) => x.id === params[0]);
      if (target) target.wamid = params[1];
      const dupErr = new Error("duplicate wamid");
      dupErr.code = "23505";
      throw dupErr;
    }
    return origQuery2(sql, params);
  };
  const race23505 = await handler.handleStatusUpdate({ id: "w_race_23505", status: "delivered", recipient_id: "919876543277", timestamp: "501" }, nowMs);
  db.query = origQuery2;
  assert.equal(race23505.updated, true);
  assert.equal(db.state.dispatches.find((x) => x.id === "d_race_dup").status, "DELIVERED");
});
