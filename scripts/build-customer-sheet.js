#!/usr/bin/env node
"use strict";

require("dotenv").config();

const { google } = require("googleapis");
const { AGENT_OWNED_SHEET_COLUMNS } = require("../services/sheets-sync");

const DEFAULT_SOURCE_SHEET_ID = (process.env.SOURCE_EXPENSE_SHEET_ID || "").trim();
const DEFAULT_TARGET_SHEET_ID = (process.env.GOOGLE_SHEET_ID || "").trim();

// Canonical chronological mapping of monthly visit tabs (start month through November 2026).
// Add future completed months (e.g. ["December 26", "2026-12"]) when ready to refresh.
const MONTHLY_TABS = [
  ["NOV,DECEMBER", "2023-12"],
  ["JAN", "2024-01"],
  ["FEB", "2024-02"],
  ["MARCH", "2024-03"],
  ["APRIL", "2024-04"],
  ["MAY", "2024-05"],
  ["JUNE", "2024-06"],
  ["JULY", "2024-07"],
  ["AUGUST", "2024-08"],
  ["SEPTEMBER", "2024-09"],
  ["OCTOBER", "2024-10"],
  ["NOVEMBER ", "2024-11"],
  ["DECEMBER 2024", "2024-12"],
  ["JANUARY2025", "2025-01"],
  ["FEBRUARY 2025", "2025-02"],
  ["MARCH 25", "2025-03"],
  [" APRIL 25", "2025-04"],
  ["MAY 25", "2025-05"],
  ["JUNE 2025", "2025-06"],
  ["JULY 25", "2025-07"],
  ["AUGUST 25", "2025-08"],
  ["SEPTEMBER 25", "2025-09"],
  ["OCTOBER 25", "2025-10"],
  ["NOVEMBER 25", "2025-11"],
  ["DECEMBER 25", "2025-12"],
  ["JANUARY 26", "2026-01"],
  ["FEBRUARY26", "2026-02"],
  ["MARCH 2026", "2026-03"],
  ["APRIL 2026", "2026-04"],
  ["MAY2026", "2026-05"],
  ["JUNE 2026", "2026-06"],
  ["JULY 2026", "2026-07"],
  ["AUGUST 26", "2026-08"],
  ["SEPTEMBER 26", "2026-09"],
  ["OCTOBER 26", "2026-10"],
  ["November 26", "2026-11"],
];

const CONTACTS_TAB = "Campaign_Contacts";
const SUMMARY_TAB = "Summary_Stats";
const REVIEW_TAB = "Needs_Review";

const CONTACTS_HEADERS = [
  "Name",
  "Phone",
  "Campaign_Eligible",
  "Consent_Source",
  "Consent_Recorded_At",
  "Visit_Count",
  "First_Visit_Month",
  "Last_Visit_Month",
  "Customer_Segment",
  "Recency_Tier",
  "Total_Spend_INR",
  "Avg_Bill_INR",
  "Club_Card",
  "Top_Services",
  "Preferred_Staff",
  "Months_Visited",
  ...AGENT_OWNED_SHEET_COLUMNS,
];

const REVIEW_HEADERS = [
  "Source_Tab",
  "Row_Number",
  "Customer_Name",
  "Raw_Phone",
  "Issue_Reason",
  "Service",
  "Bill_Total_INR",
];

function createSheetsApi() {
  if (process.env.GOOGLE_ACCESS_TOKEN) {
    const oauth2 = new google.auth.OAuth2();
    oauth2.setCredentials({ access_token: process.env.GOOGLE_ACCESS_TOKEN });
    return google.sheets({ version: "v4", auth: oauth2 });
  }
  const authOptions = { scopes: ["https://www.googleapis.com/auth/spreadsheets"] };
  if (process.env.GOOGLE_SERVICE_ACCOUNT_JSON) {
    authOptions.credentials = JSON.parse(process.env.GOOGLE_SERVICE_ACCOUNT_JSON);
  } else if (process.env.GOOGLE_APPLICATION_CREDENTIALS) {
    authOptions.keyFile = process.env.GOOGLE_APPLICATION_CREDENTIALS;
  }
  const auth = new google.auth.GoogleAuth(authOptions);
  return google.sheets({ version: "v4", auth });
}

