// meat-management-be/src/utils/geminiHelper.js
// Giới hạn số luồng gọi Gemini đồng thời (mặc định 6: đủ cho luồng Flex chạy ngầm + luôn chừa luồng tức thì cho Quét lại/Scan/Voice)
const parsedMaxConcurrentGemini = Number(process.env.MAX_CONCURRENT_GEMINI);
const MAX_CONCURRENT_GEMINI = Number.isFinite(parsedMaxConcurrentGemini) && parsedMaxConcurrentGemini >= 2
  ? Math.floor(parsedMaxConcurrentGemini)
  : 6;
let activeGeminiCount = 0;
const geminiWaitQueue = [];

const acquireGeminiSlot = () => {
  if (activeGeminiCount < MAX_CONCURRENT_GEMINI) {
    activeGeminiCount++;
    return Promise.resolve();
  }
  return new Promise((resolve) => {
    geminiWaitQueue.push(resolve);
  });
};

const releaseGeminiSlot = () => {
  const next = geminiWaitQueue.shift();
  if (next) {
    next();
  } else {
    activeGeminiCount = Math.max(0, activeGeminiCount - 1);
  }
};

/**
 * Tải file lớn (video) lên Gemini File API để tránh nhét Base64 khổng lồ vào JSON body
 */
const uploadBufferToGeminiFileApi = async (buffer, mimeType, apiKey = process.env.GEMINI_API_KEY) => {
  const activeKey = apiKey || process.env.GEMINI_API_KEY;
  if (!activeKey || !buffer || buffer.length === 0) return null;

  try {
    const startCtrl = new AbortController();
    const startTimer = setTimeout(() => startCtrl.abort(), 15000);
    let startRes;
    try {
      startRes = await fetch(
        `https://generativelanguage.googleapis.com/upload/v1beta/files?key=${activeKey}`,
        {
          method: 'POST',
          headers: {
            'X-Goog-Upload-Protocol': 'resumable',
            'X-Goog-Upload-Command': 'start',
            'X-Goog-Upload-Header-Content-Length': String(buffer.length),
            'X-Goog-Upload-Header-Content-Type': mimeType,
            'Content-Type': 'application/json',
          },
          body: JSON.stringify({ file: { display_name: `sub_${Date.now()}` } }),
          signal: startCtrl.signal,
        }
      );
    } finally {
      clearTimeout(startTimer);
    }

    const uploadUrl = startRes.headers.get('x-goog-upload-url');
    if (!startRes.ok || !uploadUrl) return null;

    const upCtrl = new AbortController();
    const upTimer = setTimeout(() => upCtrl.abort(), 60000);
    let upRes;
    try {
      upRes = await fetch(uploadUrl, {
        method: 'POST',
        headers: {
          'Content-Length': String(buffer.length),
          'X-Goog-Upload-Offset': '0',
          'X-Goog-Upload-Command': 'upload, finalize',
        },
        body: buffer,
        signal: upCtrl.signal,
      });
    } finally {
      clearTimeout(upTimer);
    }

    if (!upRes.ok) return null;
    const upJson = await upRes.json();
    let fileInfo = upJson?.file;
    if (!fileInfo?.uri) return null;

    // Chờ video chuyển sang trạng thái ACTIVE (tối đa 30s)
    const fileName = fileInfo.name;
    let pollAttempts = 0;
    while (fileInfo.state === 'PROCESSING' && pollAttempts < 15) {
      await new Promise((r) => setTimeout(r, 2000));
      pollAttempts++;
      const pollCtrl = new AbortController();
      const pollTimer = setTimeout(() => pollCtrl.abort(), 10000);
      let statusRes;
      try {
        statusRes = await fetch(`https://generativelanguage.googleapis.com/v1beta/${fileName}?key=${activeKey}`, {
          signal: pollCtrl.signal,
        });
      } finally {
        clearTimeout(pollTimer);
      }
      if (statusRes.ok) {
        fileInfo = await statusRes.json();
      } else {
        break;
      }
    }

    if (fileInfo.state === 'FAILED') return null;
    return {
      fileUri: fileInfo.uri,
      mimeType: fileInfo.mimeType || mimeType,
    };
  } catch (err) {
    console.warn('[GEMINI_FILE_API_WARN] Lỗi tải lên File API, chuyển fallback inlineData:', err.message);
    return null;
  }
};

