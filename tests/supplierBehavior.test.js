// meat-management-be/tests/supplierBehavior.test.js
// Kiểm thử tự động hệ thống tự học hành vi Nhà cung cấp & 5 lớp cảnh báo bất thường (cách ly 100%, không chạm DB thật)
import { describe, it, expect } from 'vitest';

const {
  CONFIRMED_VALID_TAG,
  buildSupplierProfileFromTransactions,
  evaluateTransactionAnomalies,
} = require('../src/services/supplierBehaviorService');

// Dữ liệu mẫu mô phỏng các NCC thực tế: Minh Thuần (chi tiết ~20tr), Vẻ (nhanh ~48tr), Đăng (nhanh ~110tr)
const mockSuppliers = {
  minhThuan: { id: 'sup_mt', name: 'MINH THUẦN' },
  ve: { id: 'sup_ve', name: 'Vẻ' },
  dang: { id: 'sup_dang', name: 'Đăng' },
  moi: { id: 'sup_new', name: 'NCC Mới' },
};

const mtHistory = [
  { id: 'mt1', supplierId: 'sup_mt', totalAmount: 19500000, date: '2026-11-25T08:00:00+07:00', items: JSON.stringify([{ productName: 'Bắp bò', quantity: 40 }, { productName: 'Sườn xg', quantity: 55 }]) },
  { id: 'mt2', supplierId: 'sup_mt', totalAmount: 21000000, date: '2026-11-26T08:00:00+07:00', items: JSON.stringify([{ productName: 'Bắp bò', quantity: 42 }, { productName: 'Sườn xg', quantity: 60 }]) },
  { id: 'mt3', supplierId: 'sup_mt', totalAmount: 20500000, date: '2026-11-27T08:00:00+07:00', items: JSON.stringify([{ productName: 'Bắp bò', quantity: 41 }, { productName: 'Sườn xg', quantity: 58 }]) },
  { id: 'mt4', supplierId: 'sup_mt', totalAmount: 18800000, date: '2026-11-28T08:00:00+07:00', items: JSON.stringify([{ productName: 'Bắp bò', quantity: 38 }, { productName: 'Sườn xg', quantity: 52 }]) },
  { id: 'mt5', supplierId: 'sup_mt', totalAmount: 22000000, date: '2026-11-29T08:00:00+07:00', items: JSON.stringify([{ productName: 'Bắp bò', quantity: 45 }, { productName: 'Sườn xg', quantity: 62 }]) },
  // Đơn chuyển sổ từ giấy 259,2tr -> phải bị loại trừ không làm méo trung vị
  { id: 'mt_old', supplierId: 'sup_mt', totalAmount: 259200000, date: '2026-11-19T08:00:00+07:00', items: null, note: 'Chuyển sổ từ giấy ghi cũ' },
];

const veHistory = [
  { id: 'v1', supplierId: 'sup_ve', totalAmount: 45000000, date: '2026-11-25T08:00:00+07:00', items: null },
  { id: 'v2', supplierId: 'sup_ve', totalAmount: 50000000, date: '2026-11-26T08:00:00+07:00', items: null },
  { id: 'v3', supplierId: 'sup_ve', totalAmount: 48000000, date: '2026-11-27T08:00:00+07:00', items: null },
  { id: 'v4', supplierId: 'sup_ve', totalAmount: 52000000, date: '2026-11-28T08:00:00+07:00', items: null },
  { id: 'v5', supplierId: 'sup_ve', totalAmount: 46000000, date: '2026-12-03T08:00:00+07:00', items: null, supplier: mockSuppliers.ve },
];

const dangHistory = [
  { id: 'd1', supplierId: 'sup_dang', totalAmount: 105000000, date: '2026-11-25T08:00:00+07:00', items: null },
  { id: 'd2', supplierId: 'sup_dang', totalAmount: 112000000, date: '2026-11-26T08:00:00+07:00', items: null },
  { id: 'd3', supplierId: 'sup_dang', totalAmount: 108000000, date: '2026-11-27T08:00:00+07:00', items: null },
  { id: 'd4', supplierId: 'sup_dang', totalAmount: 115000000, date: '2026-11-28T08:00:00+07:00', items: null },
];

