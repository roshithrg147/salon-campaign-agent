#!/usr/bin/env node
"use strict";

/**
 * Phase 0 Meta WhatsApp Cloud API Template Setup CLI
 * Submits (or checks approval status of) the three templates required by salon-campaign-agent:
 *   1. Marketing Template: salon_promo_poster_v1 (IMAGE header + {{1}} name, {{2}} slogan + Quick Reply "I'm Interested")
 *   2. Utility Template:   salon_owner_digest_v1 (Daily 9 PM IST owner digest summary)
 *   3. Utility Template:   salon_campaign_alert_v1 (Instant auto-pause circuit breaker alert)
 *
 * Usage:
 *   node scripts/setup-meta-templates.js --status
 *   node scripts/setup-meta-templates.js --submit --sample-image-handle <4::...>
 */

require("dotenv").config();
const { parseMetaTemplateTtl } = require("../services/config");

const GRAPH_VERSION = process.env.META_GRAPH_API_VERSION || "v21.0";
const WABA_ID = process.env.WABA_ID;
const ACCESS_TOKEN = process.env.ACCESS_TOKEN;
const MARKETING_NAME = process.env.META_MARKETING_TEMPLATE_NAME || "salon_promo_poster_v1";
const MARKETING_LOCALE = process.env.META_MARKETING_TEMPLATE_LOCALE || "en";
const DIGEST_NAME = process.env.META_OWNER_DIGEST_TEMPLATE_NAME || "salon_owner_digest_v1";
const DIGEST_LOCALE = process.env.META_OWNER_DIGEST_TEMPLATE_LOCALE || "en";
const ALERT_NAME = process.env.META_ALERT_TEMPLATE_NAME || "salon_campaign_alert_v1";
const ALERT_LOCALE = process.env.META_ALERT_TEMPLATE_LOCALE || "en";

function buildMarketingTemplateSpec(sampleImageHandle, options = {}) {
  const { ttlSeconds = parseMetaTemplateTtl(process.env.META_TEMPLATE_TTL_SECONDS) } = options;
  const header = {
    type: "HEADER",
    format: "IMAGE",
  };
  if (sampleImageHandle) {
    header.example = { header_handle: [sampleImageHandle] };
  }

  const spec = {
    name: MARKETING_NAME,
    category: "MARKETING",
    language: MARKETING_LOCALE,
    components: [
      header,
      {
        type: "BODY",
        text: "Hi {{1}}, we have a special salon update for you this week: {{2}}. Tap the button below if you would like to know more or book your visit with us.",
        example: {
          body_text: [["Priya", "Enjoy 20% off our Signature Hydra Facial this week at Natural's Unisex Salon"]],
        },
      },
      {
        type: "FOOTER",
        text: "Reply STOP to opt out",
      },
      {
        type: "BUTTONS",
        buttons: [
          {
            type: "QUICK_REPLY",
            text: "I'm Interested",
          },
        ],
      },
    ],
  };

  if (ttlSeconds !== null && ttlSeconds !== undefined) {
    const validatedTtl = parseMetaTemplateTtl(ttlSeconds);
    if (validatedTtl !== null) {
      spec.message_send_ttl_seconds = validatedTtl;
    }
  }

  return spec;
}

function buildOwnerDigestTemplateSpec() {
  return {
    name: DIGEST_NAME,
    category: "UTILITY",
    language: DIGEST_LOCALE,
    components: [
      {
        type: "BODY",
        text: "Hello! Here is your daily WhatsApp salon campaign summary for {{1}}. Today we sent {{2}} campaign messages, with {{3}} confirmed delivered, {{4}} frequency capped by WhatsApp, and {{5}} warm customer leads generated. Your top performing poster today was {{6}}. The current campaign status is {{7}} in your control panel.",
        example: {
          body_text: [["2026-12-03", "30", "27", "2", "6", "Poster #2 (3 leads)", "ACTIVE"]],
        },
      },
    ],
  };
}

