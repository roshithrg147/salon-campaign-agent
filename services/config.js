"use strict";

const crypto = require("crypto");
const {
  DEFAULT_POSTER_WEIGHTING_MODE,
  DEFAULT_POSTER_WEIGHTING_MIN_DELIVERED,
  POSTER_WEIGHTING_MODES,
} = require("./poster-optimizer");

const IST_OFFSET_MS = 330 * 60 * 1000; // Asia/Kolkata UTC+05:30
const DAY_MS = 24 * 60 * 60 * 1000;
const DAYS_OF_WEEK = ["Sun", "Mon", "Tue", "Wed", "Thu", "Fri", "Sat"];
const MONTHS = ["Jan", "Feb", "Mar", "Apr", "May", "Jun", "Jul", "Aug", "Sep", "Oct", "Nov", "Dec"];

const META_TEMPLATE_TTL_MIN = 43200; // 12 hours
const META_TEMPLATE_TTL_MAX = 2592000; // 30 days

const CLOUD_LOG_SEVERITY = Object.freeze({
  critical: "CRITICAL",
  error: "ERROR",
  warn: "WARNING",
  warning: "WARNING",
  info: "INFO",
  debug: "DEBUG",
});

class ConfigStartupError extends Error {
  constructor(missingKeys, message) {
    super(message || `Missing required environment variables: ${missingKeys.join(", ")}`);
    this.name = "ConfigStartupError";
    this.missingKeys = missingKeys;
  }
}

/**
 * Parse and strictly validate an HTTP(S) origin string (E-D2 shared helper).
 * Rejects empty values, malformed URLs, and non-http/https schemes such as "null", file:, javascript:.
 */
function parseHttpOrigin(raw) {
  const trimmed = String(raw || "").trim();
  if (!trimmed) return null;
  let parsed;
  try {
    parsed = new URL(trimmed);
  } catch (_) {
    return null;
  }
  if (parsed.protocol !== "http:" && parsed.protocol !== "https:") {
    return null;
  }
  if (parsed.origin === "null") return null;
  return parsed.origin;
}

/**
 * Parse comma-separated APP_ORIGIN into an immutable Set of normalized HTTP(S) origins.
 */
function parseAllowedOrigins(rawAppOrigin) {
  const allowed = new Set();
  const raw = String(rawAppOrigin || "").trim();
  if (!raw) return allowed;

  const tokens = raw.split(",").map((t) => t.trim()).filter(Boolean);
  for (const token of tokens) {
    const origin = parseHttpOrigin(token);
    if (!origin) {
      throw new ConfigStartupError(
        ["APP_ORIGIN"],
        `Invalid APP_ORIGIN entry (expected http:// or https:// origin): ${token}`
      );
    }
    allowed.add(origin);
  }
  return allowed;
}

/**
 * Validate optional Meta marketing template TTL in seconds (12h..30d).
 */
function parseMetaTemplateTtl(raw) {
  if (raw === undefined || raw === null) return null;
  const trimmed = String(raw).trim();
  if (!trimmed) return null;
  if (!/^\d+$/.test(trimmed)) {
    throw new ConfigStartupError(
      ["META_TEMPLATE_TTL_SECONDS"],
      `META_TEMPLATE_TTL_SECONDS must be an integer between ${META_TEMPLATE_TTL_MIN} and ${META_TEMPLATE_TTL_MAX} seconds`
    );
  }
  const seconds = Number(trimmed);
  if (seconds < META_TEMPLATE_TTL_MIN || seconds > META_TEMPLATE_TTL_MAX) {
    throw new ConfigStartupError(
      ["META_TEMPLATE_TTL_SECONDS"],
      `META_TEMPLATE_TTL_SECONDS must be between ${META_TEMPLATE_TTL_MIN} and ${META_TEMPLATE_TTL_MAX} seconds (got ${seconds})`
    );
  }
  return seconds;
}

const REQUIRED_ENV_VARS = Object.freeze([
  "ADMIN_USER",
  "ADMIN_PASSWORD",
  "APP_SECRET",
  "VERIFY_TOKEN",
  "DATABASE_URL",
  "PHONE_NUMBER_ID",
  "ACCESS_TOKEN",
  "GOOGLE_SHEET_ID",
  "SHEET_NAME_COL",
  "SHEET_PHONE_COL",
]);

function getIstDateParts(addDays = 0, nowMs = Date.now()) {
  const shifted = new Date(nowMs + IST_OFFSET_MS + addDays * DAY_MS);
  const year = shifted.getUTCFullYear();
  const monthIndex = shifted.getUTCMonth();
  const day = shifted.getUTCDate();
  const hour = shifted.getUTCHours();
  const minute = shifted.getUTCMinutes();
  const dayOfWeek = shifted.getUTCDay();
  const iso = `${year}-${String(monthIndex + 1).padStart(2, "0")}-${String(day).padStart(2, "0")}`;

  return {
    iso,
    year,
    month: monthIndex + 1,
    day,
    hour,
    minute,
    dayOfWeek,
    dayName: DAYS_OF_WEEK[dayOfWeek],
    monthName: MONTHS[monthIndex],
  };
}

