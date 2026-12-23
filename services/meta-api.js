"use strict";

const { maskPhone, logEvent } = require("./config");

const FATAL_ACCOUNT_OUTAGE_ERRORS = Object.freeze(new Set([10, 190, 131031, 131042]));
const FATAL_TEMPLATE_ERRORS = Object.freeze(
  new Set([10, 190, 131031, 131042, 132000, 132001, 132015, 132016])
);
const FREQUENCY_CAP_ERROR = 131049;
const REQUEST_TIMEOUT_MS = 8000;
const HEALTH_CACHE_TTL_MS = 30_000;
const HEALTH_REFRESH_COOLDOWN_MS = 5_000;
const MAX_TEMPLATE_PAGES = 5;

class TemplateParamError extends Error {
  constructor(message, fieldName) {
    super(message);
    this.name = "TemplateParamError";
    this.fieldName = fieldName;
  }
}

class MetaMediaUploadError extends Error {
  constructor(message, status, errorCode) {
    super(message);
    this.name = "MetaMediaUploadError";
    this.status = status;
    this.errorCode = errorCode;
  }
}

/**
 * Meta Cloud API Error 132018 sanitizer:
 * Rejects empty/oversized params and strips newlines, tabs, and >4 consecutive spaces.
 */
function sanitizeTemplateParam(rawText, options = {}) {
  const { maxLength = 160, fieldName = "slogan", allowEmpty = false } = options;
  if (rawText === null || rawText === undefined) {
    if (allowEmpty) return "";
    throw new TemplateParamError(`${fieldName} is required`, fieldName);
  }
  const normalized = String(rawText)
    .replace(/[\r\n\t]+/g, " ")
    .replace(/\s{2,}/g, " ")
    .trim();

  if (!normalized) {
    if (allowEmpty) return "";
    throw new TemplateParamError(`${fieldName} cannot be empty`, fieldName);
  }
  if (normalized.length > maxLength) {
    throw new TemplateParamError(
      `${fieldName} exceeds ${maxLength} characters (got ${normalized.length})`,
      fieldName
    );
  }
  return normalized;
}

function classifyMetaError(errorCode, rawMessage = "") {
  const code = Number(errorCode) || null;
  const isFatalTemplate = code !== null && FATAL_TEMPLATE_ERRORS.has(code);
  const isFrequencyCap = code === FREQUENCY_CAP_ERROR;
  const retryable = !isFatalTemplate && !isFrequencyCap && (code === null || code >= 500 || code === 130429 || code === 131056);
  return {
    code,
    message: String(rawMessage || "").slice(0, 500),
    isFatalTemplate,
    isFrequencyCap,
    retryable,
  };
}

function normalizeRecipientForMeta(phoneE164) {
  return String(phoneE164 || "").replace(/[^\d]/g, "");
}

function normalizeAlertParam(rawText, maxLength, fallbackText) {
  const normalized = String(rawText ?? "")
    .replace(/[\r\n\t]+/g, " ")
    .replace(/\s{2,}/g, " ")
    .trim()
    .slice(0, maxLength)
    .trim();
  return normalized || fallbackText;
}

function findTemplateHealth(templatesList, targetName, targetLocale, missingStatus = "NOT_FOUND") {
  const list = Array.isArray(templatesList) ? templatesList : [];
  const match = list.find(
    (item) =>
      String(item?.name || "") === String(targetName || "") &&
      String(item?.language || "") === String(targetLocale || "")
  );
  if (!match) {
    return {
      name: targetName,
      language: targetLocale,
      status: missingStatus,
      category: null,
      qualityScore: null,
    };
  }
  return {
    name: match.name || targetName,
    language: match.language || targetLocale,
    status: match.status || "UNKNOWN",
    category: match.category || null,
    qualityScore: match.quality_score?.score || null,
  };
}