function buildAlertTemplateSpec() {
  return {
    name: ALERT_NAME,
    category: "UTILITY",
    language: ALERT_LOCALE,
    components: [
      {
        type: "BODY",
        text: "Campaign alert: {{1}} has been paused ({{2}}). Error code: {{3}}. Checked at {{4}}. Open your Salon Campaign Manager control panel to review.",
        example: {
          body_text: [["December Promo", "Circuit breaker: 3 STOP opt-outs today", "NONE", "2026-12-04 14:30 IST"]],
        },
      },
    ],
  };
}

async function listTemplates() {
  const url = `https://graph.facebook.com/${GRAPH_VERSION}/${WABA_ID}/message_templates?fields=name,status,category,language,rejected_reason`;
  const res = await fetch(url, {
    headers: { Authorization: `Bearer ${ACCESS_TOKEN}` },
  });
  const data = await res.json();
  if (!res.ok) throw new Error(JSON.stringify(data));
  return data.data || [];
}

async function submitTemplate(spec) {
  const url = `https://graph.facebook.com/${GRAPH_VERSION}/${WABA_ID}/message_templates`;
  const res = await fetch(url, {
    method: "POST",
    headers: {
      Authorization: `Bearer ${ACCESS_TOKEN}`,
      "Content-Type": "application/json",
    },
    body: JSON.stringify(spec),
  });
  const data = await res.json();
  return { ok: res.ok, status: res.status, data };
}

async function main() {
  const args = process.argv.slice(2);
  const wantSubmit = args.includes("--submit");
  const handleIdx = args.indexOf("--sample-image-handle");
  const sampleImageHandle = handleIdx >= 0 ? args[handleIdx + 1] : null;
  const configuredTtl = parseMetaTemplateTtl(process.env.META_TEMPLATE_TTL_SECONDS);

  if (!WABA_ID || !ACCESS_TOKEN) {
    console.error("Missing WABA_ID or ACCESS_TOKEN in environment. Set them in .env first.");
    process.exit(1);
  }

  const existing = await listTemplates();
  const relevant = existing.filter(
    (t) => t.name === MARKETING_NAME || t.name === DIGEST_NAME || t.name === ALERT_NAME
  );
  console.log("Current Meta Templates:", JSON.stringify(relevant, null, 2));

  const existingMarketing = existing.find((t) => t.name === MARKETING_NAME && t.language === MARKETING_LOCALE);
  if (existingMarketing && configuredTtl !== null) {
    console.warn(
      `Warning: META_TEMPLATE_TTL_SECONDS=${configuredTtl} is set, but existing template '${MARKETING_NAME}' (${MARKETING_LOCALE}) cannot add/modify TTL in place. Submit a new versioned template name (e.g. META_MARKETING_TEMPLATE_NAME=${MARKETING_NAME}_v2) to apply message_send_ttl_seconds.`
    );
  }

  if (!wantSubmit) {
    console.log("\nDry-run status check complete. Pass --submit to submit missing templates.");
    return;
  }

  const specs = [
    buildMarketingTemplateSpec(sampleImageHandle, { ttlSeconds: configuredTtl }),
    buildOwnerDigestTemplateSpec(),
    buildAlertTemplateSpec(),
  ];
  for (const spec of specs) {
    const already = existing.find((t) => t.name === spec.name && t.language === spec.language);
    if (already) {
      console.log(`Skipping ${spec.name} (${spec.language}): already exists with status=${already.status}`);
      continue;
    }
    if (spec.name === MARKETING_NAME && !sampleImageHandle) {
      console.warn(
        `Note: Meta requires --sample-image-handle (from Resumable Upload API) for IMAGE header templates. Submitting anyway or pass --sample-image-handle <handle>.`
      );
    }
    const out = await submitTemplate(spec);
    console.log(`Submit ${spec.name}:`, JSON.stringify(out, null, 2));
  }
}

if (require.main === module) {
  main().catch((err) => {
    console.error("Template setup failed:", err.message);
    process.exit(1);
  });
}

module.exports = {
  buildMarketingTemplateSpec,
  buildOwnerDigestTemplateSpec,
  buildAlertTemplateSpec,
};
