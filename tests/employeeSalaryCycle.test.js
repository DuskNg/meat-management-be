// meat-management-be/tests/employeeSalaryCycle.test.js
// Kiểm thử logic thông báo đến kỳ lương định kỳ (tính theo đầu tháng hiện tại, ví dụ 10 ngày/lần) và API GET /api/v1/employees/salary-cycle-due
const request = require('supertest');
const { app } = require('../src/index');
const { evaluateEmployeeSalaryCycle } = require('../src/controllers/employee');
const {
  prisma,
  createTestUser,
  cleanupTestUser,
} = require('./helpers/testHelper');

describe('Luồng Nghiệp Vụ: Thông Báo Đến Kỳ Lương Định Kỳ (10 Ngày / Lần Theo Đầu Tháng)', () => {
  describe('1. Kiểm thử hàm thuần evaluateEmployeeSalaryCycle', () => {
    it('NV vào từ tháng trước (10/10), hôm nay 08/12, chu kỳ 10 ngày -> Tính từ đầu tháng 01/12 - 10/12 (Còn 2 ngày, KHÔNG báo quá hạn từ 10/10)', () => {
      // Arrange
      const emp = { startDate: new Date('2026-10-10T00:00:00+07:00'), salaryCycleDays: 10 };
      const now = new Date('2026-12-08T11:57:00+07:00');

      // Act
      const res = evaluateEmployeeSalaryCycle(emp, null, now);

      // Assert
      expect(res.isDue).toBe(false);
      expect(res.isOverdue).toBe(false);
      expect(res.daysRemaining).toBe(2);
      expect(res.periodFromDisplay).toBe('01/12/2026');
      expect(res.periodToDisplay).toBe('10/12/2026');
    });

    it('NV vào từ tháng trước (10/10), đúng ngày 10/12 -> Báo Đến kỳ hôm nay (daysRemaining = 0)', () => {
      // Arrange
      const emp = { startDate: new Date('2026-10-10T00:00:00+07:00'), salaryCycleDays: 10 };
      const now = new Date('2026-12-10T10:00:00+07:00');

      // Act
      const res = evaluateEmployeeSalaryCycle(emp, null, now);

      // Assert
      expect(res.isDue).toBe(true);
      expect(res.isOverdue).toBe(false);
      expect(res.daysRemaining).toBe(0);
      expect(res.periodFromDisplay).toBe('01/12/2026');
      expect(res.periodToDisplay).toBe('10/12/2026');
    });

    it('NV chưa trả kỳ đầu tháng, đến 13/12 -> Báo Quá hạn 3 ngày (daysRemaining = -3)', () => {
      // Arrange
      const emp = { startDate: new Date('2026-10-10T00:00:00+07:00'), salaryCycleDays: 10 };
      const now = new Date('2026-12-13T09:00:00+07:00');

      // Act
      const res = evaluateEmployeeSalaryCycle(emp, null, now);

      // Assert
      expect(res.isDue).toBe(true);
      expect(res.isOverdue).toBe(true);
      expect(res.overdueDays).toBe(3);
      expect(res.daysRemaining).toBe(-3);
    });

    it('Sau khi trả lương đến 10/12 -> Kỳ tiếp theo tự nhảy sang 11/12 - 20/12 và tự tắt báo', () => {
      // Arrange
      const emp = { startDate: new Date('2026-10-10T00:00:00+07:00'), salaryCycleDays: 10 };
      const latestPaid = { toDate: new Date('2026-12-10T00:00:00+07:00'), paidAt: new Date('2026-12-10T18:00:00+07:00') };
      const now = new Date('2026-12-12T10:00:00+07:00');

      // Act
      const res = evaluateEmployeeSalaryCycle(emp, latestPaid, now);

      // Assert
      expect(res.isDue).toBe(false);
      expect(res.isOverdue).toBe(false);
      expect(res.daysRemaining).toBe(8);
      expect(res.periodFromDisplay).toBe('11/12/2026');
      expect(res.periodToDisplay).toBe('20/12/2026');
    });

    it('NV mới vào giữa tháng hiện tại (05/12), chu kỳ 10 ngày -> Tính kỳ đầu 05/12 - 14/12', () => {
      // Arrange
      const emp = { startDate: new Date('2026-12-05T00:00:00+07:00'), salaryCycleDays: 10 };
      const now = new Date('2026-12-08T10:00:00+07:00');

      // Act
      const res = evaluateEmployeeSalaryCycle(emp, null, now);

      // Assert
      expect(res.isDue).toBe(false);
      expect(res.daysRemaining).toBe(6);
      expect(res.periodFromDisplay).toBe('05/12/2026');
      expect(res.periodToDisplay).toBe('14/12/2026');
    });

    it('Nhân viên trả theo tháng (salaryCycleDays = null) -> Trả về null', () => {
      const emp = { startDate: new Date('2026-10-10T00:00:00+07:00'), salaryCycleDays: null };
      expect(evaluateEmployeeSalaryCycle(emp, null, new Date('2026-12-15T10:00:00+07:00'))).toBeNull();
    });
  });

  describe('2. Kiểm thử tích hợp API /api/v1/employees/salary-cycle-due', () => {
    let testUser;
    let authToken;
    let empDue;
    let empNotDue;
    let empMonthly;

    beforeAll(async () => {
      const userRes = await createTestUser('ChuBuon_KyLuongDauThang');
      testUser = userRes.user;
      authToken = userRes.token;
      await prisma.user.update({
        where: { id: testUser.id },
        data: { canManageEmployees: true },
      });

      const now = new Date();
      const todayDayVN = new Date(now.getTime() + 7 * 60 * 60 * 1000).getUTCDate();
      // Chọn chu kỳ nhỏ hơn hoặc bằng ngày hiện tại trong tháng để đảm bảo empDue luôn đến kỳ bất kể test chạy ngày nào
      const dueCycleDays = Math.max(1, Math.min(todayDayVN, 5));
      const notDueCycleDays = Math.min(31, todayDayVN + 5);

      const twoMonthsAgo = new Date(now.getTime() - 60 * 24 * 60 * 60 * 1000);

      // NV 1: Chu kỳ <= ngày hiện tại trong tháng -> Đang đến kỳ / quá hạn
      const res1 = await request(app)
        .post('/api/v1/employees')
        .set('Authorization', `Bearer ${authToken}`)
        .send({
          name: '[TEST]_NV_DenKy',
          baseSalary: 9000000,
          startDate: twoMonthsAgo.toISOString(),
          salaryCycleDays: dueCycleDays,
        });
      empDue = res1.body.data;

      // NV 2: Chu kỳ > ngày hiện tại trong tháng -> Chưa đến kỳ
      const res2 = await request(app)
        .post('/api/v1/employees')
        .set('Authorization', `Bearer ${authToken}`)
        .send({
          name: '[TEST]_NV_ChuaDenKy',
          baseSalary: 9000000,
          startDate: twoMonthsAgo.toISOString(),
          salaryCycleDays: notDueCycleDays,
        });
      empNotDue = res2.body.data;

      // NV 3: Trả theo tháng (salaryCycleDays = null)
      const res3 = await request(app)
        .post('/api/v1/employees')
        .set('Authorization', `Bearer ${authToken}`)
        .send({
          name: '[TEST]_NV_TheoThang',
          baseSalary: 9000000,
          startDate: twoMonthsAgo.toISOString(),
          salaryCycleDays: null,
        });
      empMonthly = res3.body.data;
    });

    afterAll(async () => {
      if (testUser?.id) {
        await cleanupTestUser(testUser.id);
      }
    });

    it('GET /api/v1/employees/salary-cycle-due trả đúng NV đến kỳ tính từ đầu tháng và tự tắt sau khi đã trả lương', async () => {
      // Act 1: Trước khi trả lương
      const resBefore = await request(app)
        .get('/api/v1/employees/salary-cycle-due')
        .set('Authorization', `Bearer ${authToken}`);

      // Assert 1
      expect(resBefore.status).toBe(200);
      expect(resBefore.body.success).toBe(true);
      const idsBefore = (resBefore.body.data?.items || []).map((it) => it.employeeId);
      expect(idsBefore).toContain(empDue.id);
      expect(idsBefore).not.toContain(empNotDue.id);
      expect(idsBefore).not.toContain(empMonthly.id);

      // Act 2: Ghi nhận đã trả lương đến hôm nay cho empDue
      const today = new Date();
      const monthKey = `${String(today.getMonth() + 1).padStart(2, '0')}/${today.getFullYear()}`;
      await prisma.salaryPayment.create({
        data: {
          employeeId: empDue.id,
          monthKey,
          baseSalary: 9000000,
          workingDays: empDue.salaryCycleDays,
          advancesDeducted: 0,
          finalAmount: 1500000,
          fromDate: new Date(today.getFullYear(), today.getMonth(), 1),
          toDate: today,
          status: 'PAID',
          paidAt: today,
          note: '[TEST] Trả lương kỳ định kỳ',
        },
      });

      const resAfter = await request(app)
        .get('/api/v1/employees/salary-cycle-due')
        .set('Authorization', `Bearer ${authToken}`);

      // Assert 2: Tự động hết báo ngay lập tức
      expect(resAfter.status).toBe(200);
      expect(resAfter.body.data.totalDueCount).toBe(0);
      expect(resAfter.body.data.items).toEqual([]);
    });
  });
});