// Danh sách model mặc định tối ưu chi phí (theo bảng giá chính thức Google Gemini 12/2026):
// 1. gemini-3.5-flash-lite: bản thay thế chính thức của 2.5-flash (đồng giá $0.30/$2.50, Flex $0.15/$1.25, audio chỉ $0.30)
// 2. gemini-2.5-flash-lite: dự phòng siêu rẻ ($0.10/$0.40, Flex $0.05/$0.20), chặn hoàn toàn bẫy tăng giá 5x của 2.5-pro/3.8-flash từ 01/01/2027
// 3. gemini-3.6-flash: dự phòng khẩn cấp cuối cùng chỉ dùng khi cả 2 model lite cùng gặp sự cố
const parseEnvModels = (rawEnv) => {
  if (!rawEnv || typeof rawEnv !== 'string') return null;
  const list = rawEnv.split(',').map((s) => s.trim()).filter(Boolean);
  return list.length > 0 ? list : null;
};

const DEFAULT_GEMINI_MODELS = parseEnvModels(process.env.GEMINI_MODELS) || [
  'gemini-3.5-flash-lite',
  'gemini-2.5-flash-lite',
  'gemini-3.6-flash',
];

const DEFAULT_FLEX_TIMEOUT_MS = (() => {
  const parsed = Number(process.env.GEMINI_FLEX_TIMEOUT_MS);
  return Number.isFinite(parsed) && parsed >= 30000 ? parsed : 240000;
})();

const normalizeServiceTierOption = (tier) => {
  const normalized = String(tier || '').trim().toLowerCase();
  if (normalized === 'flex') return 'flex';
  if (normalized === 'priority') return 'priority';
  return 'standard';
};

/**
 * Quy đổi tương đương giữa thinkingBudget (Gemini 2.5) và thinkingLevel (Gemini 3.x / 4.x)
 */
const mapBudgetToThinkingLevel = (budget, model) => {
  const num = Number(budget);
  const supportsMinimal = !/^gemini-(?:3\.8-flash|4)/i.test(model || '');
  if (!Number.isFinite(num)) return 'LOW';
  if (num <= 0) return supportsMinimal ? 'MINIMAL' : 'LOW';
  if (num <= 1024) return 'LOW';
  if (num <= 4096) return 'MEDIUM';
  return 'HIGH';
};

const mapThinkingLevelToBudget = (level) => {
  const normalized = String(level || '').trim().toUpperCase();
  if (normalized === 'MINIMAL') return 0;
  if (normalized === 'LOW') return 1024;
  if (normalized === 'MEDIUM') return 2048;
  if (normalized === 'HIGH' || normalized === 'XHIGH') return 4096;
  return 2048;
};

/**
 * Chuẩn hóa generationConfig theo từng thế hệ model Gemini:
 * - Gemini 3.x / 4.x: chuyển sang thinkingLevel (Google không khuyến nghị thinkingBudget ở đời 3.x+), tránh lỗi 400
 * - Gemini 2.5: dùng thinkingBudget, tuyệt đối không gửi thinkingLevel (API 2.5 sẽ báo lỗi 400)
 * - Tự động đảm bảo maxOutputTokens đủ rộng để không bao giờ bị cắt cụt JSON đầu ra
 */
