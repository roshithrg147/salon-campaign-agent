"use strict";

const test = require("node:test");
const assert = require("node:assert/strict");

const { loadConfig } = require("../services/config");
const {
  AGENT_OWNED_SHEET_COLUMNS,
  MissingHeaderError,
  normalizeIndianMobileE164,
  createSheetsSync,
} = require("../services/sheets-sync");

function makeConfig() {
  return loadConfig(
    {
      SALON_ID: "salon_test",
      GOOGLE_SHEET_ID: "sheet_1",
      SHEET_TAB_NAME: "Customers",
      SHEET_NAME_COL: "Name",
      SHEET_PHONE_COL: "Phone",
      SHEET_ELIGIBLE_COL: "Campaign_Eligible",
      SHEET_CONSENT_SOURCE_COL: "Consent_Source",
      SHEET_CONSENT_DATE_COL: "Consent_Recorded_At",
    },
    { skipValidation: true }
  );
}

test("normalizeIndianMobileE164 handles valid Indian mobiles and rejects landlines/junk", () => {
  assert.deepEqual(normalizeIndianMobileE164("9876543210"), { valid: true, phoneE164: "+919876543210" });
  assert.deepEqual(normalizeIndianMobileE164("+91 98765-43210"), { valid: true, phoneE164: "+919876543210" });
  assert.deepEqual(normalizeIndianMobileE164("919876543210"), { valid: true, phoneE164: "+919876543210" });
  assert.equal(normalizeIndianMobileE164("04832741234").valid, false); // Indian landline
  assert.equal(normalizeIndianMobileE164("1234567890").valid, false); // non-6..9 10-digit
  assert.equal(normalizeIndianMobileE164("abc").valid, false);
});

test("syncFromSheet fails loudly on missing headers, quarantines invalid/dupes, and never resets opted_out", async () => {
  const config = makeConfig();
  const upserted = [];
  const batchUpdates = [];

  const db = {
    query: async (sql, params) => {
      if (sql.includes("INSERT INTO campaign_contacts")) {
        // Verify SQL never resets opted_out on conflict
        assert.equal(sql.includes("opted_out = FALSE"), false);
        for (let i = 0; i < params.length; i += 7) {
          upserted.push({
            phone: params[i + 1],
            name: params[i + 2],
            eligibilityStatus: params[i + 3],
            sheetEligible: params[i + 4],
            consentSource: params[i + 5],
            consentDate: params[i + 6],
          });
        }
      }
      return { rows: [] };
    },
  };

  // 1. Missing header fails loudly
  const badSync = createSheetsSync({
    config,
    db,
    sheetsClient: {
      spreadsheets: {
        values: {
          get: async () => ({ data: { values: [["WrongCol", "OtherCol"]] } }),
          batchUpdate: async () => {},
        },
      },
    },
  });
  await assert.rejects(() => badSync.syncFromSheet(), MissingHeaderError);

  // 2. Valid sheet with 1 consented eligible, 1 unconsented, 1 landline, 1 duplicate
  const sheetRows = [
    ["Name", "Phone", "Campaign_Eligible", "Consent_Source", "Consent_Recorded_At"],
    ["Priya", "9876543210", "YES", "reception_intake", "2026-11-01"],
    ["Ravi", "9876543211", "YES", "", ""],
    ["Landline", "04832741234", "YES", "intake", "2026-11-01"],
    ["Priya Dup", "+91 98765-43210", "YES", "intake", "2026-11-01"],
  ];

  const sync = createSheetsSync({
    config,
    db,
    sheetsClient: {
      spreadsheets: {
        values: {
          get: async () => ({ data: { values: sheetRows } }),
          batchUpdate: async (req) => {
            batchUpdates.push(req.requestBody.data);
          },
        },
      },
    },
  });

  const summary = await sync.syncFromSheet();
  assert.equal(summary.validContacts, 2);
  assert.equal(summary.eligibleConsented, 1); // Only Priya has BOTH YES + consent!
  assert.equal(summary.invalidPhones, 1);
  assert.equal(summary.duplicatePhones, 1);

  // Verify Campaign_Eligible (col C) was NEVER written by the agent!
  const allWrittenRanges = batchUpdates.flat().map((d) => d.range);
  assert.equal(allWrittenRanges.some((r) => r.includes("!C")), false);
  // Quarantine wrote INVALID_PHONE to row 4 and DUPLICATE_PHONE to row 5 in Campaign_Status (col F)
  const flat = batchUpdates.flat();
  assert.ok(flat.some((d) => d.range === "'Customers'!F4" && d.values[0][0] === "INVALID_PHONE"));
  assert.ok(flat.some((d) => d.range === "'Customers'!F5" && d.values[0][0] === "DUPLICATE_PHONE"));
});

