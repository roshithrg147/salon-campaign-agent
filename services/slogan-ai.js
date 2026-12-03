"use strict";

const crypto = require("crypto");
const { GoogleGenAI } = require("@google/genai");
const { sanitizeTemplateParam } = require("./meta-api");
const { logEvent } = require("./config");

const MAX_POSTER_BYTES = 5 * 1024 * 1024; // Meta Cloud API IMAGE limit: 5 MB
const LLM_TIMEOUT_MS = 15000;

class InvalidPosterError extends Error {
  constructor(message) {
    super(message);
    this.name = "InvalidPosterError";
  }
}

/**
 * Inspect magic bytes to prevent spoofed MIME extensions (e.g., SVG/HTML renamed to .jpg).
 */
function detectImageMimeFromMagicBytes(buffer) {
  if (!Buffer.isBuffer(buffer) || buffer.length < 8) return null;
  // JPEG: FF D8 FF
  if (buffer[0] === 0xff && buffer[1] === 0xd8 && buffer[2] === 0xff) {
    return "image/jpeg";
  }
  // PNG: 89 50 4E 47 0D 0A 1A 0A
  if (
    buffer[0] === 0x89 &&
    buffer[1] === 0x50 &&
    buffer[2] === 0x4e &&
    buffer[3] === 0x47 &&
    buffer[4] === 0x0d &&
    buffer[5] === 0x0a &&
    buffer[6] === 0x1a &&
    buffer[7] === 0x0a
  ) {
    return "image/png";
  }
  return null;
}

function validatePosterFile({ buffer, mimeType, maxBytes = MAX_POSTER_BYTES }) {
  if (!Buffer.isBuffer(buffer) || buffer.length === 0) {
    throw new InvalidPosterError("Poster image file is empty");
  }
  if (buffer.length > maxBytes) {
    throw new InvalidPosterError(
      `Poster exceeds maximum allowed size of ${Math.round(maxBytes / (1024 * 1024))} MB`
    );
  }
  const detectedMime = detectImageMimeFromMagicBytes(buffer);
  if (!detectedMime) {
    throw new InvalidPosterError("Only valid JPEG or PNG images are supported");
  }
  const declared = String(mimeType || "").toLowerCase().trim();
  const normalizedDeclared = declared === "image/jpg" ? "image/jpeg" : declared;
  if (normalizedDeclared && normalizedDeclared !== detectedMime) {
    throw new InvalidPosterError(
      `File content (${detectedMime}) does not match declared MIME type (${declared})`
    );
  }
  const sha256 = crypto.createHash("sha256").update(buffer).digest("hex");
  return { mimeType: detectedMime, sha256, sizeBytes: buffer.length };
}

function buildSloganPrompt(salonName, offerHint) {
  const hintLine = offerHint ? `Owner offer hint: "${String(offerHint).slice(0, 180)}".` : "";
  return [
    `You are a concise WhatsApp marketing copywriter for ${salonName}.`,
    `Look at the uploaded salon promotional poster image and write ONE warm, punchy promotional sentence.`,
    hintLine,
    `STRICT RULES:`,
    `- Single line only, NO newlines, NO tabs, NO quotes around the output.`,
    `- Maximum 140 characters (hard ceiling 160).`,
    `- Do NOT include URLs, phone numbers, or "Hi {{1}}" greetings (the template already adds the greeting).`,
    `- Mention the actual offer/service visible on the poster accurately without inventing prices.`,
    `- Output ONLY the slogan text.`,
  ]
    .filter(Boolean)
    .join(" ");
}

