#!/usr/bin/env node
"use strict";

/**
 * Phase 0 Meta WhatsApp Cloud API Template Setup CLI
 * Submits (or checks approval status of) the two templates required by salon-campaign-agent:
 *   1. Marketing Template: salon_promo_poster_v1 (IMAGE header + {{1}} name, {{2}} slogan + Quick Reply "I'm Interested")
 *   2. Utility Template:   salon_owner_digest_v1 (Daily 9 PM IST owner digest summary)
 *
 * Usage:
 *   node scripts/setup-meta-templates.js --status
 *   node scripts/setup-meta-templates.js --submit --sample-image-handle <4::...>
 */

require("dotenv").config();

const GRAPH_VERSION = process.env.META_GRAPH_API_VERSION || "v21.0";
const WABA_ID = process.env.WABA_ID;
const ACCESS_TOKEN = process.env.ACCESS_TOKEN;
const MARKETING_NAME = process.env.META_MARKETING_TEMPLATE_NAME || "salon_promo_poster_v1";
const MARKETING_LOCALE = process.env.META_MARKETING_TEMPLATE_LOCALE || "en";
const DIGEST_NAME = process.env.META_OWNER_DIGEST_TEMPLATE_NAME || "salon_owner_digest_v1";
const DIGEST_LOCALE = process.env.META_OWNER_DIGEST_TEMPLATE_LOCALE || "en";

function buildMarketingTemplateSpec(sampleImageHandle) {
  const header = {
    type: "HEADER",
    format: "IMAGE",
  };
  if (sampleImageHandle) {
    header.example = { header_handle: [sampleImageHandle] };
  }

  return {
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

  if (!WABA_ID || !ACCESS_TOKEN) {
    console.error("Missing WABA_ID or ACCESS_TOKEN in environment. Set them in .env first.");
    process.exit(1);
  }

  const existing = await listTemplates();
  const relevant = existing.filter((t) => t.name === MARKETING_NAME || t.name === DIGEST_NAME);
  console.log("Current Meta Templates:", JSON.stringify(relevant, null, 2));

  if (!wantSubmit) {
    console.log("\nDry-run status check complete. Pass --submit to submit missing templates.");
    return;
  }

  for (const spec of [buildMarketingTemplateSpec(sampleImageHandle), buildOwnerDigestTemplateSpec()]) {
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
};
