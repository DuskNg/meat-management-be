// meat-management-be/tests/preParsedSubmission.test.js
// Kiểm thử thuần (KHÔNG import Prisma/DB) cho luồng nhận hóa đơn phân tích sẵn (0đ Gemini API)
import { describe, it, expect } from 'vitest';
import preParsedHelper from '../src/utils/preParsedSubmissionHelper';

const {
  toFiniteNumberOrNull,
  normalizePreParsedInvoicePayload,
  buildAiParseContextPayload,
} = preParsedHelper;

describe('preParsedSubmissionHelper — Chuẩn hóa kết quả phân tích sẵn (0đ Gemini API)', () => {
  it('chuẩn hóa chuẩn hóa đơn chi tiết (giữ nguyên số cân thập phân VN, bỏ trường phụ, ép note = null cho đơn bán thường)', () => {
    // Arrange: Mô phỏng kết quả từ Antigravity kèm các trường phụ có chứa chữ "mua" / "trả"
    const raw = {
      is_valid_invoice: true,
      customer_name: 'Cô thảo(thầy)',
      invoice_date: '24/12/2026',
      is_return: false,
      is_import: false,
      has_signature: false,
      note: 'Khách mua nhiều món, không phải hàng trả',
      is_quick_debt: false,
      needs_review: true,
      review_reason: 'Chữ hơi mờ đoạn mua thêm sườn',
      confidence: 0.95,
      items: [
        { name: 'Me', quantity: '5,56', price: null, amount: null },
        { name: 'Bắp Bò', quantity: 1.73, price: null, amount: null },
        { name: '   ', quantity: null, price: null, amount: null }, // dòng rỗng phải bị lọc bỏ
      ],
    };

    // Act
    const { normalized, serializedJson } = normalizePreParsedInvoicePayload(raw, { fileType: 'IMAGE' });

    // Assert: Chỉ giữ đúng schema whitelisted, không còn chữ "mua"/"trả" làm kích hoạt nhầm regex trong aiInvoiceParser
    expect(normalized).toEqual({
      is_valid_invoice: true,
      customer_name: 'Cô thảo(thầy)',
      invoice_date: '24/12/2026',
      is_return: false,
      is_import: false,
      has_signature: false,
      note: null,
      is_quick_debt: false,
      items: [
        { name: 'Me', quantity: 5.56, price: null, amount: null },
        { name: 'Bắp Bò', quantity: 1.73, price: null, amount: null },
      ],
    });
    expect(serializedJson).not.toContain('needs_review');
    expect(serializedJson).not.toContain('review_reason');
    expect(serializedJson).not.toMatch(/mua|trả/i);
  });

  it('bảo toàn chính xác đơn Trả hàng, đơn NHẬP HÀNG của khách, và đơn Nhập hàng Nhà cung cấp', () => {
    // Arrange & Act
    const returnRes = normalizePreParsedInvoicePayload(
      {
        customer_name: 'Bà bé',
        is_return: true,
        is_import: false,
        note: 'Khách trả lại hàng',
        items: [{ name: 'Lá vai', quantity: 24.13, price: null, amount: null }],
      },
      { fileType: 'VIDEO' }
    );

    const customerImportReturnRes = normalizePreParsedInvoicePayload(
      {
        customer_name: 'Chị Tuyết',
        is_return: true,
        is_import: false,
        note: 'NHẬP HÀNG',
        items: [{ name: 'Thịt chín', quantity: 12.5, price: null, amount: null }],
      },
      { fileType: 'VIDEO' }
    );

    const supplierImportRes = normalizePreParsedInvoicePayload(
      {
        customer_name: 'Minh thuần',
        is_import: true,
        is_return: false,
        items: [{ name: 'Bắp Bò', quantity: 31.9, price: null, amount: null }],
      },
      { fileType: 'IMAGE' }
    );

    // Assert
    expect(returnRes.normalized.is_return).toBe(true);
    expect(returnRes.normalized.is_import).toBe(false);
    expect(returnRes.normalized.note).toBe('[Trả lại hàng]');

    expect(customerImportReturnRes.normalized.is_return).toBe(true);
    expect(customerImportReturnRes.normalized.note).toBe('NHẬP HÀNG');

    expect(supplierImportRes.normalized.is_import).toBe(true);
    expect(supplierImportRes.normalized.is_return).toBe(false);
    expect(supplierImportRes.normalized.note).toBe('Nhập hàng');
  });

  it('bảo toàn đơn nợ nhanh (sub_amounts) và ảnh không phải hóa đơn (is_valid_invoice: false)', () => {
    // Arrange & Act
    const quickDebt = normalizePreParsedInvoicePayload(
      {
        customer_name: 'Huyền Đô Nghĩa',
        is_quick_debt: true,
        sub_amounts: [756000, '1118000', -5],
        items: [{ name: 'Tiền hàng', quantity: null, price: 1874000, amount: 1874000 }],
      },
      { fileType: 'IMAGE' }
    );

    const draftPage = normalizePreParsedInvoicePayload(
      {
        is_valid_invoice: false,
        customer_name: 'Nháp',
        items: [{ name: 'Bắp', quantity: 1 }],
      },
      { fileType: 'IMAGE' }
    );

    // Assert
    expect(quickDebt.normalized.is_quick_debt).toBe(true);
    expect(quickDebt.normalized.sub_amounts).toEqual([756000, 1118000]);
    expect(quickDebt.normalized.items[0].amount).toBe(1874000);

    expect(draftPage.normalized.is_valid_invoice).toBe(false);
    expect(draftPage.normalized.items).toEqual([]);
    expect(draftPage.normalized.note).toContain('giấy nháp');
  });

  it('từ chối dữ liệu đầu vào rỗng hoặc JSON lỗi cấu trúc', () => {
    expect(() => normalizePreParsedInvoicePayload('')).toThrow();
    expect(() => normalizePreParsedInvoicePayload('{bad json')).toThrow();
    expect(() => normalizePreParsedInvoicePayload([])).toThrow();
    expect(() => normalizePreParsedInvoicePayload(null)).toThrow();
    expect(toFiniteNumberOrNull('5,56')).toBe(5.56);
    expect(toFiniteNumberOrNull('abc')).toBeNull();
  });

  it('đóng gói ngữ cảnh ai-context ổn định theo thứ tự chữ cái và tùy chọn đính kèm rules', () => {
    // Arrange & Act
    const ctxNoRules = buildAiParseContextPayload({
      customers: [{ id: 'c2', name: 'Cô thảo(thầy)' }, { id: 'c1', name: 'Bà bé' }],
      products: [{ id: 'p1', name: 'Lá vai' }],
      suppliers: [{ id: 's1', name: 'Đăng' }],
      safeCustomerAliases: [{ rawAlias: 'Thầy', customerId: 'c2' }],
      safeProductAliases: [{ rawAlias: 'lá', productId: 'p1' }],
      includeRules: false,
    });
    const ctxWithRules = buildAiParseContextPayload({
      customers: [{ id: 'c1', name: 'Bà bé' }],
      includeRules: true,
    });

    // Assert
    expect(ctxNoRules.counts).toEqual({
      customers: 2,
      suppliers: 1,
      products: 1,
      customerAliases: 1,
      productAliases: 1,
    });
    expect(ctxNoRules.customerNames).toBe('Bà bé, Cô thảo(thầy)');
    expect(ctxNoRules.learnedCustomerAliases).toBe('"Thầy" => "Cô thảo(thầy)"');
    expect(ctxNoRules.learnedProductAliases).toBe('"lá" => "Lá vai"');
    expect(ctxNoRules.rules).toBeUndefined();
    expect(ctxWithRules.rules?.image).toContain('HÓA ĐƠN BÁN HÀNG');
    expect(ctxWithRules.rules?.video).toContain('VIDEO BÁN/GIAO THỊT BÒ');
  });
});