function normalizePhone(raw) {
  if (raw === null || raw === undefined) return { ok: false, reason: "EMPTY" };
  const s = String(raw).trim().replace(/[\s\-().]+/g, "");
  if (!s) return { ok: false, reason: "EMPTY" };
  if (/^0[6-9]\d{9}$/.test(s)) return { ok: true, e164: `+91${s.slice(1)}` };
  if (/^\+91[6-9]\d{9}$/.test(s)) return { ok: true, e164: s };
  if (/^91[6-9]\d{9}$/.test(s)) return { ok: true, e164: `+${s}` };
  if (/^[6-9]\d{9}$/.test(s)) return { ok: true, e164: `+91${s}` };
  if (/^\+[1-9]\d{9,14}$/.test(s)) return { ok: true, e164: s };
  if (/^00[1-9]\d{9,14}$/.test(s)) return { ok: true, e164: `+${s.slice(2)}` };
  if (/^\d+$/.test(s)) {
    return { ok: false, reason: `INVALID_DIGIT_LENGTH_${s.length}` };
  }
  return { ok: false, reason: "NON_NUMERIC_OR_MALFORMED" };
}

function cleanName(raw) {
  const s = String(raw || "")
    .replace(/\s+/g, " ")
    .trim();
  if (!s) return "";
  const upper = s.toUpperCase();
  if (["CUSTOMER", "CLIENT", "NA", "N/A", "NONE", "-", ".", "NIL"].includes(upper)) {
    return "";
  }
  // Title case cleanly while keeping short abbreviations readable
  return s
    .toLowerCase()
    .replace(/\b([a-z])/g, (m) => m.toUpperCase());
}

function cleanLabel(raw) {
  const s = String(raw || "")
    .replace(/\s+/g, " ")
    .trim();
  if (!s) return "";
  return s
    .toLowerCase()
    .replace(/\b([a-z])/g, (m) => m.toUpperCase());
}

function parseAmount(raw) {
  if (raw === null || raw === undefined) return 0;
  const cleaned = String(raw).replace(/,/g, "").trim();
  if (!/^\d+(\.\d+)?$/.test(cleaned)) return 0;
  const val = Number(cleaned);
  // Filter accidental date/phone/corrupted numbers in TOTAL column
  if (!Number.isFinite(val) || val <= 0 || val > 200000) return 0;
  return val;
}

function monthsDiff(fromYm, toYm) {
  const [fy, fm] = fromYm.split("-").map(Number);
  const [ty, tm] = toYm.split("-").map(Number);
  return (ty - fy) * 12 + (tm - fm);
}

function getCustomerSegment(visits) {
  if (visits >= 6) return "VIP Regular (6+ visits)";
  if (visits >= 3) return "Loyal (3-5 visits)";
  if (visits === 2) return "Returning (2 visits)";
  return "One-Time (1 visit)";
}

function getRecencyTier(lastYm, latestYm) {
  const diff = monthsDiff(lastYm, latestYm);
  if (diff <= 2) return "Active (Last 3 Mo)";
  if (diff <= 5) return "Warm (4-6 Mo)";
  if (diff <= 11) return "Lapsed (7-12 Mo)";
  return "Dormant (12+ Mo)";
}

function topNFromMap(countMap, limit = 3) {
  return [...countMap.entries()]
    .sort((a, b) => b[1] - a[1] || a[0].localeCompare(b[0]))
    .slice(0, limit)
    .map(([k]) => k)
    .join(", ");
}

function quoteTab(name) {
  return `'${String(name).replace(/'/g, "''")}'`;
}