function cleanLlmSlogan(raw) {
  const stripped = String(raw || "")
    .trim()
    .replace(/^["'`]+|["'`]+$/g, "")
    .replace(/https?:\/\/\S+/gi, "")
    .trim();
  return sanitizeTemplateParam(stripped, { maxLength: 160, fieldName: "slogan" });
}

function createSloganAI(config, deps = {}) {
  const fetchImpl = deps.fetchImpl || global.fetch;
  let geminiClient = deps.geminiClient || null;

  function getGeminiClient() {
    if (!geminiClient && config.geminiApiKey) {
      geminiClient = new GoogleGenAI({ apiKey: config.geminiApiKey });
    }
    return geminiClient;
  }

  async function callGeminiVision({ imageBuffer, mimeType, prompt }) {
    const ai = getGeminiClient();
    if (!ai) throw new Error("GEMINI_API_KEY not configured");

    const timeoutPromise = new Promise((_, reject) => {
      const t = setTimeout(() => reject(new Error("Gemini vision request timed out")), LLM_TIMEOUT_MS);
      if (t.unref) t.unref();
    });

    const callPromise = ai.models.generateContent({
      model: config.geminiVisionModel || "gemini-2.5-flash",
      contents: [
        {
          role: "user",
          parts: [
            { text: prompt },
            {
              inlineData: {
                mimeType,
                data: imageBuffer.toString("base64"),
              },
            },
          ],
        },
      ],
      config: { temperature: 0.6 },
    });

    const res = await Promise.race([callPromise, timeoutPromise]);
    const text = typeof res?.text === "string" ? res.text : res?.response?.text?.();
    return cleanLlmSlogan(text);
  }

  async function callNvidiaVision({ imageBuffer, mimeType, prompt }) {
    if (!config.nvidiaApiKey) throw new Error("NVIDIA_API_KEY not configured");

    const dataUri = `data:${mimeType};base64,${imageBuffer.toString("base64")}`;
    const res = await fetchImpl("https://integrate.api.nvidia.com/v1/chat/completions", {
      method: "POST",
      headers: {
        Authorization: `Bearer ${config.nvidiaApiKey}`,
        "Content-Type": "application/json",
        Accept: "application/json",
      },
      body: JSON.stringify({
        model: config.nvidiaVisionModel || "meta/llama-3.2-11b-vision-instruct",
        messages: [
          {
            role: "user",
            content: [
              { type: "text", text: prompt },
              { type: "image_url", image_url: { url: dataUri } },
            ],
          },
        ],
        temperature: 0.6,
        max_tokens: 120,
      }),
      signal: AbortSignal.timeout(LLM_TIMEOUT_MS),
    });

    if (!res.ok) {
      const errText = await res.text().catch(() => "");
      throw new Error(`NVIDIA HTTP ${res.status}: ${errText.slice(0, 200)}`);
    }

    const data = await res.json();
    return cleanLlmSlogan(data?.choices?.[0]?.message?.content);
  }

  /**
   * Gemini multimodal primary -> NVIDIA vision fallback -> graceful empty manual fallback.
   * Never throws 500 so 1-click approval is never blocked by AI provider outages.
   */
  async function draftSlogan({ imageBuffer, mimeType, offerHint = "" }) {
    const prompt = buildSloganPrompt(config.salonName || "our salon", offerHint);

    if (config.geminiApiKey || deps.geminiClient) {
      try {
        const slogan = await callGeminiVision({ imageBuffer, mimeType, prompt });
        return { slogan, provider: "gemini", warning: null };
      } catch (err) {
        logEvent("warn", "slogan_ai_gemini_failed", { error: err.message });
      }
    }

    if (config.nvidiaApiKey) {
      try {
        const slogan = await callNvidiaVision({ imageBuffer, mimeType, prompt });
        return { slogan, provider: "nvidia", warning: null };
      } catch (err) {
        logEvent("warn", "slogan_ai_nvidia_failed", { error: err.message });
      }
    }

    return {
      slogan: "",
      provider: "manual_fallback",
      warning: "AI slogan draft unavailable right now. Please type a single-line slogan manually.",
    };
  }

  return {
    draftSlogan,
  };
}

module.exports = {
  MAX_POSTER_BYTES,
  InvalidPosterError,
  detectImageMimeFromMagicBytes,
  validatePosterFile,
  createSloganAI,
};
