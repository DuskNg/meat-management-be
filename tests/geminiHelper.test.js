// meat-management-be/tests/geminiHelper.test.js
// Kiểm thử cấu hình model dự phòng và ngân sách suy luận (thinkingBudget / maxOutputTokens) cho Gemini 2.5
import { describe, it, expect } from 'vitest';
import geminiHelper from '../src/utils/geminiHelper';

const { DEFAULT_GEMINI_MODELS, buildEffectiveGenerationConfig } = geminiHelper;

describe('Gemini Helper Config & Fallback Chain', () => {
  it('loại bỏ model gemini-2.0-flash đã bị Google khai tử và ưu tiên 2.5-pro trước bản lite', () => {
    // Arrange & Act
    const models = DEFAULT_GEMINI_MODELS;

    // Assert
    expect(models).not.toContain('gemini-2.0-flash');
    expect(models).not.toContain('gemini-1.5-flash');
    expect(models[0]).toBe('gemini-2.5-flash');
    expect(models.indexOf('gemini-2.5-pro')).toBeGreaterThan(0);
    expect(models.indexOf('gemini-2.5-pro')).toBeLessThan(models.indexOf('gemini-2.5-flash-lite'));
  });

  it('cấp mặc định thinkingBudget=2048 và đảm bảo maxOutputTokens dư tối thiểu 4096 cho JSON', () => {
    // Arrange & Act
    const cfg = buildEffectiveGenerationConfig('gemini-2.5-flash', {});

    // Assert
    expect(cfg.responseMimeType).toBe('application/json');
    expect(cfg.thinkingConfig).toEqual({ thinkingBudget: 2048 });
    expect(cfg.maxOutputTokens).toBeGreaterThanOrEqual(2048 + 4096);
  });

  it('giữ nguyên thinkingBudget=4096 và maxOutputTokens=16384 cho video', () => {
    // Arrange & Act
    const cfg = buildEffectiveGenerationConfig('gemini-2.5-flash', {
      temperature: 0.1,
      maxOutputTokens: 16384,
      thinkingConfig: { thinkingBudget: 4096 },
    });

    // Assert
    expect(cfg.thinkingConfig).toEqual({ thinkingBudget: 4096 });
    expect(cfg.maxOutputTokens).toBe(16384);
  });

  it('tự động nâng thinkingBudget cho gemini-2.5-pro khi caller truyền 0 và nới maxOutputTokens chống cắt cụt JSON', () => {
    // Arrange & Act
    const cfg = buildEffectiveGenerationConfig('gemini-2.5-pro', {
      maxOutputTokens: 4096,
      thinkingConfig: { thinkingBudget: 0 },
    });

    // Assert
    expect(cfg.thinkingConfig).toEqual({ thinkingBudget: 1024 });
    expect(cfg.maxOutputTokens).toBe(1024 + 4096);
  });
});
