"use strict";

const crypto = require("crypto");
require("dotenv").config();
const express = require("express");
const multer = require("multer");

const {
  loadConfig,
  parseHttpOrigin,
  maskPhone,
  getIstTodayIso,
  timingSafeStringEqual,
  logEvent,
} = require("./services/config");
const { createDatabase } = require("./services/db");
const { createMetaApi, sanitizeTemplateParam, TemplateParamError } = require("./services/meta-api");
const {
  MAX_POSTER_BYTES,
  InvalidPosterError,
  validatePosterFile,
  createSloganAI,
} = require("./services/slogan-ai");
const { createSheetsSync, MissingHeaderError } = require("./services/sheets-sync");
const { createCampaignWorker, CampaignLifecycleError } = require("./services/campaign-worker");
const { summarizePosterWeighting } = require("./services/poster-optimizer");
const { createWebhookHandler } = require("./services/webhook-handler");

function parseBoundedInt(raw, fallback, min, max, fieldName) {
  if (raw === undefined || raw === null || raw === "") {
    return fallback;
  }
  const num = typeof raw === "number" ? raw : Number(String(raw).trim());
  if (!Number.isInteger(num) || num < min || num > max) {
    const err = new Error(`${fieldName} must be an integer between ${min} and ${max}`);
    err.statusCode = 400;
    throw err;
  }
  return num;
}

function sendRouteError(res, err, fallbackStatus = 500) {
  if (err?.code === "22P02") {
    return res.status(400).json({ error: "Invalid identifier or parameter syntax" });
  }
  const status = err?.statusCode || fallbackStatus;
  return res.status(status).json({
    error: err?.message || "Internal server error",
    ...(err?.blockers ? { blockers: err.blockers } : {}),
  });
}

