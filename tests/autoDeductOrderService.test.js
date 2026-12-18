// meat-management-be/tests/autoDeductOrderService.test.js
// Test THUẦN (KHÔNG import prisma/db): kiểm thử logic trừ trọn ngày gần nhất trước đó trong autoDeductOrderService.js
import { describe, it, expect } from 'vitest';
import autoDeductService from '../src/services/autoDeductOrderService.js';
import { noteIndicatesReturn } from '../../meat-management-fe/src/utils/debtAllocationHelper.js';

const { autoDeductPreviousOrderIfEnabled } = autoDeductService;

// Tạo mock Prisma transaction in-memory để kiểm thử thuần 100% không đụng DB thật
const createMockTx = ({ customers = [], transactions = [], payments = [] }) => {
  const payList = [...payments];

  return {
    _payments: payList,
    customer: {
      findUnique: async ({ where }) => customers.find((c) => c.id === where.id) || null,
    },
    transaction: {
      findFirst: async ({ where }) => {
        const filtered = transactions
          .filter((t) => {
            if (where.userId && t.userId !== where.userId) return false;
            if (where.customerId && t.customerId !== where.customerId) return false;
            if (where.id?.not && t.id === where.id.not) return false;
            if (where.totalAmount?.gt !== undefined && !(Number(t.totalAmount) > where.totalAmount.gt)) return false;
            if (where.date?.lt && !(new Date(t.date) < new Date(where.date.lt))) return false;
            return true;
          })
          .sort((a, b) => new Date(b.date) - new Date(a.date) || new Date(b.createdAt) - new Date(a.createdAt));
        return filtered[0] || null;
      },
      findMany: async ({ where }) => {
        return transactions
          .filter((t) => {
            if (where.userId && t.userId !== where.userId) return false;
            if (where.customerId && t.customerId !== where.customerId) return false;
            if (where.id?.not && t.id === where.id.not) return false;
            if (where.totalAmount?.gt !== undefined && !(Number(t.totalAmount) > where.totalAmount.gt)) return false;
            if (where.date?.gte && !(new Date(t.date) >= new Date(where.date.gte))) return false;
            if (where.date?.lt && !(new Date(t.date) < new Date(where.date.lt))) return false;
            return true;
          })
          .sort((a, b) => new Date(a.date) - new Date(b.date) || new Date(a.createdAt) - new Date(b.createdAt));
      },
      aggregate: async ({ where }) => {
        const matched = transactions.filter((t) => {
          if (where.userId && t.userId !== where.userId) return false;
          if (where.customerId && t.customerId !== where.customerId) return false;
          if (where.id?.not && t.id === where.id.not) return false;
          if (where.date?.lt && !(new Date(t.date) < new Date(where.date.lt))) return false;
          return true;
        });
        const total = matched.reduce((sum, t) => sum + (Number(t.totalAmount) || 0), 0);
        return { _sum: { totalAmount: total } };
      },
    },
    payment: {
      findFirst: async ({ where }) => {
        return (
          payList.find((p) => {
            if (where.customerId && p.customerId !== where.customerId) return false;
            if (where.note?.contains && !(p.note || '').includes(where.note.contains)) return false;
            return true;
          }) || null
        );
      },
      findMany: async ({ where }) => {
        return payList.filter((p) => {
          if (where.customerId && p.customerId !== where.customerId) return false;
          if (where.note?.contains && !(p.note || '').includes(where.note.contains)) return false;
          if (Array.isArray(where.OR)) {
            return where.OR.some((cond) => cond.note?.contains && (p.note || '').includes(cond.note.contains));
          }
          return true;
        });
      },
      aggregate: async ({ where }) => {
        const matched = payList.filter((p) => {
          if (where.customerId && p.customerId !== where.customerId) return false;
          return true;
        });
        const total = matched.reduce((sum, p) => sum + (Number(p.amount) || 0), 0);
        return { _sum: { amount: total } };
      },
      create: async ({ data }) => {
        const created = { id: `pay_${payList.length + 1}`, ...data };
        payList.push(created);
        return created;
      },
    },
  };
};