const buildEffectiveGenerationConfig = (model, generationConfig = {}) => {
  const effectiveGenConfig = {
    responseMimeType: 'application/json',
    ...generationConfig,
  };

  if (/^gemini-(?:3|4)/i.test(model)) {
    const rawThinking = effectiveGenConfig.thinkingConfig
      ? { ...effectiveGenConfig.thinkingConfig }
      : null;

    let resolvedLevel = 'LOW';
    if (rawThinking?.thinkingLevel) {
      resolvedLevel = String(rawThinking.thinkingLevel).trim().toUpperCase();
    } else if (rawThinking && rawThinking.thinkingBudget !== undefined) {
      resolvedLevel = mapBudgetToThinkingLevel(rawThinking.thinkingBudget, model);
    }

    // Gemini 3.8 Flash và Gemini 4 không hỗ trợ mức MINIMAL -> tự nâng lên LOW
    if (resolvedLevel === 'MINIMAL' && /^gemini-(?:3\.8-flash|4)/i.test(model)) {
      resolvedLevel = 'LOW';
    }

    const nextThinkingConfig = rawThinking ? { ...rawThinking } : {};
    delete nextThinkingConfig.thinkingBudget;
    nextThinkingConfig.thinkingLevel = resolvedLevel;
    effectiveGenConfig.thinkingConfig = nextThinkingConfig;

    // Chừa tối thiểu 8192 token cho cả suy luận và JSON đầu ra trên Gemini 3.x+
    if (!effectiveGenConfig.maxOutputTokens || effectiveGenConfig.maxOutputTokens < 8192) {
      effectiveGenConfig.maxOutputTokens = 8192;
    }
    return effectiveGenConfig;
  }

  if (/^gemini-2\.5/i.test(model)) {
    const rawThinking = effectiveGenConfig.thinkingConfig
      ? { ...effectiveGenConfig.thinkingConfig }
      : { thinkingBudget: 2048 };

    // Nếu caller truyền thinkingLevel cho model 2.5 -> quy đổi ngược về thinkingBudget và xóa thinkingLevel để tránh lỗi 400
    if (rawThinking.thinkingLevel !== undefined) {
      if (rawThinking.thinkingBudget === undefined) {
        rawThinking.thinkingBudget = mapThinkingLevelToBudget(rawThinking.thinkingLevel);
      }
      delete rawThinking.thinkingLevel;
    }

    // Gemini 2.5 Pro bắt buộc phải bật suy luận (không hỗ trợ thinkingBudget = 0)
    if (/^gemini-2\.5-pro/i.test(model) && rawThinking.thinkingBudget === 0) {
      rawThinking.thinkingBudget = 1024;
    }

    effectiveGenConfig.thinkingConfig = rawThinking;

    // Trong Gemini 2.5, maxOutputTokens = thinkingTokens + JSON output -> luôn chừa ít nhất 4096 token cho JSON
    const budget = Number(rawThinking.thinkingBudget);
    if (Number.isFinite(budget) && budget > 0) {
      const minRequiredTokens = budget + 4096;
      if (!effectiveGenConfig.maxOutputTokens || effectiveGenConfig.maxOutputTokens < minRequiredTokens) {
        effectiveGenConfig.maxOutputTokens = minRequiredTokens;
      }
    }
  }

  return effectiveGenConfig;
};

/**
 * Tạo lộ trình thực thi (Execution Plan) cho chế độ Standard hoặc Flex kiểu Lai:
 * - Nếu chọn Flex + allowFlexFallbackToStandard = true:
 *   + Chặng 1: Thử gói Flex trên model chính (giảm 50% cước, retry tối đa 1 lần khi 503/429)
 *   + Chặng 2: Nếu Flex bị từ chối/quá giờ -> tự động lùi về gói Standard trên toàn chuỗi model để không bao giờ kẹt đơn
 */
const buildExecutionPlans = ({
  models = DEFAULT_GEMINI_MODELS,
  serviceTier = 'standard',
  allowFlexFallbackToStandard = false,
  timeoutMs = 60000,
  flexTimeoutMs = DEFAULT_FLEX_TIMEOUT_MS,
  maxRetries = 3,
} = {}) => {
  const modelList = Array.isArray(models) && models.length > 0 ? models : DEFAULT_GEMINI_MODELS;
  const requestedTier = normalizeServiceTierOption(serviceTier);

  if (requestedTier === 'flex') {
    const effectiveFlexTimeout = Number.isFinite(Number(flexTimeoutMs)) && Number(flexTimeoutMs) > 0
      ? Number(flexTimeoutMs)
      : DEFAULT_FLEX_TIMEOUT_MS;

    if (allowFlexFallbackToStandard) {
      return [
        {
          models: [modelList[0]],
          serviceTier: 'flex',
          timeoutMs: effectiveFlexTimeout,
          maxRetries: Math.min(1, Math.max(0, maxRetries)),
          isFlexFallbackPhase: false,
        },
        {
          models: modelList,
          serviceTier: 'standard',
          timeoutMs,
          maxRetries,
          isFlexFallbackPhase: true,
        },
      ];
    }

    return [
      {
        models: modelList,
        serviceTier: 'flex',
        timeoutMs: effectiveFlexTimeout,
        maxRetries: Math.min(2, Math.max(0, maxRetries)),
        isFlexFallbackPhase: false,
      },
    ];
  }

  return [
    {
      models: modelList,
      serviceTier: requestedTier,
      timeoutMs,
      maxRetries,
      isFlexFallbackPhase: false,
    },
  ];
};