describe('Hệ thống tự học hành vi Nhà cung cấp & 5 lớp bảo vệ chống nhập nhầm', () => {
  const pMT = buildSupplierProfileFromTransactions(mockSuppliers.minhThuan, mtHistory);
  const pVe = buildSupplierProfileFromTransactions(mockSuppliers.ve, veHistory);
  const pDang = buildSupplierProfileFromTransactions(mockSuppliers.dang, dangHistory);
  const allProfiles = [pMT, pVe, pDang];
  const profilesMap = new Map(allProfiles.map((p) => [p.supplierId, p]));
  const recentTransactions = [...mtHistory, ...veHistory, ...dangHistory];

  it('1. Tự học chính xác hồ sơ từng NCC và loại trừ đơn chuyển sổ cũ 259,2tr', () => {
    expect(pMT.preferredMode).toBe('DETAILED');
    expect(pMT.medianAmount).toBe(20500000);
    expect(pMT.topProducts.map((p) => p.name)).toContain('Bắp bò');
    expect(pMT.topProducts.map((p) => p.name)).toContain('Sườn xg');
    expect(pMT.usuallySinglePerDay).toBe(true);

    expect(pVe.preferredMode).toBe('QUICK');
    expect(pVe.medianAmount).toBe(48000000);

    expect(pDang.preferredMode).toBe('QUICK');
    expect(pDang.medianAmount).toBeGreaterThanOrEqual(105000000);
  });

  it('2. Bắt ngay lỗi nhập nhầm đơn nhập nhanh 49tr của Vẻ vào Minh Thuần và gợi ý chuyển sang Vẻ', () => {
    const res = evaluateTransactionAnomalies({
      supplierId: 'sup_mt',
      totalAmount: 49000000,
      date: '2026-12-04T08:00:00+07:00',
      items: null,
      mode: 'QUICK',
      note: '',
      profilesMap,
      allProfiles,
      recentTransactions,
    });

    expect(res.hasAnomaly).toBe(true);
    expect(res.warnings.some((w) => w.code === 'MODE_MISMATCH')).toBe(true);
    expect(res.warnings.some((w) => w.code === 'AMOUNT_TOO_HIGH')).toBe(true);
    expect(res.suggestedSupplier?.supplierId).toBe('sup_ve');
    expect(res.suggestedSupplier?.supplierName).toBe('Vẻ');
  });

  it('3. Bắt ngay lỗi nhập nhầm đơn 110tr vào Vẻ và gợi ý chuyển sang Đăng', () => {
    const res = evaluateTransactionAnomalies({
      supplierId: 'sup_ve',
      totalAmount: 130000000,
      date: '2026-12-04T08:00:00+07:00',
      items: null,
      mode: 'QUICK',
      note: '',
      profilesMap,
      allProfiles,
      recentTransactions,
    });

    expect(res.hasAnomaly).toBe(true);
    expect(res.warnings.some((w) => w.code === 'AMOUNT_TOO_HIGH')).toBe(true);
    expect(res.suggestedSupplier?.supplierId).toBe('sup_dang');
  });

  it('4. Bắt lỗi trùng đơn cùng ngày cho NCC bình thường chỉ nhập 1 lần/ngày', () => {
    const res = evaluateTransactionAnomalies({
      supplierId: 'sup_mt',
      totalAmount: 20000000,
      date: '2026-11-29T14:00:00+07:00',
      items: [{ productName: 'Bắp bò', quantity: 40 }],
      mode: 'DETAILED',
      note: '',
      profilesMap,
      allProfiles,
      recentTransactions,
    });

    expect(res.hasAnomaly).toBe(true);
    expect(res.warnings.some((w) => w.code === 'DUPLICATE_SAME_DAY')).toBe(true);
  });

  it('5. Bắt lỗi trùng số tiền y hệt giữa 2 NCC khác nhau trong khoảng lệch ±2 ngày (Vẻ 03/12 46tr -> Minh Thuần 04/12 46tr)', () => {
    const res = evaluateTransactionAnomalies({
      supplierId: 'sup_mt',
      totalAmount: 46000000,
      date: '2026-12-04T09:00:00+07:00',
      items: [{ productName: 'Bắp bò', quantity: 80 }],
      mode: 'DETAILED',
      note: '',
      profilesMap,
      allProfiles,
      recentTransactions,
    });

    expect(res.hasAnomaly).toBe(true);
    expect(res.warnings.some((w) => w.code === 'CROSS_SUPPLIER_SAME_AMOUNT')).toBe(true);
  });

  it('6. Bắt lỗi món thịt lạ chưa từng nhập ở Minh Thuần (VD: Bê sữa)', () => {
    const res = evaluateTransactionAnomalies({
      supplierId: 'sup_mt',
      totalAmount: 20000000,
      date: '2026-12-04T09:00:00+07:00',
      items: [{ productName: 'Bê sữa', quantity: 50 }],
      mode: 'DETAILED',
      note: '',
      profilesMap,
      allProfiles,
      recentTransactions,
    });

    expect(res.hasAnomaly).toBe(true);
    expect(res.warnings.some((w) => w.code === 'UNUSUAL_PRODUCT')).toBe(true);
  });

  it('7. Đơn nhập đúng thói quen Minh Thuần hoặc đơn đã đánh dấu [Đã kiểm tra hợp lệ] không báo cảnh báo giả', () => {
    const normalRes = evaluateTransactionAnomalies({
      supplierId: 'sup_mt',
      totalAmount: 20500000,
      date: '2026-12-04T09:00:00+07:00',
      items: [{ productName: 'Bắp bò', quantity: 40 }, { productName: 'Sườn xg', quantity: 55 }],
      mode: 'DETAILED',
      note: '',
      profilesMap,
      allProfiles,
      recentTransactions,
    });
    expect(normalRes.hasAnomaly).toBe(false);

    const confirmedRes = evaluateTransactionAnomalies({
      supplierId: 'sup_mt',
      totalAmount: 49000000,
      date: '2026-12-04T09:00:00+07:00',
      items: null,
      mode: 'QUICK',
      note: `Nhập bổ sung ${CONFIRMED_VALID_TAG}`,
      profilesMap,
      allProfiles,
      recentTransactions,
    });
    expect(confirmedRes.hasAnomaly).toBe(false);
  });

  it('8. Bắt ngay lỗi nhập nhầm 50tr (mức của Vẻ) vào Đăng (~108tr) và gợi ý chuyển sang Vẻ', () => {
    const res = evaluateTransactionAnomalies({
      supplierId: 'sup_dang',
      totalAmount: 50000000,
      date: '2026-12-04T09:00:00+07:00',
      items: null,
      mode: 'QUICK',
      note: '',
      profilesMap,
      allProfiles,
      recentTransactions,
    });

    expect(res.hasAnomaly).toBe(true);
    expect(res.warnings.some((w) => w.code === 'AMOUNT_TOO_LOW')).toBe(true);
    expect(res.suggestedSupplier?.supplierId).toBe('sup_ve');
    expect(res.suggestedSupplier?.supplierName).toBe('Vẻ');
  });
});
