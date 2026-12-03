"use strict";

const { maskPhone, logEvent } = require("./config");

const FATAL_TEMPLATE_ERRORS = Object.freeze(new Set([190, 132000, 132001, 132015, 132016]));
const FREQUENCY_CAP_ERROR = 131049;
const REQUEST_TIMEOUT_MS = 8000;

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

function createMetaApi(config, deps = {}) {
  const fetchImpl = deps.fetchImpl || global.fetch;
  const sleepImpl = deps.sleepImpl || ((ms) => new Promise((r) => setTimeout(r, ms)));
  const apiVersion = config.metaGraphApiVersion || "v21.0";
  const baseUrl = `https://graph.facebook.com/${apiVersion}`;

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

  async function postMessages(requestBody, context = {}) {
    try {
      const res = await fetchImpl(`${baseUrl}/${config.phoneNumberId}/messages`, {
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

    return postMessages(requestBody, { type: "marketing_template", templateName });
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
    sendTextReply,
  };
}

module.exports = {
  FATAL_TEMPLATE_ERRORS,
  FREQUENCY_CAP_ERROR,
  TemplateParamError,
  MetaMediaUploadError,
  sanitizeTemplateParam,
  classifyMetaError,
  createMetaApi,
};
