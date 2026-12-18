// meat-management-be/tests/aiCostOptimization.test.js
// Kiểm thử thuần (không chạm Prisma/DB) cho cả 3 gói tối ưu chi phí Gemini API:
// Gói 1 (Implicit Caching + bảng tính tiền chuẩn), Gói 2 (Video 0.5 FPS), Gói 3 (Cấu hình Flex ngầm)
import { describe, it, expect } from 'vitest';
import promptHelper from '../src/utils/aiInvoicePromptHelper';
import costCalc from '../src/utils/aiCostCalculator';

const {
  STATIC_IMAGE_INVOICE_RULES,
  STATIC_VIDEO_INVOICE_RULES,
  formatDeterministicSortedList,
  buildInvoiceSystemInstruction,
  resolveGeminiVideoFps,
  attachVideoSamplingMetadata,
  isFlexBackgroundEnabled,
} = promptHelper;

const { calculateAiCost, getModelPricing } = costCalc;

describe('Gói 1: Implicit Caching & Bảo toàn 100% quy tắc OCR', () => {
  it('đặt toàn bộ quy tắc tĩnh lên đầu và đẩy DANH BẠ THAM CHIẾU xuống cuối cho cả ẢNH và VIDEO', () => {
    // Arrange & Act
    const imagePrompt = buildInvoiceSystemInstruction({
      isVideo: false,
      customerNamesList: '52 trần thái tông, 794 láng hạ',
      supplierNamesList: 'Đăng, Minh thuần',
      productNamesList: 'Bắp Bò, Bê sữa',
      learnedAliasesPromptList: '"794" => "794 láng hạ"',
      learnedProductAliasesPromptList: '"xg" => "Xg Bò"',
    });
    const videoPrompt = buildInvoiceSystemInstruction({
      isVideo: true,
      customerNamesList: '52 trần thái tông, 794 láng hạ',
      supplierNamesList: 'Đăng, Minh thuần',
      productNamesList: 'Bắp Bò, Bê sữa',
    });

    // Assert: tiền tố tĩnh phải nằm chính xác ở vị trí 0 và nằm trước DANH BẠ THAM CHIẾU
    expect(imagePrompt.startsWith(STATIC_IMAGE_INVOICE_RULES)).toBe(true);
    expect(videoPrompt.startsWith(STATIC_VIDEO_INVOICE_RULES)).toBe(true);
    expect(imagePrompt.indexOf('0. KIỂM TRA BỐ CỤC HÓA ĐƠN')).toBeLessThan(imagePrompt.indexOf('DANH BẠ THAM CHIẾU CỬA HÀNG:'));
    expect(videoPrompt.indexOf('I. XÁC ĐỊNH TÊN KHÁCH HÀNG')).toBeLessThan(videoPrompt.indexOf('DANH BẠ THAM CHIẾU CỬA HÀNG:'));
    expect(STATIC_IMAGE_INVOICE_RULES.length).toBeGreaterThan(9500);
    expect(STATIC_VIDEO_INVOICE_RULES.length).toBeGreaterThan(5500);
  });

  it('giữ nguyên tiền tố từng byte khi danh bạ alias thay đổi (đảm bảo trúng Google Implicit Cache)', () => {
    // Arrange & Act
    const promptDay1 = buildInvoiceSystemInstruction({
      isVideo: false,
      customerNamesList: 'Khách A, Khách B',
      learnedAliasesPromptList: '"a" => "Khách A"',
    });
    const promptDay2 = buildInvoiceSystemInstruction({
      isVideo: false,
      customerNamesList: 'Khách A, Khách B, Khách C mới',
      learnedAliasesPromptList: '"a" => "Khách A"; "c" => "Khách C mới"',
    });

    // Assert
    expect(promptDay1.slice(0, STATIC_IMAGE_INVOICE_RULES.length)).toBe(
      promptDay2.slice(0, STATIC_IMAGE_INVOICE_RULES.length)
    );
  });

  it('sắp xếp danh sách danh bạ & alias ổn định bất kể thứ tự updatedAt thay đổi', () => {
    // Arrange & Act
    const listOrder1 = formatDeterministicSortedList(['"b2" => "Bếp 2"', '"794" => "794 láng hạ"', '"a" => "Anh bình"'], '; ');
    const listOrder2 = formatDeterministicSortedList(['"a" => "Anh bình"', '"b2" => "Bếp 2"', '"794" => "794 láng hạ"'], '; ');

    // Assert
    expect(listOrder1).toBe(listOrder2);
  });

  it('bảo toàn nguyên vẹn các quy tắc nghiệp vụ trọng yếu (794 Láng Hạ, Xg Bò số nguyên, Phở Tưởng, Chị Tuyết)', () => {
    // Assert
    expect(STATIC_IMAGE_INVOICE_RULES).toContain('794 LÁNG HẠ');
    expect(STATIC_IMAGE_INVOICE_RULES).toContain('Bê sữa');
    expect(STATIC_IMAGE_INVOICE_RULES).toContain('KHÔNG BAO GIỜ BÁN LẺ DƯỚI 5KG');
    expect(STATIC_IMAGE_INVOICE_RULES).toContain('Phở tưởng(chị Luyến)');
    expect(STATIC_VIDEO_INVOICE_RULES).toContain('Khách Chị Tuyết');
    expect(STATIC_VIDEO_INVOICE_RULES).toContain('Bê sữa');
    expect(STATIC_VIDEO_INVOICE_RULES).toContain('Xg Bò');
  });
});