function createMetaApi(config, deps = {}) {
  const fetchImpl = deps.fetchImpl || global.fetch;
  const sleepImpl = deps.sleepImpl || ((ms) => new Promise((r) => setTimeout(r, ms)));
  const nowFn = deps.nowFn || (() => Date.now());
  const apiVersion = config.metaGraphApiVersion || "v21.0";
  const baseUrl = `https://graph.facebook.com/${apiVersion}`;

  let cachedHealth = null;
  let cachedHealthAtMs = 0;
  let lastHealthAttemptAtMs = 0;
  let inFlightHealthPromise = null;

  async function uploadPosterMedia({ buffer, mimeType, filename = "poster.jpg" }) {
    const maxAttempts = 3;
    let lastError = null;

    for (let attempt = 1; attempt <= maxAttempts; attempt++) {
      try {
        const form = new FormData();
        form.append("messaging_product", "whatsapp");
        form.append("type", mimeType);
        form.append("file", new Blob([buffer], { type: mimeType }), filename);

        const res = await fetchImpl(`${baseUrl}/${config.phoneNumberId}/media`, {
          method: "POST",
          headers: {
            Authorization: `Bearer ${config.accessToken}`,
          },
          body: form,
          signal: AbortSignal.timeout(REQUEST_TIMEOUT_MS),
        });

        const data = await res.json().catch(() => ({}));
        if (res.ok && data && data.id) {
          logEvent("info", "meta_media_uploaded", { mediaId: data.id, attempt });
          return { mediaId: String(data.id) };
        }

        const errCode = data?.error?.code || null;
        const errMsg = data?.error?.message || `HTTP ${res.status}`;
        lastError = new MetaMediaUploadError(errMsg, res.status, errCode);

        // Retry only on 5xx / 429
        if (res.status < 500 && res.status !== 429) {
          throw lastError;
        }
      } catch (err) {
        if (err instanceof MetaMediaUploadError && err.status && err.status < 500 && err.status !== 429) {
          throw err;
        }
        lastError = err instanceof MetaMediaUploadError
          ? err
          : new MetaMediaUploadError(err.message || "Network media upload failure", 0, null);
      }

      if (attempt < maxAttempts) {
        await sleepImpl(attempt * 1000);
      }
    }

    throw lastError;
  }

  async function postMessages(requestBody, context = {}, options = {}) {
    const endpoint = options.endpointSuffix === "marketing_messages" ? "marketing_messages" : "messages";
    try {
      const res = await fetchImpl(`${baseUrl}/${config.phoneNumberId}/${endpoint}`, {
        method: "POST",
        headers: {
          Authorization: `Bearer ${config.accessToken}`,
          "Content-Type": "application/json",
        },
        body: JSON.stringify(requestBody),
        signal: AbortSignal.timeout(REQUEST_TIMEOUT_MS),
      });

      const data = await res.json().catch(() => ({}));
      if (res.ok) {
        const wamid = data?.messages?.[0]?.id || null;
        if (!wamid) {
          logEvent("error", "meta_send_missing_wamid", {
            ...context,
            maskedPhone: maskPhone(requestBody.to),
            httpStatus: res.status,
          });
          return {
            ok: false,
            status: res.status,
            wamid: null,
            data,
            errorCode: null,
            errorMessage: "Meta Graph returned 200 without messages[0].id",
            isFatalTemplate: false,
            isFrequencyCap: false,
            ambiguousNetworkError: true,
          };
        }
        return {
          ok: true,
          status: res.status,
          wamid,
          data,
          errorCode: null,
          errorMessage: null,
          isFatalTemplate: false,
          isFrequencyCap: false,
          ambiguousNetworkError: false,
        };
      }

      const classified = classifyMetaError(data?.error?.code, data?.error?.message || `HTTP ${res.status}`);
      logEvent("warn", "meta_send_error", {
        ...context,
        maskedPhone: maskPhone(requestBody.to),
        httpStatus: res.status,
        errorCode: classified.code,
        errorMessage: classified.message,
      });
      return {
        ok: false,
        status: res.status,
        wamid: null,
        data,
        errorCode: classified.code,
        errorMessage: classified.message,
        isFatalTemplate: classified.isFatalTemplate,
        isFrequencyCap: classified.isFrequencyCap,
        ambiguousNetworkError: false,
      };
    } catch (err) {
      // Timeout or dropped socket AFTER writing request: delivery is ambiguous -> NEVER blind retry!
      logEvent("error", "meta_send_network_ambiguous", {
        ...context,
        maskedPhone: maskPhone(requestBody.to),
        error: err.message,
      });
      return {
        ok: false,
        status: 0,
        wamid: null,
        data: null,
        errorCode: null,
        errorMessage: err.message || "Network error",
        isFatalTemplate: false,
        isFrequencyCap: false,
        ambiguousNetworkError: true,
      };
    }
  }

  async function sendMarketingTemplate({
    to,
    customerName,
    slogan,
    mediaId,
    templateName = config.marketingTemplateName,
    locale = config.marketingTemplateLocale,
  }) {
    const cleanName = sanitizeTemplateParam(customerName || "Valued Guest", {
      maxLength: 60,
      fieldName: "customerName",
    });
    const cleanSlogan = sanitizeTemplateParam(slogan, {
      maxLength: 160,
      fieldName: "slogan",
    });

    const requestBody = {
      messaging_product: "whatsapp",
      recipient_type: "individual",
      to: normalizeRecipientForMeta(to),
      type: "template",
      template: {
        name: templateName,
        language: { code: locale },
        components: [
          {
            type: "header",
            parameters: [
              {
                type: "image",
                image: { id: mediaId },
              },
            ],
          },
          {
            type: "body",
            parameters: [
              { type: "text", text: cleanName },
              { type: "text", text: cleanSlogan },
            ],
          },
        ],
      },
    };

    const useMmLite = config.metaMarketingApiMode === "mm_lite";
    return postMessages(
      requestBody,
      { type: "marketing_template", templateName, mode: useMmLite ? "mm_lite" : "standard" },
      { endpointSuffix: useMmLite ? "marketing_messages" : "messages" }
    );
  }

  async function sendAlertTemplate({
    to,
    campaignName,
    reason,
    errorCode,
    timeIst,
    templateName = config.alertTemplateName || "salon_campaign_alert_v1",
    locale = config.alertTemplateLocale || "en",
  }) {
    const bodyParams = [
      sanitizeTemplateParam(normalizeAlertParam(campaignName, 60, "Campaign"), {
        maxLength: 60,
        fieldName: "alertCampaignName",
      }),
      sanitizeTemplateParam(normalizeAlertParam(reason, 60, "Auto-paused"), {
        maxLength: 60,
        fieldName: "alertReason",
      }),
      sanitizeTemplateParam(normalizeAlertParam(errorCode ?? "NONE", 30, "NONE"), {
        maxLength: 30,
        fieldName: "alertErrorCode",
      }),
      sanitizeTemplateParam(normalizeAlertParam(timeIst, 120, "IST"), {
        maxLength: 120,
        fieldName: "alertTimeIst",
      }),
    ].map((text) => ({ type: "text", text }));

    const requestBody = {
      messaging_product: "whatsapp",
      recipient_type: "individual",
      to: normalizeRecipientForMeta(to),
      type: "template",
      template: {
        name: templateName,
        language: { code: locale },
        components: [
          {
            type: "body",
            parameters: bodyParams,
          },
        ],
      },
    };

    return postMessages(requestBody, { type: "owner_alert_template", templateName });
  }

  async function fetchGraphJson(url) {
    const res = await fetchImpl(url, {
      method: "GET",
      headers: {
        Authorization: `Bearer ${config.accessToken}`,
      },
      signal: AbortSignal.timeout(REQUEST_TIMEOUT_MS),
    });
    const data = await res.json().catch(() => ({}));
    if (!res.ok || data?.error) {
      const err = new Error(data?.error?.message || `HTTP ${res.status}`);
      err.code = Number(data?.error?.code) || res.status || null;
      throw err;
    }
    return data;
  }

  async function getMetaHealth({ forceRefresh = false } = {}) {
    const now = nowFn();

    if (forceRefresh && lastHealthAttemptAtMs > 0 && now - lastHealthAttemptAtMs < HEALTH_REFRESH_COOLDOWN_MS) {
      if (cachedHealth) {
        return { ...cachedHealth, cached: true, cooldownSkipped: true };
      }
    }

    if (
      !forceRefresh &&
      cachedHealth &&
      now - cachedHealthAtMs < (cachedHealth.graphReachable ? HEALTH_CACHE_TTL_MS : HEALTH_REFRESH_COOLDOWN_MS)
    ) {
      return { ...cachedHealth, cached: true, cooldownSkipped: false };
    }

    if (inFlightHealthPromise) {
      return inFlightHealthPromise;
    }

    lastHealthAttemptAtMs = now;
    const hasWabaId = Boolean(config.wabaId);

    inFlightHealthPromise = (async () => {
      const checkedAt = new Date(nowFn()).toISOString();
      const missingStatus = hasWabaId ? "NOT_FOUND" : "UNKNOWN_NO_WABA_ID";
      try {
        const phoneUrl = `${baseUrl}/${config.phoneNumberId}?fields=id,verified_name,display_phone_number,quality_rating,messaging_limit_tier,status,name_status,health_status`;
        const wabaUrl = `${baseUrl}/${config.wabaId}?fields=id,name,account_review_status,message_template_namespace,on_behalf_of_business_info`;
        const tplUrl = `${baseUrl}/${config.wabaId}/message_templates?fields=name,language,status,category,quality_score&limit=100`;

        const settled = await Promise.allSettled(
          hasWabaId
            ? [fetchGraphJson(phoneUrl), fetchGraphJson(wabaUrl), fetchGraphJson(tplUrl)]
            : [fetchGraphJson(phoneUrl)]
        );
        const phoneRes = settled[0];
        if (phoneRes.status === "rejected") {
          throw phoneRes.reason;
        }
        const phoneData = phoneRes.value;
        const wabaErr = hasWabaId && settled[1]?.status === "rejected" ? settled[1].reason : null;
        let tplErr = hasWabaId && settled[2]?.status === "rejected" ? settled[2].reason : null;
        const wabaData = settled[1]?.status === "fulfilled" ? settled[1].value : null;
        const firstTplData = settled[2]?.status === "fulfilled" ? settled[2].value : null;

        const templateList = Array.isArray(firstTplData?.data) ? [...firstTplData.data] : [];
        const alertTplName = config.alertTemplateName || "salon_campaign_alert_v1";
        const alertTplLocale = config.alertTemplateLocale || "en";

        const allConfiguredFound = () =>
          findTemplateHealth(templateList, config.marketingTemplateName, config.marketingTemplateLocale, "NOT_FOUND").status !== "NOT_FOUND" &&
          findTemplateHealth(templateList, config.ownerDigestTemplateName, config.ownerDigestTemplateLocale, "NOT_FOUND").status !== "NOT_FOUND" &&
          findTemplateHealth(templateList, alertTplName, alertTplLocale, "NOT_FOUND").status !== "NOT_FOUND";

        let nextTplUrl = hasWabaId && !tplErr ? firstTplData?.paging?.next : null;
        let tplPage = 1;
        while (
          typeof nextTplUrl === "string" &&
          (() => {
            try {
              const parsed = new URL(nextTplUrl);
              return parsed.protocol === "https:" && parsed.hostname === "graph.facebook.com";
            } catch (_) {
              return false;
            }
          })() &&
          tplPage < MAX_TEMPLATE_PAGES &&
          !allConfiguredFound()
        ) {
          try {
            const pageData = await fetchGraphJson(nextTplUrl);
            if (Array.isArray(pageData?.data)) {
              templateList.push(...pageData.data);
            }
            nextTplUrl = pageData?.paging?.next || null;
            tplPage += 1;
          } catch (pageErr) {
            tplErr = pageErr;
            break;
          }
        }
        const partialError = wabaErr || tplErr || null;

        const snapshot = {
          graphReachable: !partialError,
          graphError: partialError
            ? {
                code: Number(partialError.code) || null,
                message: String(partialError.message || "Meta WABA/template Graph check failed").slice(0, 300),
              }
            : null,
          wabaIdConfigured: hasWabaId,
          checkedAt,
          cached: false,
          cooldownSkipped: false,
          phone: {
            id: phoneData?.id || config.phoneNumberId,
            displayPhoneNumber: phoneData?.display_phone_number || null,
            verifiedName: phoneData?.verified_name || null,
            qualityRating: phoneData?.quality_rating || "UNKNOWN",
            messagingLimitTier: phoneData?.messaging_limit_tier || "UNKNOWN",
            status: phoneData?.status || "UNKNOWN",
            nameStatus: phoneData?.name_status || "UNKNOWN",
            healthStatus: phoneData?.health_status?.can_send_message || "UNKNOWN",
            healthEntities: Array.isArray(phoneData?.health_status?.entities) ? phoneData.health_status.entities : [],
          },
          waba: hasWabaId && wabaData
            ? {
                id: wabaData?.id || config.wabaId,
                name: wabaData?.name || null,
                accountReviewStatus: wabaData?.account_review_status || "UNKNOWN",
              }
            : null,
          templates: {
            marketing: findTemplateHealth(
              templateList,
              config.marketingTemplateName,
              config.marketingTemplateLocale,
              partialError ? "UNKNOWN" : missingStatus
            ),
            ownerDigest: findTemplateHealth(
              templateList,
              config.ownerDigestTemplateName,
              config.ownerDigestTemplateLocale,
              partialError ? "UNKNOWN" : missingStatus
            ),
            alert: findTemplateHealth(
              templateList,
              alertTplName,
              alertTplLocale,
              partialError ? "UNKNOWN" : missingStatus
            ),
          },
        };

        cachedHealth = snapshot;
        cachedHealthAtMs = nowFn();
        return snapshot;
      } catch (err) {
        const graphError = {
          code: Number(err.code) || null,
          message: String(err.message || "Meta Graph health check failed").slice(0, 300),
        };
        logEvent("warn", "meta_health_fetch_failed", {
          errorCode: graphError.code,
          error: graphError.message,
        });
        const failureSnapshot = {
          graphReachable: false,
          graphError,
          wabaIdConfigured: hasWabaId,
          checkedAt,
          cached: false,
          cooldownSkipped: false,
          phone: null,
          waba: null,
          templates: {
            marketing: findTemplateHealth([], config.marketingTemplateName, config.marketingTemplateLocale, "UNKNOWN"),
            ownerDigest: findTemplateHealth([], config.ownerDigestTemplateName, config.ownerDigestTemplateLocale, "UNKNOWN"),
            alert: findTemplateHealth(
              [],
              config.alertTemplateName || "salon_campaign_alert_v1",
              config.alertTemplateLocale || "en",
              "UNKNOWN"
            ),
          },
        };
        cachedHealth = failureSnapshot;
        cachedHealthAtMs = nowFn();
        return failureSnapshot;
      } finally {
        inFlightHealthPromise = null;
      }
    })();

    return inFlightHealthPromise;
  }

  async function sendOwnerDigestTemplate({
    to,
    params,
    templateName = config.ownerDigestTemplateName,
    locale = config.ownerDigestTemplateLocale,
  }) {
    const cleanParams = params.map((p, idx) => ({
      type: "text",
      text: sanitizeTemplateParam(String(p), { maxLength: 120, fieldName: `digestParam_${idx + 1}` }),
    }));

    const requestBody = {
      messaging_product: "whatsapp",
      recipient_type: "individual",
      to: normalizeRecipientForMeta(to),
      type: "template",
      template: {
        name: templateName,
        language: { code: locale },
        components: [
          {
            type: "body",
            parameters: cleanParams,
          },
        ],
      },
    };

    return postMessages(requestBody, { type: "owner_digest_template", templateName });
  }

  async function sendTextReply({ to, text }) {
    const requestBody = {
      messaging_product: "whatsapp",
      recipient_type: "individual",
      to: normalizeRecipientForMeta(to),
      type: "text",
      text: {
        preview_url: true,
        body: String(text || "").slice(0, 1024),
      },
    };

    return postMessages(requestBody, { type: "text_reply" });
  }

  return {
    uploadPosterMedia,
    sendMarketingTemplate,
    sendOwnerDigestTemplate,
    sendAlertTemplate,
    sendTextReply,
    getMetaHealth,
  };
}

module.exports = {
  FATAL_ACCOUNT_OUTAGE_ERRORS,
  FATAL_TEMPLATE_ERRORS,
  FREQUENCY_CAP_ERROR,
  HEALTH_CACHE_TTL_MS,
  HEALTH_REFRESH_COOLDOWN_MS,
  TemplateParamError,
  MetaMediaUploadError,
  sanitizeTemplateParam,
  classifyMetaError,
  createMetaApi,
};
