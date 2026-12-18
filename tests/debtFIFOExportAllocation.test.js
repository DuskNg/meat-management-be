// meat-management-be/tests/debtFIFOExportAllocation.test.js
import { describe, it, expect } from 'vitest';
import {
  allocateDebtFIFO,
  buildExportDayGroupsWithFIFO,
  toDateKey,
  isReturnPayment,
} from '../../meat-management-fe/src/utils/debtAllocationHelper.js';
import { buildInvoiceRows } from '../../meat-management-fe/src/utils/portalInvoiceCanvas.js';

describe('Luồng Nghiệp Vụ: Đồng Bộ Phân Bổ Nợ FIFO Cho Module Xuất File & Ảnh Công Nợ', () => {
  it('1. Trả nợ dồn: Tiền trả ở tháng mới được cấn trừ dồn về các ngày/tháng cũ còn thiếu, KHÔNG trừ lẹm vào tháng mới', () => {
    // Giả lập lịch sử giao dịch:
    // - Ngày 15/07: Khách mua 50.000.000đ tiền thịt
    // - Ngày 01/08: Khách mua 30.000.000đ tiền thịt
    // - Ngày 05/08: Khách thanh toán 50.000.000đ (trả dồn nợ cũ)
    const transactions = [
      {
        id: 'trans_jul_15',
        date: '2026-07-15T08:00:00.000Z',
        totalAmount: 50000000,
        items: [{ productName: 'Thịt ba chỉ', quantity: 250, price: 200000, amount: 50000000 }],
      },
      {
        id: 'trans_aug_01',
        date: '2026-08-01T08:00:00.000Z',
        totalAmount: 30000000,
        items: [{ productName: 'Sườn non', quantity: 150, price: 200000, amount: 30000000 }],
      },
    ];

    const payments = [
      {
        id: 'pay_aug_05',
        paidAt: '2026-08-05T10:00:00.000Z',
        amount: 50000000,
        note: null, // Thu nợ chung, không ghi chú tháng cụ thể
      },
    ];

    // Kiểm tra thuật toán allocateDebtFIFO
    const { remainingDebtMap, remainingPayMap, transAllocations } = allocateDebtFIFO(transactions, payments);

    // Khoản nợ ngày 15/07 phải được trả sạch (= 0)
    expect(remainingDebtMap['trans_jul_15']).toBe(0);
    // Khoản nợ ngày 01/08 chưa được trả, vẫn còn nguyên 30.000.000đ
    expect(remainingDebtMap['trans_aug_01']).toBe(30000000);
    // Khoản thanh toán 50.000.000đ đã được dùng hết để trả cho đơn 15/07
    expect(remainingPayMap['pay_aug_05']).toBe(0);
    expect(transAllocations['trans_jul_15']).toHaveLength(1);
    expect(transAllocations['trans_jul_15'][0].amount).toBe(50000000);

    // KHI XUẤT FILE THÁNG 8 (01/08/2026 - 31/08/2026):
    const fromDAug = new Date(2026, 7, 1, 0, 0, 0, 0); // Tháng 8 (index 7)
    const toDAug = new Date(2026, 7, 31, 23, 59, 59, 999);
    const exportAug = buildExportDayGroupsWithFIFO({
      transList: transactions,
      payList: payments,
      fromD: fromDAug,
      toD: toDAug,
      monthStr: '08/2026',
    });

    // Tháng 8 chỉ có 30.000.000đ tiền thịt, ĐÃ TRẢ PHẢI LÀ 0đ, CÒN NỢ 30.000.000đ
    // Tuyệt đối không được lấy 50.000.000đ của tháng 7 trừ vào tháng 8!
    expect(exportAug.totalMeatAmount).toBe(30000000);
    expect(exportAug.totalPaymentAmount).toBe(0);
    expect(exportAug.finalDebt).toBe(30000000);
    expect(exportAug.wholeMonthDebt).toBe(30000000);

    // KHI XUẤT FILE THÁNG 7 (01/07/2026 - 31/07/2026):
    const fromDJul = new Date(2026, 6, 1, 0, 0, 0, 0); // Tháng 7 (index 6)
    const toDJul = new Date(2026, 6, 31, 23, 59, 59, 999);
    const exportJul = buildExportDayGroupsWithFIFO({
      transList: transactions,
      payList: payments,
      fromD: fromDJul,
      toD: toDJul,
      monthStr: '07/2026',
    });

    // Tháng 7 có 50.000.000đ tiền thịt, và đã được trả sạch 50.000.000đ -> Còn nợ 0đ
    expect(exportJul.totalMeatAmount).toBe(50000000);
    expect(exportJul.totalPaymentAmount).toBe(50000000);
    expect(exportJul.finalDebt).toBe(0);
    expect(exportJul.wholeMonthDebt).toBe(0);
    // Bảng kê hàng ngày không bị chèn các dòng ĐÃ THU lặp lại
    expect(exportJul.sortedDays.every(d => d.entries.every(e => e.type !== 'PAYMENT'))).toBe(true);
    // Bảng thanh toán mở ngoặc ghi rõ ngày thu nợ (đã bỏ chữ Khoản thu ngày)
    expect(exportJul.paymentSummaryText).toBe('05/08');
  });

  it('2. Trả nợ vượt số dư nợ cũ (trả dư/cuốn chiếu sang tháng mới): Khoản dôi ra được trừ tiếp cho tháng mới', () => {
    // Tháng 7 nợ 50tr, Tháng 8 nợ 30tr
    // Ngày 05/08 khách trả 70.000.000đ
    // -> 50tr dồn trả sạch Tháng 7, 20tr còn lại khấu trừ tiếp cho Tháng 8
    const transactions = [
      {
        id: 't_jul',
        date: '2026-07-20T08:00:00.000Z',
        totalAmount: 50000000,
        items: [{ productName: 'Thịt heo', quantity: 200, price: 250000, amount: 50000000 }],
      },
      {
        id: 't_aug',
        date: '2026-08-02T08:00:00.000Z',
        totalAmount: 30000000,
        items: [{ productName: 'Thịt bò', quantity: 100, price: 300000, amount: 30000000 }],
      },
    ];

    const payments = [
      {
        id: 'p_aug_70m',
        paidAt: '2026-08-05T09:00:00.000Z',
        amount: 70000000,
        note: '',
      },
    ];

    const fromDAug = new Date(2026, 7, 1, 0, 0, 0, 0);
    const toDAug = new Date(2026, 7, 31, 23, 59, 59, 999);
    const exportAug = buildExportDayGroupsWithFIFO({
      transList: transactions,
      payList: payments,
      fromD: fromDAug,
      toD: toDAug,
      monthStr: '08/2026',
    });

    // Tháng 8: Tiền thịt 30tr, nhận phần dư 20tr từ đợt trả 70tr -> Còn nợ 10tr
    expect(exportAug.totalMeatAmount).toBe(30000000);
    expect(exportAug.totalPaymentAmount).toBe(20000000);
    expect(exportAug.finalDebt).toBe(10000000);
  });

  it('3. Ưu tiên thanh toán có ghi chú đích danh tháng/ngày cụ thể trước FIFO chung', () => {
    const transactions = [
      {
        id: 't_day1',
        date: '2026-08-01T08:00:00.000Z',
        totalAmount: 5000000,
      },
      {
        id: 't_day2',
        date: '2026-08-02T08:00:00.000Z',
        totalAmount: 5000000,
      },
    ];

    const payments = [
      // Khách chuyển trả đích danh cho đơn ngày 02/08
      {
        id: 'p_for_day2',
        paidAt: '2026-08-03T10:00:00.000Z',
        amount: 5000000,
        note: 'Thanh toán nợ ngày 02/08/2026',
      },
    ];

    const { remainingDebtMap } = allocateDebtFIFO(transactions, payments);
    // Đơn ngày 02/08 phải được trả hết vì khớp đích danh
    expect(remainingDebtMap['t_day2']).toBe(0);
    // Đơn ngày 01/08 vẫn còn nợ
    expect(remainingDebtMap['t_day1']).toBe(5000000);
  });

  it('4. Không cộng dồn các đợt thanh toán trong cùng một ngày: Liệt kê riêng từng đợt tiền và bỏ chữ ngày', () => {
    const transactions = [
      {
        id: 'trans_oct_31',
        date: '2026-10-31T08:00:00.000Z',
        totalAmount: 100000000,
        items: [{ productName: 'Thịt bò', quantity: 400, price: 250000, amount: 100000000 }],
      },
    ];

    // Cùng ngày 31/10 có 2 khoản thanh toán riêng biệt
    const payments = [
      {
        id: 'pay_oct_31_1',
        paidAt: '2026-10-31T10:00:00.000Z',
        amount: 50000000,
      },
      {
        id: 'pay_oct_31_2',
        paidAt: '2026-10-31T15:30:00.000Z',
        amount: 26407000,
      },
    ];

    const fromD = new Date(2026, 9, 1, 0, 0, 0, 0); // Tháng 10
    const toD = new Date(2026, 9, 31, 23, 59, 59, 999);
    const exportResult = buildExportDayGroupsWithFIFO({
      transList: transactions,
      payList: payments,
      fromD,
      toD,
      monthStr: '10/2026',
    });

    // Tổng thanh toán vẫn là 76.407.000đ
    expect(exportResult.totalPaymentAmount).toBe(76407000);

    // Nhưng paymentBreakdown phải tách thành 2 mục riêng biệt, KHÔNG bị gom dồn thành 1 dòng 76.407.000đ
    expect(exportResult.paymentBreakdown).toHaveLength(2);
    expect(exportResult.paymentBreakdown[0].amount).toBe(50000000);
    expect(exportResult.paymentBreakdown[0].displayDate).toBe('31/10');
    expect(exportResult.paymentBreakdown[1].amount).toBe(26407000);
    expect(exportResult.paymentBreakdown[1].displayDate).toBe('31/10');
  });

  it('5. Thu nợ gộp nhóm [Gia hưng] chia tỷ lệ 2 quán (13.784.192 + 16.215.808 = 30tr) -> gom gọn 1 dòng 18/12/2026, không gắn nhãn giả 2 ngày', () => {
    // Arrange: Mô phỏng đúng dữ liệu thật chuỗi Gia Hưng (cs1 + cs2) lọc 01/10 - 31/12/2026
    const transactions = [
      { id: 't_oct_01', date: '2026-10-01T08:00:00.000Z', totalAmount: 20000000, items: [{ product: { name: 'Tái (bò)' }, quantity: 80, price: 250000, amount: 20000000 }] },
      { id: 't_oct_21', date: '2026-10-21T08:00:00.000Z', totalAmount: 20000000, items: [{ product: { name: 'Bắp bò' }, quantity: 80, price: 250000, amount: 20000000 }] },
      { id: 't_dec_18', date: '2026-12-18T08:00:00.000Z', totalAmount: 10614500, items: [{ product: { name: 'Tiền hàng' }, quantity: 1, price: 10614500, amount: 10614500 }] },
    ];
    const payments = [
      {
        id: 'p_gh_cs1',
        paidAt: '2026-12-17T17:00:00.000Z', // 00:00 ngày 18/12/2026 giờ VN
        amount: 13784192,
        note: 'Thu nợ gộp nhóm [Gia hưng] - Tổng tiền đợt này 30.000.000 đ ngày 18/12/2026',
      },
      {
        id: 'p_gh_cs2',
        paidAt: '2026-12-17T17:00:00.000Z',
        amount: 16215808,
        note: 'Thu nợ gộp nhóm [Gia hưng] - Tổng tiền đợt này 30.000.000 đ ngày 18/12/2026',
      },
    ];

    // Act
    const result = buildInvoiceRows(transactions, payments, '01/10/2026', '31/12/2026');

    // Assert
    expect(result.totals.totalMeat).toBe(50614500);
    expect(result.totals.totalPaid).toBe(30000000);
    expect(result.totals.finalDebt).toBe(20614500);
    expect(result.totals.paidDetails).toHaveLength(1);
    expect(result.totals.paidDetails[0].amount).toBe(30000000);
    expect(result.totals.paidDetails[0].label).toBe('18/12/2026');
    expect(result.totals.paidDetails[0].subItems).toEqual([]);
  });
});
