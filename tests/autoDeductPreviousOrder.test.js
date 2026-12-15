// meat-management-be/tests/autoDeductPreviousOrder.test.js
// Kiểm thử tự động tính năng: Tự động trừ đúng số tiền của 1 đơn gần nhất thuộc ngày trước khi thêm đơn mới
const request = require('supertest');
const { app } = require('../src/index');
const {
  prisma,
  createTestUser,
  cleanupTestUser,
} = require('./helpers/testHelper');

describe('Luồng Nghiệp Vụ: Tự Động Trừ Đơn Cũ Khi Thêm Đơn Mới (autoDeductPreviousOrder)', () => {
  let testUser;
  let token;
  let testProduct;
  let custAutoOn;
  let custAutoMultiPrev;
  let custAutoOff;

  beforeAll(async () => {
    const suffix = Date.now().toString().slice(-6);
    const created = await createTestUser(`AutoDeduct_${suffix}`);
    testUser = created.user;
    token = created.token;

    testProduct = await prisma.product.create({
      data: {
        userId: testUser.id,
        name: `[TEST]_ThitBo_${suffix}`,
        defaultPrice: 200000,
        costPrice: 170000,
        unit: 'kg',
      },
    });

    custAutoOn = await prisma.customer.create({
      data: {
        userId: testUser.id,
        name: `[TEST]_KhachGopDon_${suffix}`,
        autoDeductPreviousOrder: true,
      },
    });

    custAutoMultiPrev = await prisma.customer.create({
      data: {
        userId: testUser.id,
        name: `[TEST]_KhachNhieuDonCu_${suffix}`,
        autoDeductPreviousOrder: true,
      },
    });

    custAutoOff = await prisma.customer.create({
      data: {
        userId: testUser.id,
        name: `[TEST]_KhachThuong_${suffix}`,
        autoDeductPreviousOrder: false,
      },
    });
  });

  afterAll(async () => {
    if (testUser?.id) {
      await cleanupTestUser(testUser.id);
    }
  });

  // Helper tính công nợ ròng trực tiếp trong DB
  const getNetDebtInDb = async (customerId) => {
    const [txAgg, payAgg] = await Promise.all([
      prisma.transaction.aggregate({
        where: { userId: testUser.id, customerId },
        _sum: { totalAmount: true },
      }),
      prisma.payment.aggregate({
        where: { customerId },
        _sum: { amount: true },
      }),
    ]);
    return Number(txAgg._sum.totalAmount || 0) - Number(payAgg._sum.amount || 0);
  };

  it('1. Thêm đơn hôm sau tự động trừ đúng 1 đơn hôm trước, và thêm đơn thứ 2 CÙNG NGÀY không trừ đơn cùng ngày & không trừ trùng', async () => {
    // Arrange: Tạo đơn ngày 12/12/2026 trị giá 2.000.000đ (10kg x 200k)
    const resDay1 = await request(app)
      .post('/api/v1/transactions')
      .set('Authorization', `Bearer ${token}`)
      .send({
        customerId: custAutoOn.id,
        date: '2026-12-12T03:00:00.000Z', // 10:00 giờ VN ngày 12/12
        items: [{ productId: testProduct.id, quantity: 10, price: 200000 }],
      });
    expect(resDay1.status).toBe(201);
    expect(await getNetDebtInDb(custAutoOn.id)).toBe(2000000);

    // Act 1: Tạo đơn mới ngày 13/12/2026 trị giá 5.000.000đ (đã gộp 2tr hôm trước + 3tr hôm nay)
    const resDay2First = await request(app)
      .post('/api/v1/transactions')
      .set('Authorization', `Bearer ${token}`)
      .send({
        customerId: custAutoOn.id,
        date: '2026-12-13T02:00:00.000Z', // 09:00 giờ VN ngày 13/12
        items: [{ productId: testProduct.id, quantity: 25, price: 200000 }],
      });
    expect(resDay2First.status).toBe(201);

    // Assert 1: Tự tạo 1 phiếu trừ 2.000.000đ, lịch sử đơn ngày 12/12 vẫn còn nguyên, tổng dư nợ = 5.000.000đ
    const paymentsAfterFirst = await prisma.payment.findMany({
      where: { customerId: custAutoOn.id },
    });
    expect(paymentsAfterFirst).toHaveLength(1);
    expect(Number(paymentsAfterFirst[0].amount)).toBe(2000000);
    expect(await getNetDebtInDb(custAutoOn.id)).toBe(5000000);

    // Act 2: Tạo ĐƠN THỨ 2 TRONG CÙNG NGÀY 13/12/2026 trị giá 1.400.000đ (7kg x 200k)
    const resDay2Second = await request(app)
      .post('/api/v1/transactions')
      .set('Authorization', `Bearer ${token}`)
      .send({
        customerId: custAutoOn.id,
        date: '2026-12-13T08:00:00.000Z', // 15:00 giờ VN ngày 13/12
        items: [{ productId: testProduct.id, quantity: 7, price: 200000 }],
      });
    expect(resDay2Second.status).toBe(201);

    // Assert 2: KHÔNG trừ đơn 5tr cùng ngày và KHÔNG trừ lại đơn 2tr ngày 12/12 -> vẫn chỉ có 1 payment 2tr, nợ = 6.400.000đ
    const paymentsAfterSecond = await prisma.payment.findMany({
      where: { customerId: custAutoOn.id },
    });
    expect(paymentsAfterSecond).toHaveLength(1);
    expect(await getNetDebtInDb(custAutoOn.id)).toBe(6400000);
  });

  it('2. Nếu có 2 đơn cũ ở 2 ngày trước khác nhau thì CHỈ trừ đúng 1 đơn cũ gần nhất', async () => {
    // Arrange: Tạo trực tiếp 2 đơn cũ ngày 10/12 (1tr) và 12/12 (2tr)
    await prisma.transaction.create({
      data: {
        userId: testUser.id,
        customerId: custAutoMultiPrev.id,
        date: new Date('2026-12-10T03:00:00.000Z'),
        totalAmount: 1000000,
      },
    });
    await prisma.transaction.create({
      data: {
        userId: testUser.id,
        customerId: custAutoMultiPrev.id,
        date: new Date('2026-12-12T03:00:00.000Z'),
        totalAmount: 2000000,
      },
    });

    // Act: Tạo đơn mới ngày 13/12 trị giá 5.000.000đ
    const res = await request(app)
      .post('/api/v1/transactions')
      .set('Authorization', `Bearer ${token}`)
      .send({
        customerId: custAutoMultiPrev.id,
        date: '2026-12-13T03:00:00.000Z',
        items: [{ productId: testProduct.id, quantity: 25, price: 200000 }],
      });
    expect(res.status).toBe(201);

    // Assert: Chỉ trừ 2.000.000đ (đơn ngày 12/12), không trừ đơn 1.000.000đ ngày 10/12 -> nợ = 1tr + 2tr + 5tr - 2tr = 6tr
    const payments = await prisma.payment.findMany({
      where: { customerId: custAutoMultiPrev.id },
    });
    expect(payments).toHaveLength(1);
    expect(Number(payments[0].amount)).toBe(2000000);
    expect(await getNetDebtInDb(custAutoMultiPrev.id)).toBe(6000000);
  });

  it('3. Khách hàng KHÔNG bật tùy chọn (mặc định false) thì KHÔNG tự động trừ đơn cũ', async () => {
    await request(app)
      .post('/api/v1/transactions')
      .set('Authorization', `Bearer ${token}`)
      .send({
        customerId: custAutoOff.id,
        date: '2026-12-12T03:00:00.000Z',
        items: [{ productId: testProduct.id, quantity: 10, price: 200000 }],
      });

    await request(app)
      .post('/api/v1/transactions')
      .set('Authorization', `Bearer ${token}`)
      .send({
        customerId: custAutoOff.id,
        date: '2026-12-13T03:00:00.000Z',
        items: [{ productId: testProduct.id, quantity: 15, price: 200000 }],
      });

    const payments = await prisma.payment.findMany({
      where: { customerId: custAutoOff.id },
    });
    expect(payments).toHaveLength(0);
    expect(await getNetDebtInDb(custAutoOff.id)).toBe(5000000);
  });

  it('4. API PUT /api/v1/customers/:id bật/tắt thành công tùy chọn autoDeductPreviousOrder', async () => {
    const resOn = await request(app)
      .put(`/api/v1/customers/${custAutoOff.id}`)
      .set('Authorization', `Bearer ${token}`)
      .send({ name: custAutoOff.name, autoDeductPreviousOrder: true });
    expect(resOn.status).toBe(200);
    expect(resOn.body.data.autoDeductPreviousOrder).toBe(true);

    const resOff = await request(app)
      .put(`/api/v1/customers/${custAutoOff.id}`)
      .set('Authorization', `Bearer ${token}`)
      .send({ name: custAutoOff.name, autoDeductPreviousOrder: false });
    expect(resOff.status).toBe(200);
    expect(resOff.body.data.autoDeductPreviousOrder).toBe(false);
  });
});
