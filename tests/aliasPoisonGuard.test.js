// meat-management-be/tests/aliasPoisonGuard.test.js
// Kiểm thử 3 lớp bảo vệ chống nhiễm độc từ điển AI tự học (CustomerAiAlias & ProductAiAlias)
import { describe, it, expect } from 'vitest';
import aiParser from '../src/services/aiInvoiceParser';

const {
  isPoisonedCustomerAlias,
  isPoisonedProductAlias,
  matchCustomerFromAiAliases,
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
});

