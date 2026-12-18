// meat-management-be/src/utils/aiCostCalculator.js
// Hàm thuần tính chi phí Google Gemini API theo bảng giá chính thức (Standard / Flex / Priority),
// tách riêng token đầu vào được cache (-90% phí) và cộng đầy đủ thoughtsTokenCount vào giá Output.

const PRICE_HIKE_2027_UTC_MS = Date.UTC(2027, 0, 1, 0, 0, 0);

const normalizeServiceTier = (tier) => {
  const normalized = String(tier || '').trim().toLowerCase();
  if (normalized === 'flex') return 'flex';
  if (normalized === 'priority') return 'priority';
  return 'standard';
};

/**
 * Trả về bảng đơn giá USD / 1 triệu token theo model, gói dịch vụ và thời điểm
 */
const getModelPricing = (model, serviceTier = 'standard', now = new Date()) => {
  const tier = normalizeServiceTier(serviceTier);
  const nowMs = now instanceof Date ? now.getTime() : Date.now();
  const isPost2026Hike = nowMs >= PRICE_HIKE_2027_UTC_MS;
  const normalizedModel = String(model || 'gemini-3.5-flash-lite').trim().toLowerCase();

  // Gemini 3.5 Flash-Lite & Gemini 2.5 Flash (từ 01/12/2026 định tuyến sang 3.5 Flash-Lite, đồng giá mọi đầu vào)
  if (normalizedModel === 'gemini-3.5-flash-lite' || normalizedModel === 'gemini-2.5-flash') {
    const table = {
      standard: {
        textInput: Number(process.env.GEMINI_35_FLASH_LITE_INPUT_USD_PER_1M || 0.30),
        imageInput: Number(process.env.GEMINI_35_FLASH_LITE_INPUT_USD_PER_1M || 0.30),
        videoInput: Number(process.env.GEMINI_35_FLASH_LITE_INPUT_USD_PER_1M || 0.30),
        audioInput: Number(process.env.GEMINI_35_FLASH_LITE_INPUT_USD_PER_1M || 0.30),
        cachedInput: Number(process.env.GEMINI_35_FLASH_LITE_CACHED_USD_PER_1M || 0.03),
        output: Number(process.env.GEMINI_35_FLASH_LITE_OUTPUT_USD_PER_1M || 2.50),
      },
      flex: {
        textInput: 0.15,
        imageInput: 0.15,
        videoInput: 0.15,
        audioInput: 0.15,
        cachedInput: 0.02,
        output: 1.25,
      },
      priority: {
        textInput: 0.54,
        imageInput: 0.54,
        videoInput: 0.54,
        audioInput: 0.54,
        cachedInput: 0.05,
        output: 4.50,
      },
    };
    return table[tier];
  }

  // Gemini 2.5 Flash-Lite (siêu rẻ, dùng làm dự phòng cấp 2)
  if (normalizedModel === 'gemini-2.5-flash-lite') {
    const table = {
      standard: {
        textInput: 0.10,
        imageInput: 0.10,
        videoInput: 0.10,
        audioInput: 0.30,
        cachedInput: 0.01,
        cachedAudioInput: 0.03,
        output: 0.40,
      },
      flex: {
        textInput: 0.05,
        imageInput: 0.05,
        videoInput: 0.05,
        audioInput: 0.15,
        cachedInput: 0.01,
        cachedAudioInput: 0.03,
        output: 0.20,
      },
      priority: {
        textInput: 0.18,
        imageInput: 0.18,
        videoInput: 0.18,
        audioInput: 0.54,
        cachedInput: 0.018,
        cachedAudioInput: 0.054,
        output: 0.72,
      },
    };
    return table[tier];
  }

  // Gemini 3.6 Flash, Gemini 3.8 Flash và Gemini 2.5 Pro (định tuyến sang 3.8 Flash; tăng giá 2x từ 01/01/2027)
  if (
    normalizedModel === 'gemini-3.6-flash' ||
    normalizedModel === 'gemini-3.8-flash' ||
    normalizedModel === 'gemini-2.5-pro'
  ) {
    const stdIn = isPost2026Hike ? 1.50 : 0.75;
    const stdOut = isPost2026Hike ? 7.50 : 3.75;
    const stdCached = isPost2026Hike ? 0.15 : 0.075;
    if (tier === 'flex') {
      return {
        textInput: stdIn * 0.5,
        imageInput: stdIn * 0.5,
        videoInput: stdIn * 0.5,
        audioInput: stdIn * 0.5,
        cachedInput: stdCached * 0.5,
        output: stdOut * 0.5,
      };
    }
    if (tier === 'priority') {
      return {
        textInput: Number((stdIn * 1.8).toFixed(4)),
        imageInput: Number((stdIn * 1.8).toFixed(4)),
        videoInput: Number((stdIn * 1.8).toFixed(4)),
        audioInput: Number((stdIn * 1.8).toFixed(4)),
        cachedInput: Number((stdCached * 1.8).toFixed(4)),
        output: Number((stdOut * 1.8).toFixed(4)),
      };
    }
    return {
      textInput: stdIn,
      imageInput: stdIn,
      videoInput: stdIn,
      audioInput: stdIn,
      cachedInput: stdCached,
      output: stdOut,
    };
  }

  // Gemini 3.1 Pro Preview
  if (normalizedModel === 'gemini-3.1-pro-preview') {
    const mult = tier === 'flex' ? 0.5 : tier === 'priority' ? 1.8 : 1;
    return {
      textInput: 2.00 * mult,
      imageInput: 2.00 * mult,
      videoInput: 2.00 * mult,
      audioInput: 2.00 * mult,
      cachedInput: 0.20 * mult,
      output: 12.00 * mult,
    };
  }

  // Mặc định rơi về biểu giá gemini-3.5-flash-lite
  return getModelPricing('gemini-3.5-flash-lite', tier, now);
};

