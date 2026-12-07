// meat-management-be/tests/monthlyPriceAudit.test.js
// Kiểm thử tự động tính năng quét đồng bộ đơn giá cuối tháng cho từng nhà hàng trên Zalo Portal
import { describe, it, expect } from 'vitest';

const {
  getVNDateComponents,
  analyzeMonthlyPriceConsistency,
} = require('../src/services/monthlyPriceAuditService');

describe('Hệ thống quét ngầm đồng bộ đơn giá cuối tháng (Monthly Price Audit)', () => {
  it('1. Nhận diện chính xác ngày cuối tháng (28/02, 29/02 năm nhuận, 30/04, 31/12 theo giờ VN)', () => {
    expect(getVNDateComponents('2026-12-31T10:00:00+07:00').isLastDayOfMonth).toBe(true);
    expect(getVNDateComponents('2026-12-30T23:59:00+07:00').isLastDayOfMonth).toBe(false);
    expect(getVNDateComponents('2026-04-30T08:00:00+07:00').isLastDayOfMonth).toBe(true);
    expect(getVNDateComponents('2026-02-28T15:00:00+07:00').isLastDayOfMonth).toBe(true);
    expect(getVNDateComponents('2028-02-28T15:00:00+07:00').isLastDayOfMonth).toBe(false);
    expect(getVNDateComponents('2028-02-29T15:00:00+07:00').isLastDayOfMonth).toBe(true);
  });

  it('2. Khi toàn bộ mặt hàng giữ nguyên 1 mức giá cả tháng -> isAllConsistent = true', () => {
    const txs = [
      {
        date: '2026-12-01T09:00:00+07:00',
        items: [
          { productId: 'p_than', quantity: 5, price: 250000, product: { name: 'Thăn bò' } },
          { productId: 'p_bap', quantity: 4, price: 270000, product: { name: 'Bắp bò' } },
        ],
      },
      {
        date: '2026-12-15T09:00:00+07:00',
        items: [
          { productId: 'p_than', quantity: 6, price: 250000, product: { name: 'Thăn bò' } },
          { productId: 'p_bap', quantity: 3, price: 270000, product: { name: 'Bắp bò' } },
        ],
      },
      {
        date: '2026-12-31T09:00:00+07:00',
        items: [
          { productId: 'p_than', quantity: 4.5, price: 250000, product: { name: 'Thăn bò' } },
        ],
      },
    ];

    const report = analyzeMonthlyPriceConsistency({ id: 'c1', name: 'Bếp 3 miền kim liên' }, txs, 2026, 12);
    expect(report.isAllConsistent).toBe(true);
    expect(report.mismatchedCount).toBe(0);
    expect(report.totalProducts).toBe(2);
    expect(report.monthKey).toBe('12/2026');
    expect(report.products.every((p) => p.isConsistent)).toBe(true);
  });

  it('3. Khi có mặt hàng bị lệch giá ở 1-2 ngày -> nêu chính xác món lệch, ngày lệch và mức chênh lệch', () => {
    const txs = [
      {
        date: '2026-12-02T08:00:00+07:00',
        items: [
          { productId: 'p_than', quantity: 5, price: 250000, product: { name: 'Thăn bò' } },
          { productId: 'p_bap', quantity: 3, price: 270000, product: { name: 'Bắp bò' } },
        ],
      },
      {
        date: '2026-12-12T08:00:00+07:00',
        items: [
          // Lệch +10.000đ ngày 12/12
          { productId: 'p_than', quantity: 4, price: 260000, product: { name: 'Thăn bò' } },
          { productId: 'p_bap', quantity: 3.5, price: 270000, product: { name: 'Bắp bò' } },
        ],
      },
      {
        date: '2026-12-20T08:00:00+07:00',
        items: [
          { productId: 'p_than', quantity: 5, price: 250000, product: { name: 'Thăn bò' } },
          { productId: 'p_bap', quantity: 4, price: 270000, product: { name: 'Bắp bò' } },
        ],
      },
      {
        date: '2026-12-31T08:00:00+07:00',
        items: [
          // Lệch -5.000đ ngày 31/12
          { productId: 'p_than', quantity: 6, price: 245000, product: { name: 'Thăn bò' } },
          { productId: 'p_bap', quantity: 2, price: 270000, product: { name: 'Bắp bò' } },
        ],
      },
    ];

    const report = analyzeMonthlyPriceConsistency({ id: 'c1', name: 'Bếp trung kính' }, txs, 2026, 12);
    expect(report.isAllConsistent).toBe(false);
    expect(report.mismatchedCount).toBe(1);

    // Món bị lệch giá phải được đẩy lên đầu bảng (products[0])
    const thanProd = report.products[0];
    expect(thanProd.productName).toBe('Thăn bò');
    expect(thanProd.isConsistent).toBe(false);
    expect(thanProd.mainPrice).toBe(250000);
    expect(thanProd.mismatchedDates).toEqual([
      { dateStr: '12/12', fullDateStr: '12/12/2026', price: 260000, diff: 10000 },
      { dateStr: '31/12', fullDateStr: '31/12/2026', price: 245000, diff: -5000 },
    ]);

    // Món đồng bộ đứng sau
    const bapProd = report.products[1];
    expect(bapProd.productName).toBe('Bắp bò');
    expect(bapProd.isConsistent).toBe(true);
    expect(bapProd.mainPrice).toBe(270000);
  });

  it('4. Bỏ qua dòng ảo "Tiền hàng" / "Nhập nhanh" để không báo lệch giá sai', () => {
    const txs = [
      {
        date: '2026-12-31T08:00:00+07:00',
        items: [
          { productId: 'p_quick', quantity: 1, price: 500000, product: { name: 'Tiền hàng' } },
          { productId: 'p_than', quantity: 3, price: 250000, product: { name: 'Thăn bò' } },
        ],
      },
    ];

    const report = analyzeMonthlyPriceConsistency({ id: 'c1', name: 'Quán Test' }, txs, 2026, 12);
    expect(report.totalProducts).toBe(1);
    expect(report.products[0].productName).toBe('Thăn bò');
    expect(report.isAllConsistent).toBe(true);
  });
});
