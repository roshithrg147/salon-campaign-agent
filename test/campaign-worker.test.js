"use strict";

const test = require("node:test");
const assert = require("node:assert/strict");
const crypto = require("node:crypto");

const { loadConfig, ConfigStartupError, getIstTodayIso, isWithinIstWindow } = require("../services/config");
const { sanitizeTemplateParam, TemplateParamError, createMetaApi } = require("../services/meta-api");
const { validatePosterFile, InvalidPosterError, createSloganAI } = require("../services/slogan-ai");
const { createCampaignWorker } = require("../services/campaign-worker");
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
    events: [],
    syncQueue: [],
  };

  let lockChain = Promise.resolve();

  async function query(sql, params = []) {
    const s = sql.replace(/\s+/g, " ").trim();

    if (s === "SELECT 1") return { rows: [{ ok: 1 }] };

    // Campaign status update
    if (s.startsWith("UPDATE campaigns SET status = $3")) {
      const [salonId, id, status, pauseReason] = params;
      const c = state.campaigns.find((x) => x.salon_id === salonId && x.id === id);
      if (!c) return { rows: [] };
      c.status = status;
      c.pause_reason = status === "PAUSED" ? pauseReason : null;
      return { rows: [{ ...c }] };
    }

    // Active campaign select
    if (s.includes("FROM campaigns WHERE salon_id = $1 AND status = 'ACTIVE'")) {
      const c = state.campaigns.find((x) => x.salon_id === params[0] && x.status === "ACTIVE");
      return { rows: c ? [{ ...c }] : [] };
    }

    // Campaign by id
    if (s.startsWith("SELECT status FROM campaigns WHERE salon_id = $1 AND id = $2")) {
      const c = state.campaigns.find((x) => x.salon_id === params[0] && x.id === params[1]);
      return { rows: c ? [{ status: c.status }] : [] };
    }

    // Count today's dispatches
    if (s.includes("COUNT(*)::int AS cnt FROM campaign_dispatches WHERE salon_id = $1 AND ist_send_date = $2")) {
      const cnt = state.dispatches.filter(
        (d) => d.salon_id === params[0] && d.ist_send_date === params[1]
      ).length;
      return { rows: [{ cnt }] };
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
        Object.assign(existing, { mime_type: mimeType, image_bytes: bytes, image_sha256: sha256, offer_hint: hint, slogan });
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

    // Select 1 eligible consented contact
    if (s.includes("FROM campaign_contacts c WHERE c.salon_id = $1")) {
      const [salonId, pilotMode, cooldownCutoffIso, campaignId] = params;
      const cutoff = new Date(cooldownCutoffIso).getTime();
      const eligible = state.contacts.find((c) => {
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
      });
      return { rows: eligible ? [{ phone_e164: eligible.phone_e164, display_name: eligible.display_name }] : [] };
    }

    // Inflight count
    if (s.includes("status IN ('QUEUED','SENDING')")) {
      const cnt = state.dispatches.filter(
        (d) => d.campaign_id === params[0] && (d.status === "QUEUED" || d.status === "SENDING")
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

    // Update dispatch ACCEPTED
    if (s.startsWith("UPDATE campaign_dispatches SET status = 'ACCEPTED', wamid = $2")) {
      const d = state.dispatches.find((x) => x.id === params[0]);
      if (d) {
        d.status = "ACCEPTED";
        d.wamid = params[1];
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
      const d = state.dispatches.find((x) => x.id === params[0]);
      if (d) {
        d.status = "FAILED";
        d.meta_error_detail = "OPTED_OUT_PRE_SEND";
      }
      return { rows: [] };
    }

    // Update dispatch FAILED/CAPPED
    if (s.startsWith("UPDATE campaign_dispatches SET status = $2, meta_error_code = $3")) {
      const d = state.dispatches.find((x) => x.id === params[0]);
      if (d) {
        d.status = params[1];
        d.meta_error_code = params[2];
        d.meta_error_detail = params[3];
      }
      return { rows: [] };
    }

    // Stale SENDING reaper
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