function getIstTodayIso(nowMs = Date.now()) {
  return getIstDateParts(0, nowMs).iso;
}

function getIstHour(nowMs = Date.now()) {
  return getIstDateParts(0, nowMs).hour;
}

function isWithinIstWindow(startHour = 10, endHour = 19, nowMs = Date.now()) {
  const hour = getIstHour(nowMs);
  return hour >= startHour && hour < endHour;
}

function maskPhone(phone) {
  if (!phone) return "unknown";
  const str = String(phone).trim();
  if (str.length <= 4) return "****";
  return `${str.slice(0, 3)}${"*".repeat(Math.max(2, str.length - 7))}${str.slice(-4)}`;
}

function timingSafeStringEqual(a, b) {
  if (typeof a !== "string" || typeof b !== "string") return false;
  const bufA = Buffer.from(a, "utf8");
  const bufB = Buffer.from(b, "utf8");
  if (bufA.length !== bufB.length) return false;
  return crypto.timingSafeEqual(bufA, bufB);
}

function logEvent(level, event, fields = {}) {
  const normalizedLevel = String(level || "info").toLowerCase();
  const severity = CLOUD_LOG_SEVERITY[normalizedLevel] || "INFO";
  const entry = {
    ts: new Date().toISOString(),
    level: normalizedLevel,
    severity,
    event,
    ...fields,
  };
  const line = JSON.stringify(entry);
  if (normalizedLevel === "critical" || normalizedLevel === "error") {
    console.error(line);
  } else if (normalizedLevel === "warn" || normalizedLevel === "warning") {
    console.warn(line);
  } else {
    console.log(line);
  }
}

