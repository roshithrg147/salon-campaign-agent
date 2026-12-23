"use strict";

const { google } = require("googleapis");
const { logEvent, maskPhone } = require("./config");

// Strictly 6 Agent-owned output columns; Sheet-owned Campaign_Eligible is NEVER overwritten by the agent.
const AGENT_OWNED_SHEET_COLUMNS = Object.freeze([
  "Campaign_Status",
  "Poster_Sent",
  "Delivery_Status",
  "Lead_Status",
  "Last_Contacted_At",
  "Last_Reply",
]);

class MissingHeaderError extends Error {
  constructor(missingHeaders) {
    super(`Required Google Sheet header(s) not found in Row 1: ${missingHeaders.join(", ")}`);
    this.name = "MissingHeaderError";
    this.missingHeaders = missingHeaders;
  }
}

function colIndexToLetter(zeroBasedIndex) {
  let n = zeroBasedIndex + 1;
  let letters = "";
  while (n > 0) {
    const rem = (n - 1) % 26;
    letters = String.fromCharCode(65 + rem) + letters;
    n = Math.floor((n - 1) / 26);
  }
  return letters;
}

/**
 * Normalize Indian mobile numbers (and valid international E.164 mobiles) strictly.
 * Rejects Indian landlines (leading 0, 10-digit not starting with 6-9) and short/malformed numbers.
 */
function normalizeIndianMobileE164(raw) {
  if (raw === null || raw === undefined) {
    return { valid: false, reason: "EMPTY" };
  }
  const stripped = String(raw).trim().replace(/[\s\-().]+/g, "");
  if (!stripped) {
    return { valid: false, reason: "EMPTY" };
  }

  // Explicit +91 Indian number
  if (stripped.startsWith("+91")) {
    const rest = stripped.slice(3);
    if (/^[6-9]\d{9}$/.test(rest)) {
      return { valid: true, phoneE164: `+91${rest}` };
    }
    return { valid: false, reason: "INVALID_INDIAN_MOBILE" };
  }

  // Other explicit E.164 international mobile (+[1-9], 10-15 digits total)
  if (stripped.startsWith("+")) {
    if (/^\+[1-9]\d{9,14}$/.test(stripped)) {
      return { valid: true, phoneE164: stripped };
    }
    return { valid: false, reason: "INVALID_E164" };
  }

  // Digits only
  if (!/^\d+$/.test(stripped)) {
    return { valid: false, reason: "NON_NUMERIC" };
  }

  // 12-digit 91XXXXXXXXXX
  if (stripped.length === 12 && stripped.startsWith("91") && /^[6-9]/.test(stripped.slice(2))) {
    return { valid: true, phoneE164: `+${stripped}` };
  }

  // 10-digit Indian mobile (must start with 6-9; excludes landlines)
  if (stripped.length === 10 && /^[6-9]\d{9}$/.test(stripped)) {
    return { valid: true, phoneE164: `+91${stripped}` };
  }

  return { valid: false, reason: "INVALID_MOBILE_FORMAT" };
}

function parseTruthyCell(val) {
  const s = String(val || "").trim().toLowerCase();
  return s === "yes" || s === "true" || s === "1" || s === "y" || s === "eligible" || s === "pilot";
}

function parseConsentTimestamp(rawDate, hasConsentSource) {
  if (rawDate && String(rawDate).trim()) {
    const parsed = new Date(String(rawDate).trim());
    if (!Number.isNaN(parsed.getTime())) {
      return parsed.toISOString();
    }
  }
  // Never fabricate consent date if no consent source is provided
  if (hasConsentSource) {
    return new Date().toISOString();
  }
  return null;
}

function buildHeaderIndexMap(headerRow) {
  const map = new Map();
  (headerRow || []).forEach((cell, idx) => {
    const key = String(cell || "").trim().toLowerCase();
    if (key && !map.has(key)) {
      map.set(key, idx);
    }
  });
  return map;
}

function createGoogleSheetsClient(config) {
  let authOptions = { scopes: ["https://www.googleapis.com/auth/spreadsheets"] };
  if (config.googleServiceAccountJson) {
    authOptions.credentials = JSON.parse(config.googleServiceAccountJson);
  } else if (config.googleApplicationCredentials) {
    authOptions.keyFile = config.googleApplicationCredentials;
  }
  const auth = new google.auth.GoogleAuth(authOptions);
  return google.sheets({ version: "v4", auth });
}