async function fetchSourceData(sheets, sourceSpreadsheetId) {
  const results = [];
  for (let i = 0; i < MONTHLY_TABS.length; i += 12) {
    const chunk = MONTHLY_TABS.slice(i, i + 12);
    const ranges = chunk.map(([tab]) => `${quoteTab(tab)}!A1:V2500`);
    const resp = await sheets.spreadsheets.values.batchGet({
      spreadsheetId: sourceSpreadsheetId,
      ranges,
    });
    const vrs = (resp.data && resp.data.valueRanges) || [];
    chunk.forEach(([tabName, ym], idx) => {
      results.push({
        tabName,
        ym,
        rows: (vrs[idx] && vrs[idx].values) || [],
      });
    });
  }
  return results;
}

function aggregateCustomers(tabDatasets) {
  const customers = new Map();
  const reviewRows = [];
  const globalServices = new Map();
  const tabsSkippedNoPhone = [];
  let totalValidVisits = 0;
  let totalRecordedSpend = 0;
  const latestYm = MONTHLY_TABS[MONTHLY_TABS.length - 1][1];

  for (const { tabName, ym, rows } of tabDatasets) {
    if (rows.length < 2) continue;
    const hdr = rows[0].map((c) => String(c || "").trim().toUpperCase());
    const phoneIdx = hdr.findIndex((h) => h.includes("PHONE"));
    const nameIdx = hdr.findIndex((h) => h.includes("CUSTOMER DETAILS") || h === "NAME");
    const svcIdx = hdr.findIndex((h) => h.includes("SERVICE"));
    const staffIdx = hdr.findIndex((h) => h.includes("STAFF"));
    const totalIdx = hdr.findIndex((h) => h === "TOTAL"); // first TOTAL column only (handles duplicate TOTAL in SEP 26)
    const clubIdx = hdr.findIndex((h) => h.includes("CLUB CARD"));
    const slNoIdx = hdr.findIndex((h) => h === "SL NO" || h === "SL.NO");

    if (phoneIdx === -1) {
      tabsSkippedNoPhone.push(tabName);
      continue;
    }

    let activeCustomer = null;

    for (let r = 1; r < rows.length; r++) {
      const row = rows[r] || [];
      const rawPhone = String(row[phoneIdx] || "").trim();
      const rawName = nameIdx >= 0 ? String(row[nameIdx] || "").trim() : "";
      const rawSl = slNoIdx >= 0 ? String(row[slNoIdx] || "").trim() : "";
      const rawSvc = svcIdx >= 0 ? cleanLabel(row[svcIdx]) : "";
      const rawStaff = staffIdx >= 0 ? cleanLabel(row[staffIdx]) : "";
      const rawTotal = totalIdx >= 0 ? parseAmount(row[totalIdx]) : 0;
      const rawClub = clubIdx >= 0 ? String(row[clubIdx] || "").trim() : "";

      if (rawPhone) {
        const norm = normalizePhone(rawPhone);
        if (!norm.ok) {
          activeCustomer = null;
          reviewRows.push([
            tabName.trim(),
            r + 1,
            rawName || "(blank)",
            rawPhone,
            norm.reason,
            rawSvc,
            rawTotal || "",
          ]);
          continue;
        }

        totalValidVisits++;
        totalRecordedSpend += rawTotal;

        let c = customers.get(norm.e164);
        if (!c) {
          c = {
            phone: norm.e164,
            name: "",
            nameYm: "",
            visits: 0,
            firstYm: ym,
            lastYm: ym,
            monthsSet: new Set(),
            totalSpend: 0,
            hasClubCard: false,
            services: new Map(),
            staff: new Map(),
          };
          customers.set(norm.e164, c);
        }

        c.visits++;
        c.monthsSet.add(ym);
        if (ym < c.firstYm) c.firstYm = ym;
        if (ym > c.lastYm) c.lastYm = ym;
        c.totalSpend += rawTotal;
        if (rawClub && rawClub !== "-" && rawClub.toUpperCase() !== "NO") {
          c.hasClubCard = true;
        }

        const cleaned = cleanName(rawName);
        if (cleaned && (!c.name || ym >= c.nameYm)) {
          c.name = cleaned;
          c.nameYm = ym;
        }

        if (rawSvc) {
          c.services.set(rawSvc, (c.services.get(rawSvc) || 0) + 1);
          globalServices.set(rawSvc, (globalServices.get(rawSvc) || 0) + 1);
        }
        if (rawStaff) {
          c.staff.set(rawStaff, (c.staff.get(rawStaff) || 0) + 1);
        }

        activeCustomer = c;
      } else if (activeCustomer && !rawName && !rawSl && (rawSvc || rawStaff)) {
        // Multi-service continuation row for the same visit (blank SL NO, Name, Phone)
        if (rawSvc) {
          activeCustomer.services.set(rawSvc, (activeCustomer.services.get(rawSvc) || 0) + 1);
          globalServices.set(rawSvc, (globalServices.get(rawSvc) || 0) + 1);
        }
        if (rawStaff) {
          activeCustomer.staff.set(rawStaff, (activeCustomer.staff.get(rawStaff) || 0) + 1);
        }
      } else {
        // New customer row without phone or blank separator row breaks continuation
        activeCustomer = null;
      }
    }
  }

  return {
    customers,
    reviewRows,
    globalServices,
    tabsSkippedNoPhone,
    totalValidVisits,
    totalRecordedSpend,
    latestYm,
  };
}