describe('Gói 1: Tính chi phí chính xác (Standard / Flex / Cached / Thinking)', () => {
  it('trừ đúng cachedContentTokenCount không tính đúp và cộng thoughtsTokenCount vào giá Output (Standard)', () => {
    // Arrange & Act
    const cost = calculateAiCost({
      model: 'gemini-3.5-flash-lite',
      inputType: 'image',
      serviceTier: 'standard',
      usageMetadata: {
        promptTokenCount: 10000,
        cachedContentTokenCount: 8000,
        candidatesTokenCount: 500,
        thoughtsTokenCount: 1500,
        totalTokenCount: 12000,
      },
    });

    // Assert: (2000 * 0.30 + 8000 * 0.03 + 2000 * 2.50) / 1,000,000 = 0.00584 USD
    expect(cost.uncachedInputTokens).toBe(2000);
    expect(cost.cachedTokens).toBe(8000);
    expect(cost.outputTokens).toBe(2000);
    expect(cost.thoughtsTokens).toBe(1500);
    expect(cost.serviceTier).toBe('standard');
    expect(cost.costUsd).toBeCloseTo(0.00584, 8);
  });

  it('tính đúng mức giảm ~50% cho gói Flex trên gemini-3.5-flash-lite', () => {
    // Arrange & Act
    const cost = calculateAiCost({
      model: 'gemini-3.5-flash-lite',
      inputType: 'video',
      serviceTier: 'flex',
      usageMetadata: {
        promptTokenCount: 10000,
        cachedContentTokenCount: 8000,
        candidatesTokenCount: 500,
        thoughtsTokenCount: 1500,
        serviceTier: 'flex',
      },
    });

    // Assert: (2000 * 0.15 + 8000 * 0.02 + 2000 * 1.25) / 1,000,000 = 0.00296 USD
    expect(cost.serviceTier).toBe('flex');
    expect(cost.costUsd).toBeCloseTo(0.00296, 8);
  });

  it('tự nhận diện mốc tăng giá gấp đôi ngày 01/01/2027 của gemini-3.6-flash / gemini-3.8-flash', () => {
    // Arrange & Act
    const priceDec2026 = getModelPricing('gemini-3.6-flash', 'standard', new Date('2026-12-20T00:00:00Z'));
    const priceJan2027 = getModelPricing('gemini-3.6-flash', 'standard', new Date('2027-01-02T00:00:00Z'));

    // Assert
    expect(priceDec2026.textInput).toBe(0.75);
    expect(priceDec2026.output).toBe(3.75);
    expect(priceJan2027.textInput).toBe(1.50);
    expect(priceJan2027.output).toBe(7.50);
  });
});

describe('Gói 2: Tối ưu khung hình Video (videoMetadata.fps = 0.5)', () => {
  it('mặc định 0.5 FPS, hỗ trợ tắt tường minh và chặn giá trị ngoài biên (0, 24]', () => {
    expect(resolveGeminiVideoFps(undefined)).toBe(0.5);
    expect(resolveGeminiVideoFps('0.5')).toBe(0.5);
    expect(resolveGeminiVideoFps('0')).toBeNull();
    expect(resolveGeminiVideoFps('off')).toBeNull();
    expect(resolveGeminiVideoFps('99')).toBe(24);
  });

  it('chỉ gắn videoMetadata.fps cho VIDEO (cả fileData & inlineData) và tuyệt đối không gắn lên ẢNH', () => {
    // Arrange
    const videoFilePart = { fileData: { mimeType: 'video/mp4', fileUri: 'https://files/abc' } };
    const imageInlinePart = { inlineData: { mimeType: 'image/jpeg', data: 'abc' } };

    // Act
    const sampledVideo = attachVideoSamplingMetadata(videoFilePart, { isVideo: true, fps: 0.5 });
    const fullFpsRetryVideo = attachVideoSamplingMetadata(videoFilePart, { isVideo: true, fps: 1.0 });
    const untouchedImage = attachVideoSamplingMetadata(imageInlinePart, { isVideo: false, fps: 0.5 });

    // Assert
    expect(sampledVideo.videoMetadata).toEqual({ fps: 0.5 });
    expect(videoFilePart.videoMetadata).toBeUndefined(); // không sửa đột biến object gốc
    expect(fullFpsRetryVideo.videoMetadata).toEqual({ fps: 1.0 });
    expect(untouchedImage.videoMetadata).toBeUndefined();
  });
});

describe('Gói 3: Công tắc cấu hình Flex chạy ngầm', () => {
  it('mặc định bật và có thể tắt nhanh bằng biến môi trường', () => {
    expect(isFlexBackgroundEnabled(undefined)).toBe(true);
    expect(isFlexBackgroundEnabled('true')).toBe(true);
    expect(isFlexBackgroundEnabled('false')).toBe(false);
    expect(isFlexBackgroundEnabled('0')).toBe(false);
    expect(isFlexBackgroundEnabled('off')).toBe(false);
  });
});