function createSheetsSync({ config, db, sheetsClient = null }) {
  let lastSyncAt = null;
  let lastSyncError = null;
  let lastSyncSummary = null;
  let inFlightFlush = null;

  function getClient() {
    if (!sheetsClient) {
      sheetsClient = createGoogleSheetsClient(config);
    }
    return sheetsClient;
  }

  function quoteTab(tabName) {
    const clean = String(tabName || "Sheet1").replace(/'/g, "''");
    return `'${clean}'`;
  }

  async function ensureAgentHeaders(client, headerRow, headerMap) {
    const updates = [];
    let nextColIdx = headerRow.length;

    for (const colName of AGENT_OWNED_SHEET_COLUMNS) {
      const key = colName.toLowerCase();
      if (!headerMap.has(key)) {
        headerMap.set(key, nextColIdx);
        updates.push({
          range: `${quoteTab(config.sheetTabName)}!${colIndexToLetter(nextColIdx)}1`,
          values: [[colName]],
        });
        nextColIdx++;
      }
    }

    if (updates.length > 0) {
      await client.spreadsheets.values.batchUpdate({
        spreadsheetId: config.googleSheetId,
        requestBody: {
          valueInputOption: "RAW",
          data: updates,
        },
      });
    }
    return headerMap;
  }

  async function enqueueSync(phoneE164, queryable = db) {
    if (!phoneE164) return;
    await queryable.query(
      `INSERT INTO sheets_sync_queue (salon_id, phone_e164, dirty_since, attempts, next_attempt_at, last_error)
       VALUES ($1, $2, NOW(), 0, NOW(), NULL)
       ON CONFLICT (salon_id, phone_e164) DO UPDATE
       SET next_attempt_at = LEAST(sheets_sync_queue.next_attempt_at, NOW()),
           last_error = NULL`,
      [config.salonId, phoneE164]
    );
  }

  /**
   * Pull contacts from Google Sheet into Postgres.
   * Strict ownership:
   *  - Sheet -> Postgres: Name, Phone, Campaign_Eligible (read-only input), Consent_Source, Consent_Recorded_At
   *  - Postgres -> Sheet: ONLY the 6 AGENT_OWNED_SHEET_COLUMNS (never overwrites Campaign_Eligible or resets opted_out!)
   */
  async function syncFromSheet() {
    const client = getClient();
    const tab = quoteTab(config.sheetTabName);

    try {
      const res = await client.spreadsheets.values.get({
        spreadsheetId: config.googleSheetId,
        range: `${tab}!A1:ZZ`,
      });
      const rows = (res && res.data && res.data.values) || [];
      if (rows.length === 0) {
        throw new MissingHeaderError([config.sheetHeaders.name, config.sheetHeaders.phone]);
      }

      const headerRow = rows[0];
      const headerMap = buildHeaderIndexMap(headerRow);
      const nameIdx = headerMap.get(config.sheetHeaders.name.toLowerCase());
      const phoneIdx = headerMap.get(config.sheetHeaders.phone.toLowerCase());
      const missing = [];
      if (nameIdx === undefined) missing.push(config.sheetHeaders.name);
      if (phoneIdx === undefined) missing.push(config.sheetHeaders.phone);
      if (missing.length > 0) {
        throw new MissingHeaderError(missing);
      }

      await ensureAgentHeaders(client, headerRow, headerMap);

      const eligibleIdx = headerMap.get(config.sheetHeaders.eligible.toLowerCase());
      const consentSourceIdx = headerMap.get(config.sheetHeaders.consentSource.toLowerCase());
      const consentDateIdx = headerMap.get(config.sheetHeaders.consentDate.toLowerCase());
      const campaignStatusIdx = headerMap.get("campaign_status");

      const seenPhones = new Set();
      const quarantineWrites = [];
      const upsertRows = [];
      let validCount = 0;
      let eligibleConsentedCount = 0;
      let invalidCount = 0;
      let duplicateCount = 0;

      for (let i = 1; i < rows.length; i++) {
        const row = rows[i] || [];
        const rowNum = i + 1;
        const rawPhone = row[phoneIdx];
        const rawName = String(row[nameIdx] || "").trim() || "Valued Guest";

        if (!rawPhone || !String(rawPhone).trim()) {
          continue;
        }

        const norm = normalizeIndianMobileE164(rawPhone);
        if (!norm.valid) {
          invalidCount++;
          quarantineWrites.push({
            range: `${tab}!${colIndexToLetter(campaignStatusIdx)}${rowNum}`,
            values: [["INVALID_PHONE"]],
          });
          continue;
        }

        const phoneE164 = norm.phoneE164;
        if (seenPhones.has(phoneE164)) {
          duplicateCount++;
          quarantineWrites.push({
            range: `${tab}!${colIndexToLetter(campaignStatusIdx)}${rowNum}`,
            values: [["DUPLICATE_PHONE"]],
          });
          continue;
        }
        seenPhones.add(phoneE164);
        validCount++;

        const sheetEligible = eligibleIdx !== undefined ? parseTruthyCell(row[eligibleIdx]) : false;
        const consentSource =
          consentSourceIdx !== undefined ? String(row[consentSourceIdx] || "").trim() || null : null;
        const consentRecordedAt = parseConsentTimestamp(
          consentDateIdx !== undefined ? row[consentDateIdx] : null,
          Boolean(consentSource)
        );
        const eligibilityStatus = sheetEligible && consentRecordedAt ? "ELIGIBLE" : "INELIGIBLE";
        if (eligibilityStatus === "ELIGIBLE") {
          eligibleConsentedCount++;
        }

        upsertRows.push([
          config.salonId,
          phoneE164,
          rawName.slice(0, 120),
          eligibilityStatus,
          sheetEligible,
          consentSource,
          consentRecordedAt,
        ]);
      }

      // Batched multi-row upserts (500 rows/query -> ~11 round-trips for 5k+ contacts instead of 5k sequential RTTs).
      // Preserve Postgres-owned opted_out = TRUE unconditionally on conflict!
      const UPSERT_BATCH_SIZE = 500;
      for (let start = 0; start < upsertRows.length; start += UPSERT_BATCH_SIZE) {
        const chunk = upsertRows.slice(start, start + UPSERT_BATCH_SIZE);
        const params = [];
        const placeholders = chunk.map((tuple, idx) => {
          const base = idx * 7;
          params.push(...tuple);
          return `($${base + 1}, $${base + 2}, $${base + 3}, $${base + 4}, $${base + 5}, $${base + 6}, $${base + 7}, NOW())`;
        });
        await db.query(
          `INSERT INTO campaign_contacts (
             salon_id, phone_e164, display_name, eligibility_status, sheet_eligible,
             consent_source, consent_recorded_at, updated_at
           )
           VALUES ${placeholders.join(", ")}
           ON CONFLICT (salon_id, phone_e164) DO UPDATE
           SET display_name = EXCLUDED.display_name,
               eligibility_status = EXCLUDED.eligibility_status,
               sheet_eligible = EXCLUDED.sheet_eligible,
               consent_source = COALESCE(EXCLUDED.consent_source, campaign_contacts.consent_source),
               consent_recorded_at = COALESCE(campaign_contacts.consent_recorded_at, EXCLUDED.consent_recorded_at),
               updated_at = NOW()`,
          params
        );
      }

      if (quarantineWrites.length > 0) {
        await client.spreadsheets.values.batchUpdate({
          spreadsheetId: config.googleSheetId,
          requestBody: {
            valueInputOption: "RAW",
            data: quarantineWrites,
          },
        });
      }

      lastSyncAt = new Date().toISOString();
      lastSyncError = null;
      lastSyncSummary = {
        totalRowsScanned: Math.max(0, rows.length - 1),
        validContacts: validCount,
        eligibleConsented: eligibleConsentedCount,
        invalidPhones: invalidCount,
        duplicatePhones: duplicateCount,
        syncedAt: lastSyncAt,
      };
      logEvent("info", "sheets_sync_from_sheet_ok", lastSyncSummary);
      return lastSyncSummary;
    } catch (err) {
      lastSyncError = err.message;
      logEvent("error", "sheets_sync_from_sheet_failed", { error: err.message });
      throw err;
    }
  }

  /**
   * Coalesced Postgres -> Google Sheets flush.
   * Re-reads live phone column every cycle (never uses cached row indices!) and writes ONLY
   * the 6 AGENT_OWNED_SHEET_COLUMNS in ONE spreadsheets.values.batchUpdate call.
   */
  async function flushQueue({ limit = 200 } = {}) {
    if (inFlightFlush) {
      return inFlightFlush;
    }
    inFlightFlush = runFlushQueue({ limit }).finally(() => {
      inFlightFlush = null;
    });
    return inFlightFlush;
  }

  async function runFlushQueue({ limit = 200 } = {}) {
    const pendingRes = await db.query(
      `SELECT q.phone_e164, q.attempts,
              c.opted_out, c.last_contacted_at, c.last_reply_class, c.last_reply_text,
              d.status AS dispatch_status, d.reply_class AS dispatch_reply_class,
              p.slot_index AS poster_slot
       FROM sheets_sync_queue q
       LEFT JOIN campaign_contacts c
         ON c.salon_id = q.salon_id AND c.phone_e164 = q.phone_e164
       LEFT JOIN LATERAL (
         SELECT status, poster_id, reply_class
         FROM campaign_dispatches
         WHERE salon_id = q.salon_id AND customer_phone = q.phone_e164
         ORDER BY created_at DESC
         LIMIT 1
       ) d ON TRUE
       LEFT JOIN campaign_posters p ON p.id = d.poster_id
       WHERE q.salon_id = $1 AND q.next_attempt_at <= NOW()
       ORDER BY q.dirty_since ASC
       LIMIT $2`,
      [config.salonId, limit]
    );

    const pending = (pendingRes && pendingRes.rows) || [];
    if (pending.length === 0) {
      return { flushed: 0, skipped: 0 };
    }

    const client = getClient();
    const tab = quoteTab(config.sheetTabName);

    try {
      const sheetRes = await client.spreadsheets.values.get({
        spreadsheetId: config.googleSheetId,
        range: `${tab}!A1:ZZ`,
      });
      const rows = (sheetRes && sheetRes.data && sheetRes.data.values) || [];
      if (rows.length === 0) {
        throw new MissingHeaderError([config.sheetHeaders.phone]);
      }

      const headerRow = rows[0];
      const headerMap = buildHeaderIndexMap(headerRow);
      const phoneIdx = headerMap.get(config.sheetHeaders.phone.toLowerCase());
      if (phoneIdx === undefined) {
        throw new MissingHeaderError([config.sheetHeaders.phone]);
      }
      await ensureAgentHeaders(client, headerRow, headerMap);

      // Build live E.164 -> first matching 1-based row number map (safe against staff sorting/inserting rows)
      const phoneToRow = new Map();
      for (let i = 1; i < rows.length; i++) {
        const norm = normalizeIndianMobileE164(rows[i]?.[phoneIdx]);
        if (norm.valid && !phoneToRow.has(norm.phoneE164)) {
          phoneToRow.set(norm.phoneE164, i + 1);
        }
      }

      const colLetters = AGENT_OWNED_SHEET_COLUMNS.map((name) =>
        colIndexToLetter(headerMap.get(name.toLowerCase()))
      );

      const batchData = [];
      const flushedPhones = [];

      for (const item of pending) {
        const rowNum = phoneToRow.get(item.phone_e164);
        flushedPhones.push(item.phone_e164);
        if (!rowNum) {
          logEvent("warn", "sheets_flush_phone_not_in_sheet", {
            maskedPhone: maskPhone(item.phone_e164),
          });
          continue;
        }

        const campaignStatus = item.opted_out
          ? "OPTED_OUT"
          : item.dispatch_status || "ACTIVE";
        const posterSent = item.poster_slot ? `Poster #${item.poster_slot}` : "";
        const deliveryStatus = item.dispatch_status || "";
        const leadStatus = item.opted_out
          ? "OPTED_OUT"
          : item.dispatch_reply_class || item.last_reply_class || "";
        const lastContacted = item.last_contacted_at
          ? new Date(item.last_contacted_at).toISOString()
          : "";
        const lastReply = String(item.last_reply_text || "").slice(0, 200);

        const rowValues = [
          campaignStatus,
          posterSent,
          deliveryStatus,
          leadStatus,
          lastContacted,
          lastReply,
        ];

        rowValues.forEach((val, idx) => {
          batchData.push({
            range: `${tab}!${colLetters[idx]}${rowNum}`,
            values: [[val]],
          });
        });
      }

      if (batchData.length > 0) {
        await client.spreadsheets.values.batchUpdate({
          spreadsheetId: config.googleSheetId,
          requestBody: {
            valueInputOption: "RAW",
            data: batchData,
          },
        });
      }

      await db.query(
        `DELETE FROM sheets_sync_queue WHERE salon_id = $1 AND phone_e164 = ANY($2::varchar[])`,
        [config.salonId, flushedPhones]
      );

      lastSyncAt = new Date().toISOString();
      lastSyncError = null;
      logEvent("info", "sheets_flush_ok", {
        flushedContacts: flushedPhones.length,
        cellUpdates: batchData.length,
      });
      return { flushed: flushedPhones.length, cellUpdates: batchData.length };
    } catch (err) {
      lastSyncError = err.message;
      // Exponential backoff (capped at 900s = 15 minutes)
      for (const item of pending) {
        const nextAttempts = (Number(item.attempts) || 0) + 1;
        const delaySeconds = Math.min(900, Math.pow(2, nextAttempts) * 10);
        await db.query(
          `UPDATE sheets_sync_queue
           SET attempts = $3,
               next_attempt_at = NOW() + ($4 || ' seconds')::interval,
               last_error = $5
           WHERE salon_id = $1 AND phone_e164 = $2`,
          [config.salonId, item.phone_e164, nextAttempts, String(delaySeconds), err.message.slice(0, 500)]
        );
      }
      logEvent("error", "sheets_flush_failed_backoff", {
        pendingCount: pending.length,
        error: err.message,
      });
      throw err;
    }
  }

  function getHealthStatus() {
    return {
      lastSyncAt,
      lastSyncError,
      lastSyncSummary,
    };
  }

  return {
    syncFromSheet,
    flushQueue,
    enqueueSync,
    getHealthStatus,
  };
}

module.exports = {
  AGENT_OWNED_SHEET_COLUMNS,
  MissingHeaderError,
  colIndexToLetter,
  normalizeIndianMobileE164,
  createSheetsSync,
};
