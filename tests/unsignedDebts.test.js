// meat-management-be/tests/unsignedDebts.test.js
// Kiểm thử API lấy danh sách đơn chưa ký nhận và đánh dấu đã ký nhận (tránh lỗi Prisma Unknown field hasSignature trên Transaction)
const request = require('supertest');
const { app } = require('../src/index');
const {
  prisma,
  createTestUser,
  cleanupTestUser,
} = require('./helpers/testHelper');

describe('Luồng Nghiệp Vụ: Báo Cáo & Đánh Dấu Đơn Chưa Ký Nhận (Unsigned Debts)', () => {
  let testUser;
  let authToken;
  let testCustomer;
  let txUnsignedNote;
  let txUnsignedInvoice;
  let txSigned;

  beforeAll(async () => {
    const suffix = Date.now();
    const userRes = await createTestUser('ChuBuon_KyNhan');
    testUser = userRes.user;
    authToken = userRes.token;

    testCustomer = await prisma.customer.create({
      data: {
        userId: testUser.id,
        name: `[TEST]_47_TranThaiTong_${suffix}`,
        phone: `0997${String(suffix).slice(-6)}`,
        requireSignature: true,
        isActive: true,
      },
    });

    // 1. Đơn có ghi chú [Chưa ký nhận]
    txUnsignedNote = await prisma.transaction.create({
      data: {
        userId: testUser.id,
        customerId: testCustomer.id,
        type: 'customer',
        date: new Date('2026-12-07T00:00:00.000Z'),
        totalAmount: 859800,
        note: '[Chưa ký nhận]',
      },
    });

    // 2. Đơn có ảnh hóa đơn TransactionInvoice.hasSignature = false
    txUnsignedInvoice = await prisma.transaction.create({
      data: {
        userId: testUser.id,
        customerId: testCustomer.id,
        type: 'customer',
        date: new Date('2026-12-07T00:00:00.000Z'),
        totalAmount: 500000,
        note: '',
      },
    });
    await prisma.transactionInvoice.create({
      data: {
        userId: testUser.id,
        customerId: testCustomer.id,
        transactionId: txUnsignedInvoice.id,
        date: new Date('2026-12-07T00:00:00.000Z'),
        imageUrl: 'https://example.com/test-unsigned.jpg',
        hasSignature: false,
      },
    });

    // 3. Đơn đã ký nhận -> không được xuất hiện trong danh sách thiếu ký nhận
    txSigned = await prisma.transaction.create({
      data: {
        userId: testUser.id,
        customerId: testCustomer.id,
        type: 'customer',
        date: new Date('2026-12-07T00:00:00.000Z'),
        totalAmount: 300000,
        note: '[Đã ký nhận]',
      },
    });
  });

  afterAll(async () => {
    if (testUser?.id) {
      await cleanupTestUser(testUser.id);
    }
  });

  it('1. GET /api/v1/transactions/unsigned-debts trả về chính xác 2 đơn thiếu ký nhận và loại trừ đơn đã ký', async () => {
    // Act
    const res = await request(app)
      .get('/api/v1/transactions/unsigned-debts')
      .set('Authorization', `Bearer ${authToken}`);

    // Assert
    expect(res.status).toBe(200);
    expect(res.body.success).toBe(true);
    const ids = (res.body.data?.items || []).map((it) => it.id);
    expect(ids).toContain(txUnsignedNote.id);
    expect(ids).toContain(txUnsignedInvoice.id);
    expect(ids).not.toContain(txSigned.id);
    expect(res.body.data.totalCount).toBe(2);
    expect(res.body.data.totalAmount).toBe(1359800);
  });

  it('2. PATCH /api/v1/transactions/:id/mark-signed cập nhật [Đã ký nhận], đồng bộ invoice hasSignature=true và gỡ khỏi danh sách thiếu ký', async () => {
    // Act
    const markRes = await request(app)
      .patch(`/api/v1/transactions/${txUnsignedInvoice.id}/mark-signed`)
      .set('Authorization', `Bearer ${authToken}`);

    // Assert HTTP & DB state
    expect(markRes.status).toBe(200);
    expect(markRes.body.success).toBe(true);

    const updatedTx = await prisma.transaction.findUnique({ where: { id: txUnsignedInvoice.id } });
    expect(updatedTx.note).toContain('[Đã ký nhận]');

    const updatedInv = await prisma.transactionInvoice.findFirst({ where: { transactionId: txUnsignedInvoice.id } });
    expect(updatedInv.hasSignature).toBe(true);

    // Kiểm tra lại danh sách unsigned-debts chỉ còn đúng 1 đơn
    const listRes = await request(app)
      .get('/api/v1/transactions/unsigned-debts')
      .set('Authorization', `Bearer ${authToken}`);
    expect(listRes.status).toBe(200);
    const remainingIds = (listRes.body.data?.items || []).map((it) => it.id);
    expect(remainingIds).toEqual([txUnsignedNote.id]);
  });
});