describe('AutoDeductOrderService (Pure Unit Tests — Trừ trọn ngày gần nhất trước đó)', () => {
  const userId = 'u1';
  const custOn = { id: 'c_huyen', name: 'Huyền đô ngĩa', autoDeductPreviousOrder: true };
  const custOff = { id: 'c_off', name: 'Khách thường', autoDeductPreviousOrder: false };

  it('1. Case thực tế Huyền Đô Nghĩa: ngày 16/12 có 2 đơn (2.012.500 + 4.580.000) -> đơn đầu ngày 17/12 trừ đủ 6.592.500đ, đơn thứ 2 ngày 17/12 không trừ trùng', async () => {
    const mockTx = createMockTx({
      customers: [custOn],
      transactions: [
        // Ngày 15/12 (xa hơn -> KHÔNG được gộp vào đợt trừ ngày 16/12)
        { id: 'tx_15', userId, customerId: custOn.id, date: '2026-12-15T00:00:00.000Z', createdAt: '2026-12-15T10:22:00.000Z', totalAmount: 6686000 },
        // Ngày 16/12 có 2 đơn
        { id: 'tx_16_1', userId, customerId: custOn.id, date: '2026-12-16T00:00:00.000Z', createdAt: '2026-12-16T08:05:00.000Z', totalAmount: 2012500 },
        { id: 'tx_16_2', userId, customerId: custOn.id, date: '2026-12-16T00:00:00.000Z', createdAt: '2026-12-16T08:50:00.000Z', totalAmount: 4580000 },
        // Đơn 1 hôm nay 17/12
        { id: 'tx_17_1', userId, customerId: custOn.id, date: '2026-12-17T00:00:00.000Z', createdAt: '2026-12-17T10:06:00.000Z', totalAmount: 1882500 },
      ],
    });

    // Act 1: Đơn 1 ngày 17/12
    const res1 = await autoDeductPreviousOrderIfEnabled(mockTx, {
      userId,
      createdBy: userId,
      customerId: custOn.id,
      newTransactionId: 'tx_17_1',
      newTransactionDate: '2026-12-17T00:00:00.000Z',
    });

    expect(res1).not.toBeNull();
    expect(res1.payment.amount).toBe(6592500);
    expect(res1.deductedTransactions).toHaveLength(2);
    expect(res1.payment.note).toContain('2 đơn cũ ngày 16/12/2026');
    expect(res1.payment.note).toContain('[autoDeductDate:16/12/2026]');
    // Bảo đảm ghi chú không bị nhận nhầm là phiếu Trả hàng
    expect(noteIndicatesReturn(res1.payment.note)).toBe(false);

    // Act 2: Đơn 2 CÙNG NGÀY 17/12 -> KHÔNG trừ đơn 1 ngày 17/12 và KHÔNG trừ lại ngày 16/12
    const res2 = await autoDeductPreviousOrderIfEnabled(mockTx, {
      userId,
      createdBy: userId,
      customerId: custOn.id,
      newTransactionId: 'tx_17_2',
      newTransactionDate: '2026-12-17T00:00:00.000Z',
    });
    expect(res2).toBeNull();
    expect(mockTx._payments).toHaveLength(1);
  });

  it('2. Tương thích ngược tag cũ [autoDeductTxId:...]: nếu 1 đơn trong ngày 16/12 đã bị trừ trước đó thì chỉ trừ phần đơn còn lại, tuyệt đối không trừ 2 lần', async () => {
    const mockTx = createMockTx({
      customers: [custOn],
      transactions: [
        { id: 'tx_16_1', userId, customerId: custOn.id, date: '2026-12-16T00:00:00.000Z', createdAt: '2026-12-16T08:05:00.000Z', totalAmount: 2012500 },
        { id: 'tx_16_2', userId, customerId: custOn.id, date: '2026-12-16T00:00:00.000Z', createdAt: '2026-12-16T08:50:00.000Z', totalAmount: 4580000 },
      ],
      payments: [
        {
          id: 'pay_legacy',
          customerId: custOn.id,
          amount: 4580000,
          note: 'Tự động trừ đơn cũ ngày 16/12/2026 (gộp vào đơn mới) [autoDeductTxId:tx_16_2]',
        },
      ],
    });

    const res = await autoDeductPreviousOrderIfEnabled(mockTx, {
      userId,
      createdBy: userId,
      customerId: custOn.id,
      newTransactionId: 'tx_17_2',
      newTransactionDate: '2026-12-17T00:00:00.000Z',
    });

    expect(res).not.toBeNull();
    expect(res.payment.amount).toBe(2012500);
    expect(res.deductedTransactions.map((t) => t.id)).toEqual(['tx_16_1']);
  });

  it('3. Ngày gần nhất trước đó chỉ có 1 đơn -> trừ đúng đơn đó và gắn đủ cả tag ngày lẫn tag đơn', async () => {
    const mockTx = createMockTx({
      customers: [custOn],
      transactions: [
        { id: 'tx_15', userId, customerId: custOn.id, date: '2026-12-15T00:00:00.000Z', createdAt: '2026-12-15T10:22:00.000Z', totalAmount: 6686000 },
      ],
    });

    const res = await autoDeductPreviousOrderIfEnabled(mockTx, {
      userId,
      createdBy: userId,
      customerId: custOn.id,
      newTransactionId: 'tx_16',
      newTransactionDate: '2026-12-16T00:00:00.000Z',
    });

    expect(res.payment.amount).toBe(6686000);
    expect(res.payment.note).toContain('[autoDeductDate:15/12/2026]');
    expect(res.payment.note).toContain('[autoDeductTxId:tx_15]');
  });

  it('4. Khách hàng tắt tùy chọn (autoDeductPreviousOrder=false) -> không tạo bất kỳ phiếu trừ nào', async () => {
    const mockTx = createMockTx({
      customers: [custOff],
      transactions: [
        { id: 'tx_16', userId, customerId: custOff.id, date: '2026-12-16T00:00:00.000Z', createdAt: '2026-12-16T08:05:00.000Z', totalAmount: 2000000 },
      ],
    });

    const res = await autoDeductPreviousOrderIfEnabled(mockTx, {
      userId,
      createdBy: userId,
      customerId: custOff.id,
      newTransactionId: 'tx_17',
      newTransactionDate: '2026-12-17T00:00:00.000Z',
    });

    expect(res).toBeNull();
    expect(mockTx._payments).toHaveLength(0);
  });

  it('5. Case thực tế Huyền Đô Nghĩa 18/12: sáng đã bấm thanh toán tay đủ 8.094.500đ cho ngày 17/12 -> chiều tạo đơn 18/12 (7.236.000đ) KHÔNG được tự trừ lại gây âm -859k', async () => {
    const mockTx = createMockTx({
      customers: [{ ...custOn, manualDebt: 0 }],
      transactions: [
        { id: 'tx_17_1', userId, customerId: custOn.id, date: '2026-12-17T00:00:00.000Z', createdAt: '2026-12-17T10:06:38.000Z', totalAmount: 1882500 },
        { id: 'tx_17_2', userId, customerId: custOn.id, date: '2026-12-17T00:00:00.000Z', createdAt: '2026-12-17T10:12:03.000Z', totalAmount: 6212000 },
        { id: 'tx_18_1', userId, customerId: custOn.id, date: '2026-12-18T00:00:00.000Z', createdAt: '2026-12-18T08:07:56.000Z', totalAmount: 7236000 },
      ],
      payments: [
        {
          id: 'pay_manual_17',
          customerId: custOn.id,
          amount: 8094500,
          paidAt: '2026-12-17T23:17:28.000Z',
          note: 'Thanh toán nợ ngày 17/12/2026',
        },
      ],
    });

    const res = await autoDeductPreviousOrderIfEnabled(mockTx, {
      userId,
      createdBy: userId,
      customerId: custOn.id,
      newTransactionId: 'tx_18_1',
      newTransactionDate: '2026-12-18T00:00:00.000Z',
    });

    expect(res).toBeNull();
    expect(mockTx._payments).toHaveLength(1);
  });

  it('6. Khách còn nợ cũ tháng trước nhưng sáng đã bấm thu tay đúng ngày 17/12/2026 -> chiều lên đơn 18/12 KHÔNG trừ trùng ngày 17/12', async () => {
    const mockTx = createMockTx({
      customers: [{ ...custOn, manualDebt: 50000000 }],
      transactions: [
        { id: 'tx_17_1', userId, customerId: custOn.id, date: '2026-12-17T00:00:00.000Z', createdAt: '2026-12-17T10:06:38.000Z', totalAmount: 8094500 },
        { id: 'tx_18_1', userId, customerId: custOn.id, date: '2026-12-18T00:00:00.000Z', createdAt: '2026-12-18T08:07:56.000Z', totalAmount: 7236000 },
      ],
      payments: [
        {
          id: 'pay_manual_17',
          customerId: custOn.id,
          amount: 8094500,
          paidAt: '2026-12-17T23:17:28.000Z',
          note: 'Thanh toán nợ ngày 17/12/2026',
        },
      ],
    });

    const res = await autoDeductPreviousOrderIfEnabled(mockTx, {
      userId,
      createdBy: userId,
      customerId: custOn.id,
      newTransactionId: 'tx_18_1',
      newTransactionDate: '2026-12-18T00:00:00.000Z',
    });

    expect(res).toBeNull();
    expect(mockTx._payments).toHaveLength(1);
  });

  it('7. Sáng khách mới trả trước 1 phần (3.000.000đ trên 8.094.500đ ngày 17/12) -> chiều lên đơn 18/12 chỉ tự trừ phần nợ cũ còn thiếu 5.094.500đ', async () => {
    const mockTx = createMockTx({
      customers: [{ ...custOn, manualDebt: 0 }],
      transactions: [
        { id: 'tx_17_1', userId, customerId: custOn.id, date: '2026-12-17T00:00:00.000Z', createdAt: '2026-12-17T10:06:38.000Z', totalAmount: 8094500 },
        { id: 'tx_18_1', userId, customerId: custOn.id, date: '2026-12-18T00:00:00.000Z', createdAt: '2026-12-18T08:07:56.000Z', totalAmount: 7236000 },
      ],
      payments: [
        {
          id: 'pay_partial_17',
          customerId: custOn.id,
          amount: 3000000,
          paidAt: '2026-12-18T01:00:00.000Z',
          note: 'Khách chuyển khoản trước',
        },
      ],
    });

    const res = await autoDeductPreviousOrderIfEnabled(mockTx, {
      userId,
      createdBy: userId,
      customerId: custOn.id,
      newTransactionId: 'tx_18_1',
      newTransactionDate: '2026-12-18T00:00:00.000Z',
    });

    expect(res).not.toBeNull();
    expect(res.payment.amount).toBe(5094500);
    expect(res.payment.note).toContain('[autoDeductDate:17/12/2026]');
    expect(noteIndicatesReturn(res.payment.note)).toBe(false);
  });
});

