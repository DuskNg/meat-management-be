// meat-management-be/tests/supplierCustomPriceSync.test.js
// Kiểm thử tự động luồng tự lưu giá nhập riêng của Nhà cung cấp (SupplierProductPrice) khi tạo/sửa đơn nhập hàng
const request = require('supertest');
const { app } = require('../src/index');
const {
  prisma,
  createTestUser,
  cleanupTestUser,
} = require('./helpers/testHelper');

describe('Luồng Nghiệp Vụ: Tự Lưu Đơn Giá Mới Cho Nhà Cung Cấp (SupplierProductPrice)', () => {
  let testUser;
  let token;
  let testSupplier;
  let prodBe;
  let prodXach;
  let createdTxId;

  beforeAll(async () => {
    const uniqueSuffix = Date.now().toString().slice(-6);
    const created = await createTestUser(`SupPrice_${uniqueSuffix}`);
    testUser = created.user;
    token = created.token;

    testSupplier = await prisma.supplier.create({
      data: {
        userId: testUser.id,
        createdBy: testUser.id,
        name: `[TEST]_NCC_Be_${uniqueSuffix}`,
      },
    });

    prodBe = await prisma.product.create({
      data: {
        userId: testUser.id,
        name: `[TEST]_Be_${uniqueSuffix}`,
        defaultPrice: 230000,
        costPrice: 190000,
        unit: 'kg',
      },
    });

    prodXach = await prisma.product.create({
      data: {
        userId: testUser.id,
        name: `[TEST]_Xach_${uniqueSuffix}`,
        defaultPrice: 210000,
        costPrice: 170000,
        unit: 'kg',
      },
    });
  });

  afterAll(async () => {
    if (testSupplier?.id) {
      await prisma.supplierTransaction.deleteMany({ where: { supplierId: testSupplier.id } });
      await prisma.supplierProductPrice.deleteMany({ where: { supplierId: testSupplier.id } });
      await prisma.supplier.deleteMany({ where: { id: testSupplier.id } });
    }
    if (testUser?.id) {
      await cleanupTestUser(testUser.id);
    }
  });

  it('1. Tạo đơn nhập hàng chi tiết tự động lưu đơn giá mới vào SupplierProductPrice', async () => {
    // Arrange + Act
    const res = await request(app)
      .post('/api/v1/suppliers/transactions')
      .set('Authorization', `Bearer ${token}`)
      .send({
        supplierId: testSupplier.id,
        totalAmount: 19.4 * 200000 + 3.3 * 180000,
        note: 'Nhập hàng test tự lưu giá NCC',
        items: [
          { productId: prodBe.id, productName: prodBe.name, quantity: 19.4, price: 200000, unit: 'kg', amount: 3880000 },
          { productId: prodXach.id, productName: prodXach.name, quantity: 3.3, price: 180000, unit: 'kg', amount: 594000 },
        ],
      });

    // Assert API + DB
    expect(res.status).toBe(201);
    expect(res.body.success).toBe(true);
    createdTxId = res.body.data.id;

    const savedBePrice = await prisma.supplierProductPrice.findUnique({
      where: { supplierId_productId: { supplierId: testSupplier.id, productId: prodBe.id } },
    });
    const savedXachPrice = await prisma.supplierProductPrice.findUnique({
      where: { supplierId_productId: { supplierId: testSupplier.id, productId: prodXach.id } },
    });

    expect(Number(savedBePrice?.price)).toBe(200000);
    expect(Number(savedXachPrice?.price)).toBe(180000);

    // Kiểm tra API /products?supplierId=... trả về đúng giá nhập mới đã lưu
    const prodRes = await request(app)
      .get(`/api/v1/products?supplierId=${testSupplier.id}`)
      .set('Authorization', `Bearer ${token}`);
    expect(prodRes.status).toBe(200);
    const beItem = prodRes.body.data.find((p) => p.id === prodBe.id);
    expect(Number(beItem?.costPrice)).toBe(200000);
    expect(beItem?.hasCustomPrice).toBe(true);
  });

  it('2. Sửa đơn nhập hàng với đơn giá mới tự động cập nhật SupplierProductPrice', async () => {
    // Arrange + Act: đổi giá Bê từ 200.000 -> 215.000
    const res = await request(app)
      .put(`/api/v1/suppliers/transactions/${createdTxId}`)
      .set('Authorization', `Bearer ${token}`)
      .send({
        totalAmount: 19.4 * 215000 + 3.3 * 180000,
        items: [
          { productId: prodBe.id, productName: prodBe.name, quantity: 19.4, price: 215000, unit: 'kg', amount: 4171000 },
          { productId: prodXach.id, productName: prodXach.name, quantity: 3.3, price: 180000, unit: 'kg', amount: 594000 },
        ],
      });

    // Assert
    expect(res.status).toBe(200);
    const updatedBePrice = await prisma.supplierProductPrice.findUnique({
      where: { supplierId_productId: { supplierId: testSupplier.id, productId: prodBe.id } },
    });
    expect(Number(updatedBePrice?.price)).toBe(215000);
  });

  it('3. Khi updateCustomPrice=false hoặc nhập nhanh (không có items) thì KHÔNG ghi đè giá riêng đã lưu', async () => {
    // Act 1: Sửa với updateCustomPrice: false -> giá Bê phải giữ nguyên 215.000
    const res1 = await request(app)
      .put(`/api/v1/suppliers/transactions/${createdTxId}`)
      .set('Authorization', `Bearer ${token}`)
      .send({
        totalAmount: 19.4 * 199000,
        updateCustomPrice: false,
        items: [
          { productId: prodBe.id, productName: prodBe.name, quantity: 19.4, price: 199000, unit: 'kg', amount: 3860600 },
        ],
      });
    expect(res1.status).toBe(200);

    // Act 2: Tạo đơn nhập nhanh (không có items)
    const res2 = await request(app)
      .post('/api/v1/suppliers/transactions')
      .set('Authorization', `Bearer ${token}`)
      .send({
        supplierId: testSupplier.id,
        totalAmount: 5000000,
        note: 'Nhập nhanh',
      });
    expect(res2.status).toBe(201);

    // Assert DB: giá riêng của Bê vẫn nguyên vẹn 215.000
    const stillBePrice = await prisma.supplierProductPrice.findUnique({
      where: { supplierId_productId: { supplierId: testSupplier.id, productId: prodBe.id } },
    });
    expect(Number(stillBePrice?.price)).toBe(215000);
  });
});
