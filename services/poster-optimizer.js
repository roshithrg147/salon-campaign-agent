"use strict";

const DEFAULT_POSTER_WEIGHTING_MODE = "thompson";
const DEFAULT_POSTER_WEIGHTING_MIN_DELIVERED = 500;
const POSTER_WEIGHTING_MODES = Object.freeze(new Set(["thompson", "round_robin"]));

const MAX_RNG_DRAWS = 16;

function samplePositiveUnit(rngFn = Math.random) {
  for (let i = 0; i < MAX_RNG_DRAWS; i += 1) {
    const u = Number(rngFn());
    if (Number.isFinite(u) && u > 1e-12 && u < 1) return u;
    if (Number.isFinite(u) && u >= 1) return 1 - 1e-12;
  }
  return 0.5;
}

/**
 * Standard normal sample via Box-Muller transform.
 */
function sampleStandardNormal(rngFn = Math.random) {
  const u1 = samplePositiveUnit(rngFn);
  const u2 = samplePositiveUnit(rngFn);
  return Math.sqrt(-2.0 * Math.log(u1)) * Math.cos(2.0 * Math.PI * u2);
}

/**
 * Sample from Gamma(shape, scale = 1) using Marsaglia & Tsang (2000).
 */
function sampleGamma(shape, rngFn = Math.random) {
  const k = Number(shape);
  if (!(k > 0) || !Number.isFinite(k)) return 0;

  if (k < 1) {
    const u = samplePositiveUnit(rngFn);
    return sampleGamma(k + 1, rngFn) * Math.pow(u, 1 / k);
  }

  const d = k - 1 / 3;
  const c = 1 / Math.sqrt(9 * d);
  for (let iter = 0; iter < 64; iter += 1) {
    const x = sampleStandardNormal(rngFn);
    const vBase = 1 + c * x;
    if (vBase <= 0) continue;
    const v = vBase * vBase * vBase;
    const u = samplePositiveUnit(rngFn);
    if (u < 1 - 0.0331 * (x * x) * (x * x)) {
      return d * v;
    }
    if (Math.log(u) < 0.5 * x * x + d * (1 - v + Math.log(v))) {
      return d * v;
    }
  }
  return d;
}

/**
 * Sample from Beta(alpha, beta) for Thompson sampling.
 */
function sampleBeta(alpha, beta, rngFn = Math.random) {
  const a = Math.max(1e-6, Number(alpha) || 1);
  const b = Math.max(1e-6, Number(beta) || 1);
  const x = sampleGamma(a, rngFn);
  const y = sampleGamma(b, rngFn);
  const sum = x + y;
  if (!(sum > 0)) return 0.5;
  return x / sum;
}

/**
 * Build Beta(1 + leads, 1 + (delivered - leads)) posteriors per poster.
 */
function buildPosterPosteriors(posters, statsRows = []) {
  const byId = new Map();
  const bySlot = new Map();
  for (const row of statsRows || []) {
    if (row?.poster_id) byId.set(String(row.poster_id), row);
    if (row?.slotIndex !== undefined && row?.slotIndex !== null) bySlot.set(Number(row.slotIndex), row);
    if (row?.slot_index !== undefined && row?.slot_index !== null) bySlot.set(Number(row.slot_index), row);
  }

  return (posters || []).map((poster) => {
    const stat =
      (poster?.id && byId.get(String(poster.id))) ||
      (poster?.slot_index !== undefined && bySlot.get(Number(poster.slot_index))) ||
      (poster?.slotIndex !== undefined && bySlot.get(Number(poster.slotIndex))) ||
      null;
    const rawDelivered = Number(stat?.delivered ?? 0);
    const rawLeads = Number(stat?.leads ?? 0);
    const delivered = Number.isFinite(rawDelivered) ? Math.max(0, rawDelivered) : 0;
    const leads = Number.isFinite(rawLeads) ? Math.max(0, Math.min(delivered, rawLeads)) : 0;
    const alpha = 1 + leads;
    const beta = 1 + (delivered - leads);
    return {
      poster,
      delivered,
      leads,
      alpha,
      beta,
      conversionRate: delivered > 0 ? leads / delivered : 0,
      posteriorMean: alpha / (alpha + beta),
    };
  });
}

/**
 * Select the next poster for dispatch:
 * - Enforces equal round-robin until totalDelivered >= minDelivered (default 500) or when mode === 'round_robin'.
 * - Uses Beta-Bernoulli Thompson sampling once totalDelivered >= minDelivered and mode === 'thompson'.
 */
