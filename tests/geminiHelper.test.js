// meat-management-be/tests/geminiHelper.test.js
// Kiểm thử cấu hình chuỗi model tiết kiệm, suy luận Gemini 3.x/2.5 và cơ chế Flex kiểu Lai tự lùi Standard
import { describe, it, expect, vi, afterEach } from 'vitest';
import geminiHelper from '../src/utils/geminiHelper';

const {
  DEFAULT_GEMINI_MODELS,
  buildEffectiveGenerationConfig,
  buildExecutionPlans,
  callGeminiWithRetry,
} = geminiHelper;

afterEach(() => {
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
});

describe('Gemini Helper Config & Fallback Chain (Gói 1 + Gói 3)', () => {
  it('dùng chuỗi model hiện đại ưu tiên gemini-3.5-flash-lite -> gemini-2.5-flash-lite và loại bỏ bẫy 2.5-pro đắt đỏ', () => {
    // Arrange & Act
    const models = DEFAULT_GEMINI_MODELS;

    // Assert
    expect(models).not.toContain('gemini-2.0-flash');
    expect(models).not.toContain('gemini-1.5-flash');
    expect(models).not.toContain('gemini-2.5-pro');
    expect(models).not.toContain('gemini-2.5-flash');
    expect(models[0]).toBe('gemini-3.5-flash-lite');
    expect(models[1]).toBe('gemini-2.5-flash-lite');
    expect(models[2]).toBe('gemini-3.6-flash');
  });

  it('chuyển đổi thinkingBudget sang thinkingLevel chuẩn cho Gemini 3.5 Flash-Lite và không gửi kèm thinkingBudget gây lỗi', () => {
    // Arrange & Act: ảnh (2048) & video (4096) -> MEDIUM, retry (1024) -> LOW, 0 -> MINIMAL
    const imgCfg = buildEffectiveGenerationConfig('gemini-3.5-flash-lite', {
      thinkingConfig: { thinkingBudget: 2048 },
    });
    const vidCfg = buildEffectiveGenerationConfig('gemini-3.5-flash-lite', {
      maxOutputTokens: 16384,
      thinkingConfig: { thinkingBudget: 4096 },
    });
    const retryCfg = buildEffectiveGenerationConfig('gemini-3.5-flash-lite', {
      thinkingConfig: { thinkingBudget: 1024 },
    });
    const zeroCfg = buildEffectiveGenerationConfig('gemini-3.5-flash-lite', {
      thinkingConfig: { thinkingBudget: 0 },
    });

    // Assert
    expect(imgCfg.thinkingConfig).toEqual({ thinkingLevel: 'MEDIUM' });
    expect(imgCfg.thinkingConfig.thinkingBudget).toBeUndefined();
    expect(imgCfg.maxOutputTokens).toBeGreaterThanOrEqual(8192);

    expect(vidCfg.thinkingConfig).toEqual({ thinkingLevel: 'MEDIUM' });
    expect(vidCfg.maxOutputTokens).toBe(16384);

    expect(retryCfg.thinkingConfig).toEqual({ thinkingLevel: 'LOW' });
    expect(zeroCfg.thinkingConfig).toEqual({ thinkingLevel: 'MINIMAL' });
  });

  it('tự nâng mức MINIMAL lên LOW cho gemini-3.8-flash vì model này không hỗ trợ MINIMAL', () => {
    // Arrange & Act
    const cfg = buildEffectiveGenerationConfig('gemini-3.8-flash', {
      thinkingConfig: { thinkingLevel: 'minimal' },
    });

    // Assert
    expect(cfg.thinkingConfig).toEqual({ thinkingLevel: 'LOW' });
  });

  it('giữ thinkingBudget và xóa thinkingLevel khi chạy model dự phòng Gemini 2.5 (tránh lỗi 400)', () => {
    // Arrange & Act
    const cfgFromBudget = buildEffectiveGenerationConfig('gemini-2.5-flash-lite', {});
    const cfgFromLevel = buildEffectiveGenerationConfig('gemini-2.5-flash-lite', {
      thinkingConfig: { thinkingLevel: 'HIGH' },
    });
    const proCfg = buildEffectiveGenerationConfig('gemini-2.5-pro', {
      maxOutputTokens: 4096,
      thinkingConfig: { thinkingBudget: 0 },
    });

    // Assert
    expect(cfgFromBudget.thinkingConfig).toEqual({ thinkingBudget: 2048 });
    expect(cfgFromBudget.maxOutputTokens).toBeGreaterThanOrEqual(2048 + 4096);

    expect(cfgFromLevel.thinkingConfig).toEqual({ thinkingBudget: 4096 });
    expect(cfgFromLevel.thinkingConfig.thinkingLevel).toBeUndefined();

    expect(proCfg.thinkingConfig).toEqual({ thinkingBudget: 1024 });
    expect(proCfg.maxOutputTokens).toBe(1024 + 4096);
  });

  it('tạo đúng 2 chặng thực thi khi bật Flex kiểu Lai (Chặng 1 Flex -> Chặng 2 Standard dự phòng)', () => {
    // Arrange & Act
    const plans = buildExecutionPlans({
      models: ['gemini-3.5-flash-lite', 'gemini-2.5-flash-lite'],
      serviceTier: 'flex',
      allowFlexFallbackToStandard: true,
      timeoutMs: 45000,
      flexTimeoutMs: 240000,
      maxRetries: 3,
    });

    // Assert
    expect(plans).toHaveLength(2);
    expect(plans[0]).toMatchObject({
      models: ['gemini-3.5-flash-lite'],
      serviceTier: 'flex',
      timeoutMs: 240000,
      maxRetries: 1,
      isFlexFallbackPhase: false,
    });
    expect(plans[1]).toMatchObject({
      models: ['gemini-3.5-flash-lite', 'gemini-2.5-flash-lite'],
      serviceTier: 'standard',
      timeoutMs: 45000,
      maxRetries: 3,
      isFlexFallbackPhase: true,
    });
  });

  it('gửi serviceTier="flex" đúng chuẩn REST ở gói Flex và không gửi trường này ở gói Standard', async () => {
    // Arrange
    const sentBodies = [];
    vi.stubGlobal('fetch', vi.fn(async (_url, init) => {
      sentBodies.push(JSON.parse(init.body));
      return {
        ok: true,
        status: 200,
        json: async () => ({
          candidates: [{ content: { parts: [{ text: '{"items":[]}' }] }, finishReason: 'STOP' }],
          usageMetadata: { promptTokenCount: 1000, candidatesTokenCount: 50, serviceTier: 'flex' },
        }),
      };
    }));

    // Act
    const flexRes = await callGeminiWithRetry({
      apiKey: 'test-key',
      contents: [{ parts: [{ text: 'test' }] }],
      serviceTier: 'flex',
      allowFlexFallbackToStandard: true,
      models: ['gemini-3.5-flash-lite'],
    });
    const stdRes = await callGeminiWithRetry({
      apiKey: 'test-key',
      contents: [{ parts: [{ text: 'test' }] }],
      serviceTier: 'standard',
      models: ['gemini-3.5-flash-lite'],
    });

    // Assert
    expect(sentBodies[0].serviceTier).toBe('flex');
    expect(flexRes.serviceTier).toBe('flex');
    expect(flexRes.usedFlexFallback).toBe(false);

    expect(sentBodies[1].serviceTier).toBeUndefined();
    expect(stdRes.usedFlexFallback).toBe(false);
  });

  it('tự động chuyển sang gói Standard khi gói Flex bị Google từ chối 503 giờ cao điểm', async () => {
    // Arrange
    const calls = [];
    vi.stubGlobal('fetch', vi.fn(async (_url, init) => {
      const body = JSON.parse(init.body);
      calls.push(body.serviceTier || 'standard');
      if (body.serviceTier === 'flex') {
        return {
          ok: false,
          status: 503,
          text: async () => 'Flex capacity unavailable',
        };
      }
      return {
        ok: true,
        status: 200,
        json: async () => ({
          candidates: [{ content: { parts: [{ text: '{"items":[{"name":"Bắp Bò","quantity":2}]}' }] }, finishReason: 'STOP' }],
          usageMetadata: { promptTokenCount: 1500, candidatesTokenCount: 80, serviceTier: 'standard' },
        }),
      };
    }));

    // Act
    const res = await callGeminiWithRetry({
      apiKey: 'test-key',
      contents: [{ parts: [{ text: 'test' }] }],
      serviceTier: 'flex',
      allowFlexFallbackToStandard: true,
      maxRetries: 0,
      models: ['gemini-3.5-flash-lite'],
    });

    // Assert
    expect(calls).toEqual(['flex', 'standard']);
    expect(res.serviceTier).toBe('standard');
    expect(res.requestedServiceTier).toBe('flex');
    expect(res.usedFlexFallback).toBe(true);
    expect(res.text).toContain('Bắp Bò');
  });

  it('tự động chuyển sang gói Standard khi gói Flex bị quá thời gian chờ (AbortError)', async () => {
    // Arrange
    const calls = [];
    vi.stubGlobal('fetch', vi.fn(async (_url, init) => {
      const body = JSON.parse(init.body);
      calls.push(body.serviceTier || 'standard');
      if (body.serviceTier === 'flex') {
        const abortErr = new Error('The operation was aborted');
        abortErr.name = 'AbortError';
        throw abortErr;
      }
      return {
        ok: true,
        status: 200,
        json: async () => ({
          candidates: [{ content: { parts: [{ text: '{"items":[]}' }] }, finishReason: 'STOP' }],
          usageMetadata: { promptTokenCount: 500, candidatesTokenCount: 20 },
        }),
      };
    }));

    // Act
    const res = await callGeminiWithRetry({
      apiKey: 'test-key',
      contents: [{ parts: [{ text: 'test' }] }],
      serviceTier: 'flex',
      allowFlexFallbackToStandard: true,
      maxRetries: 0,
      models: ['gemini-3.5-flash-lite'],
    });

    // Assert
    expect(calls).toEqual(['flex', 'standard']);
    expect(res.serviceTier).toBe('standard');
    expect(res.usedFlexFallback).toBe(true);
  });
});
