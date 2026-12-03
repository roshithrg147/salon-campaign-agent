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
    events: [],
  };

  async function query(sql, params = []) {
    const s = sql.replace(/\s+/g, " ").trim();

    if (s.startsWith("INSERT INTO campaign_events")) {
      const dedupKey = params[1];
      if (state.events.some((e) => e.dedup_key === dedupKey)) return { rows: [] };
      const ev = { id: state.events.length + 1, dedup_key: dedupKey, event_type: params[2], wamid: params[3], customer_phone: params[4] };
      state.events.push(ev);
      return { rows: [{ id: ev.id }] };
    }

    if (s.includes("FROM campaign_dispatches WHERE salon_id = $1 AND wamid = $2")) {
      const d = state.dispatches.find((x) => x.salon_id === params[0] && x.wamid === params[1]);
      return { rows: d ? [{ ...d }] : [] };
    }

    if (s.includes("AND wamid IS NULL AND status IN ('SENDING', 'SENDING_UNKNOWN')")) {
      const d = state.dispatches.find(
        (x) =>
          x.salon_id === params[0] &&
          x.customer_phone === params[1] &&
          x.wamid === null &&
          (x.status === "SENDING" || x.status === "SENDING_UNKNOWN")
      );
      return { rows: d ? [{ ...d }] : [] };
    }

    if (s.startsWith("UPDATE campaign_dispatches SET wamid = $2")) {
      const d = state.dispatches.find((x) => x.id === params[0]);
      if (d && d.wamid === null) d.wamid = params[1];
      return { rows: [] };
    }

    if (s.startsWith("UPDATE campaign_dispatches SET status = $2")) {
      const d = state.dispatches.find((x) => x.id === params[0]);
      if (d) {
        d.status = params[1];
        d.meta_error_code = params[2] ?? d.meta_error_code;
        d.meta_error_detail = params[3] ?? d.meta_error_detail;
      }
      return { rows: [] };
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