/**
 * Hàm gọi Google Gemini API với cơ chế tự động thử lại (Retry with exponential backoff),
 * hỗ trợ gói Flex kiểu Lai (tự động lùi về Standard khi Flex bận 503/429 hoặc quá thời gian chờ)
 * và chuyển đổi model dự phòng khi gặp sự cố.
 */
const callGeminiWithRetry = async ({
  contents,
  systemInstruction = null,
  generationConfig = {},
  models = DEFAULT_GEMINI_MODELS,
  apiKey = process.env.GEMINI_API_KEY,
  maxRetries = 3,
  timeoutMs = 60000,
  serviceTier = 'standard',
  allowFlexFallbackToStandard = false,
  flexTimeoutMs = DEFAULT_FLEX_TIMEOUT_MS,
}) => {
  const activeKey = apiKey || process.env.GEMINI_API_KEY;
  if (!activeKey) {
    throw new Error('Chưa cấu hình GEMINI_API_KEY.');
  }

  const requestedServiceTier = normalizeServiceTierOption(serviceTier);
  const executionPlans = buildExecutionPlans({
    models,
    serviceTier: requestedServiceTier,
    allowFlexFallbackToStandard,
    timeoutMs,
    flexTimeoutMs,
    maxRetries,
  });

  await acquireGeminiSlot();
  try {
    let lastError = null;

    for (let planIdx = 0; planIdx < executionPlans.length; planIdx++) {
      const plan = executionPlans[planIdx];
      const hasNextPlan = planIdx < executionPlans.length - 1;

      if (plan.isFlexFallbackPhase) {
        console.warn(`[GEMINI_FLEX_FALLBACK] Gói Flex không khả dụng (${lastError?.message || 'bận/quá giờ'}), tự chuyển sang gói Standard để không kẹt đơn...`);
      }

      for (const model of plan.models) {
        for (let attempt = 0; attempt <= plan.maxRetries; attempt++) {
          try {
            const url = `https://generativelanguage.googleapis.com/v1beta/models/${model}:generateContent?key=${activeKey}`;

            const effectiveGenConfig = buildEffectiveGenerationConfig(model, generationConfig);

            const payload = {
              contents,
              generationConfig: effectiveGenConfig,
            };

            // Chỉ đính kèm serviceTier khi khác standard (theo tài liệu Google, bỏ trống mặc định là standard)
            if (plan.serviceTier && plan.serviceTier !== 'standard') {
              payload.serviceTier = plan.serviceTier;
            }

            if (systemInstruction) {
              payload.systemInstruction = typeof systemInstruction === 'string'
                ? { parts: [{ text: systemInstruction }] }
                : systemInstruction;
            }

            const controller = new AbortController();
            const timeoutId = setTimeout(() => controller.abort(), plan.timeoutMs);
            let response;
            try {
              response = await fetch(url, {
                method: 'POST',
                headers: {
                  'Content-Type': 'application/json',
                },
                body: JSON.stringify(payload),
                signal: controller.signal,
              });
            } finally {
              clearTimeout(timeoutId);
            }

            if (response.ok) {
              const result = await response.json();
              const candidate = result.candidates?.[0];
              const parts = candidate?.content?.parts || [];
              // Ưu tiên lấy phần nội dung trả lời thật (bỏ qua các phần thought: true nếu có)
              const answerPart = parts.find((p) => p && typeof p.text === 'string' && !p.thought) || parts[0];
              const text = answerPart?.text;
              const finishReason = candidate?.finishReason || 'STOP';
              if (!text) {
                throw new Error(`Gemini không phản hồi nội dung (finishReason=${finishReason}).`);
              }
              // Nếu phản hồi bị cắt cụt MAX_TOKENS mà chuỗi JSON không hợp lệ -> ném lỗi để retry (hoặc chuyển model) thay vì trả JSON rỗng
              if (finishReason === 'MAX_TOKENS' && effectiveGenConfig.responseMimeType === 'application/json') {
                const trimmed = text.trim().replace(/^```(?:json)?\s*/i, '').replace(/\s*```$/i, '');
                try {
                  JSON.parse(trimmed);
                } catch {
                  throw new Error(`Gemini bị cắt cụt JSON do MAX_TOKENS trên model ${model}.`);
                }
              }
              if (model !== models[0]) {
                console.warn(`[GEMINI_FALLBACK] Đã chuyển sang model dự phòng ${model} (model chính ${models[0]} gặp sự cố).`);
              }
              const usageMetadata = result.usageMetadata || {};
              const effectiveTier = normalizeServiceTierOption(usageMetadata.serviceTier || plan.serviceTier);
              return {
                text,
                finishReason,
                usageMetadata,
                model,
                serviceTier: effectiveTier,
                requestedServiceTier,
                usedFlexFallback: Boolean(plan.isFlexFallbackPhase),
              };
            }

            const errText = await response.text();
            const statusCode = response.status;
            lastError = new Error(`Lỗi Gemini API: ${statusCode} - ${errText}`);

            // Nếu lỗi 503 (Quá tải) hoặc 429 (Giới hạn tốc độ) và còn lượt retry
            if ((statusCode === 503 || statusCode === 429) && attempt < plan.maxRetries) {
              const delayMs = (attempt + 1) * 2000 + Math.floor(Math.random() * 1000);
              console.warn(`[GEMINI ${model}/${plan.serviceTier}] Gặp lỗi ${statusCode}, đang thử lại sau ${delayMs}ms (Lần ${attempt + 1}/${plan.maxRetries})...`);
              await new Promise((res) => setTimeout(res, delayMs));
              continue;
            }

            // Nếu là lỗi 404/400 hoặc hết lượt retry cho model này -> thoát sang model/chặng tiếp theo
            break;
          } catch (err) {
            const isTimeout = err?.name === 'AbortError';
            lastError = isTimeout
              ? new Error(`Gemini API quá thời gian chờ (${Math.round(plan.timeoutMs / 1000)}s) trên model ${model}/${plan.serviceTier}.`)
              : err;
            if (isTimeout) {
              // Nếu đang ở chặng Flex và có chặng Standard dự phòng -> chuyển ngay sang Standard thay vì báo lỗi
              if (plan.serviceTier === 'flex' && hasNextPlan) {
                console.warn(`[GEMINI ${model}/flex] Quá thời gian chờ Flex (${plan.timeoutMs}ms), chuyển sang gói Standard.`);
                break;
              }
              // Đang ở gói Standard -> ngắt ngay để tránh gửi lại ảnh/video nhiều lần gây tốn token
              console.warn(`[GEMINI ${model}/${plan.serviceTier}] Quá thời gian chờ (${plan.timeoutMs}ms), dừng thử lại để tiết kiệm token.`);
              throw lastError;
            }
            if (attempt < plan.maxRetries) {
              await new Promise((res) => setTimeout(res, 1000));
            }
          }
        }
      }
    }

    throw lastError || new Error('Không thể kết nối đến hệ thống Google Gemini.');
  } finally {
    releaseGeminiSlot();
  }
};

module.exports = {
  DEFAULT_GEMINI_MODELS,
  DEFAULT_FLEX_TIMEOUT_MS,
  MAX_CONCURRENT_GEMINI,
  buildEffectiveGenerationConfig,
  buildExecutionPlans,
  callGeminiWithRetry,
  uploadBufferToGeminiFileApi,
};