async function readExistingPreservedColumns(sheets, targetSpreadsheetId) {
  const preserved = new Map();
  try {
    const resp = await sheets.spreadsheets.values.get({
      spreadsheetId: targetSpreadsheetId,
      range: `${quoteTab(CONTACTS_TAB)}!A1:ZZ`,
    });
    const rows = (resp.data && resp.data.values) || [];
    if (rows.length < 2) return preserved;
    const hdr = rows[0].map((c) => String(c || "").trim());
    const idx = (name) => hdr.findIndex((h) => h.toLowerCase() === name.toLowerCase());
    const phoneIdx = idx("Phone");
    if (phoneIdx === -1) return preserved;

    const keepCols = [
      "Campaign_Eligible",
      "Consent_Source",
      "Consent_Recorded_At",
      ...AGENT_OWNED_SHEET_COLUMNS,
    ];
    const keepIdx = keepCols.map((c) => [c, idx(c)]);

    for (let r = 1; r < rows.length; r++) {
      const row = rows[r] || [];
      const phone = String(row[phoneIdx] || "").trim();
      if (!phone) continue;
      const saved = {};
      for (const [colName, colPos] of keepIdx) {
        if (colPos >= 0 && row[colPos] !== undefined && String(row[colPos]).trim() !== "") {
          saved[colName] = String(row[colPos]);
        }
      }
      preserved.set(phone, saved);
    }
  } catch (_) {
    // Tab may not exist yet on first build
  }
  return preserved;
}

