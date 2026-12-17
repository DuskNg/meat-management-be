// meat-management-be/tests/aliasPoisonGuard.test.js
// Kiểm thử 3 lớp bảo vệ chống nhiễm độc từ điển AI tự học (CustomerAiAlias & ProductAiAlias)
import { describe, it, expect } from 'vitest';
import aiParser from '../src/services/aiInvoiceParser';

const {
  isPoisonedCustomerAlias,
  isPoisonedProductAlias,
  matchCustomerFromAiAliases,
  calculateCustomerMatchScore,
} = aiParser;

describe('Lá Chắn Chống Nhiễm Độc Từ Điển AI (Alias Poison Guard)', () => {
  const customers = [
    { id: 'c1', name: 'Bếp hàng xóm 2(b2)', isActive: true },
    { id: 'c2', name: 'Chị hạnh sân bóng hà trì', isActive: true },
    { id: 'c3', name: 'Nhà hàng vườn xanh (b4)', isActive: true },
    { id: 'c4', name: 'Bà bé', isActive: true },
    { id: 'c5', name: 'the industree(794 đl)', isActive: true },
    { id: 'c6', name: 'Minh trang', isActive: true },
  ];
  const suppliers = [
    { id: 's1', name: 'Minh thuần', isActive: true },
  ];
  const products = [
    { id: 'p1', name: 'Thăn bò', isActive: true },
    { id: 'p2', name: 'Thịt lạm', isActive: true },
    { id: 'p3', name: 'Bê ba chỉ', isActive: true },
    { id: 'p4', name: 'Bê', isActive: true },
  ];

  it('1. Chặn alias trùng tên khách hàng thật có dấu ngoặc đơn: "Bếp hàng xóm 2(b2)" => "Chị hạnh sân bóng hà trì"', () => {
    expect(isPoisonedCustomerAlias('Bếp hàng xóm 2(b2)', 'c2', customers, suppliers)).toBe(true);
    expect(isPoisonedCustomerAlias('Nhà hàng vườn xanh (b4)', 'c4', customers, suppliers)).toBe(true);
  });

  it('2. Chặn alias trùng tên Nhà cung cấp: "MINH THUẦN" => "Minh trang"', () => {
    expect(isPoisonedCustomerAlias('MINH THUẦN', 'c6', customers, suppliers)).toBe(true);
  });

  it('3. Cho phép các alias chữ viết tay hợp lệ: "794 láng hạ" => "the industree(794 đl)"', () => {
    expect(isPoisonedCustomerAlias('794 láng hạ', 'c5', customers, suppliers)).toBe(false);
  });

  it('4. matchCustomerFromAiAliases luôn ưu tiên tên khách hàng thật và bỏ qua alias nhiễm độc', () => {
    const poisonedAliases = [
      {
        rawAlias: 'Bếp hàng xóm 2(b2)',
        normalizedAlias: 'bep hang xom 2 b2',
        compactAlias: 'bephangxom2b2',
        customerId: 'c2',
        usageCount: 56,
      },
    ];
    const matched = matchCustomerFromAiAliases('Bếp hàng xóm 2(b2)', poisonedAliases, customers, suppliers);
    expect(matched?.customer?.id).toBe('c1');
    expect(matched?.customer?.name).toBe('Bếp hàng xóm 2(b2)');
  });

  it('5. Chặn alias món thịt nhiễm độc: "Lạm" => "Thăn bò" và "bê" => "Bê ba chỉ"', () => {
    expect(isPoisonedProductAlias('Lạm', 'p1', products)).toBe(true);
    expect(isPoisonedProductAlias('bê', 'p3', products)).toBe(true);
    // "Lạm" trỏ về đúng "Thịt lạm" vẫn hợp lệ
    expect(isPoisonedProductAlias('Lạm', 'p2', products)).toBe(false);
  });

  it('6. Chấm điểm tên khách hàng có ghi chú ngoặc đơn: "Trung kính" khớp cao với "Bếp trung kính (zalo loantt)", không gán bừa tên 1 từ mơ hồ', () => {
    // Tên chính ngoài ngoặc có >= 2 từ đặc trưng ("trung kinh") -> khớp điểm cao dù có "(zalo loantt)"
    const scoreTrungKinh = calculateCustomerMatchScore('Trung kính', 'Bếp trung kính (zalo loantt)');
    expect(scoreTrungKinh).toBeGreaterThanOrEqual(100);

    // Tên chính ngoài ngoặc chỉ có 1 từ đặc trưng ("tuyet") -> KHÔNG tự động bỏ ngoặc để tránh nhầm giữa 2 "Chị Tuyết"
    const scoreChiTuyet = calculateCustomerMatchScore('Chị Tuyết', 'Chị tuyết(toan nga thái dũng)');
    expect(scoreChiTuyet).toBeLessThan(60);

    // Nhưng khi đọc đủ cụm trong ngoặc thì vẫn khớp cao
    const scoreToanNga = calculateCustomerMatchScore('Chị tuyết toan nga thái dũng', 'Chị tuyết(toan nga thái dũng)');
    expect(scoreToanNga).toBeGreaterThanOrEqual(100);
  });

  it('7. Chặn alias nhiễm độc lệch số nhà / tên chính ngoài ngoặc (VD: "794 láng hạ" -> "Bà bé", "Chị Tuyết" -> "Bà bé")', () => {
    const custs = [
      { id: 'ba_be', name: 'Bà bé', isActive: true, isBadDebt: false },
      { id: 'c_794', name: 'the industree(794 đl)', isActive: true, isBadDebt: false },
      { id: 'c_tuyet', name: 'Chị tuyết(toan nga thái dũng)', isActive: true, isBadDebt: false },
    ];
    // "794 láng hạ" -> "Bà bé" PHẢI bị chặn vì số "794" thuộc "the industree(794 đl)"
    expect(isPoisonedCustomerAlias('794 láng hạ', 'ba_be', custs, [])).toBe(true);
    // "794 láng hạ" -> đúng "the industree(794 đl)" vẫn hợp lệ
    expect(isPoisonedCustomerAlias('794 láng hạ', 'c_794', custs, [])).toBe(false);
    // "Chị Tuyết" -> "Bà bé" PHẢI bị chặn vì trùng tên chính ngoài ngoặc của "Chị tuyết(toan nga thái dũng)"
    expect(isPoisonedCustomerAlias('Chị Tuyết', 'ba_be', custs, [])).toBe(true);
  });
});