const getTokenCount = (usageMetadata, key) => {
  const val = Number(usageMetadata?.[key]);
  return Number.isFinite(val) && val > 0 ? val : 0;
};

/**
 * Tính toán đầy đủ chi phí USD và phân rã token từ usageMetadata của Gemini API:
 * - promptTokenCount đã BAO GỒM cachedContentTokenCount -> chỉ tính giá gốc trên phần không được cache
 * - thoughtsTokenCount được Google tính bằng đúng đơn giá Output -> cộng gộp vào outputTokens tính tiền
 */
const calculateAiCost = ({
  model,
  inputType = 'text',
  usageMetadata = {},
  serviceTier = 'standard',
  now = new Date(),
}) => {
  const effectiveTier = normalizeServiceTier(usageMetadata?.serviceTier || serviceTier);
  const pricing = getModelPricing(model, effectiveTier, now);

  const inputTokens = getTokenCount(usageMetadata, 'promptTokenCount');
  const rawCachedTokens = getTokenCount(usageMetadata, 'cachedContentTokenCount');
  const cachedTokens = Math.min(inputTokens, rawCachedTokens);
  const uncachedInputTokens = Math.max(0, inputTokens - cachedTokens);

  const candidatesTokens = getTokenCount(usageMetadata, 'candidatesTokenCount');
  const thoughtsTokens = getTokenCount(usageMetadata, 'thoughtsTokenCount');
  const outputTokens = candidatesTokens + thoughtsTokens;
  const totalTokens = getTokenCount(usageMetadata, 'totalTokenCount') || (inputTokens + outputTokens);

  const inputRate = pricing[`${inputType}Input`] ?? pricing.textInput;
  const cachedRate = (inputType === 'audio' && pricing.cachedAudioInput !== undefined)
    ? pricing.cachedAudioInput
    : (pricing.cachedInput ?? inputRate * 0.1);

  const costUsd =
    (uncachedInputTokens / 1_000_000) * inputRate +
    (cachedTokens / 1_000_000) * cachedRate +
    (outputTokens / 1_000_000) * pricing.output;

  return {
    model: model || 'gemini-3.5-flash-lite',
    inputType,
    serviceTier: effectiveTier,
    inputTokens,
    uncachedInputTokens,
    cachedTokens,
    candidatesTokens,
    thoughtsTokens,
    outputTokens,
    totalTokens,
    costUsd: Number(costUsd.toFixed(8)),
    currency: 'USD',
  };
};

module.exports = {
  normalizeServiceTier,
  getModelPricing,
  calculateAiCost,
};