async function ensureTargetTabs(sheets, targetSpreadsheetId, requiredContactRows, requiredReviewRows) {
  const meta = await sheets.spreadsheets.get({
    spreadsheetId: targetSpreadsheetId,
    fields: "sheets.properties(sheetId,title,gridProperties)",
  });
  const existing = new Map(
    (meta.data.sheets || []).map((s) => [s.properties.title, s.properties])
  );

  const requests = [];
  // If brand-new spreadsheet only has Sheet1, rename Sheet1 -> Campaign_Contacts
  if (!existing.has(CONTACTS_TAB) && existing.has("Sheet1")) {
    const props = existing.get("Sheet1");
    requests.push({
      updateSheetProperties: {
        properties: { sheetId: props.sheetId, title: CONTACTS_TAB },
        fields: "title",
      },
    });
    existing.set(CONTACTS_TAB, { ...props, title: CONTACTS_TAB });
    existing.delete("Sheet1");
  }

  for (const needed of [CONTACTS_TAB, SUMMARY_TAB, REVIEW_TAB]) {
    if (!existing.has(needed)) {
      const gridProps =
        needed === CONTACTS_TAB
          ? { rowCount: Math.max(1000, requiredContactRows + 200), columnCount: Math.max(26, CONTACTS_HEADERS.length + 2) }
          : needed === REVIEW_TAB
            ? { rowCount: Math.max(500, requiredReviewRows + 50), columnCount: 10 }
            : { rowCount: 100, columnCount: 6 };
      requests.push({
        addSheet: { properties: { title: needed, gridProperties: gridProps } },
      });
    } else if (needed === CONTACTS_TAB) {
      const props = existing.get(needed);
      const curRows = (props.gridProperties && props.gridProperties.rowCount) || 1000;
      const curCols = (props.gridProperties && props.gridProperties.columnCount) || 26;
      const targetRows = Math.max(curRows, requiredContactRows + 200);
      const targetCols = Math.max(curCols, CONTACTS_HEADERS.length + 2);
      if (targetRows > curRows || targetCols > curCols) {
        requests.push({
          updateSheetProperties: {
            properties: {
              sheetId: props.sheetId,
              gridProperties: { rowCount: targetRows, columnCount: targetCols },
            },
            fields: "gridProperties(rowCount,columnCount)",
          },
        });
      }
    }
  }

  if (requests.length > 0) {
    await sheets.spreadsheets.batchUpdate({
      spreadsheetId: targetSpreadsheetId,
      requestBody: { requests },
    });
  }

  const updatedMeta = await sheets.spreadsheets.get({
    spreadsheetId: targetSpreadsheetId,
    fields: "sheets.properties(sheetId,title)",
  });
  return new Map(
    (updatedMeta.data.sheets || []).map((s) => [s.properties.title, s.properties.sheetId])
  );
}

async function applyFormatting(sheets, targetSpreadsheetId, tabIds, contactRowCount, reviewRowCount) {
  const headerBg = { red: 0.12, green: 0.16, blue: 0.22 }; // Dark slate
  const whiteText = { red: 1, green: 1, blue: 1 };
  const agentHeaderBg = { red: 0.09, green: 0.31, blue: 0.35 }; // Distinct teal for 6 Agent-owned columns

  const contactsId = tabIds.get(CONTACTS_TAB);
  const summaryId = tabIds.get(SUMMARY_TAB);
  const reviewId = tabIds.get(REVIEW_TAB);

  const requests = [
    // Freeze Row 1 on Contacts & Review
    {
      updateSheetProperties: {
        properties: { sheetId: contactsId, gridProperties: { frozenRowCount: 1 } },
        fields: "gridProperties.frozenRowCount",
      },
    },
    {
      updateSheetProperties: {
        properties: { sheetId: reviewId, gridProperties: { frozenRowCount: 1 } },
        fields: "gridProperties.frozenRowCount",
      },
    },
    // Style CRM input/enrichment headers (cols 0..15)
    {
      repeatCell: {
        range: { sheetId: contactsId, startRowIndex: 0, endRowIndex: 1, startColumnIndex: 0, endColumnIndex: 16 },
        cell: {
          userEnteredFormat: {
            backgroundColor: headerBg,
            textFormat: { foregroundColor: whiteText, bold: true },
          },
        },
        fields: "userEnteredFormat(backgroundColor,textFormat)",
      },
    },
    // Style 6 Agent-owned tracking headers (cols 16..21) in distinct teal
    {
      repeatCell: {
        range: {
          sheetId: contactsId,
          startRowIndex: 0,
          endRowIndex: 1,
          startColumnIndex: 16,
          endColumnIndex: CONTACTS_HEADERS.length,
        },
        cell: {
          userEnteredFormat: {
            backgroundColor: agentHeaderBg,
            textFormat: { foregroundColor: whiteText, bold: true },
          },
        },
        fields: "userEnteredFormat(backgroundColor,textFormat)",
      },
    },
    // Basic filter on Campaign_Contacts so owner can filter by Segment / Recency in 1 click
    {
      setBasicFilter: {
        filter: {
          range: {
            sheetId: contactsId,
            startRowIndex: 0,
            endRowIndex: Math.max(2, contactRowCount),
            startColumnIndex: 0,
            endColumnIndex: CONTACTS_HEADERS.length,
          },
        },
      },
    },
    // Style Summary_Stats title row & section headers
    {
      repeatCell: {
        range: { sheetId: summaryId, startRowIndex: 0, endRowIndex: 1, startColumnIndex: 0, endColumnIndex: 4 },
        cell: {
          userEnteredFormat: {
            backgroundColor: headerBg,
            textFormat: { foregroundColor: whiteText, bold: true, fontSize: 12 },
          },
        },
        fields: "userEnteredFormat(backgroundColor,textFormat)",
      },
    },
    // Style Needs_Review header
    {
      repeatCell: {
        range: {
          sheetId: reviewId,
          startRowIndex: 0,
          endRowIndex: 1,
          startColumnIndex: 0,
          endColumnIndex: REVIEW_HEADERS.length,
        },
        cell: {
          userEnteredFormat: {
            backgroundColor: { red: 0.55, green: 0.22, blue: 0.15 },
            textFormat: { foregroundColor: whiteText, bold: true },
          },
        },
        fields: "userEnteredFormat(backgroundColor,textFormat)",
      },
    },
    // Auto-resize columns on Summary & Review
    {
      autoResizeDimensions: {
        dimensions: { sheetId: summaryId, dimension: "COLUMNS", startIndex: 0, endIndex: 4 },
      },
    },
    {
      autoResizeDimensions: {
        dimensions: { sheetId: reviewId, dimension: "COLUMNS", startIndex: 0, endIndex: REVIEW_HEADERS.length },
      },
    },
    {
      autoResizeDimensions: {
        dimensions: { sheetId: contactsId, dimension: "COLUMNS", startIndex: 0, endIndex: CONTACTS_HEADERS.length },
      },
    },
  ];

  // Clear basic filter safely if Needs_Review has rows
  if (reviewRowCount > 1) {
    requests.push({
      setBasicFilter: {
        filter: {
          range: {
            sheetId: reviewId,
            startRowIndex: 0,
            endRowIndex: reviewRowCount,
            startColumnIndex: 0,
            endColumnIndex: REVIEW_HEADERS.length,
          },
        },
      },
    });
  }

  await sheets.spreadsheets.batchUpdate({
    spreadsheetId: targetSpreadsheetId,
    requestBody: { requests },
  });
}

