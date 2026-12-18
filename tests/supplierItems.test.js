// Test THUẦN (không import prisma/db) cho hàm đọc danh sách món đơn nhập NCC
import { describe, it, expect } from 'vitest';
import { createRequire } from 'module';

const require = createRequire(import.meta.url);
const { parseSupplierTxItems } = require('../src/utils/supplierItems');

describe('parseSupplierTxItems', () => {
  it('đọc đúng chuỗi JSON thật của đơn nhập NCC Bê (dạng lưu trong DB)', () => {
    // Arrange: đúng dạng dữ liệu thật đơn 17/12/2026
    const raw = JSON.stringify([
      { productId: 'p1', productName: 'Xách', quantity: 4.9, price: 180000, unit: 'kg', amount: 882000.0000000001 },
      { productId: 'p2', productName: 'Đuôi', quantity: 8.4, price: 140000, unit: 'kg', amount: 1176000 },
    ]);
    // Act
    const items = parseSupplierTxItems(raw);
    // Assert: giữ nguyên số kg, đơn giá, thành tiền
    expect(items).toHaveLength(2);
    expect(items[0]).toMatchObject({ productName: 'Xách', quantity: 4.9, price: 180000, unit: 'kg' });
    expect(items[1]).toMatchObject({ productName: 'Đuôi', quantity: 8.4, price: 140000, amount: 1176000 });
  });

  it('chuẩn hóa tên món từ rawName / product.name / name khi thiếu productName', () => {
    const items = parseSupplierTxItems([
      { rawName: 'Bắp hoa', quantity: 2, price: 250000 },
      { product: { name: 'Gầu' }, quantity: 1 },
      { name: 'Nạm', quantity: 3 },
      { quantity: 1 },
    ]);
    expect(items.map((x) => x.productName)).toEqual(['Bắp hoa', 'Gầu', 'Nạm', 'Thịt']);
  });

  it('dữ liệu rỗng / hỏng / không phải mảng → mảng rỗng, không ném lỗi', () => {
    expect(parseSupplierTxItems(null)).toEqual([]);
    expect(parseSupplierTxItems(undefined)).toEqual([]);
    expect(parseSupplierTxItems('')).toEqual([]);
    expect(parseSupplierTxItems('   ')).toEqual([]);
    expect(parseSupplierTxItems('{hỏng')).toEqual([]);
    expect(parseSupplierTxItems('null')).toEqual([]);
    expect(parseSupplierTxItems('{"a":1}')).toEqual([]);
    expect(parseSupplierTxItems('[]')).toEqual([]);
  });
});