function escapeHtml(str) {
  if (str === null || str === undefined) return "";
  return String(str)
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;")
    .replace(/"/g, "&quot;")
    .replace(/'/g, "&#39;");
}

function renderControlPanelHtml(config) {
  const safeSalonName = escapeHtml(config.salonName);
  const safeAuraLink = config.auraBookingPhone
    ? escapeHtml(`https://wa.me/${config.auraBookingPhone}`)
    : "Not configured (set AURA_BOOKING_PHONE)";
  const safeTemplateName = escapeHtml(config.marketingTemplateName);

  return `<!DOCTYPE html>
<html lang="en">
<head>
  <meta charset="UTF-8" />
  <meta name="viewport" content="width=device-width, initial-scale=1.0" />
  <title>${safeSalonName} — Campaign Manager</title>
  <style>
    :root {
      --bg: #f6f7f9; --surface: #ffffff; --text: #111827; --muted: #4b5563;
      --border: #d1d5db; --primary: #0f766e; --primary-hover: #115e59;
      --danger: #b91c1c; --danger-bg: #fef2f2; --warn: #92400e; --warn-bg: #fffbeb;
      --ok: #166534; --ok-bg: #f0fdf4;
    }
    * { box-sizing: border-box; }
    body { margin: 0; font-family: -apple-system, BlinkMacSystemFont, "Segoe UI", Roboto, sans-serif; background: var(--bg); color: var(--text); line-height: 1.45; }
    .wrap { max-width: 1180px; margin: 0 auto; padding: 20px 16px 48px; }
    .topbar { display: flex; flex-wrap: wrap; gap: 12px; justify-content: space-between; align-items: center; border-bottom: 2px solid var(--primary); padding-bottom: 14px; margin-bottom: 18px; }
    h1 { margin: 0; font-size: 1.4rem; }
    h2 { margin: 0 0 12px; font-size: 1.1rem; }
    .badges { display: flex; flex-wrap: wrap; gap: 8px; align-items: center; }
    .pill { padding: 5px 12px; border-radius: 999px; font-size: 0.85rem; font-weight: 600; border: 1px solid var(--border); background: var(--surface); }
    .pill.active { background: var(--ok-bg); color: var(--ok); border-color: #86efac; }
    .pill.paused { background: var(--danger-bg); color: var(--danger); border-color: #fca5a5; }
    .pill.draft { background: var(--warn-bg); color: var(--warn); border-color: #fcd34d; }
    .alert { display: none; padding: 14px 16px; border-radius: 8px; margin-bottom: 16px; border: 1px solid #fca5a5; background: var(--danger-bg); color: var(--danger); }
    .alert.show { display: flex; flex-wrap: wrap; justify-content: space-between; align-items: center; gap: 12px; }
    .toast { display: none; padding: 10px 14px; border-radius: 6px; margin-bottom: 14px; font-size: 0.92rem; }
    .toast.show { display: block; }
    .toast.ok { background: var(--ok-bg); color: var(--ok); border: 1px solid #86efac; }
    .toast.warn { background: var(--warn-bg); color: var(--warn); border: 1px solid #fcd34d; }
    .toast.err { background: var(--danger-bg); color: var(--danger); border: 1px solid #fca5a5; }
    .card { background: var(--surface); border: 1px solid var(--border); border-radius: 10px; padding: 18px; margin-bottom: 18px; }
    .settings-grid { display: grid; grid-template-columns: repeat(auto-fit, minmax(190px, 1fr)); gap: 12px; margin-bottom: 14px; }
    label { display: block; font-size: 0.82rem; font-weight: 600; color: var(--muted); margin-bottom: 4px; }
    input[type="text"], input[type="number"], select { width: 100%; padding: 9px 10px; border: 1px solid var(--border); border-radius: 6px; font-size: 0.95rem; background: #fff; }
    input:focus, select:focus, button:focus { outline: 2px solid var(--primary); outline-offset: 1px; }
    .readonly-box { padding: 9px 10px; border: 1px dashed var(--border); border-radius: 6px; background: #f9fafb; font-size: 0.85rem; color: var(--muted); word-break: break-all; }
    .health-grid { display: grid; grid-template-columns: repeat(auto-fit, minmax(175px, 1fr)); gap: 10px; margin-bottom: 10px; }
    .health-item { border: 1px solid var(--border); border-radius: 8px; padding: 10px 12px; background: #f9fafb; font-size: 0.86rem; }
    .health-item strong { display: block; font-size: 0.76rem; text-transform: uppercase; color: var(--muted); margin-bottom: 3px; }
    .issue-list { display: flex; flex-direction: column; gap: 6px; margin-top: 8px; }
    .issue-item { padding: 8px 12px; border-radius: 6px; font-size: 0.88rem; font-weight: 500; }
    .issue-item.blocker { background: var(--danger-bg); color: var(--danger); border: 1px solid #fca5a5; }
    .issue-item.warning { background: var(--warn-bg); color: var(--warn); border: 1px solid #fcd34d; }
    .issue-item.ok { background: var(--ok-bg); color: var(--ok); border: 1px solid #86efac; }
    .status-chip { display: inline-block; padding: 2px 8px; border-radius: 999px; font-size: 0.78rem; font-weight: 600; border: 1px solid var(--border); }
    .status-chip.ok { background: var(--ok-bg); color: var(--ok); border-color: #86efac; }
    .status-chip.err { background: var(--danger-bg); color: var(--danger); border-color: #fca5a5; }
    .status-chip.warn { background: var(--warn-bg); color: var(--warn); border-color: #fcd34d; }
    .inline-row { display: flex; flex-wrap: wrap; gap: 8px; align-items: center; }
    .posters-grid { display: grid; grid-template-columns: repeat(4, 1fr); gap: 14px; }
    @media (max-width: 980px) { .posters-grid { grid-template-columns: repeat(2, 1fr); } }
    @media (max-width: 600px) { .posters-grid { grid-template-columns: 1fr; } }
    .poster-card { border: 1px solid var(--border); border-radius: 8px; padding: 12px; background: #fafafa; display: flex; flex-direction: column; gap: 8px; }
    .preview-box { height: 180px; border: 1px dashed #9ca3af; border-radius: 6px; background: #fff; display: flex; align-items: center; justify-content: center; overflow: hidden; font-size: 0.84rem; color: var(--muted); text-align: center; padding: 8px; }
    .preview-box img { width: 100%; height: 100%; object-fit: contain; }
    .char-meta { display: flex; justify-content: space-between; font-size: 0.78rem; color: var(--muted); }
    .actions-bar { display: flex; flex-wrap: wrap; gap: 10px; align-items: center; justify-content: space-between; margin-top: 16px; padding-top: 14px; border-top: 1px solid #e5e7eb; }
    .btn-group { display: flex; flex-wrap: wrap; gap: 10px; }
    button { min-height: 44px; padding: 8px 16px; border-radius: 6px; font-size: 0.92rem; font-weight: 600; cursor: pointer; border: 1px solid transparent; }
    button:disabled { opacity: 0.55; cursor: not-allowed; }
    .btn-primary { background: var(--primary); color: #fff; }
    .btn-primary:hover:not(:disabled) { background: var(--primary-hover); }
    .btn-secondary { background: #fff; color: var(--text); border-color: var(--border); }
    .btn-secondary:hover:not(:disabled) { background: #f3f4f6; }
    .btn-danger { background: var(--danger); color: #fff; }
    .btn-sm { min-height: 36px; padding: 6px 10px; font-size: 0.84rem; }
    table { width: 100%; border-collapse: collapse; margin-top: 8px; font-size: 0.92rem; }
    th, td { padding: 10px 8px; border-bottom: 1px solid #e5e7eb; text-align: left; }
    th { background: #f9fafb; font-size: 0.8rem; text-transform: uppercase; color: var(--muted); }
    .top-badge { background: var(--ok-bg); color: var(--ok); padding: 2px 8px; border-radius: 999px; font-size: 0.75rem; font-weight: 700; margin-left: 6px; }
    .table-wrap { overflow-x: auto; }
  </style>
</head>
<body>
  <div class="wrap">
    <div class="topbar">
      <div>
        <h1>${safeSalonName} — Campaign Manager</h1>
        <div style="font-size:0.86rem; color:var(--muted);">Standalone WhatsApp Lead-Gen Agent · Template: <code>${safeTemplateName}</code></div>
      </div>
      <div class="badges">
        <span id="sheetBadge" class="pill">Sheet: Checking...</span>
        <span id="statusBadge" class="pill draft">Status: Loading...</span>
      </div>
    </div>

    <div id="circuitAlert" class="alert" role="alert" aria-live="assertive">
      <div>
        <strong>Campaign Paused:</strong> <span id="circuitReason"></span>
      </div>
      <button id="resumeBannerBtn" class="btn-primary btn-sm" type="button">Resume Campaign</button>
    </div>

    <div id="toast" class="toast" role="status" aria-live="polite"></div>

    <div id="metaHealthCard" class="card">
      <div style="display:flex; justify-content:space-between; align-items:center; flex-wrap:wrap; gap:10px; margin-bottom:10px;">
        <div>
          <h2 style="margin:0;">Meta Pre-Flight Health</h2>
          <div id="metaHealthMeta" style="font-size:0.82rem; color:var(--muted);">Checking Meta Graph &amp; recent delivery proofs...</div>
        </div>
        <button id="refreshHealthBtn" class="btn-secondary btn-sm" type="button">Refresh Meta Health</button>
      </div>
      <div id="metaHealthGrid" class="health-grid"></div>
      <div id="metaHealthIssues" class="issue-list"></div>
      <div id="forceApproveWrap" style="display:none; margin-top:10px; padding:10px 12px; border-radius:6px; background:var(--warn-bg); border:1px solid #fcd34d; font-size:0.88rem;">
        <label style="display:flex; align-items:center; gap:8px; margin:0; color:var(--warn); cursor:pointer;">
          <input id="forceApproveChk" type="checkbox" style="width:16px; height:16px;" />
          <span>Force Approve while Meta Graph/WABA verification is unavailable (confirmed 131042/auth/template blockers still fail closed)</span>
        </label>
      </div>
    </div>

    <div class="card">
      <div style="display:flex; justify-content:space-between; align-items:center; flex-wrap:wrap; gap:10px; margin-bottom:12px;">
        <h2 style="margin:0;">Campaign Studio (4-Poster Rotation)</h2>
        <div class="btn-group">
          <button id="newDraftBtn" class="btn-secondary btn-sm" type="button">+ New Draft</button>
          <button id="syncSheetBtn" class="btn-secondary btn-sm" type="button">Sync Sheet Now</button>
        </div>
      </div>

      <div class="settings-grid">
        <div>
          <label for="campName">Campaign Name</label>
          <input id="campName" type="text" maxlength="120" placeholder="December Promo Cycle" />
        </div>
        <div>
          <label for="dailyLimit">Daily Target (clients/day)</label>
          <input id="dailyLimit" type="number" min="1" max="500" value="30" />
        </div>
        <div>
          <label for="cooldownDays">Cooldown (days)</label>
          <input id="cooldownDays" type="number" min="1" max="365" value="14" />
        </div>
        <div>
          <label for="pilotMode">Pilot Safety Gate</label>
          <div style="display:flex; align-items:center; gap:8px; min-height:40px;">
            <input id="pilotMode" type="checkbox" checked style="width:18px; height:18px;" />
            <span style="font-size:0.88rem;">Only <code>Campaign_Eligible = YES</code> + Consented</span>
          </div>
        </div>
        <div>
          <label>Warm-Lead Handoff CTA (Read-Only)</label>
          <div class="readonly-box">${safeAuraLink}</div>
        </div>
      </div>

      <div id="postersGrid" class="posters-grid"></div>

      <div class="actions-bar">
        <div id="eligibilityHint" style="font-size:0.88rem; color:var(--muted);"></div>
        <div class="inline-row">
          <select id="testSlotSelect" aria-label="Test poster slot" style="width:auto; min-width:130px;">
            <option value="">All uploaded</option>
            <option value="1">Poster #1</option>
            <option value="2">Poster #2</option>
            <option value="3">Poster #3</option>
            <option value="4">Poster #4</option>
          </select>
          <input id="testPhoneInput" type="text" maxlength="20" placeholder="Optional phone (default: Owner)" style="width:220px;" />
          <div class="btn-group">
            <button id="saveSettingsBtn" class="btn-secondary" type="button">Save Settings</button>
            <button id="testSendBtn" class="btn-secondary" type="button">Send Test to My Phone</button>
            <button id="approveBtn" class="btn-primary" type="button">Approve &amp; Activate (1-Click)</button>
            <button id="pauseBtn" class="btn-secondary" type="button" style="display:none;">Pause</button>
            <button id="archiveBtn" class="btn-danger" type="button" style="display:none;">Archive</button>
          </div>
        </div>
      </div>
    </div>

    <div class="card">
      <div style="display:flex; justify-content:space-between; align-items:center; flex-wrap:wrap; gap:10px; margin-bottom:10px;">
        <h2 style="margin:0;">Live 4-Poster Funnel (<span id="todayHeadline">Today: 0/30</span>)</h2>
        <span id="weightingBadge" class="status-chip">Equal 25% Split</span>
      </div>
      <div class="table-wrap">
        <table>
          <thead>
            <tr>
              <th>Poster</th>
              <th>Assigned</th>
              <th>Delivered</th>
              <th>Read</th>
              <th>Capped (131049)</th>
              <th>Leads</th>
              <th>Not Interested</th>
              <th>Opt-Outs</th>
              <th>Reply Rate</th>
            </tr>
          </thead>
          <tbody id="funnelBody">
            <tr><td colspan="9" style="color:var(--muted);">Loading funnel...</td></tr>
          </tbody>
        </table>
      </div>
    </div>

    <div id="unknownCard" class="card" style="display:none; border-color:#fcd34d;">
      <h2>Ambiguous Dispatches (SENDING_UNKNOWN)</h2>
      <p style="font-size:0.88rem; color:var(--muted); margin-top:0;">These sends timed out before receiving Meta's ACK and are never auto-retried. Late webhooks reconcile automatically, or mark resolved after checking Meta WhatsApp Manager.</p>
      <div class="table-wrap">
        <table>
          <thead>
            <tr><th>Dispatch ID</th><th>Phone</th><th>Started</th><th>Action</th></tr>
          </thead>
          <tbody id="unknownBody"></tbody>
        </table>
      </div>
    </div>

    <div class="card">
      <h2>Recent Test Sends (Live Webhook Verdicts)</h2>
      <div class="table-wrap">
        <table>
          <thead>
            <tr><th>Time</th><th>Slot</th><th>Recipient</th><th>Status</th><th>Detail / Error</th><th>WAMID</th></tr>
          </thead>
          <tbody id="testSendsBody">
            <tr><td colspan="6" style="color:var(--muted);">No tracked test sends recorded yet.</td></tr>
          </tbody>
        </table>
      </div>
    </div>

    <div class="card">
      <h2>Next Dispatch Queue Preview <span id="queuePreviewSubtitle" style="font-size:0.85rem; font-weight:400; color:var(--muted);"></span></h2>
      <div class="table-wrap">
        <table>
          <thead>
            <tr><th>#</th><th>Guest Name</th><th>Phone</th><th>Projected Slot</th><th>Poster Slogan</th></tr>
          </thead>
          <tbody id="queuePreviewBody">
            <tr><td colspan="5" style="color:var(--muted);">Loading queue preview...</td></tr>
          </tbody>
        </table>
      </div>
    </div>
  </div>

  <script>
    let state = null;
    let fastPollTimer = null;
    let fastPollUntilMs = 0;
    const headers = { "X-Requested-With": "fetch" };

    function showToast(msg, kind = "ok") {
      const el = document.getElementById("toast");
      el.textContent = msg;
      el.className = "toast show " + kind;
    }

    async function api(path, opts = {}) {
      const res = await fetch(path, {
        ...opts,
        headers: { ...headers, ...(opts.headers || {}) },
      });
      const data = await res.json().catch(() => ({}));
      if (!res.ok) {
        const err = new Error(data.error || ("HTTP " + res.status));
        if (Array.isArray(data.blockers)) err.blockers = data.blockers;
        throw err;
      }
      return data;
    }

    function renderMetaHealthIssues(blockers, warnings, emptyOkMsg) {
      const box = document.getElementById("metaHealthIssues");
      box.innerHTML = "";
      for (const b of (blockers || [])) {
        const div = document.createElement("div");
        div.className = "issue-item blocker";
        div.textContent = "BLOCKER [" + b.code + "]: " + b.message;
        box.appendChild(div);
      }
      for (const w of (warnings || [])) {
        const div = document.createElement("div");
        div.className = "issue-item warning";
        div.textContent = "WARNING [" + w.code + "]: " + w.message;
        box.appendChild(div);
      }
      if ((!blockers || blockers.length === 0) && (!warnings || warnings.length === 0) && emptyOkMsg) {
        const div = document.createElement("div");
        div.className = "issue-item ok";
        div.textContent = emptyOkMsg;
        box.appendChild(div);
      }
    }

    function renderMetaHealth(health) {
      const metaEl = document.getElementById("metaHealthMeta");
      const grid = document.getElementById("metaHealthGrid");
      const forceWrap = document.getElementById("forceApproveWrap");
      const forceChk = document.getElementById("forceApproveChk");
      grid.innerHTML = "";

      if (!health) return;
      metaEl.textContent = "Checked: " + (health.checkedAt || "now") +
        (health.cached ? " (cached)" : " (live)") +
        " · API Mode: " + (health.marketingApiMode || "standard");

      const cells = [
        ["Graph API", health.graphReachable ? "REACHABLE" : "UNREACHABLE"],
        ["Phone", health.phone ? (health.phone.status + " / " + (health.phone.healthStatus || health.phone.qualityRating) + " (Name: " + (health.phone.nameStatus || "UNKNOWN") + ")") : "UNVERIFIED"],
        ["WABA", health.waba ? health.waba.accountReviewStatus : (health.wabaIdConfigured ? "UNVERIFIED" : "NO WABA_ID")],
        ["Marketing Tpl", health.templates?.marketing?.status || "UNKNOWN"],
        ["Alert Tpl", health.templates?.alert?.status || "UNKNOWN"],
        ["Observed Blocker", health.observedBlocker ? ("Error " + health.observedBlocker.code) : "NONE"],
      ];
      for (const [k, v] of cells) {
        const card = document.createElement("div");
        card.className = "health-item";
        const strong = document.createElement("strong");
        strong.textContent = k;
        const val = document.createElement("span");
        val.textContent = String(v);
        card.appendChild(strong);
        card.appendChild(val);
        grid.appendChild(card);
      }

      const blockers = health.blockers || [];
      const warnings = health.warnings || [];
      renderMetaHealthIssues(
        blockers,
        warnings,
        "Ready to launch — Meta Graph health & delivery readiness verified."
      );

      const unverifiedOnly = blockers.length > 0 && blockers.every((b) => b.code === "GRAPH_API_UNREACHABLE" || b.code === "NO_WABA_ID");
      forceWrap.style.display = unverifiedOnly ? "block" : "none";
      if (!unverifiedOnly && forceChk) forceChk.checked = false;
    }

    async function loadMetaHealth(forceRefresh = false) {
      try {
        const path = forceRefresh ? "/api/meta/health?refresh=1" : "/api/meta/health";
        const health = await api(path);
        renderMetaHealth(health);
      } catch (err) {
        document.getElementById("metaHealthMeta").textContent = "Pre-Flight check failed: " + err.message;
      }
    }

    function renderPosters(campaign, posters) {
      const grid = document.getElementById("postersGrid");
      grid.innerHTML = "";
      const locked = campaign && campaign.status !== "DRAFT";
      const bySlot = new Map((posters || []).map((p) => [p.slot_index, p]));

      for (let slot = 1; slot <= 4; slot++) {
        const p = bySlot.get(slot);
        const card = document.createElement("div");
        card.className = "poster-card";

        const title = document.createElement("strong");
        title.textContent = "Poster #" + slot;
        card.appendChild(title);

        const preview = document.createElement("div");
        preview.className = "preview-box";
        if (p) {
          const img = document.createElement("img");
          img.src = "/api/posters/" + encodeURIComponent(p.id) + "/image?v=" + encodeURIComponent(p.image_sha256 || slot);
          img.alt = "Poster " + slot + " preview";
          preview.appendChild(img);
        } else {
          preview.textContent = "Drop JPEG/PNG (<= 5 MB)";
        }
        card.appendChild(preview);

        const hintInput = document.createElement("input");
        hintInput.type = "text";
        hintInput.placeholder = "Optional offer hint (e.g. 20% off Spa)";
        hintInput.value = p?.offer_hint || "";
        hintInput.disabled = locked;
        card.appendChild(hintInput);

        const fileInput = document.createElement("input");
        fileInput.type = "file";
        fileInput.accept = "image/jpeg,image/png";
        fileInput.disabled = locked || !campaign;
        fileInput.addEventListener("change", async () => {
          if (!fileInput.files || !fileInput.files[0]) return;
          const fd = new FormData();
          fd.append("poster", fileInput.files[0]);
          fd.append("offerHint", hintInput.value);
          showToast("Uploading Poster #" + slot + " and drafting AI slogan...", "warn");
          try {
            const out = await api("/api/campaigns/" + campaign.id + "/posters/" + slot, { method: "POST", body: fd });
            showToast(out.warning || ("Poster #" + slot + " uploaded (" + out.provider + ")."), out.warning ? "warn" : "ok");
            await loadStatus();
          } catch (err) {
            showToast("Poster #" + slot + " upload failed: " + err.message, "err");
          }
        });
        card.appendChild(fileInput);

        const sloganLabel = document.createElement("label");
        sloganLabel.textContent = "Slogan ({{2}}, single-line <= 160 chars)";
        card.appendChild(sloganLabel);

        const sloganInput = document.createElement("input");
        sloganInput.type = "text";
        sloganInput.maxLength = 160;
        sloganInput.placeholder = "Enter single-line promotional slogan";
        sloganInput.value = p?.slogan || "";
        sloganInput.disabled = locked || !p;
        card.appendChild(sloganInput);

        const metaRow = document.createElement("div");
        metaRow.className = "char-meta";
        const charCount = document.createElement("span");
        charCount.textContent = (sloganInput.value.length) + "/160";
        sloganInput.addEventListener("input", () => { charCount.textContent = sloganInput.value.length + "/160"; });
        metaRow.appendChild(charCount);
        card.appendChild(metaRow);

        const btnRow = document.createElement("div");
        btnRow.className = "btn-group";

        const saveBtn = document.createElement("button");
        saveBtn.type = "button";
        saveBtn.className = "btn-secondary btn-sm";
        saveBtn.textContent = "Save";
        saveBtn.disabled = locked || !p;
        saveBtn.addEventListener("click", async () => {
          try {
            await api("/api/campaigns/" + campaign.id + "/posters/" + slot + "/slogan", {
              method: "PUT",
              headers: { "Content-Type": "application/json" },
              body: JSON.stringify({ slogan: sloganInput.value, offerHint: hintInput.value }),
            });
            showToast("Saved Poster #" + slot + " slogan.");
            await loadStatus();
          } catch (err) {
            showToast(err.message, "err");
          }
        });

        const regenBtn = document.createElement("button");
        regenBtn.type = "button";
        regenBtn.className = "btn-secondary btn-sm";
        regenBtn.textContent = "Regenerate AI";
        regenBtn.disabled = locked || !p;
        regenBtn.addEventListener("click", async () => {
          regenBtn.disabled = true;
          showToast("Regenerating AI slogan for Poster #" + slot + "...", "warn");
          try {
            const out = await api("/api/campaigns/" + campaign.id + "/posters/" + slot + "/regenerate", {
              method: "POST",
              headers: { "Content-Type": "application/json" },
              body: JSON.stringify({ offerHint: hintInput.value }),
            });
            showToast(out.warning || ("Regenerated Poster #" + slot + " (" + out.provider + ")."), out.warning ? "warn" : "ok");
            await loadStatus();
          } catch (err) {
            showToast(err.message, "err");
            regenBtn.disabled = false;
          }
        });

        btnRow.appendChild(saveBtn);
        btnRow.appendChild(regenBtn);
        card.appendChild(btnRow);
        grid.appendChild(card);
      }
    }

    function renderFunnel(funnel, todaySummary, weighting) {
      document.getElementById("todayHeadline").textContent =
        "Today (" + todaySummary.date + "): " + todaySummary.attempts + "/" + todaySummary.dailyLimit +
        " attempts | Leads: " + todaySummary.leads + " | Opt-Outs: " + todaySummary.optOuts;

      const weightBadge = document.getElementById("weightingBadge");
      if (weightBadge && weighting) {
        if (weighting.active) {
          weightBadge.className = "status-chip ok";
          weightBadge.textContent = "Thompson Sampling Active (" + weighting.totalDelivered + "/" + weighting.minDelivered + " delivered)";
        } else {
          weightBadge.className = "status-chip";
          weightBadge.textContent = weighting.mode === "round_robin"
            ? "Equal 25% Split (forced round-robin)"
            : ("Equal 25% Split (" + weighting.totalDelivered + "/" + weighting.minDelivered + " delivered)");
        }
      }

      const body = document.getElementById("funnelBody");
      body.innerHTML = "";
      if (!funnel || funnel.length === 0) {
        const tr = document.createElement("tr");
        const td = document.createElement("td");
        td.colSpan = 9;
        td.textContent = "No dispatches yet — first send runs inside 10:00 AM - 07:00 PM IST once approved.";
        tr.appendChild(td);
        body.appendChild(tr);
        return;
      }

      const maxRate = Math.max(...funnel.map((r) => r.replyRate || 0));
      for (const row of funnel) {
        const tr = document.createElement("tr");
        const cells = [
          "Poster #" + row.slotIndex,
          row.assigned,
          row.delivered,
          row.read,
          row.capped,
          row.leads,
          row.notInterested,
          row.optOuts,
          row.replyRate.toFixed(1) + "%",
        ];
        cells.forEach((val, idx) => {
          const td = document.createElement("td");
          td.textContent = String(val);
          if (idx === 0 && maxRate > 0 && row.replyRate === maxRate) {
            const badge = document.createElement("span");
            badge.className = "top-badge";
            badge.textContent = "Top";
            td.appendChild(badge);
          }
          tr.appendChild(td);
        });
        body.appendChild(tr);
      }
    }

    function renderUnknowns(unknowns) {
      const card = document.getElementById("unknownCard");
      const body = document.getElementById("unknownBody");
      body.innerHTML = "";
      if (!unknowns || unknowns.length === 0) {
        card.style.display = "none";
        return;
      }
      card.style.display = "block";
      for (const row of unknowns) {
        const tr = document.createElement("tr");
        [row.id, row.maskedPhone, row.sending_started_at].forEach((val) => {
          const td = document.createElement("td");
          td.textContent = String(val || "");
          tr.appendChild(td);
        });
        const actionTd = document.createElement("td");
        const btn = document.createElement("button");
        btn.type = "button";
        btn.className = "btn-secondary btn-sm";
        btn.textContent = "Mark Resolved";
        btn.addEventListener("click", async () => {
          try {
            await api("/api/dispatches/" + encodeURIComponent(row.id) + "/resolve", {
              method: "POST",
              headers: { "Content-Type": "application/json" },
              body: JSON.stringify({ note: "Verified in Meta WhatsApp Manager" }),
            });
            showToast("Dispatch marked RESOLVED_MANUAL.");
            await loadStatus();
          } catch (err) {
            showToast(err.message, "err");
          }
        });
        actionTd.appendChild(btn);
        tr.appendChild(actionTd);
        body.appendChild(tr);
      }
    }

    function renderTestSends(rows) {
      const body = document.getElementById("testSendsBody");
      body.innerHTML = "";
      if (!rows || rows.length === 0) {
        const tr = document.createElement("tr");
        const td = document.createElement("td");
        td.colSpan = 6;
        td.style.color = "var(--muted)";
        td.textContent = "No tracked test sends recorded yet.";
        tr.appendChild(td);
        body.appendChild(tr);
        return;
      }
      for (const r of rows) {
        const tr = document.createElement("tr");
        const tdTime = document.createElement("td");
        tdTime.textContent = String(r.created_at || "").slice(0, 19).replace("T", " ");
        const tdSlot = document.createElement("td");
        tdSlot.textContent = "Poster #" + r.slot_index;
        const tdPhone = document.createElement("td");
        tdPhone.textContent = r.maskedPhone || "unknown";
        const tdStatus = document.createElement("td");
        const chip = document.createElement("span");
        const chipCls = (r.status === "DELIVERED" || r.status === "READ")
          ? "ok"
          : (r.status === "FAILED" || r.status === "CAPPED_131049" || r.status === "HELD_FOR_QUALITY")
            ? "err"
            : "warn";
        chip.className = "status-chip " + chipCls;
        chip.textContent = r.status;
        tdStatus.appendChild(chip);
        const tdErr = document.createElement("td");
        tdErr.textContent = r.meta_error_code ? ("[" + r.meta_error_code + "] " + (r.meta_error_detail || "")) : (r.meta_error_detail || "—");
        const tdWamid = document.createElement("td");
        tdWamid.textContent = r.wamid ? ("..." + String(r.wamid).slice(-14)) : "—";
        tr.append(tdTime, tdSlot, tdPhone, tdStatus, tdErr, tdWamid);
        body.appendChild(tr);
      }
    }

    function renderQueuePreview(preview) {
      const sub = document.getElementById("queuePreviewSubtitle");
      const body = document.getElementById("queuePreviewBody");
      body.innerHTML = "";
      const items = preview?.items || [];
      sub.textContent = preview?.campaignName
        ? ("(" + preview.campaignName + " · " + preview.campaignStatus + " · " + items.length + " queued)")
        : "";
      if (items.length === 0) {
        const tr = document.createElement("tr");
        const td = document.createElement("td");
        td.colSpan = 5;
        td.style.color = "var(--muted)";
        td.textContent = "No eligible consented guests currently in queue.";
        tr.appendChild(td);
        body.appendChild(tr);
        return;
      }
      items.forEach((item, idx) => {
        const tr = document.createElement("tr");
        const cells = [
          String(idx + 1),
          item.displayName || "Valued Guest",
          item.maskedPhone || "unknown",
          item.posterSlot ? ("Poster #" + item.posterSlot) : "—",
          item.posterSlogan || "—",
        ];
        for (const val of cells) {
          const td = document.createElement("td");
          td.textContent = String(val);
          tr.appendChild(td);
        }
        body.appendChild(tr);
      });
    }

    function stopFastPoll() {
      if (fastPollTimer) {
        clearInterval(fastPollTimer);
        fastPollTimer = null;
      }
    }

    function maybeManageFastPoll(testRows) {
      const hasPending = (testRows || []).some((r) => r.status === "SENDING" || r.status === "ACCEPTED");
      if (!hasPending || Date.now() >= fastPollUntilMs) {
        stopFastPoll();
      }
    }

    function startFastPoll() {
      fastPollUntilMs = Date.now() + 60000;
      if (fastPollTimer) return;
      fastPollTimer = setInterval(async () => {
        try {
          await loadStatus();
        } catch (_) {}
      }, 4000);
    }

    async function loadStatus() {
      state = await api("/api/status");
      const c = state.campaign;
      const statusBadge = document.getElementById("statusBadge");
      const sheetBadge = document.getElementById("sheetBadge");

      if (state.sheets.lastSyncError) {
        sheetBadge.textContent = "Sheet Error: " + state.sheets.lastSyncError.slice(0, 40);
        sheetBadge.className = "pill paused";
      } else if (state.sheets.lastSyncAt) {
        sheetBadge.textContent = "Sheet Synced · Queue: " + state.sheets.pendingQueue;
        sheetBadge.className = "pill active";
      } else {
        sheetBadge.textContent = "Sheet: Not synced yet · Queue: " + state.sheets.pendingQueue;
        sheetBadge.className = "pill";
      }

      const alertEl = document.getElementById("circuitAlert");
      if (c && c.status === "PAUSED") {
        document.getElementById("circuitReason").textContent = c.pause_reason || "Paused manually";
        alertEl.classList.add("show");
      } else {
        alertEl.classList.remove("show");
      }

      statusBadge.textContent = "Status: " + (c ? c.status : "NONE");
      statusBadge.className = "pill " + (c ? c.status.toLowerCase() : "draft");

      document.getElementById("campName").value = c?.name || "";
      document.getElementById("dailyLimit").value = c?.daily_limit || 30;
      document.getElementById("cooldownDays").value = c?.cooldown_days || 14;
      document.getElementById("pilotMode").checked = c ? Boolean(c.pilot_mode) : true;

      const isDraft = c && c.status === "DRAFT";
      const isActive = c && c.status === "ACTIVE";
      const isPaused = c && c.status === "PAUSED";
      const uploadedCount = (state.posters || []).length;

      document.getElementById("campName").disabled = !isDraft;
      document.getElementById("dailyLimit").disabled = !isDraft;
      document.getElementById("cooldownDays").disabled = !isDraft;
      document.getElementById("pilotMode").disabled = !isDraft;
      document.getElementById("saveSettingsBtn").style.display = isDraft ? "inline-block" : "none";
      document.getElementById("approveBtn").style.display = isDraft ? "inline-block" : "none";
      document.getElementById("approveBtn").disabled = !isDraft || uploadedCount < 4;
      document.getElementById("testSendBtn").disabled = !c || uploadedCount === 0;
      document.getElementById("pauseBtn").style.display = isActive ? "inline-block" : "none";
      document.getElementById("archiveBtn").style.display = (isActive || isPaused || isDraft) ? "inline-block" : "none";

      document.getElementById("eligibilityHint").textContent =
        "Consented eligible contacts: " + state.contacts.eligibleConsented +
        " | Opted out: " + state.contacts.optedOut +
        " | Posters uploaded: " + uploadedCount + "/4";

      renderPosters(c, state.posters);
      renderFunnel(state.funnel, state.today, state.weighting);
      renderUnknowns(state.unknownDispatches);
      renderTestSends(state.recentTestSends);
      renderQueuePreview(state.queuePreview);
      maybeManageFastPoll(state.recentTestSends);
    }

    document.getElementById("refreshHealthBtn").addEventListener("click", async (e) => {
      e.target.disabled = true;
      try {
        await loadMetaHealth(true);
        showToast("Meta Pre-Flight Health refreshed.");
      } catch (err) {
        showToast("Health refresh failed: " + err.message, "err");
      } finally {
        e.target.disabled = false;
      }
    });

    document.getElementById("newDraftBtn").addEventListener("click", async () => {
      try {
        await api("/api/campaigns", { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify({}) });
        showToast("Created new DRAFT campaign.");
        await loadStatus();
      } catch (err) { showToast(err.message, "err"); }
    });

    document.getElementById("syncSheetBtn").addEventListener("click", async (e) => {
      e.target.disabled = true;
      showToast("Syncing contacts from Google Sheets...", "warn");
      try {
        const res = await api("/api/sheets/sync", { method: "POST" });
        showToast("Synced " + res.validContacts + " valid (" + res.eligibleConsented + " consented+eligible), " + res.invalidPhones + " invalid, " + res.duplicatePhones + " duplicates.");
        await loadStatus();
      } catch (err) { showToast("Sheet sync failed: " + err.message, "err"); }
      finally { e.target.disabled = false; }
    });

    document.getElementById("saveSettingsBtn").addEventListener("click", async () => {
      if (!state?.campaign) return;
      try {
        await api("/api/campaigns/" + state.campaign.id, {
          method: "PUT",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({
            name: document.getElementById("campName").value,
            dailyLimit: Number(document.getElementById("dailyLimit").value),
            cooldownDays: Number(document.getElementById("cooldownDays").value),
            pilotMode: document.getElementById("pilotMode").checked,
          }),
        });
        showToast("Campaign settings saved.");
        await loadStatus();
      } catch (err) { showToast(err.message, "err"); }
    });

    document.getElementById("testSendBtn").addEventListener("click", async (e) => {
      if (!state?.campaign) return;
      e.target.disabled = true;
      const slotVal = document.getElementById("testSlotSelect").value;
      const testPhoneVal = document.getElementById("testPhoneInput").value.trim();
      showToast("Sending tracked WhatsApp preview...", "warn");
      try {
        const payload = {
          ...(slotVal ? { slotIndex: Number(slotVal) } : {}),
          ...(testPhoneVal ? { testPhone: testPhoneVal } : {}),
        };
        const out = await api("/api/campaigns/" + state.campaign.id + "/test-send", {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify(payload),
        });
        if (out.sent > 0 && out.failed === 0 && out.ambiguous === 0) {
          showToast("Meta accepted " + out.sent + " test send(s) to " + out.maskedRecipient + " — watching live delivery webhooks...", "ok");
        } else if (out.sent === 0 && out.failed > 0) {
          const firstErr = out.results?.find((r) => !r.ok)?.errorMessage || "Meta rejected request";
          showToast("Test send failed immediately (" + out.failed + " failed): " + firstErr, "err");
        } else {
          showToast(
            "Test batch: " + out.sent + " accepted, " + out.failed + " failed, " + out.ambiguous + " unknown (" + out.maskedRecipient + ").",
            "warn"
          );
        }
        startFastPoll();
        await loadStatus();
        loadMetaHealth(false).catch(() => {});
      } catch (err) {
        showToast("Test send failed: " + err.message, "err");
      } finally {
        e.target.disabled = false;
      }
    });

    document.getElementById("approveBtn").addEventListener("click", async (e) => {
      if (!state?.campaign) return;
      e.target.disabled = true;
      showToast("Checking Pre-Flight health & uploading posters to Meta...", "warn");
      try {
        const forceApprove = Boolean(document.getElementById("forceApproveChk")?.checked);
        await api("/api/campaigns/" + state.campaign.id + "/approve", {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({ forceApprove }),
        });
        showToast("Campaign APPROVED & ACTIVE! Creatives locked.");
        await loadStatus();
        loadMetaHealth(false).catch(() => {});
      } catch (err) {
        if (Array.isArray(err.blockers)) {
          renderMetaHealthIssues(err.blockers, [], "");
        }
        showToast("Approve blocked: " + err.message, "err");
        e.target.disabled = false;
      }
    });

    document.getElementById("pauseBtn").addEventListener("click", async () => {
      if (!state?.campaign) return;
      try {
        await api("/api/campaigns/" + state.campaign.id + "/pause", { method: "POST" });
        showToast("Campaign paused.", "warn");
        await loadStatus();
      } catch (err) { showToast(err.message, "err"); }
    });

    document.getElementById("resumeBannerBtn").addEventListener("click", async () => {
      if (!state?.campaign) return;
      try {
        await api("/api/campaigns/" + state.campaign.id + "/resume", { method: "POST" });
        showToast("Campaign resumed.");
        await loadStatus();
      } catch (err) { showToast(err.message, "err"); }
    });

    document.getElementById("archiveBtn").addEventListener("click", async () => {
      if (!state?.campaign) return;
      try {
        await api("/api/campaigns/" + state.campaign.id + "/archive", { method: "POST" });
        showToast("Campaign archived.");
        await loadStatus();
      } catch (err) { showToast(err.message, "err"); }
    });

    loadStatus().catch((err) => showToast(err.message, "err"));
    loadMetaHealth(false).catch(() => {});
    setInterval(() => loadStatus().catch(() => {}), 30000);
  </script>
</body>
</html>`;
}

function createApp(deps) {
  const { config, db, sloganAi, sheetsSync, campaignWorker, webhookHandler } = deps;
  const app = express();

  const upload = multer({
    storage: multer.memoryStorage(),
    limits: { fileSize: MAX_POSTER_BYTES, files: 1 },
  });

  // Raw-body capture ONLY for fail-closed Meta HMAC-SHA256 verification on POST /webhook
  app.use(
    express.json({
      limit: "2mb",
      verify: (req, res, buf) => {
        if (req.originalUrl.startsWith("/webhook")) {
          req.rawBody = buf;
        }
      },
    })
  );
  app.use(express.urlencoded({ extended: true }));

  // Fail-closed Meta HMAC-SHA256 verification (NEVER skips when APP_SECRET is empty)
  function verifyMetaSignature(req, res, next) {
    if (!config.appSecret) {
      return res.status(500).json({ error: "Server misconfigured: APP_SECRET missing" });
    }
    const signature = req.headers["x-hub-signature-256"];
    if (!signature || typeof signature !== "string" || !signature.startsWith("sha256=")) {
      logEvent("warn", "webhook_missing_signature", {});
      return res.status(403).json({ error: "Missing x-hub-signature-256 header" });
    }
    const rawBody = req.rawBody || Buffer.from(JSON.stringify(req.body || {}), "utf8");
    const expected = crypto.createHmac("sha256", config.appSecret).update(rawBody).digest("hex");
    const provided = signature.slice("sha256=".length);
    if (!timingSafeStringEqual(provided, expected)) {
      logEvent("warn", "webhook_invalid_signature", {});
      return res.status(403).json({ error: "Invalid webhook signature" });
    }
    return next();
  }

  // Fail-closed Cron Secret middleware for POST /internal/*
  function requireCronSecret(req, res, next) {
    if (!config.cronSecret) {
      return res.status(503).json({ error: "Internal cron endpoints disabled (CRON_SECRET unset)" });
    }
    const headerSecret =
      req.headers["x-cron-secret"] ||
      (typeof req.headers.authorization === "string" && req.headers.authorization.startsWith("Bearer ")
        ? req.headers.authorization.slice(7)
        : "");
    if (!timingSafeStringEqual(String(headerSecret || ""), config.cronSecret)) {
      return res.status(401).json({ error: "Invalid cron secret" });
    }
    return next();
  }

  // Fail-closed Admin Basic Auth + HTTPS check in production
  function requireAdminAuth(req, res, next) {
    if (!config.adminUser || !config.adminPassword) {
      return res.status(500).send("Server misconfigured: admin credentials unset");
    }
    if (config.isProduction) {
      const forwardedProto = String(req.headers["x-forwarded-proto"] || req.protocol || "")
        .split(",")[0]
        .trim()
        .toLowerCase();
      if (forwardedProto !== "https") {
        return res.status(403).send("HTTPS required for Admin Control Panel");
      }
    }
    const authHeader = req.headers.authorization;
    if (!authHeader || !authHeader.startsWith("Basic ")) {
      res.setHeader("WWW-Authenticate", 'Basic realm="Salon Campaign Manager"');
      return res.status(401).send("Authentication required");
    }
    const decoded = Buffer.from(authHeader.slice(6), "base64").toString("utf8");
    const sepIdx = decoded.indexOf(":");
    const user = sepIdx >= 0 ? decoded.slice(0, sepIdx) : "";
    const pass = sepIdx >= 0 ? decoded.slice(sepIdx + 1) : "";

    if (timingSafeStringEqual(user, config.adminUser) && timingSafeStringEqual(pass, config.adminPassword)) {
      return next();
    }
    res.setHeader("WWW-Authenticate", 'Basic realm="Salon Campaign Manager"');
    return res.status(401).send("Invalid credentials");
  }

  // CSRF guard for mutating /api/* routes under Basic Auth
  function requireCsrfGuard(req, res, next) {
    if (req.method === "GET" || req.method === "HEAD") return next();
    const xrw = req.headers["x-requested-with"];
    if (xrw !== "fetch") {
      return res.status(403).json({ error: "Missing X-Requested-With: fetch CSRF header" });
    }
    const configuredAllowed =
      config.allowedOrigins instanceof Set && config.allowedOrigins.size > 0
        ? config.allowedOrigins
        : (() => {
            const fallback = parseHttpOrigin(config.appOrigin);
            return fallback ? new Set([fallback]) : new Set();
          })();

    const rawOrigin = req.headers.origin;
    if (rawOrigin !== undefined) {
      const parsedOrigin = parseHttpOrigin(rawOrigin);
      if (!parsedOrigin) {
        return res.status(403).json({ error: "Invalid Origin header" });
      }
      if (config.isProduction && configuredAllowed.size === 0) {
        return res.status(403).json({ error: "Origin mismatch" });
      }
      if (configuredAllowed.size > 0 && !configuredAllowed.has(parsedOrigin)) {
        return res.status(403).json({ error: "Origin mismatch" });
      }
    } else if (config.isProduction && configuredAllowed.size === 0) {
      return res.status(403).json({ error: "Origin mismatch" });
    }
    return next();
  }

  // ---------------- Public Health & Webhook Routes ----------------

  app.get("/health", async (req, res) => {
    try {
      const dbOk = await db.ping();
      const qRes = await db.query(
        `SELECT COUNT(*)::int AS cnt FROM sheets_sync_queue WHERE salon_id = $1`,
        [config.salonId]
      );
      const campRes = await db.query(
        `SELECT status, pause_reason FROM campaigns
         WHERE salon_id = $1 AND status IN ('ACTIVE','PAUSED','DRAFT')
         ORDER BY updated_at DESC LIMIT 1`,
        [config.salonId]
      );
      const sheetHealth = sheetsSync.getHealthStatus();
      res.json({
        service: "salon-campaign-agent",
        status: dbOk ? "healthy" : "degraded",
        dbConnected: dbOk,
        campaignStatus: campRes.rows?.[0]?.status || "NONE",
        circuitPaused: campRes.rows?.[0]?.status === "PAUSED",
        sheetsQueueDepth: Number(qRes.rows?.[0]?.cnt || 0),
        sheetsLastSyncAt: sheetHealth.lastSyncAt,
        sheetsLastError: sheetHealth.lastSyncError ? "sync_error" : null,
      });
    } catch (err) {
      res.status(503).json({ service: "salon-campaign-agent", status: "unhealthy", error: err.message });
    }
  });

  app.get("/webhook", (req, res) => {
    if (
      req.query["hub.mode"] !== "subscribe" ||
      !timingSafeStringEqual(String(req.query["hub.verify_token"] || ""), config.verifyToken)
    ) {
      return res.sendStatus(403);
    }
    return res.status(200).send(req.query["hub.challenge"]);
  });

  app.post("/webhook", verifyMetaSignature, async (req, res) => {
    try {
      await webhookHandler.handleWebhookPayload(req.body);
      return res.status(200).send("EVENT_RECEIVED");
    } catch (err) {
      logEvent("error", "webhook_processing_error", { error: err.message });
      return res.status(500).json({ error: "Webhook processing failed" });
    }
  });

  // ---------------- Internal Cron Routes ----------------

  app.post("/internal/dispatch-tick", requireCronSecret, async (req, res) => {
    try {
      const result = await campaignWorker.runDispatchTick();
      return res.json(result);
    } catch (err) {
      logEvent("error", "dispatch_tick_failed", { error: err.message });
      return res.status(500).json({ error: err.message });
    }
  });

  app.post("/internal/owner-digest", requireCronSecret, async (req, res) => {
    try {
      const result = await campaignWorker.sendOwnerDigest();
      return res.json(result);
    } catch (err) {
      logEvent("error", "owner_digest_failed", { error: err.message });
      return res.status(500).json({ error: err.message });
    }
  });

  app.post("/internal/sheets-sync", requireCronSecret, async (req, res) => {
    try {
      const result = await sheetsSync.flushQueue();
      return res.json(result);
    } catch (err) {
      return res.status(500).json({ error: err.message });
    }
  });

  // ---------------- Admin Control Panel & API Routes ----------------

  app.get("/", requireAdminAuth, (req, res) => {
    res.setHeader("Content-Type", "text/html; charset=utf-8");
    res.send(renderControlPanelHtml(config));
  });

  app.use("/api", requireAdminAuth, requireCsrfGuard);

  app.get("/api/meta/health", async (req, res) => {
    try {
      const forceRefresh = req.query.refresh === "1" || req.query.refresh === "true";
      const health = await campaignWorker.getMetaHealth({ forceRefresh });
      res.json(health);
    } catch (err) {
      res.status(err.statusCode || 500).json({ error: err.message });
    }
  });

  app.get("/api/status", async (req, res) => {
    try {
      let campRes = await db.query(
        `SELECT * FROM campaigns
         WHERE salon_id = $1 AND status IN ('ACTIVE','PAUSED','DRAFT')
         ORDER BY CASE status WHEN 'ACTIVE' THEN 1 WHEN 'PAUSED' THEN 2 ELSE 3 END, updated_at DESC
         LIMIT 1`,
        [config.salonId]
      );
      let campaign = campRes.rows?.[0] || null;
      if (!campaign) {
        const created = await db.query(
          `INSERT INTO campaigns (salon_id, name, status, daily_limit, cooldown_days, pilot_mode)
           VALUES ($1, $2, 'DRAFT', 30, 14, TRUE)
           RETURNING *`,
          [config.salonId, `Campaign ${getIstTodayIso()}`]
        );
        campaign = created.rows[0];
      }

      const postersRes = await db.query(
        `SELECT id, slot_index, mime_type, image_sha256, offer_hint, slogan, meta_media_id, media_uploaded_at
         FROM campaign_posters
         WHERE salon_id = $1 AND campaign_id = $2
         ORDER BY slot_index ASC`,
        [config.salonId, campaign.id]
      );

      const contactsRes = await db.query(
        `SELECT
           COUNT(*) FILTER (WHERE eligibility_status = 'ELIGIBLE' AND opted_out = FALSE AND consent_recorded_at IS NOT NULL)::int AS eligible_consented,
           COUNT(*) FILTER (WHERE opted_out = TRUE)::int AS opted_out
         FROM campaign_contacts
         WHERE salon_id = $1`,
        [config.salonId]
      );

      const funnelRes = await db.query(
        `SELECT
           p.slot_index,
           COUNT(d.id)::int AS assigned,
           COUNT(d.id) FILTER (WHERE d.status IN ('DELIVERED','READ'))::int AS delivered,
           COUNT(d.id) FILTER (WHERE d.status = 'READ')::int AS read_cnt,
           COUNT(d.id) FILTER (WHERE d.status = 'CAPPED_131049')::int AS capped,
           COUNT(d.id) FILTER (WHERE d.reply_class = 'LEAD_GENERATED')::int AS leads,
           COUNT(d.id) FILTER (WHERE d.reply_class = 'NOT_INTERESTED')::int AS not_interested,
           COUNT(d.id) FILTER (WHERE d.reply_class = 'OPTED_OUT')::int AS opt_outs
         FROM campaign_posters p
         LEFT JOIN campaign_dispatches d ON d.poster_id = p.id
         WHERE p.salon_id = $1 AND p.campaign_id = $2
         GROUP BY p.slot_index
         ORDER BY p.slot_index ASC`,
        [config.salonId, campaign.id]
      );

      const todayIso = getIstTodayIso();
      const todayRes = await db.query(
        `SELECT
           COUNT(*)::int AS attempts,
           COUNT(*) FILTER (WHERE reply_class = 'LEAD_GENERATED')::int AS leads,
           COUNT(*) FILTER (WHERE reply_class = 'OPTED_OUT')::int AS opt_outs
         FROM campaign_dispatches
         WHERE salon_id = $1 AND ist_send_date = $2`,
        [config.salonId, todayIso]
      );

      const unknownRes = await db.query(
        `SELECT id, customer_phone, sending_started_at
         FROM campaign_dispatches
         WHERE salon_id = $1 AND status = 'SENDING_UNKNOWN'
         ORDER BY created_at DESC LIMIT 20`,
        [config.salonId]
      );

      const queueRes = await db.query(
        `SELECT COUNT(*)::int AS cnt FROM sheets_sync_queue WHERE salon_id = $1`,
        [config.salonId]
      );

      const recentTestSendsRes = await db.query(
        `SELECT id, campaign_id, slot_index, recipient_phone, wamid, status, meta_error_code, meta_error_detail, created_at, updated_at
         FROM campaign_test_sends
         WHERE salon_id = $1
         ORDER BY created_at DESC
         LIMIT 10`,
        [config.salonId]
      );

      const queuePreview = campaignWorker.getNextDispatchPreview
        ? await campaignWorker.getNextDispatchPreview({ limit: 15 })
        : { campaignId: campaign.id, campaignName: campaign.name, campaignStatus: campaign.status, items: [] };

      const funnel = (funnelRes.rows || []).map((r) => ({
        slotIndex: r.slot_index,
        assigned: Number(r.assigned),
        delivered: Number(r.delivered),
        read: Number(r.read_cnt),
        capped: Number(r.capped),
        leads: Number(r.leads),
        notInterested: Number(r.not_interested),
        optOuts: Number(r.opt_outs),
        replyRate: Number(r.delivered) > 0 ? (Number(r.leads) / Number(r.delivered)) * 100 : 0,
      }));
      const weighting = summarizePosterWeighting({
        funnelRows: funnel,
        mode: config.posterWeightingMode || "thompson",
        minDelivered: config.posterWeightingMinDelivered || 500,
      });

      res.json({
        campaign,
        posters: postersRes.rows || [],
        contacts: {
          eligibleConsented: Number(contactsRes.rows?.[0]?.eligible_consented || 0),
          optedOut: Number(contactsRes.rows?.[0]?.opted_out || 0),
        },
        funnel,
        weighting,
        today: {
          date: todayIso,
          dailyLimit: campaign.daily_limit,
          attempts: Number(todayRes.rows?.[0]?.attempts || 0),
          leads: Number(todayRes.rows?.[0]?.leads || 0),
          optOuts: Number(todayRes.rows?.[0]?.opt_outs || 0),
        },
        unknownDispatches: (unknownRes.rows || []).map((u) => ({
          id: u.id,
          maskedPhone: maskPhone(u.customer_phone),
          sending_started_at: u.sending_started_at,
        })),
        recentTestSends: (recentTestSendsRes.rows || []).map((t) => ({
          id: t.id,
          campaignId: t.campaign_id,
          slot_index: t.slot_index,
          maskedPhone: maskPhone(t.recipient_phone),
          wamid: t.wamid,
          status: t.status,
          meta_error_code: t.meta_error_code,
          meta_error_detail: t.meta_error_detail,
          created_at: t.created_at,
          updated_at: t.updated_at,
        })),
        queuePreview,
        sheets: {
          ...sheetsSync.getHealthStatus(),
          pendingQueue: Number(queueRes.rows?.[0]?.cnt || 0),
        },
      });
    } catch (err) {
      res.status(500).json({ error: err.message });
    }
  });

  app.post("/api/campaigns", async (req, res) => {
    try {
      const name = String(req.body?.name || `Campaign ${getIstTodayIso()}`).trim().slice(0, 120);
      const dailyLimit = parseBoundedInt(req.body?.dailyLimit, 30, 1, 500, "dailyLimit");
      const cooldownDays = parseBoundedInt(req.body?.cooldownDays, 14, 1, 365, "cooldownDays");
      const pilotMode = req.body?.pilotMode !== false;

      const created = await db.query(
        `INSERT INTO campaigns (salon_id, name, status, daily_limit, cooldown_days, pilot_mode)
         VALUES ($1, $2, 'DRAFT', $3, $4, $5)
         RETURNING *`,
        [config.salonId, name, dailyLimit, cooldownDays, pilotMode]
      );
      res.status(201).json(created.rows[0]);
    } catch (err) {
      sendRouteError(res, err);
    }
  });

  app.put("/api/campaigns/:id", async (req, res) => {
    try {
      const name = String(req.body?.name || "").trim().slice(0, 120);
      const dailyLimit = parseBoundedInt(req.body?.dailyLimit, 30, 1, 500, "dailyLimit");
      const cooldownDays = parseBoundedInt(req.body?.cooldownDays, 14, 1, 365, "cooldownDays");
      const pilotMode = Boolean(req.body?.pilotMode);

      const updateFn = async (client) =>
        client.query(
          `UPDATE campaigns
           SET name = COALESCE(NULLIF($3, ''), name),
               daily_limit = $4,
               cooldown_days = $5,
               pilot_mode = $6,
               updated_at = NOW()
           WHERE salon_id = $1 AND id = $2 AND status = 'DRAFT'
           RETURNING *`,
          [config.salonId, req.params.id, name, dailyLimit, cooldownDays, pilotMode]
        );
      const updated =
        typeof db.withSalonLock === "function"
          ? await db.withSalonLock(config.salonId, updateFn)
          : await updateFn(db);
      if (!updated.rows?.length) {
        return res.status(409).json({ error: "Only DRAFT campaigns can be edited" });
      }
      res.json(updated.rows[0]);
    } catch (err) {
      sendRouteError(res, err);
    }
  });

  app.post("/api/campaigns/:id/posters/:slot", (req, res, next) => {
    upload.single("poster")(req, res, (err) => {
      if (err) {
        const status = err.code === "LIMIT_FILE_SIZE" ? 413 : 400;
        return res.status(status).json({ error: err.message });
      }
      return next();
    });
  }, async (req, res) => {
    try {
      const slot = Number(req.params.slot);
      if (!Number.isInteger(slot) || slot < 1 || slot > 4) {
        return res.status(400).json({ error: "Poster slot must be between 1 and 4" });
      }
      const campRes = await db.query(
        `SELECT status FROM campaigns WHERE salon_id = $1 AND id = $2`,
        [config.salonId, req.params.id]
      );
      if (!campRes.rows?.length) return res.status(404).json({ error: "Campaign not found" });
      if (campRes.rows[0].status !== "DRAFT") {
        return res.status(409).json({ error: "Creatives are locked once campaign is approved" });
      }

      if (!req.file || !req.file.buffer) {
        return res.status(400).json({ error: "Missing multipart field 'poster'" });
      }
      const validated = validatePosterFile({
        buffer: req.file.buffer,
        mimeType: req.file.mimetype,
      });

      const offerHint = String(req.body?.offerHint || "").trim().slice(0, 200);
      const aiDraft = await sloganAi.draftSlogan({
        imageBuffer: req.file.buffer,
        mimeType: validated.mimeType,
        offerHint,
      });

      const savePoster = async (client) => {
        const statusCheck = await client.query(
          `SELECT status FROM campaigns WHERE salon_id = $1 AND id = $2`,
          [config.salonId, req.params.id]
        );
        if (!statusCheck.rows?.length) return { conflict: "Campaign not found", status: 404 };
        if (statusCheck.rows[0].status !== "DRAFT") {
          return { conflict: "Creatives are locked once campaign is approved", status: 409 };
        }
        const upRes = await client.query(
          `INSERT INTO campaign_posters (
             salon_id, campaign_id, slot_index, mime_type, image_bytes, image_sha256, offer_hint, slogan
           )
           VALUES ($1, $2, $3, $4, $5, $6, $7, $8)
           ON CONFLICT (campaign_id, slot_index) DO UPDATE
           SET mime_type = EXCLUDED.mime_type,
               image_bytes = EXCLUDED.image_bytes,
               image_sha256 = EXCLUDED.image_sha256,
               offer_hint = EXCLUDED.offer_hint,
               slogan = EXCLUDED.slogan,
               meta_media_id = NULL,
               media_uploaded_at = NULL
           RETURNING id, slot_index, mime_type, image_sha256, offer_hint, slogan`,
          [
            config.salonId,
            req.params.id,
            slot,
            validated.mimeType,
            req.file.buffer,
            validated.sha256,
            offerHint || null,
            aiDraft.slogan,
          ]
        );
        return { row: upRes.rows[0] };
      };
      const savedOut =
        typeof db.withSalonLock === "function"
          ? await db.withSalonLock(config.salonId, savePoster)
          : await savePoster(db);
      if (savedOut.conflict) {
        return res.status(savedOut.status).json({ error: savedOut.conflict });
      }

      res.status(201).json({
        poster: savedOut.row,
        provider: aiDraft.provider,
        warning: aiDraft.warning,
      });
    } catch (err) {
      sendRouteError(res, err, err instanceof InvalidPosterError ? 400 : 500);
    }
  });

  app.get("/api/posters/:id/image", async (req, res) => {
    try {
      const r = await db.query(
        `SELECT mime_type, image_bytes FROM campaign_posters WHERE salon_id = $1 AND id = $2`,
        [config.salonId, req.params.id]
      );
      const row = r.rows?.[0];
      if (!row) return res.status(404).send("Not found");
      res.setHeader("Content-Type", row.mime_type);
      res.setHeader("X-Content-Type-Options", "nosniff");
      res.setHeader("Content-Disposition", "inline");
      res.send(row.image_bytes);
    } catch (err) {
      if (err?.code === "22P02") return res.status(400).send("Invalid poster ID");
      res.status(500).send(err.message);
    }
  });

  app.put("/api/campaigns/:id/posters/:slot/slogan", async (req, res) => {
    try {
      const slot = Number(req.params.slot);
      if (!Number.isInteger(slot) || slot < 1 || slot > 4) {
        return res.status(400).json({ error: "Poster slot must be between 1 and 4" });
      }
      const cleanSlogan = sanitizeTemplateParam(req.body?.slogan, { maxLength: 160, fieldName: "slogan" });
      const offerHint = String(req.body?.offerHint || "").trim().slice(0, 200);
      const updated = await db.query(
        `UPDATE campaign_posters p
         SET slogan = $4, offer_hint = $5
         FROM campaigns c
         WHERE p.campaign_id = c.id
           AND p.salon_id = $1 AND p.campaign_id = $2 AND p.slot_index = $3
           AND c.status = 'DRAFT'
         RETURNING p.id, p.slot_index, p.slogan, p.offer_hint`,
        [config.salonId, req.params.id, slot, cleanSlogan, offerHint || null]
      );
      if (!updated.rows?.length) {
        return res.status(409).json({ error: "Poster not found or campaign creatives are locked" });
      }
      res.json(updated.rows[0]);
    } catch (err) {
      sendRouteError(res, err, err instanceof TemplateParamError ? 400 : 500);
    }
  });

  app.post("/api/campaigns/:id/posters/:slot/regenerate", async (req, res) => {
    try {
      const slot = Number(req.params.slot);
      if (!Number.isInteger(slot) || slot < 1 || slot > 4) {
        return res.status(400).json({ error: "Poster slot must be between 1 and 4" });
      }
      const r = await db.query(
        `SELECT p.id, p.mime_type, p.image_bytes, p.offer_hint, c.status
         FROM campaign_posters p
         JOIN campaigns c ON c.id = p.campaign_id
         WHERE p.salon_id = $1 AND p.campaign_id = $2 AND p.slot_index = $3`,
        [config.salonId, req.params.id, slot]
      );
      const row = r.rows?.[0];
      if (!row) return res.status(404).json({ error: "Poster not found" });
      if (row.status !== "DRAFT") return res.status(409).json({ error: "Campaign creatives are locked" });

      const offerHint = String(req.body?.offerHint ?? row.offer_hint ?? "").trim().slice(0, 200);
      const aiDraft = await sloganAi.draftSlogan({
        imageBuffer: row.image_bytes,
        mimeType: row.mime_type,
        offerHint,
      });

      if (aiDraft.slogan) {
        const upRes = await db.query(
          `UPDATE campaign_posters p
           SET slogan = $2, offer_hint = $3
           FROM campaigns c
           WHERE p.campaign_id = c.id AND p.id = $1 AND c.status = 'DRAFT'
           RETURNING p.id`,
          [row.id, aiDraft.slogan, offerHint || null]
        );
        if (!upRes.rows?.length) {
          return res.status(409).json({ error: "Campaign creatives are locked" });
        }
      }
      res.json(aiDraft);
    } catch (err) {
      sendRouteError(res, err);
    }
  });

  app.post("/api/campaigns/:id/test-send", async (req, res) => {
    try {
      let slotIndex = null;
      const rawSlot = req.body?.slotIndex;
      if (rawSlot !== undefined && rawSlot !== null && String(rawSlot).trim() !== "") {
        slotIndex = Number(rawSlot);
        if (!Number.isInteger(slotIndex) || slotIndex < 1 || slotIndex > 4) {
          return res.status(400).json({ error: "slotIndex must be an integer between 1 and 4" });
        }
      }
      const out = await campaignWorker.sendTestToOwner({
        campaignId: req.params.id,
        slotIndex,
        testPhone: req.body?.testPhone || null,
      });
      res.json(out);
    } catch (err) {
      const fallback = err instanceof CampaignLifecycleError || err instanceof TemplateParamError ? 400 : 500;
      sendRouteError(res, err, fallback);
    }
  });

  app.post("/api/campaigns/:id/approve", async (req, res) => {
    try {
      const camp = await campaignWorker.approveCampaign(req.params.id, {
        forceApprove: Boolean(req.body?.forceApprove),
      });
      res.json(camp);
    } catch (err) {
      const fallback = err instanceof CampaignLifecycleError || err instanceof TemplateParamError ? 400 : 500;
      sendRouteError(res, err, fallback);
    }
  });

  app.post("/api/campaigns/:id/pause", async (req, res) => {
    try {
      const camp = await campaignWorker.setCampaignStatus({
        campaignId: req.params.id,
        status: "PAUSED",
        pauseReason: String(req.body?.reason || "Paused manually by operator").slice(0, 200),
      });
      res.json(camp);
    } catch (err) {
      sendRouteError(res, err);
    }
  });

  app.post("/api/campaigns/:id/resume", async (req, res) => {
    try {
      const camp = await campaignWorker.setCampaignStatus({
        campaignId: req.params.id,
        status: "ACTIVE",
        pauseReason: null,
      });
      res.json(camp);
    } catch (err) {
      sendRouteError(res, err);
    }
  });

  app.post("/api/campaigns/:id/archive", async (req, res) => {
    try {
      const camp = await campaignWorker.setCampaignStatus({
        campaignId: req.params.id,
        status: "ARCHIVED",
      });
      res.json(camp);
    } catch (err) {
      sendRouteError(res, err);
    }
  });

  app.post("/api/dispatches/:id/resolve", async (req, res) => {
    try {
      const row = await campaignWorker.resolveUnknownDispatch({
        dispatchId: req.params.id,
        note: req.body?.note || "Verified manually",
      });
      res.json(row);
    } catch (err) {
      sendRouteError(res, err);
    }
  });

  app.post("/api/sheets/sync", async (req, res) => {
    try {
      const summary = await sheetsSync.syncFromSheet();
      res.json(summary);
    } catch (err) {
      const status = err instanceof MissingHeaderError ? 400 : 500;
      res.status(status).json({ error: err.message });
    }
  });

  return app;
}

async function startServer() {
  const config = loadConfig(process.env);
  const db = createDatabase(config.databaseUrl);
  await db.initDatabase();

  const metaApi = createMetaApi(config);
  const sloganAi = createSloganAI(config);
  const sheetsSync = createSheetsSync({ config, db });
  const campaignWorker = createCampaignWorker({ config, db, metaApi, sheetsSync });
  const webhookHandler = createWebhookHandler({ config, db, metaApi, campaignWorker, sheetsSync });

  const app = createApp({ config, db, metaApi, sloganAi, sheetsSync, campaignWorker, webhookHandler });

  // Coalescing Postgres -> Google Sheets flush loop (every 15s on always-on Railway/Cloud Run)
  let syncTimer = null;
  let syncInFlight = false;
  if (config.sheetsSyncLoopEnabled) {
    syncTimer = setInterval(() => {
      if (syncInFlight) return;
      syncInFlight = true;
      sheetsSync
        .flushQueue()
        .catch((err) => {
          logEvent("warn", "sheets_flush_loop_error", { error: err.message });
        })
        .finally(() => {
          syncInFlight = false;
        });
    }, config.sheetsSyncIntervalMs);
    if (syncTimer.unref) syncTimer.unref();
  }

  const server = app.listen(config.port, config.host, () => {
    logEvent("info", "server_listening", {
      host: config.host,
      port: config.port,
      salonId: config.salonId,
      sheetsSyncLoopEnabled: config.sheetsSyncLoopEnabled,
    });
  });

  function shutdown(signal) {
    logEvent("info", "server_shutdown_requested", { signal });
    if (syncTimer) {
      clearInterval(syncTimer);
      syncTimer = null;
    }
    const forceTimer = setTimeout(() => {
      logEvent("warn", "server_shutdown_forced", { signal });
      Promise.resolve(db.close?.()).finally(() => {
        process.exit(1);
      });
    }, 8000);
    if (forceTimer.unref) forceTimer.unref();

    server.closeIdleConnections?.();
    server.close(() => {
      clearTimeout(forceTimer);
      Promise.resolve(db.close?.()).finally(() => {
        process.exit(0);
      });
    });
  }

  process.once("SIGTERM", () => shutdown("SIGTERM"));
  process.once("SIGINT", () => shutdown("SIGINT"));

  return { app, server, db, syncTimer, shutdown };
}

if (require.main === module) {
  startServer().catch((err) => {
    logEvent("error", "startup_failed_closed", { error: err.message, missingKeys: err.missingKeys });
    process.exit(1);
  });
}

module.exports = {
  escapeHtml,
  createApp,
  startServer,
};