test("flushQueue resolves live E.164 rows after Sheet reordering, coalesces into 1 batchUpdate, and backs off on 429", async () => {
  const config = makeConfig();
  const pendingRows = [
    {
      phone_e164: "+919876543210",
      attempts: 0,
      opted_out: false,
      last_contacted_at: "2026-12-03T06:00:00Z",
      last_reply_class: "LEAD_GENERATED",
      last_reply_text: "I'm Interested",
      dispatch_status: "READ",
      dispatch_reply_class: "LEAD_GENERATED",
      poster_slot: 2,
    },
    {
      phone_e164: "+919876543211",
      attempts: 0,
      opted_out: true,
      last_contacted_at: "2026-12-03T06:05:00Z",
      last_reply_class: "OPTED_OUT",
      last_reply_text: "STOP",
      dispatch_status: "DELIVERED",
      dispatch_reply_class: "OPTED_OUT",
      poster_slot: 3,
    },
  ];

  let deletedPhones = null;
  const backoffUpdates = [];
  const db = {
    query: async (sql, params) => {
      const s = sql.replace(/\s+/g, " ").trim();
      if (s.includes("FROM sheets_sync_queue q")) return { rows: pendingRows };
      if (s.startsWith("DELETE FROM sheets_sync_queue")) deletedPhones = params[1];
      if (s.startsWith("UPDATE sheets_sync_queue SET attempts = $3")) backoffUpdates.push(params);
      return { rows: [] };
    },
  };

  // Staff reordered Sheet: Ravi (+919876543211) is now Row 2, Priya (+919876543210) is now Row 4!
  const reorderedSheet = [
    ["Name", "Phone", "Campaign_Eligible", ...AGENT_OWNED_SHEET_COLUMNS],
    ["Ravi", "9876543211", "YES"],
    ["Other", "9876543299", "NO"],
    ["Priya", "9876543210", "YES"],
  ];

  let batchCallCount = 0;
  let lastBatch = null;
  const sync = createSheetsSync({
    config,
    db,
    sheetsClient: {
      spreadsheets: {
        values: {
          get: async () => ({ data: { values: reorderedSheet } }),
          batchUpdate: async (req) => {
            batchCallCount++;
            lastBatch = req.requestBody.data;
          },
        },
      },
    },
  });

  const out = await sync.flushQueue();
  assert.equal(out.flushed, 2);
  assert.equal(batchCallCount, 1); // Coalesced into ONE API write!
  assert.deepEqual(deletedPhones, ["+919876543210", "+919876543211"]);
  // Priya's Poster #2 + LEAD_GENERATED landed on Row 4 (NOT stale Row 2!)
  assert.ok(lastBatch.some((d) => d.range === "'Customers'!E4" && d.values[0][0] === "Poster #2"));
  assert.ok(lastBatch.some((d) => d.range === "'Customers'!G4" && d.values[0][0] === "LEAD_GENERATED"));
  // Ravi's OPTED_OUT landed on Row 2
  assert.ok(lastBatch.some((d) => d.range === "'Customers'!D2" && d.values[0][0] === "OPTED_OUT"));
  // Campaign_Eligible (Col C) NEVER touched
  assert.equal(lastBatch.some((d) => d.range.includes("!C")), false);

  // HTTP 429 rate limit triggers exponential backoff without losing queue rows
  const sync429 = createSheetsSync({
    config,
    db,
    sheetsClient: {
      spreadsheets: {
        values: {
          get: async () => ({ data: { values: reorderedSheet } }),
          batchUpdate: async () => {
            throw new Error("HTTP 429 Quota exceeded");
          },
        },
      },
    },
  });
  await assert.rejects(() => sync429.flushQueue(), /429/);
  assert.equal(backoffUpdates.length, 2);
  assert.equal(backoffUpdates[0][2], 1); // attempts incremented to 1
});

test("F-02: flushQueue coalesces concurrent in-process calls via single-flight lock", async () => {
  const config = makeConfig();
  const pendingRows = [
    {
      phone_e164: "+919876543210",
      attempts: 0,
      opted_out: false,
      last_contacted_at: "2026-12-01T10:00:00.000Z",
      last_reply_class: null,
      last_reply_text: null,
      dispatch_status: "DELIVERED",
      dispatch_reply_class: null,
      poster_slot: 1,
    },
  ];
  const db = {
    query: async (sql) => {
      const s = sql.replace(/\s+/g, " ").trim();
      if (s.includes("FROM sheets_sync_queue q")) return { rows: pendingRows };
      return { rows: [] };
    },
  };
  let batchCalls = 0;
  const sync = createSheetsSync({
    config,
    db,
    sheetsClient: {
      spreadsheets: {
        values: {
          get: async () => {
            await new Promise((r) => setTimeout(r, 25));
            return {
              data: {
                values: [
                  ["Name", "Phone", "Campaign_Eligible", ...AGENT_OWNED_SHEET_COLUMNS],
                  ["Priya", "9876543210", "YES"],
                ],
              },
            };
          },
          batchUpdate: async () => {
            batchCalls += 1;
          },
        },
      },
    },
  });

  const [r1, r2] = await Promise.all([sync.flushQueue(), sync.flushQueue()]);
  assert.equal(batchCalls, 1);
  assert.equal(r1.flushed, 1);
  assert.equal(r2.flushed, 1);
});