function loadConfig(env = process.env, options = {}) {
  const { skipValidation = false } = options;
  const cronEnabled = env.CRON_ENABLED !== "false";
  const nodeEnv = env.NODE_ENV || "development";
  const allowedOrigins = parseAllowedOrigins(env.APP_ORIGIN);
  const metaMarketingApiMode = (env.META_MARKETING_API_MODE || "standard").trim().toLowerCase();
  const rawSyncInterval = env.SHEETS_SYNC_INTERVAL_MS;
  let sheetsSyncIntervalMs = 15000;
  if (rawSyncInterval !== undefined && rawSyncInterval !== null && String(rawSyncInterval).trim() !== "") {
    const trimmedInterval = String(rawSyncInterval).trim();
    const parsedInterval = Number(trimmedInterval);
    if (!/^\d+$/.test(trimmedInterval) || !Number.isSafeInteger(parsedInterval) || parsedInterval < 1000) {
      throw new ConfigStartupError(
        ["SHEETS_SYNC_INTERVAL_MS"],
        `SHEETS_SYNC_INTERVAL_MS must be an integer >= 1000 ms (got '${trimmedInterval}')`
      );
    }
    sheetsSyncIntervalMs = parsedInterval;
  }
  const metaTemplateTtlSeconds = parseMetaTemplateTtl(env.META_TEMPLATE_TTL_SECONDS);
  const posterWeightingMode = (env.POSTER_WEIGHTING_MODE || DEFAULT_POSTER_WEIGHTING_MODE).trim().toLowerCase();
  const rawMinDelivered = env.POSTER_WEIGHTING_MIN_DELIVERED;
  let posterWeightingMinDelivered = DEFAULT_POSTER_WEIGHTING_MIN_DELIVERED;
  if (rawMinDelivered !== undefined && rawMinDelivered !== null && String(rawMinDelivered).trim() !== "") {
    const trimmedMin = String(rawMinDelivered).trim();
    const parsedMin = Number(trimmedMin);
    if (!/^\d+$/.test(trimmedMin) || !Number.isSafeInteger(parsedMin) || parsedMin < 1) {
      throw new ConfigStartupError(
        ["POSTER_WEIGHTING_MIN_DELIVERED"],
        `POSTER_WEIGHTING_MIN_DELIVERED must be a safe positive integer >= 1 (got '${trimmedMin}')`
      );
    }
    posterWeightingMinDelivered = parsedMin;
  }

  if (!POSTER_WEIGHTING_MODES.has(posterWeightingMode)) {
    throw new ConfigStartupError(
      ["POSTER_WEIGHTING_MODE"],
      `POSTER_WEIGHTING_MODE must be 'thompson' or 'round_robin' (got '${posterWeightingMode}')`
    );
  }

  if (metaMarketingApiMode !== "standard" && metaMarketingApiMode !== "mm_lite") {
    throw new ConfigStartupError(
      ["META_MARKETING_API_MODE"],
      `META_MARKETING_API_MODE must be 'standard' or 'mm_lite' (got '${metaMarketingApiMode}')`
    );
  }

  if (!skipValidation) {
    const missing = REQUIRED_ENV_VARS.filter((key) => !env[key] || !String(env[key]).trim());
    if (cronEnabled && (!env.CRON_SECRET || !String(env.CRON_SECRET).trim())) {
      missing.push("CRON_SECRET");
    }
    if (missing.length > 0) {
      throw new ConfigStartupError(missing);
    }
    if (nodeEnv === "production" && String(env.ADMIN_PASSWORD).length < 12) {
      throw new ConfigStartupError(
        ["ADMIN_PASSWORD"],
        "ADMIN_PASSWORD must be at least 12 characters in production"
      );
    }
  }

  return Object.freeze({
    host: (env.HOST || "0.0.0.0").trim(),
    port: Number(env.PORT || 8081),
    nodeEnv,
    isProduction: nodeEnv === "production",
    salonId: (env.SALON_ID || "default").trim(),
    salonName: (env.SALON_NAME || "Salon Campaign Manager").trim(),
    appOrigin: (env.APP_ORIGIN || "").trim(),
    allowedOrigins,

    adminUser: env.ADMIN_USER || "",
    adminPassword: env.ADMIN_PASSWORD || "",
    cronSecret: env.CRON_SECRET || "",
    cronEnabled,

    databaseUrl: env.DATABASE_URL || "",

    metaGraphApiVersion: (env.META_GRAPH_API_VERSION || "v21.0").trim(),
    metaMarketingApiMode,
    metaTemplateTtlSeconds,
    posterWeightingMode,
    posterWeightingMinDelivered,
    wabaId: (env.WABA_ID || "").trim(),
    phoneNumberId: (env.PHONE_NUMBER_ID || "").trim(),
    accessToken: (env.ACCESS_TOKEN || "").trim(),
    appSecret: (env.APP_SECRET || "").trim(),
    verifyToken: (env.VERIFY_TOKEN || "").trim(),

    marketingTemplateName: (env.META_MARKETING_TEMPLATE_NAME || "salon_promo_poster_v1").trim(),
    marketingTemplateLocale: (env.META_MARKETING_TEMPLATE_LOCALE || "en").trim(),
    ownerDigestTemplateName: (env.META_OWNER_DIGEST_TEMPLATE_NAME || "salon_owner_digest_v1").trim(),
    ownerDigestTemplateLocale: (env.META_OWNER_DIGEST_TEMPLATE_LOCALE || "en").trim(),
    alertTemplateName: (env.META_ALERT_TEMPLATE_NAME || "salon_campaign_alert_v1").trim(),
    alertTemplateLocale: (env.META_ALERT_TEMPLATE_LOCALE || "en").trim(),

    auraBookingPhone: String(env.AURA_BOOKING_PHONE || "").replace(/[^\d]/g, ""),
    auraBookingPrefill:
      (env.AURA_BOOKING_PREFILL ||
        "Hi, I saw your salon campaign poster and would like to book an appointment!").trim(),
    ownerWhatsappPhone: String(env.OWNER_WHATSAPP_PHONE || "").replace(/[^\d]/g, ""),

    googleSheetId: (env.GOOGLE_SHEET_ID || "").trim(),
    sheetTabName: (env.SHEET_TAB_NAME || "Sheet1").trim(),
    sheetHeaders: Object.freeze({
      name: (env.SHEET_NAME_COL || "Name").trim(),
      phone: (env.SHEET_PHONE_COL || "Phone").trim(),
      eligible: (env.SHEET_ELIGIBLE_COL || "Campaign_Eligible").trim(),
      consentSource: (env.SHEET_CONSENT_SOURCE_COL || "Consent_Source").trim(),
      consentDate: (env.SHEET_CONSENT_DATE_COL || "Consent_Recorded_At").trim(),
    }),
    googleServiceAccountJson: env.GOOGLE_SERVICE_ACCOUNT_JSON || "",
    googleApplicationCredentials: env.GOOGLE_APPLICATION_CREDENTIALS || "",

    geminiApiKey: (env.GEMINI_API_KEY || "").trim(),
    geminiVisionModel: (env.GEMINI_VISION_MODEL || "gemini-2.5-flash").trim(),
    nvidiaApiKey: (env.NVIDIA_API_KEY || "").trim(),
    nvidiaVisionModel: (env.NVIDIA_VISION_MODEL || "meta/llama-3.2-11b-vision-instruct").trim(),

    sheetsSyncLoopEnabled: env.SHEETS_SYNC_LOOP !== "off",
    sheetsSyncIntervalMs,
  });
}

module.exports = {
  IST_OFFSET_MS,
  META_TEMPLATE_TTL_MIN,
  META_TEMPLATE_TTL_MAX,
  REQUIRED_ENV_VARS,
  ConfigStartupError,
  parseHttpOrigin,
  parseAllowedOrigins,
  parseMetaTemplateTtl,
  getIstDateParts,
  getIstTodayIso,
  getIstHour,
  isWithinIstWindow,
  maskPhone,
  timingSafeStringEqual,
  logEvent,
  loadConfig,
};