function selectPosterForDispatch({
  posters = [],
  statsRows = [],
  rotationCursor = 0,
  mode = DEFAULT_POSTER_WEIGHTING_MODE,
  minDelivered = DEFAULT_POSTER_WEIGHTING_MIN_DELIVERED,
  rngFn = Math.random,
}) {
  const list = Array.isArray(posters) ? posters : [];
  const threshold = Math.max(1, Number(minDelivered) || DEFAULT_POSTER_WEIGHTING_MIN_DELIVERED);
  const posterPosteriors = buildPosterPosteriors(list, statsRows);
  const totalDelivered = posterPosteriors.reduce((acc, item) => acc + item.delivered, 0);

  if (list.length === 0) {
    return {
      poster: null,
      strategy: "none",
      active: false,
      mode,
      totalDelivered,
      minDelivered: threshold,
      posteriors: posterPosteriors,
    };
  }

  const rrIndex = Math.abs(Math.trunc(Number(rotationCursor) || 0)) % list.length;
  if (list.length === 1 || mode === "round_robin" || totalDelivered < threshold) {
    return {
      poster: list[rrIndex],
      strategy: "round_robin",
      active: false,
      mode,
      totalDelivered,
      minDelivered: threshold,
      posteriors: posterPosteriors,
    };
  }

  // Thompson sampling: draw one sample per poster posterior and pick the highest draw.
  let bestIdx = rrIndex;
  let bestScore = -1;
  for (let offset = 0; offset < posterPosteriors.length; offset += 1) {
    const idx = (rrIndex + offset) % posterPosteriors.length;
    const entry = posterPosteriors[idx];
    const draw = sampleBeta(entry.alpha, entry.beta, rngFn);
    if (draw > bestScore) {
      bestScore = draw;
      bestIdx = idx;
    }
  }

  return {
    poster: list[bestIdx],
    strategy: "thompson",
    active: true,
    mode,
    totalDelivered,
    minDelivered: threshold,
    posteriors: posterPosteriors,
  };
}

/**
 * Summarize poster weighting readiness & posterior conversion stats for /api/status.
 */
function summarizePosterWeighting({
  funnelRows = [],
  mode = DEFAULT_POSTER_WEIGHTING_MODE,
  minDelivered = DEFAULT_POSTER_WEIGHTING_MIN_DELIVERED,
}) {
  const threshold = Math.max(1, Number(minDelivered) || DEFAULT_POSTER_WEIGHTING_MIN_DELIVERED);
  const posterEntries = (funnelRows || []).map((row) => {
    const rawDelivered = Number(row.delivered ?? 0);
    const rawLeads = Number(row.leads ?? 0);
    const delivered = Number.isFinite(rawDelivered) ? Math.max(0, rawDelivered) : 0;
    const leads = Number.isFinite(rawLeads) ? Math.max(0, Math.min(delivered, rawLeads)) : 0;
    const rawSlot = row.slotIndex ?? row.slot_index;
    const parsedSlot = rawSlot === undefined || rawSlot === null ? null : Number(rawSlot);
    const slotIndex = Number.isFinite(parsedSlot) ? parsedSlot : null;
    const alpha = 1 + leads;
    const beta = 1 + (delivered - leads);
    return {
      slotIndex,
      delivered,
      leads,
      alpha,
      beta,
      posteriorMean: alpha / (alpha + beta),
    };
  });
  const totalDelivered = posterEntries.reduce((acc, item) => acc + item.delivered, 0);
  const active = mode === "thompson" && posterEntries.length > 1 && totalDelivered >= threshold;
  let topSlotIndex = null;
  let topMean = -1;
  for (const entry of posterEntries) {
    if (entry.posteriorMean > topMean) {
      topMean = entry.posteriorMean;
      topSlotIndex = entry.slotIndex;
    }
  }

  return {
    mode,
    strategy: active ? "thompson" : "round_robin",
    active,
    totalDelivered,
    minDelivered: threshold,
    topSlotIndex,
    posters: posterEntries,
  };
}

module.exports = {
  DEFAULT_POSTER_WEIGHTING_MODE,
  DEFAULT_POSTER_WEIGHTING_MIN_DELIVERED,
  POSTER_WEIGHTING_MODES,
  sampleGamma,
  sampleBeta,
  buildPosterPosteriors,
  selectPosterForDispatch,
  summarizePosterWeighting,
};