async function main() {
  if (!DEFAULT_SOURCE_SHEET_ID || !DEFAULT_TARGET_SHEET_ID) {
    throw new Error(
      "Missing SOURCE_EXPENSE_SHEET_ID or GOOGLE_SHEET_ID in environment (.env)."
    );
  }
  const dryRun = process.argv.includes("--dry-run");
  const sheets = createSheetsApi();

  console.log(`Reading ${MONTHLY_TABS.length} monthly tabs from source spreadsheet...`);
  const datasets = await fetchSourceData(sheets, DEFAULT_SOURCE_SHEET_ID);
  const agg = aggregateCustomers(datasets);

  const preserved = dryRun
    ? new Map()
    : await readExistingPreservedColumns(sheets, DEFAULT_TARGET_SHEET_ID);

  // Sort customers: most recent visit DESC -> Visit_Count DESC -> Total_Spend DESC
  const sortedCustomers = [...agg.customers.values()].sort(
    (a, b) =>
      b.lastYm.localeCompare(a.lastYm) ||
      b.visits - a.visits ||
      b.totalSpend - a.totalSpend ||
      a.phone.localeCompare(b.phone)
  );

  const segmentCounts = new Map();
  const segmentSpend = new Map();
  const recencyCounts = new Map();
  let repeatCustomers = 0;
  let clubCardMembers = 0;

  const contactValues = [CONTACTS_HEADERS];
  for (const c of sortedCustomers) {
    const segment = getCustomerSegment(c.visits);
    const recency = getRecencyTier(c.lastYm, agg.latestYm);
    const avgBill = c.visits > 0 ? Math.round(c.totalSpend / c.visits) : 0;
    const saved = preserved.get(c.phone) || {};

    if (c.visits >= 2) repeatCustomers++;
    if (c.hasClubCard) clubCardMembers++;
    segmentCounts.set(segment, (segmentCounts.get(segment) || 0) + 1);
    segmentSpend.set(segment, (segmentSpend.get(segment) || 0) + Math.round(c.totalSpend));
    recencyCounts.set(recency, (recencyCounts.get(recency) || 0) + 1);

    contactValues.push([
      c.name || "Salon Guest",
      c.phone,
      saved.Campaign_Eligible || "No",
      saved.Consent_Source || "Existing Salon Visit Log",
      saved.Consent_Recorded_At || c.lastYm,
      c.visits,
      c.firstYm,
      c.lastYm,
      segment,
      recency,
      Math.round(c.totalSpend),
      avgBill,
      c.hasClubCard ? "Yes" : "No",
      topNFromMap(c.services, 3),
      topNFromMap(c.staff, 1),
      c.monthsSet.size,
      saved.Campaign_Status || "",
      saved.Poster_Sent || "",
      saved.Delivery_Status || "",
      saved.Lead_Status || "",
      saved.Last_Contacted_At || "",
      saved.Last_Reply || "",
    ]);
  }

  const totalUnique = sortedCustomers.length;
  const repeatRatePct = totalUnique > 0 ? ((repeatCustomers / totalUnique) * 100).toFixed(1) : "0.0";
  const avgVisits = totalUnique > 0 ? (agg.totalValidVisits / totalUnique).toFixed(2) : "0.00";

  const summaryValues = [
    ["Salon Customer CRM — Summary Dashboard", "", "", ""],
    ["Generated At (UTC)", new Date().toISOString(), "", ""],
    ["Source Period", "Nov/Dec 2023 through Nov 2026 (36 monthly tabs)", "", ""],
    ["", "", "", ""],
    ["Key Metric", "Value", "Notes", ""],
    ["Unique Valid Customers (WhatsApp-Ready)", totalUnique, "Strict E.164 +91XXXXXXXXXX normalized", ""],
    ["Total Valid Visit Records", agg.totalValidVisits, "Across 35 tabs with Phone Number column", ""],
    ["Repeat Customers (2+ Visits)", repeatCustomers, `${repeatRatePct}% repeat rate`, ""],
    ["Average Visits per Customer", Number(avgVisits), "", ""],
    ["Club Card Members", clubCardMembers, "Customers with a recorded Club Card", ""],
    ["Total Recorded Spend (INR)", Math.round(agg.totalRecordedSpend), "Sum of valid bill totals", ""],
    ["Rows Sent to Needs_Review", agg.reviewRows.length, "Malformed/incomplete phone numbers", ""],
    ["Tabs Skipped (No Phone Column)", agg.tabsSkippedNoPhone.join(", ") || "None", "Excluded safely", ""],
    ["", "", "", ""],
    ["Customer Segment Breakdown", "Customers", "% of Total", "Total Spend (INR)"],
    ...[
      "VIP Regular (6+ visits)",
      "Loyal (3-5 visits)",
      "Returning (2 visits)",
      "One-Time (1 visit)",
    ].map((seg) => {
      const cnt = segmentCounts.get(seg) || 0;
      const pct = totalUnique > 0 ? `${((cnt / totalUnique) * 100).toFixed(1)}%` : "0.0%";
      return [seg, cnt, pct, segmentSpend.get(seg) || 0];
    }),
    ["", "", "", ""],
    ["Recency Tier Breakdown (relative to Nov 2026)", "Customers", "% of Total", "Campaign Tip"],
    ...[
      ["Active (Last 3 Mo)", "Best for new offers & referrals"],
      ["Warm (4-6 Mo)", "High-converting reminder offers"],
      ["Lapsed (7-12 Mo)", "Strong win-back poster candidates"],
      ["Dormant (12+ Mo)", "Test small batches carefully"],
    ].map(([tier, tip]) => {
      const cnt = recencyCounts.get(tier) || 0;
      const pct = totalUnique > 0 ? `${((cnt / totalUnique) * 100).toFixed(1)}%` : "0.0%";
      return [tier, cnt, pct, tip];
    }),
    ["", "", "", ""],
    ["Top 15 Services Across Salon", "Service Line Count", "", ""],
    ...[...agg.globalServices.entries()]
      .sort((a, b) => b[1] - a[1])
      .slice(0, 15)
      .map(([svc, cnt]) => [svc, cnt, "", ""]),
  ];

  const reviewValues = [REVIEW_HEADERS, ...agg.reviewRows];

  if (dryRun) {
    console.log(
      JSON.stringify(
        {
          dryRun: true,
          uniqueCustomers: totalUnique,
          totalValidVisits: agg.totalValidVisits,
          repeatCustomers,
          repeatRatePct,
          clubCardMembers,
          totalRecordedSpend: Math.round(agg.totalRecordedSpend),
          reviewRows: agg.reviewRows.length,
          tabsSkippedNoPhone: agg.tabsSkippedNoPhone,
        },
        null,
        2
      )
    );
    return;
  }

  console.log("Ensuring target tabs exist...");
  const tabIds = await ensureTargetTabs(
    sheets,
    DEFAULT_TARGET_SHEET_ID,
    contactValues.length,
    reviewValues.length
  );

  // Clear existing ranges before writing fresh sorted data
  await sheets.spreadsheets.values.batchClear({
    spreadsheetId: DEFAULT_TARGET_SHEET_ID,
    requestBody: {
      ranges: [
        `${quoteTab(CONTACTS_TAB)}!A:ZZ`,
        `${quoteTab(SUMMARY_TAB)}!A:Z`,
        `${quoteTab(REVIEW_TAB)}!A:Z`,
      ],
    },
  });

  // Write Campaign_Contacts in chunks of 2000 rows using RAW so +91... phones stay text
  console.log(`Writing ${contactValues.length - 1} customers to ${CONTACTS_TAB}...`);
  for (let i = 0; i < contactValues.length; i += 2000) {
    const chunk = contactValues.slice(i, i + 2000);
    const startRow = i + 1;
    await sheets.spreadsheets.values.update({
      spreadsheetId: DEFAULT_TARGET_SHEET_ID,
      range: `${quoteTab(CONTACTS_TAB)}!A${startRow}`,
      valueInputOption: "RAW",
      requestBody: { values: chunk },
    });
  }

  console.log(`Writing dashboard to ${SUMMARY_TAB} and ${agg.reviewRows.length} rows to ${REVIEW_TAB}...`);
  await sheets.spreadsheets.values.batchUpdate({
    spreadsheetId: DEFAULT_TARGET_SHEET_ID,
    requestBody: {
      valueInputOption: "RAW",
      data: [
        { range: `${quoteTab(SUMMARY_TAB)}!A1`, values: summaryValues },
        { range: `${quoteTab(REVIEW_TAB)}!A1`, values: reviewValues },
      ],
    },
  });

  console.log("Applying header styling, frozen rows, and filters...");
  await applyFormatting(
    sheets,
    DEFAULT_TARGET_SHEET_ID,
    tabIds,
    contactValues.length,
    reviewValues.length
  );

  console.log(
    JSON.stringify(
      {
        status: "SUCCESS",
        targetSpreadsheetId: DEFAULT_TARGET_SHEET_ID,
        tabsWritten: [CONTACTS_TAB, SUMMARY_TAB, REVIEW_TAB],
        uniqueCustomers: totalUnique,
        totalValidVisits: agg.totalValidVisits,
        repeatCustomers,
        repeatRatePct,
        clubCardMembers,
        totalRecordedSpend: Math.round(agg.totalRecordedSpend),
        reviewRows: agg.reviewRows.length,
        preservedExistingRows: preserved.size,
      },
      null,
      2
    )
  );
}

main().catch((err) => {
  console.error("CRM_BUILD_ERROR:", err.message || err);
  process.exit(1);
});
