// meat-management-be/src/controllers/employee.js
const prisma = require('../utils/db');
const jwt = require('jsonwebtoken');
const { BadRequestError, NotFoundError } = require('../utils/errors');
const { logActivity } = require('../utils/activityLogger');

const PORTAL_SESSION_SECRET = process.env.JWT_PORTAL_SECRET || process.env.JWT_ACCESS_SECRET || 'meat_manager_portal_secret_key_2026';

// Helper chuẩn hóa một ngày bất kỳ sang mốc 00:00:00 UTC của ngày lịch Việt Nam (UTC+7)
const toVNDateOnlyUTC = (dateInput) => {
  if (!dateInput) return null;
  const d = new Date(dateInput);
  if (isNaN(d.getTime())) return null;
  const vn = new Date(d.getTime() + 7 * 60 * 60 * 1000);
  return new Date(Date.UTC(vn.getUTCFullYear(), vn.getUTCMonth(), vn.getUTCDate()));
};

const addCalendarDaysUTC = (utcMidnightDate, days) => {
  return new Date(utcMidnightDate.getTime() + days * 24 * 60 * 60 * 1000);
};

const formatDateDMYFromUTC = (utcMidnightDate) => {
  if (!utcMidnightDate) return '';
  const dd = String(utcMidnightDate.getUTCDate()).padStart(2, '0');
  const mm = String(utcMidnightDate.getUTCMonth() + 1).padStart(2, '0');
  const yyyy = utcMidnightDate.getUTCFullYear();
  return `${dd}/${mm}/${yyyy}`;
};

const formatDateISOFromUTC = (utcMidnightDate) => {
  if (!utcMidnightDate) return '';
  const dd = String(utcMidnightDate.getUTCDate()).padStart(2, '0');
  const mm = String(utcMidnightDate.getUTCMonth() + 1).padStart(2, '0');
  const yyyy = utcMidnightDate.getUTCFullYear();
  return `${yyyy}-${mm}-${dd}`;
};

// Helper chuẩn hóa giá trị chu kỳ trả lương theo ngày (null = theo tháng, 1..31 = định kỳ theo số ngày)
const parseSalaryCycleDays = (rawVal) => {
  if (rawVal === undefined) return undefined;
  if (rawVal === null || rawVal === '' || rawVal === 0 || rawVal === '0') return null;
  const num = parseInt(rawVal, 10);
  if (!Number.isFinite(num) || num < 1 || num > 31) {
    throw new BadRequestError('Chu kỳ trả lương theo ngày phải là số nguyên từ 1 đến 31 ngày.');
  }
  return num;
};

/**
 * Tính toán trạng thái kỳ lương định kỳ (ví dụ 10 ngày/lần) cho một nhân viên trong THÁNG HIỆN TẠI.
 * - Mốc gốc luôn bắt đầu từ ngày đầu tháng hiện tại (01/MM/YYYY);
 *   chỉ lấy startDate nếu nhân viên mới vào làm giữa tháng hiện tại (startDate > đầu tháng).
 * - Nếu trong tháng hiện tại đã có lượt trả lương (status = PAID, toDate/paidAt >= đầu tháng):
 *   kỳ tiếp theo bắt đầu từ ngày kế tiếp sau lượt trả gần nhất.
 * - Ví dụ: NV vào làm từ 10/10, đang ở tháng 12 (chưa trả trong T12), chu kỳ 10 ngày:
 *   => Kỳ 1 là 01/12 -> 10/12 (hôm nay 08/12 => Còn 2 ngày, đúng 10/12 => Đến kỳ hôm nay).
 *   Sau khi trả xong đến 10/12 => Kỳ 2 tự nhảy sang 11/12 -> 20/12 và tự động tắt báo!
 */
const evaluateEmployeeSalaryCycle = (emp, latestPaidPayment = null, nowDate = new Date()) => {
  const cycleDays = Number(emp?.salaryCycleDays || 0);
  if (!Number.isFinite(cycleDays) || cycleDays <= 0) return null;

  const todayVN = toVNDateOnlyUTC(nowDate);
  if (!todayVN) return null;

  const curYear = todayVN.getUTCFullYear();
  const curMonth = todayVN.getUTCMonth(); // 0-indexed
  const monthStartUTC = new Date(Date.UTC(curYear, curMonth, 1));
  const monthEndUTC = new Date(Date.UTC(curYear, curMonth + 1, 0));

  // Mốc bắt đầu của tháng hiện tại: đầu tháng (01/MM), hoặc startDate nếu NV mới vào giữa tháng hiện tại
  const startDateUTC = toVNDateOnlyUTC(emp.startDate);
  let periodStartUTC = monthStartUTC;
  if (startDateUTC && startDateUTC.getTime() > monthStartUTC.getTime()) {
    periodStartUTC = startDateUTC;
  }

  let lastPaidToUTC = null;
  if (latestPaidPayment) {
    lastPaidToUTC = toVNDateOnlyUTC(latestPaidPayment.toDate || latestPaidPayment.paidAt || latestPaidPayment.createdAt);
    // Chỉ dịch mốc kỳ nếu lượt trả gần nhất đã trả tới một ngày trong (hoặc sau) tháng hiện tại
    if (lastPaidToUTC && lastPaidToUTC.getTime() >= periodStartUTC.getTime()) {
      periodStartUTC = addCalendarDaysUTC(lastPaidToUTC, 1);
    }
  }

  // Tính ngày đến kỳ = periodStart + (cycleDays - 1), kẹp không vượt quá ngày cuối tháng nếu periodStart nằm trong tháng hiện tại
  let nextDueUTC = addCalendarDaysUTC(periodStartUTC, cycleDays - 1);
  if (periodStartUTC.getTime() <= monthEndUTC.getTime() && nextDueUTC.getTime() > monthEndUTC.getTime()) {
    nextDueUTC = monthEndUTC;
  }

  const daysRemaining = Math.round((nextDueUTC.getTime() - todayVN.getTime()) / (24 * 60 * 60 * 1000));
  const isDue = daysRemaining <= 0;
  const isOverdue = daysRemaining < 0;
  const overdueDays = isOverdue ? Math.abs(daysRemaining) : 0;

  return {
    salaryCycleDays: cycleDays,
    periodFromDate: formatDateISOFromUTC(periodStartUTC),
    periodToDate: formatDateISOFromUTC(nextDueUTC),
    periodFromDisplay: formatDateDMYFromUTC(periodStartUTC),
    periodToDisplay: formatDateDMYFromUTC(nextDueUTC),
    nextDueDate: formatDateISOFromUTC(nextDueUTC),
    nextDueDisplay: formatDateDMYFromUTC(nextDueUTC),
    lastPaidToDate: lastPaidToUTC ? formatDateISOFromUTC(lastPaidToUTC) : null,
    daysRemaining,
    isDue,
    isOverdue,
    overdueDays,
  };
};

// Helper lấy tổng số ngày của một tháng bất kỳ
const getDaysInMonth = (year, month) => {
  return new Date(year, month, 0).getDate();
};

// Helper parse monthKey "MM/YYYY" ra tháng và năm
const parseMonthKey = (monthKey) => {
  const parts = monthKey.split('/');
  if (parts.length !== 2) return null;
  const month = parseInt(parts[0], 10);
  const year = parseInt(parts[1], 10);
  if (isNaN(month) || isNaN(year) || month < 1 || month > 12) return null;
  return { month, year };
};

// Helper parse chuỗi ngày linh hoạt (hỗ trợ cả DD/MM/YYYY lẫn YYYY-MM-DD)
const parseFlexibleDate = (dateStr) => {
  if (!dateStr) return null;
  if (dateStr instanceof Date) return isNaN(dateStr.getTime()) ? null : dateStr;
  if (typeof dateStr === 'string') {
    const trimmed = dateStr.trim();
    if (trimmed.includes('/')) {
      const parts = trimmed.split('/');
      if (parts.length === 3) {
        const d = parseInt(parts[0], 10);
        const m = parseInt(parts[1], 10);
        const y = parseInt(parts[2], 10);
        const parsed = new Date(y, m - 1, d);
        return isNaN(parsed.getTime()) ? null : parsed;
      }
    }
    if (trimmed.includes('-')) {
      const parts = trimmed.split('-');
      if (parts.length === 3) {
        const y = parseInt(parts[0], 10);
        const m = parseInt(parts[1], 10);
        const d = parseInt(parts[2], 10);
        const parsed = new Date(y, m - 1, d);
        return isNaN(parsed.getTime()) ? null : parsed;
      }
    }
  }
  const parsed = new Date(dateStr);
  return isNaN(parsed.getTime()) ? null : parsed;
};

// Helper tính số ngày công hợp lệ trong tháng dựa vào ngày bắt đầu vào làm (startDate)
const getEligibleDaysForEmployee = (startDate, year, month, totalDaysInMonth) => {
  if (!startDate) {
    return {
      eligibleDays: totalDaysInMonth,
      joinedMidMonth: false,
      startDayInMonth: 1,
      isBeforeJoined: false,
    };
  }

  const startD = new Date(startDate);
  const startY = startD.getFullYear();
  const startM = startD.getMonth() + 1;
  const startDay = startD.getDate();

  if (startY > year || (startY === year && startM > month)) {
    // Nhân viên chưa vào làm trong tháng này
    return {
      eligibleDays: 0,
      joinedMidMonth: false,
      startDayInMonth: totalDaysInMonth + 1,
      isBeforeJoined: true,
    };
  }

  if (startY === year && startM === month) {
    // Nhân viên vào làm giữa tháng này
    return {
      eligibleDays: Math.max(0, totalDaysInMonth - startDay + 1),
      joinedMidMonth: true,
      startDayInMonth: startDay,
      isBeforeJoined: false,
    };
  }

  // Nhân viên đã vào làm từ trước tháng này
  return {
    eligibleDays: totalDaysInMonth,
    joinedMidMonth: false,
    startDayInMonth: 1,
    isBeforeJoined: false,
  };
};

// Helper tính toán nợ lương/tiền ứng thừa lũy kế được chuyển từ tháng trước sang tháng sau
const calculateCarryOver = async (employeeId, baseSalary, targetMonthKey, empStartDate = null) => {
  let carryOver = 0;
  const parsed = parseMonthKey(targetMonthKey);
  if (!parsed) return 0;
  const { month: m, year: y } = parsed;

  let startYearMonth = null;
  if (empStartDate) {
    const sDate = new Date(empStartDate);
    startYearMonth = sDate.getFullYear() * 12 + sDate.getMonth();
  }

  const monthsList = [];
  // Truy vết ngược tối đa 12 tháng để tính toán nợ chuyển tiếp
  for (let i = 12; i >= 1; i--) {
    let tempM = m - i;
    let tempY = y;
    while (tempM <= 0) {
      tempM += 12;
      tempY -= 1;
    }
    monthsList.push({ 
      month: tempM, 
      year: tempY, 
      key: `${tempM.toString().padStart(2, '0')}/${tempY}` 
    });
  }

  for (const item of monthsList) {
    // Bỏ qua các tháng trước khi nhân viên vào làm việc
    if (startYearMonth !== null) {
      const curYearMonth = item.year * 12 + (item.month - 1);
      if (curYearMonth < startYearMonth) {
        continue;
      }
    }

    const start = new Date(item.year, item.month - 1, 1);
    const end = new Date(item.year, item.month, 0, 23, 59, 59, 999);
    
    const advances = await prisma.salaryAdvance.findMany({
      where: {
        employeeId,
        date: {
          gte: start,
          lte: end,
        }
      }
    });
    const totalAdvances = advances.reduce((sum, adv) => sum + parseFloat(adv.amount), 0);

    // Tính trừ tiền ngày nghỉ của tháng
    const attendances = await prisma.attendance.findMany({
      where: {
        employeeId,
        date: { gte: start, lte: end },
        OR: [
          { status: 'ABSENT' },
          { status: 'PRESENT', shift: 'HALF' }
        ]
      }
    });
    const daysInM = getDaysInMonth(item.year, item.month);
    let lDays = 0;
    attendances.forEach(att => {
      if (att.status === 'ABSENT') lDays += (att.shift === 'HALF' ? 0.5 : 1.0);
      else if (att.status === 'PRESENT' && att.shift === 'HALF') lDays += 0.5;
    });
    const lDeduction = Math.round(lDays * (baseSalary / daysInM));
    const effectiveSalary = Math.max(0, baseSalary - lDeduction);
    
    // Số dư còn lại của tháng = Lương thực tế sau trừ nghỉ - Tiền tạm ứng + Khoản âm mang sang từ trước
    const remaining = effectiveSalary - totalAdvances + carryOver;
    if (remaining < 0) {
      carryOver = remaining; // Nếu âm (ứng quá tay) thì tiếp tục chuyển khoản nợ này sang tháng sau
    } else {
      carryOver = 0; // Nếu dương thì đã thanh toán hết, không có nợ mang sang
    }
  }
  return carryOver;
};

// Helper sinh mã xác thực 4 chữ số ngẫu nhiên không trùng lặp
const generateUnique4DigitCode = (usedCodesSet = new Set()) => {
  for (let attempt = 0; attempt < 500; attempt++) {
    const code = Math.floor(1000 + Math.random() * 9000).toString();
    if (!usedCodesSet.has(code)) {
      usedCodesSet.add(code);
      return code;
    }
  }
  const fallback = Math.floor(100000 + Math.random() * 900000).toString();
  usedCodesSet.add(fallback);
  return fallback;
};

// Helper đảm bảo Chủ cơ sở và toàn bộ Nhân viên đang hoạt động đều có mã xác thực riêng biệt
const ensureSalaryPortalCodes = async (userId) => {
  if (!userId) return { user: null, ownerCode: null, employees: [] };

  const [user, employees] = await Promise.all([
    prisma.user.findUnique({
      where: { id: userId },
      select: { id: true, name: true, phone: true, salaryPortalOwnerCode: true },
    }),
    prisma.employee.findMany({
      where: { userId, isActive: true },
      orderBy: { name: 'asc' },
    }),
  ]);

  if (!user) return { user: null, ownerCode: null, employees: [] };

  const usedCodes = new Set();
  if (user.salaryPortalOwnerCode && user.salaryPortalOwnerCode.trim()) {
    usedCodes.add(user.salaryPortalOwnerCode.trim());
  }
  employees.forEach((emp) => {
    if (emp.accessCode && emp.accessCode.trim()) {
      usedCodes.add(emp.accessCode.trim());
    }
    const cleanPhone = (emp.phone || '').replace(/[^0-9]/g, '');
    if (cleanPhone.length >= 4) {
      usedCodes.add(cleanPhone.slice(-4));
    }
  });

  let ownerCode = user.salaryPortalOwnerCode ? user.salaryPortalOwnerCode.trim() : null;
  if (!ownerCode) {
    ownerCode = generateUnique4DigitCode(usedCodes);
    await prisma.user.update({
      where: { id: userId },
      data: { salaryPortalOwnerCode: ownerCode },
    });
  }

  const seenCodes = new Set([ownerCode]);
  const updatedEmployees = [];

  for (const emp of employees) {
    let empCode = emp.accessCode ? emp.accessCode.trim() : null;
    if (!empCode || seenCodes.has(empCode)) {
      empCode = generateUnique4DigitCode(usedCodes);
      await prisma.employee.update({
        where: { id: emp.id },
        data: { accessCode: empCode },
      });
    }
    seenCodes.add(empCode);
    updatedEmployees.push({
      ...emp,
      accessCode: empCode,
    });
  }

  return {
    user,
    ownerCode,
    employees: updatedEmployees,
  };
};

// 1. Lấy toàn bộ danh sách nhân viên (hỗ trợ tính toán tạm ứng, ngày nghỉ và trạng thái trả lương theo tháng)
const getEmployees = async (req, res, next) => {
  try {
    const userId = req.effectiveUserId;
    const { monthKey } = req.query; // Định dạng "MM/YYYY"

    let startOfMonth, endOfMonth;
    let targetMonthKey = monthKey;

    if (!targetMonthKey) {
      const now = new Date();
      const mm = (now.getMonth() + 1).toString().padStart(2, '0');
      const yyyy = now.getFullYear();
      targetMonthKey = `${mm}/${yyyy}`;
    }

    const dateParsed = parseMonthKey(targetMonthKey);
    if (dateParsed) {
      const { month, year } = dateParsed;
      startOfMonth = new Date(year, month - 1, 1);
      endOfMonth = new Date(year, month, 0, 23, 59, 59, 999);
    }

    // Đảm bảo toàn bộ nhân viên và chủ cơ sở đã được phát hành mã xác thực
    await ensureSalaryPortalCodes(userId);

    const employees = await prisma.employee.findMany({
      where: {
        userId,
        isActive: true,
      },
      include: {
        advances: {
          where: startOfMonth ? {
            date: {
              gte: startOfMonth,
              lte: endOfMonth,
            }
          } : undefined,
          orderBy: {
            date: 'asc',
          },
        },
        attendances: {
          where: startOfMonth ? {
            date: {
              gte: startOfMonth,
              lte: endOfMonth,
            },
            OR: [
              { status: 'ABSENT' },
              { status: 'PRESENT', shift: 'HALF' }
            ]
          } : undefined,
        },
        payments: {
          where: {
            monthKey: targetMonthKey,
          }
        }
      },
      orderBy: {
        name: 'asc',
      },
    });

    // Lấy lượt trả lương gần nhất cho các nhân viên có chu kỳ trả lương theo ngày (1 query duy nhất, không N+1)
    const cycleEmployeeIds = employees
      .filter((e) => Number(e.salaryCycleDays || 0) > 0)
      .map((e) => e.id);
    const latestPaidByEmpId = new Map();
    if (cycleEmployeeIds.length > 0) {
      const cyclePayments = await prisma.salaryPayment.findMany({
        where: {
          employeeId: { in: cycleEmployeeIds },
          status: 'PAID',
        },
        select: {
          employeeId: true,
          toDate: true,
          paidAt: true,
          createdAt: true,
        },
        orderBy: [{ toDate: 'desc' }, { paidAt: 'desc' }, { createdAt: 'desc' }],
      });
      for (const cp of cyclePayments) {
        if (!latestPaidByEmpId.has(cp.employeeId)) {
          latestPaidByEmpId.set(cp.employeeId, cp);
        }
      }
    }

    const totalDaysInMonth = dateParsed ? getDaysInMonth(dateParsed.year, dateParsed.month) : 30;

    // Lấy thông tin ngày tháng hiện tại để tính lương luỹ kế đến ngày hiện tại
    const now = new Date();
    const nowYear = now.getFullYear();
    const nowMonth = now.getMonth() + 1;
    const nowDay = now.getDate();

    const targetYear = dateParsed ? dateParsed.year : nowYear;
    const targetMonth = dateParsed ? dateParsed.month : nowMonth;

    const isCurrentMonth = (targetYear === nowYear && targetMonth === nowMonth);
    const isPastMonth = (targetYear < nowYear || (targetYear === nowYear && targetMonth < nowMonth));
    const isFutureMonth = (targetYear > nowYear || (targetYear === nowYear && targetMonth > nowMonth));

    // Mốc ngày chốt tính đến hiện tại:
    // - Tháng hiện tại: lấy ngày hôm nay (tối đa bằng số ngày trong tháng)
    // - Tháng quá khứ: đã kết thúc trọn vẹn tháng, mốc là totalDaysInMonth
    // - Tháng tương lai: chưa đến, mốc là 0
    let currentDayCutoff = totalDaysInMonth;
    if (isCurrentMonth) {
      currentDayCutoff = Math.min(nowDay, totalDaysInMonth);
    } else if (isFutureMonth) {
      currentDayCutoff = 0;
    }

    const result = await Promise.all(employees.map(async (emp) => {
      const totalAdvances = emp.advances ? emp.advances.reduce((sum, adv) => sum + parseFloat(adv.amount), 0) : 0;
      
      const baseSalary = parseFloat(emp.baseSalary);
      const dailySalary = Math.round(baseSalary / totalDaysInMonth);
      const exactDailyRate = totalDaysInMonth > 0 ? baseSalary / totalDaysInMonth : 0;

      // Tính tổng số tiền lương và tổng số công đã chi trả cho nhân viên trong tháng này
      // Quy đổi trực tiếp số công theo công thức: Tổng tiền lương đã trả / Đơn giá công 1 ngày (không phụ thuộc khoảng ngày nhập)
      const paidPayments = (emp.payments || []).filter((p) => p.status === 'PAID');
      const totalPaidSalary = paidPayments.reduce((sum, p) => sum + parseFloat(p.finalAmount || 0), 0);
      const paidWorkingDays = exactDailyRate > 0
        ? Math.max(0, Math.round((totalPaidSalary / exactDailyRate) * 10) / 10)
        : 0;

      // Tính số ngày công hợp lệ dựa vào startDate
      const { eligibleDays, joinedMidMonth, startDayInMonth, isBeforeJoined } = getEligibleDaysForEmployee(
        emp.startDate,
        targetYear,
        targetMonth,
        totalDaysInMonth
      );

      // Tính tổng số ngày nghỉ và số tiền bị khấu trừ (chỉ tính ngày nghỉ kể từ ngày bắt đầu làm)
      let leaveDays = 0;
      let currentLeaveDays = 0;
      if (emp.attendances && eligibleDays > 0) {
        emp.attendances.forEach((att) => {
          const attD = new Date(att.date);
          const attDay = attD.getDate();
          if (attDay >= startDayInMonth) {
            const count = (att.status === 'ABSENT' ? (att.shift === 'HALF' ? 0.5 : 1.0) : (att.status === 'PRESENT' && att.shift === 'HALF' ? 0.5 : 0));
            leaveDays += count;
            if (attDay <= currentDayCutoff) {
              currentLeaveDays += count;
            }
          }
        });
      }

      const workingDays = Math.max(0, eligibleDays - leaveDays);
      const leaveDeduction = Math.round(leaveDays * (baseSalary / totalDaysInMonth));

      let calculatedSalary = 0;
      if (eligibleDays > 0) {
        if (joinedMidMonth) {
          calculatedSalary = Math.max(0, Math.round((baseSalary / totalDaysInMonth) * workingDays));
        } else {
          calculatedSalary = Math.max(0, baseSalary - leaveDeduction);
        }
      }

      // Tính số công và lương tính đến ngày hiện tại
      let currentEligibleDays = 0;
      if (!isFutureMonth && !isBeforeJoined && currentDayCutoff >= startDayInMonth) {
        currentEligibleDays = Math.max(0, currentDayCutoff - startDayInMonth + 1);
      }
      const currentWorkingDays = Math.max(0, currentEligibleDays - currentLeaveDays);
      // Số công còn lại chưa thanh toán sau khi trừ các đợt lương đã trả trong tháng
      const remainingWorkingDays = Math.max(0, Math.round((workingDays - paidWorkingDays) * 100) / 100);
      const remainingCurrentWorkingDays = Math.max(0, Math.round((currentWorkingDays - paidWorkingDays) * 100) / 100);
      let currentSalary = 0;
      if (currentEligibleDays > 0) {
        currentSalary = Math.max(0, Math.round((baseSalary / totalDaysInMonth) * currentWorkingDays));
      }

      // Tạm ứng tính đến ngày hiện tại
      let currentAdvances = 0;
      if (emp.advances) {
        emp.advances.forEach((adv) => {
          const advD = new Date(adv.date);
          const advDay = advD.getDate();
          if (advDay <= currentDayCutoff) {
            currentAdvances += parseFloat(adv.amount);
          }
        });
      }
      
      // Lương tính đến ngày hiện tại sau khi trừ tạm ứng và trừ các đợt lương đã chi trả
      const currentRemainingSalary = Math.max(0, currentSalary - currentAdvances - totalPaidSalary);

      const carryOver = await calculateCarryOver(emp.id, baseSalary, targetMonthKey, emp.startDate);
      
      // Tổng lương thực lĩnh cả tháng (trước khi trừ tiền đã chi trả)
      const monthNetSalary = calculatedSalary - totalAdvances + carryOver;

      // Số tiền lương CÒN LẠI cần thanh toán sau khi trừ các đợt lương đã chi trả
      const remainingSalary = monthNetSalary - totalPaidSalary;

      // Trạng thái thanh toán:
      // - isPaid (đã trả đủ): khi đã có trả lương và số tiền còn lại <= 0
      // - isPartiallyPaid (đã trả 1 phần): khi đã trả nhưng vẫn còn tiền lương chưa trả hết
      const isPaid = totalPaidSalary > 0 && remainingSalary <= 0;
      const isPartiallyPaid = totalPaidSalary > 0 && remainingSalary > 0;
      const paidAt = emp.payments && emp.payments.length > 0 ? emp.payments[0].paidAt : null;

      // Chuẩn hóa danh sách chi tiết các lần tạm ứng trong tháng
      const formattedAdvances = (emp.advances || []).map((adv) => ({
        id: adv.id,
        amount: parseFloat(adv.amount),
        date: adv.date,
        note: adv.note || null,
      }));

      // Chuẩn hóa danh sách chi tiết các ngày nghỉ trong tháng
      const formattedLeaves = (emp.attendances || [])
        .filter((att) => {
          const attD = new Date(att.date);
          const attDay = attD.getDate();
          return (
            attDay >= startDayInMonth &&
            (att.status === 'ABSENT' || (att.status === 'PRESENT' && att.shift === 'HALF'))
          );
        })
        .map((att) => ({
          id: att.id,
          date: att.date,
          status: att.status,
          shift: att.shift,
          note: att.note || null,
        }))
        .sort((a, b) => new Date(a.date) - new Date(b.date));

      // Loại bỏ attendances và payments, giữ lại danh sách advances và leaves để tách từng lần ứng và ngày nghỉ
      const { attendances, payments, ...rest } = emp;
      const salaryCycleStatus = evaluateEmployeeSalaryCycle(emp, latestPaidByEmpId.get(emp.id) || null, now);

      return {
        ...rest,
        salaryCycleDays: emp.salaryCycleDays || null,
        salaryCycleStatus,
        baseSalary,
        advances: formattedAdvances,
        leaves: formattedLeaves,
        totalAdvances,
        totalPaidSalary,
        monthNetSalary,
        leaveDays,
        leaveDeduction,
        dailySalary,
        calculatedSalary,
        remainingSalary,
        carryOver,
        isPaid,
        isPartiallyPaid,
        paidAt,
        totalDaysInMonth,
        eligibleDays,
        workingDays,
        paidWorkingDays,
        remainingWorkingDays,
        joinedMidMonth,
        startDayInMonth,
        startDayText: joinedMidMonth && startDayInMonth > 1
          ? `(từ ${startDayInMonth.toString().padStart(2, '0')}/${targetMonth.toString().padStart(2, '0')})`
          : '',
        isBeforeJoined,
        // Dữ liệu lũy kế tính đến ngày hiện tại
        currentDayCutoff,
        currentEligibleDays,
        currentLeaveDays,
        currentWorkingDays,
        remainingCurrentWorkingDays,
        currentSalary,
        currentAdvances,
        currentRemainingSalary,
        isCurrentMonth,
        isPastMonth,
        isFutureMonth,
      };
    }));

    res.status(200).json({
      success: true,
      data: result,
    });
  } catch (error) {
    next(error);
  }
};

// 2. Tạo mới nhân viên
const createEmployee = async (req, res, next) => {
  try {
    const { name, phone, address, role, baseSalary, startDate, salaryCycleDays } = req.body;
    const userId = req.effectiveUserId;

    if (!name || name.trim() === '') {
      throw new BadRequestError('Tên nhân viên là thông tin bắt buộc.');
    }
    if (baseSalary === undefined || parseFloat(baseSalary) < 0) {
      throw new BadRequestError('Lương cơ bản không hợp lệ.');
    }

    const parsedCycleDays = parseSalaryCycleDays(salaryCycleDays);

    let parsedStartDate = null;
    if (startDate) {
      const d = new Date(startDate);
      if (!isNaN(d.getTime())) {
        parsedStartDate = d;
      }
    }

    const { ownerCode, employees: existingEmps } = await ensureSalaryPortalCodes(userId);
    const usedSet = new Set();
    if (ownerCode) usedSet.add(ownerCode);
    existingEmps.forEach((e) => {
      if (e.accessCode) usedSet.add(e.accessCode);
    });
    const newAccessCode = generateUnique4DigitCode(usedSet);

    const employee = await prisma.employee.create({
      data: {
        userId,
        name: name.trim(),
        phone: phone ? phone.trim() : null,
        address: address ? address.trim() : null,
        role: role ? role.trim() : null,
        baseSalary: parseFloat(baseSalary),
        startDate: parsedStartDate,
        salaryCycleDays: parsedCycleDays === undefined ? null : parsedCycleDays,
        accessCode: newAccessCode,
      },
    });

    void logActivity(
      userId,
      'CREATE_EMPLOYEE',
      `Thêm nhân viên mới: ${employee.name} (Chức vụ: ${employee.role || 'Không'}, Lương: ${employee.baseSalary.toLocaleString('vi-VN')}đ${parsedStartDate ? `, Vào làm: ${parsedStartDate.toISOString().split('T')[0]}` : ''})`
    );

    res.status(201).json({
      success: true,
      data: employee,
    });
  } catch (error) {
    next(error);
  }
};

// 3. Cập nhật thông tin nhân viên
const updateEmployee = async (req, res, next) => {
  try {
    const { id } = req.params;
    const { name, phone, address, role, baseSalary, startDate, salaryCycleDays } = req.body;
    const userId = req.effectiveUserId;

    const employee = await prisma.employee.findFirst({
      where: { id, userId, isActive: true },
    });

    if (!employee) {
      throw new NotFoundError('Không tìm thấy nhân viên hoặc bạn không có quyền sửa.');
    }

    const parsedCycleDays = parseSalaryCycleDays(salaryCycleDays);

    let parsedStartDate = undefined;
    if (startDate !== undefined) {
      if (startDate) {
        const d = new Date(startDate);
        if (!isNaN(d.getTime())) {
          parsedStartDate = d;
        }
      } else {
        parsedStartDate = null;
      }
    }

    const updated = await prisma.employee.update({
      where: { id },
      data: {
        name: name !== undefined ? name.trim() : undefined,
        phone: phone !== undefined ? (phone ? phone.trim() : null) : undefined,
        address: address !== undefined ? (address ? address.trim() : null) : undefined,
        role: role !== undefined ? (role ? role.trim() : null) : undefined,
        baseSalary: baseSalary !== undefined ? parseFloat(baseSalary) : undefined,
        startDate: parsedStartDate !== undefined ? parsedStartDate : undefined,
        salaryCycleDays: parsedCycleDays !== undefined ? parsedCycleDays : undefined,
      },
    });

    void logActivity(
      userId,
      'UPDATE_EMPLOYEE',
      `Cập nhật nhân viên ${employee.name} -> ${updated.name} (Chức vụ: ${updated.role || 'Không'}, Lương: ${updated.baseSalary.toLocaleString('vi-VN')}đ)`
    );

    res.status(200).json({
      success: true,
      data: updated,
    });
  } catch (error) {
    next(error);
  }
};

// 4. Xóa mềm nhân viên
const deleteEmployee = async (req, res, next) => {
  try {
    const { id } = req.params;
    const userId = req.effectiveUserId;

    const employee = await prisma.employee.findFirst({
      where: { id, userId, isActive: true },
    });

    if (!employee) {
      throw new NotFoundError('Không tìm thấy nhân viên hoặc bạn không có quyền xóa.');
    }

    await prisma.employee.update({
      where: { id },
      data: { isActive: false },
    });

    void logActivity(
      userId,
      'DELETE_EMPLOYEE',
      `Xóa nhân viên: ${employee.name}`
    );

    res.status(200).json({
      success: true,
      message: 'Xóa nhân viên thành công.',
    });
  } catch (error) {
    next(error);
  }
};

// 5. Lấy danh sách chấm công theo ngày
const getAttendances = async (req, res, next) => {
  try {
    const userId = req.effectiveUserId;
    const { date } = req.query; // Ngày truyền lên dạng "YYYY-MM-DD"

    if (!date) {
      throw new BadRequestError('date là tham số bắt buộc.');
    }

    const targetDate = parseFlexibleDate(date);
    if (!targetDate || isNaN(targetDate.getTime())) {
      throw new BadRequestError('Định dạng ngày không hợp lệ.');
    }

    const startOfDay = new Date(targetDate);
    startOfDay.setHours(0, 0, 0, 0);
    const endOfDay = new Date(targetDate);
    endOfDay.setHours(23, 59, 59, 999);

    // Lấy tất cả nhân viên của chủ sạp
    const employees = await prisma.employee.findMany({
      where: { userId, isActive: true },
      orderBy: { name: 'asc' },
    });

    // Lấy chấm công của các nhân viên này trong ngày được chọn
    const attendances = await prisma.attendance.findMany({
      where: {
        date: {
          gte: startOfDay,
          lte: endOfDay,
        },
        employee: {
          userId,
          isActive: true,
        },
      },
    });

    // Gom dữ liệu trả về: Mỗi nhân viên kèm trạng thái chấm công (nếu có)
    const result = employees.map((emp) => {
      const att = attendances.find((a) => a.employeeId === emp.id);
      return {
        employeeId: emp.id,
        name: emp.name,
        role: emp.role,
        hasAttendance: !!att,
        status: att ? att.status : 'PRESENT', // Mặc định tự động đi làm
        shift: att ? att.shift : 'FULL', // Mặc định đi làm cả ngày
        note: att ? att.note : '',
      };
    });

    res.status(200).json({
      success: true,
      data: result,
    });
  } catch (error) {
    next(error);
  }
};

// 6. Ghi nhận/Cập nhật chấm công hàng loạt trong ngày
const saveAttendance = async (req, res, next) => {
  try {
    const userId = req.effectiveUserId;
    const { date, list } = req.body; // list: [{ employeeId, status, shift, note }]

    if (!date || !list || !Array.isArray(list)) {
      throw new BadRequestError('Tham số date và list là bắt buộc.');
    }

    const targetDate = parseFlexibleDate(date);
    if (!targetDate || isNaN(targetDate.getTime())) {
      throw new BadRequestError('Định dạng ngày chấm công không hợp lệ.');
    }
    targetDate.setHours(0, 0, 0, 0);

    // Lưu từng dòng chấm công
    for (const item of list) {
      const { employeeId, status, shift, note } = item;

      // Xác minh nhân viên thuộc chủ sạp
      const emp = await prisma.employee.findFirst({
        where: { id: employeeId, userId, isActive: true },
      });

      if (!emp) continue;

      // Tìm chấm công đã có trong ngày
      const existing = await prisma.attendance.findFirst({
        where: {
          employeeId,
          date: {
            gte: new Date(targetDate.getTime()),
            lte: new Date(targetDate.getTime() + 24 * 60 * 60 * 1000 - 1),
          },
        },
      });

      if (existing) {
        // Cập nhật chấm công
        await prisma.attendance.update({
          where: { id: existing.id },
          data: {
            status,
            shift: status === 'PRESENT' ? shift : 'FULL', // Nếu nghỉ thì mặc định full ngày nghỉ
            note: note || null,
          },
        });
      } else {
        // Tạo mới chấm công
        await prisma.attendance.create({
          data: {
            employeeId,
            date: targetDate,
            status,
            shift: status === 'PRESENT' ? shift : 'FULL',
            note: note || null,
          },
        });
      }
    }

    void logActivity(
      userId,
      'SAVE_ATTENDANCE',
      `Cập nhật chấm công nhân viên ngày ${date}`
    );

    res.status(200).json({
      success: true,
      message: 'Lưu chấm công thành công.',
    });
  } catch (error) {
    next(error);
  }
};

// 7. Tạo khoản tạm ứng lương cho nhân viên
const createSalaryAdvance = async (req, res, next) => {
  try {
    const userId = req.effectiveUserId;
    const { employeeId, amount, note, date } = req.body;

    if (!employeeId || !amount || parseFloat(amount) <= 0) {
      throw new BadRequestError('employeeId và số tiền ứng hợp lệ là bắt buộc.');
    }

    const employee = await prisma.employee.findFirst({
      where: { id: employeeId, userId, isActive: true },
    });

    if (!employee) {
      throw new NotFoundError('Không tìm thấy nhân viên.');
    }

    // 1. Xác định thời gian đầu tháng và cuối tháng của ngày tạm ứng
    const targetDate = date ? parseFlexibleDate(date) : new Date();
    if (!targetDate || isNaN(targetDate.getTime())) {
      throw new BadRequestError('Định dạng ngày tạm ứng không hợp lệ.');
    }
    const year = targetDate.getFullYear();
    const month = targetDate.getMonth();
    const startOfMonth = new Date(year, month, 1);
    const endOfMonth = new Date(year, month + 1, 0, 23, 59, 59, 999);

    // 2. Tính tổng số tiền đã tạm ứng trong tháng này
    const existingAdvances = await prisma.salaryAdvance.findMany({
      where: {
        employeeId,
        date: {
          gte: startOfMonth,
          lte: endOfMonth,
        },
      },
    });

    const totalExistingAdvances = existingAdvances.reduce((sum, adv) => sum + parseFloat(adv.amount), 0);
    const newAmount = parseFloat(amount);
    const baseSalary = parseFloat(employee.baseSalary);

    // Cho phép tạm ứng vượt quá lương cơ bản tháng, số âm dư thừa sẽ được lũy kế chuyển sang tháng sau.

    const advance = await prisma.salaryAdvance.create({
      data: {
        employeeId,
        amount: newAmount,
        note: note ? note.trim() : null,
        date: targetDate,
      },
    });

    void logActivity(
      userId,
      'CREATE_SALARY_ADVANCE',
      `Tạm ứng lương cho nhân viên ${employee.name}: Số tiền ${newAmount.toLocaleString('vi-VN')}đ`
    );

    res.status(201).json({
      success: true,
      data: advance,
    });
  } catch (error) {
    next(error);
  }
};

// 8. Tính toán bảng lương dự kiến của một tháng
const calculateSalary = async (req, res, next) => {
  try {
    const userId = req.effectiveUserId;
    const { monthKey } = req.query; // Tháng tính lương, định dạng "MM/YYYY"

    if (!monthKey) {
      throw new BadRequestError('monthKey là bắt buộc.');
    }

    const dateParsed = parseMonthKey(monthKey);
    if (!dateParsed) {
      throw new BadRequestError('monthKey không đúng định dạng MM/YYYY.');
    }

    const { month, year } = dateParsed;
    const totalDaysInMonth = getDaysInMonth(year, month);

    // Xác định khoảng thời gian của tháng
    const startOfMonth = new Date(year, month - 1, 1);
    const endOfMonth = new Date(year, month, 0, 23, 59, 59, 999);

    // Lấy danh sách nhân viên
    const employees = await prisma.employee.findMany({
      where: { userId, isActive: true },
    });

    const result = [];

    for (const emp of employees) {
      // 1. Tính số ngày công hợp lệ dựa vào startDate
      const { eligibleDays, joinedMidMonth, startDayInMonth } = getEligibleDaysForEmployee(
        emp.startDate,
        year,
        month,
        totalDaysInMonth
      );

      let leaveDays = 0;
      attendances.forEach((att) => {
        const attD = new Date(att.date);
        const attDay = attD.getDate();
        if (attDay >= startDayInMonth) {
          if (att.status === 'ABSENT') {
            leaveDays += (att.shift === 'HALF' ? 0.5 : 1.0);
          } else if (att.status === 'PRESENT' && att.shift === 'HALF') {
            leaveDays += 0.5;
          }
        }
      });

      const workingDays = Math.max(0, eligibleDays - leaveDays);

      // 2. Tính lương 1 ngày và tổng lương thực tế đi làm
      const baseSalary = parseFloat(emp.baseSalary);
      const dailySalary = baseSalary / totalDaysInMonth;
      let calculatedSalary = 0;
      if (eligibleDays > 0) {
        if (joinedMidMonth) {
          calculatedSalary = Math.round(dailySalary * workingDays);
        } else {
          calculatedSalary = Math.max(0, baseSalary - Math.round(leaveDays * dailySalary));
        }
      }

      // 3. Tính tổng tiền đã tạm ứng trong tháng
      const advances = await prisma.salaryAdvance.findMany({
        where: {
          employeeId: emp.id,
          date: {
            gte: startOfMonth,
            lte: endOfMonth,
          },
        },
      });
      const totalAdvances = advances.reduce((sum, adv) => sum + parseFloat(adv.amount), 0);

      // 4. Kiểm tra xem tháng này đã chốt lương chưa
      const payment = await prisma.salaryPayment.findFirst({
        where: {
          employeeId: emp.id,
          monthKey,
        },
      });

      const finalAmount = Math.max(0, calculatedSalary - totalAdvances);

      // Lọc ra danh sách chi tiết các ngày nghỉ hoặc làm nửa ngày để đối soát dễ dàng
      const leaves = attendances
        .filter((att) => {
          const attD = new Date(att.date);
          return attD.getDate() >= startDayInMonth && (att.status === 'ABSENT' || (att.status === 'PRESENT' && att.shift === 'HALF'));
        })
        .map((att) => ({
          id: att.id,
          date: att.date.toISOString().split('T')[0],
          status: att.status,
          shift: att.shift,
          note: att.note || '',
        }))
        .sort((a, b) => a.date.localeCompare(b.date));

      result.push({
        employeeId: emp.id,
        name: emp.name,
        role: emp.role,
        baseSalary,
        totalDaysInMonth,
        eligibleDays,
        workingDays,
        joinedMidMonth,
        dailySalary: Math.round(dailySalary),
        calculatedSalary: Math.round(calculatedSalary),
        totalAdvances,
        finalAmount: Math.round(finalAmount),
        isPaid: !!payment,
        paidAt: payment ? payment.paidAt : null,
        leaves, // Danh sách ngày nghỉ làm để Frontend đối soát
      });
    }

    res.status(200).json({
      success: true,
      data: result,
    });
  } catch (error) {
    next(error);
  }
};

// 8.5. Xem trước chi tiết tính lương theo khoảng ngày (preview salary by date range)
const previewSalary = async (req, res, next) => {
  try {
    const userId = req.effectiveUserId;
    const { employeeId, fromDate, toDate, monthKey } = req.query;

    if (!employeeId || !fromDate || !toDate) {
      throw new BadRequestError('employeeId, fromDate và toDate là bắt buộc.');
    }

    const employee = await prisma.employee.findFirst({
      where: { id: employeeId, userId, isActive: true },
    });

    if (!employee) {
      throw new NotFoundError('Không tìm thấy nhân viên.');
    }

    const startOfFromDate = parseFlexibleDate(fromDate);
    if (startOfFromDate) startOfFromDate.setHours(0, 0, 0, 0);

    const endOfToDate = parseFlexibleDate(toDate);
    if (endOfToDate) endOfToDate.setHours(23, 59, 59, 999);

    if (isNaN(startOfFromDate.getTime()) || isNaN(endOfToDate.getTime())) {
      throw new BadRequestError('Định dạng ngày không hợp lệ.');
    }

    if (startOfFromDate > endOfToDate) {
      throw new BadRequestError('Từ ngày phải nhỏ hơn hoặc bằng Đến ngày.');
    }

    // Xác định số ngày trong tháng của kỳ lương
    const fromMonth = startOfFromDate.getMonth() + 1;
    const fromYear = startOfFromDate.getFullYear();
    const totalDaysInMonth = getDaysInMonth(fromYear, fromMonth);
    const resolvedMonthKey = monthKey || `${fromMonth.toString().padStart(2, '0')}/${fromYear}`;

    const baseSalary = parseFloat(employee.baseSalary);
    const dailySalary = baseSalary / totalDaysInMonth;

    // Xác định ngày bắt đầu tính công thực tế dựa vào startDate
    let effectiveStartDate = new Date(startOfFromDate.getTime());
    let joinedMidPeriod = false;
    if (employee.startDate) {
      const empStart = new Date(employee.startDate);
      empStart.setHours(0, 0, 0, 0);
      if (empStart > startOfFromDate) {
        effectiveStartDate = empStart;
        joinedMidPeriod = true;
      }
    }

    let eligibleDays = 0;
    if (effectiveStartDate <= endOfToDate) {
      const diffDays = Math.floor((endOfToDate.getTime() - effectiveStartDate.getTime()) / (24 * 60 * 60 * 1000)) + 1;
      eligibleDays = Math.max(0, diffDays);
    }

    // Chấm công và ngày nghỉ trong khoảng
    const attendances = await prisma.attendance.findMany({
      where: {
        employeeId,
        date: { gte: startOfFromDate, lte: endOfToDate },
      },
      orderBy: { date: 'asc' },
    });

    let leaveDays = 0;
    const leavesList = [];
    attendances.forEach((att) => {
      const attD = new Date(att.date);
      if (attD >= effectiveStartDate) {
        if (att.status === 'ABSENT') {
          const count = att.shift === 'HALF' ? 0.5 : 1.0;
          leaveDays += count;
          leavesList.push({
            id: att.id,
            date: att.date.toISOString().split('T')[0],
            shift: att.shift,
            note: att.note || '',
          });
        } else if (att.status === 'PRESENT' && att.shift === 'HALF') {
          leaveDays += 0.5;
          leavesList.push({
            id: att.id,
            date: att.date.toISOString().split('T')[0],
            shift: 'HALF',
            note: att.note || '',
          });
        }
      }
    });

    const workingDays = Math.max(0, eligibleDays - leaveDays);
    const calculatedSalary = Math.round(dailySalary * workingDays);

    // Tạm ứng trong khoảng ngày
    const advances = await prisma.salaryAdvance.findMany({
      where: {
        employeeId,
        date: { gte: startOfFromDate, lte: endOfToDate },
      },
      orderBy: { date: 'asc' },
    });
    const totalAdvances = advances.reduce((sum, adv) => sum + parseFloat(adv.amount), 0);

    // Lấy các đợt lương đã trả trong tháng để tính phần tiền còn lại (không chặn/cảnh báo trùng khoảng ngày)
    const paidPaymentsInMonth = await prisma.salaryPayment.findMany({
      where: {
        employeeId,
        monthKey: resolvedMonthKey,
        status: 'PAID',
      },
    });
    const totalPaidInMonth = paidPaymentsInMonth.reduce((sum, p) => sum + parseFloat(p.finalAmount || 0), 0);

    res.status(200).json({
      success: true,
      data: {
        employeeId,
        employeeName: employee.name,
        baseSalary,
        dailySalary: Math.round(dailySalary),
        totalDaysInMonth,
        monthKey: resolvedMonthKey,
        fromDate: startOfFromDate.toISOString().split('T')[0],
        toDate: endOfToDate.toISOString().split('T')[0],
        eligibleDays,
        leaveDays,
        workingDays,
        joinedMidPeriod,
        calculatedSalary,
        totalAdvances,
        totalPaidInMonth,
        advancesList: advances.map((a) => ({
          id: a.id,
          amount: parseFloat(a.amount),
          date: a.date.toISOString().split('T')[0],
          note: a.note || '',
        })),
        leavesList,
        suggestedFinalAmount: Math.max(0, calculatedSalary - totalAdvances - totalPaidInMonth),
        isOverlapped: false,
        overlappedPeriod: null,
      },
    });
  } catch (error) {
    next(error);
  }
};

// 9. Chốt và thanh toán lương (theo tháng hoặc khoảng ngày)
const paySalary = async (req, res, next) => {
  try {
    const userId = req.effectiveUserId;
    const { employeeId, monthKey, fromDate, toDate, bonus, deductions, note, amount } = req.body;

    if (!employeeId) {
      throw new BadRequestError('employeeId là bắt buộc.');
    }

    const employee = await prisma.employee.findFirst({
      where: { id: employeeId, userId, isActive: true },
    });

    if (!employee) {
      throw new NotFoundError('Không tìm thấy nhân viên.');
    }

    const baseSalary = parseFloat(employee.baseSalary);
    const bonusVal = bonus ? parseFloat(bonus) : 0;
    const deductionsVal = deductions ? parseFloat(deductions) : 0;

    let startOfPeriod, endOfPeriod, resolvedMonthKey, totalDaysInMonth, dailySalary, workingDays, calculatedSalary, totalAdvances;

    if (fromDate && toDate) {
      // ─── Chi trả lương theo khoảng ngày lựa chọn ───
      startOfPeriod = parseFlexibleDate(fromDate);
      if (startOfPeriod) startOfPeriod.setHours(0, 0, 0, 0);

      endOfPeriod = parseFlexibleDate(toDate);
      if (endOfPeriod) endOfPeriod.setHours(23, 59, 59, 999);

      if (isNaN(startOfPeriod.getTime()) || isNaN(endOfPeriod.getTime())) {
        throw new BadRequestError('Định dạng khoảng ngày không hợp lệ.');
      }
      if (startOfPeriod > endOfPeriod) {
        throw new BadRequestError('Từ ngày phải nhỏ hơn hoặc bằng Đến ngày.');
      }

      const pMonth = startOfPeriod.getMonth() + 1;
      const pYear = startOfPeriod.getFullYear();
      totalDaysInMonth = getDaysInMonth(pYear, pMonth);
      resolvedMonthKey = monthKey || `${pMonth.toString().padStart(2, '0')}/${pYear}`;
      dailySalary = baseSalary / totalDaysInMonth;

      let effectiveStartDate = new Date(startOfPeriod.getTime());
      if (employee.startDate) {
        const empStart = new Date(employee.startDate);
        empStart.setHours(0, 0, 0, 0);
        if (empStart > startOfPeriod) {
          effectiveStartDate = empStart;
        }
      }

      let eligibleDays = 0;
      if (effectiveStartDate <= endOfPeriod) {
        const diffDays = Math.floor((endOfPeriod.getTime() - effectiveStartDate.getTime()) / (24 * 60 * 60 * 1000)) + 1;
        eligibleDays = Math.max(0, diffDays);
      }

      const attendances = await prisma.attendance.findMany({
        where: {
          employeeId,
          date: { gte: startOfPeriod, lte: endOfPeriod },
        },
      });

      let leaveDays = 0;
      attendances.forEach((att) => {
        const attD = new Date(att.date);
        if (attD >= effectiveStartDate) {
          if (att.status === 'ABSENT') {
            leaveDays += (att.shift === 'HALF' ? 0.5 : 1.0);
          } else if (att.status === 'PRESENT' && att.shift === 'HALF') {
            leaveDays += 0.5;
          }
        }
      });

      workingDays = Math.max(0, eligibleDays - leaveDays);
      calculatedSalary = Math.round(dailySalary * workingDays);

      const advances = await prisma.salaryAdvance.findMany({
        where: {
          employeeId,
          date: { gte: startOfPeriod, lte: endOfPeriod },
        },
      });
      totalAdvances = advances.reduce((sum, adv) => sum + parseFloat(adv.amount), 0);

    } else {
      // ─── Chi trả lương trọn vẹn cả tháng (Nguyên bản) ───
      if (!monthKey) {
        throw new BadRequestError('monthKey là bắt buộc khi không chọn khoảng ngày.');
      }
      resolvedMonthKey = monthKey;

      const existingPayment = await prisma.salaryPayment.findFirst({
        where: { employeeId, monthKey: resolvedMonthKey },
      });
      if (existingPayment) {
        throw new BadRequestError('Tháng này đã được thanh toán lương cho nhân viên.');
      }

      const dateParsed = parseMonthKey(resolvedMonthKey);
      if (!dateParsed) {
        throw new BadRequestError('monthKey không hợp lệ.');
      }
      const { month, year } = dateParsed;
      totalDaysInMonth = getDaysInMonth(year, month);
      startOfPeriod = new Date(year, month - 1, 1);
      endOfPeriod = new Date(year, month, 0, 23, 59, 59, 999);
      dailySalary = baseSalary / totalDaysInMonth;

      const attendances = await prisma.attendance.findMany({
        where: {
          employeeId,
          date: { gte: startOfPeriod, lte: endOfPeriod },
        },
      });

      const { eligibleDays, joinedMidMonth, startDayInMonth } = getEligibleDaysForEmployee(
        employee.startDate,
        year,
        month,
        totalDaysInMonth
      );

      let leaveDays = 0;
      attendances.forEach((att) => {
        const attD = new Date(att.date);
        const attDay = attD.getDate();
        if (attDay >= startDayInMonth) {
          if (att.status === 'ABSENT') {
            leaveDays += (att.shift === 'HALF' ? 0.5 : 1.0);
          } else if (att.status === 'PRESENT' && att.shift === 'HALF') {
            leaveDays += 0.5;
          }
        }
      });

      workingDays = Math.max(0, eligibleDays - leaveDays);
      if (eligibleDays > 0) {
        if (joinedMidMonth) {
          calculatedSalary = Math.round(dailySalary * workingDays);
        } else {
          calculatedSalary = Math.max(0, baseSalary - Math.round(leaveDays * dailySalary));
        }
      } else {
        calculatedSalary = 0;
      }

      const advances = await prisma.salaryAdvance.findMany({
        where: {
          employeeId,
          date: { gte: startOfPeriod, lte: endOfPeriod },
        },
      });
      totalAdvances = advances.reduce((sum, adv) => sum + parseFloat(adv.amount), 0);
    }

    let finalAmount = Math.max(0, calculatedSalary - totalAdvances + bonusVal - deductionsVal);
    if (amount !== undefined && amount !== null && !isNaN(parseFloat(amount))) {
      finalAmount = Math.max(0, parseFloat(amount));
    }
    // Số công đợt trả luôn tính trực tiếp theo: Số tiền lương trả / Đơn giá công 1 ngày
    const effectiveWorkingDays = dailySalary > 0
      ? Math.max(0, Math.round((finalAmount / dailySalary) * 10) / 10)
      : workingDays;

    const payment = await prisma.salaryPayment.create({
      data: {
        employeeId,
        monthKey: resolvedMonthKey,
        baseSalary,
        workingDays: effectiveWorkingDays,
        advancesDeducted: totalAdvances,
        bonus: bonusVal,
        deductions: deductionsVal,
        finalAmount,
        fromDate: startOfPeriod,
        toDate: endOfPeriod,
        status: 'PAID',
        paidAt: new Date(),
        note: note ? note.trim() : null,
      },
    });

    const periodDesc = (fromDate && toDate)
      ? `${new Date(startOfPeriod).toLocaleDateString('vi-VN')} - ${new Date(endOfPeriod).toLocaleDateString('vi-VN')}`
      : `tháng ${resolvedMonthKey}`;

    void logActivity(
      userId,
      'PAY_SALARY',
      `Thanh toán chốt lương (${periodDesc}) cho nhân viên ${employee.name}: Thực lĩnh ${finalAmount.toLocaleString('vi-VN')}đ`
    );

    res.status(201).json({
      success: true,
      data: payment,
    });
  } catch (error) {
    next(error);
  }
};

// 10. Lấy lịch sử tổng hợp của một nhân viên (Chấm công, ứng lương, trả lương)
const getEmployeeHistory = async (req, res, next) => {
  try {
    const { id } = req.params;
    const userId = req.effectiveUserId;

    const employee = await prisma.employee.findFirst({
      where: { id, userId, isActive: true },
    });

    if (!employee) {
      throw new NotFoundError('Không tìm thấy nhân viên.');
    }

    // Lấy chấm công 3 tháng gần nhất
    const threeMonthsAgo = new Date();
    threeMonthsAgo.setMonth(threeMonthsAgo.getMonth() - 3);

    const attendances = await prisma.attendance.findMany({
      where: {
        employeeId: id,
        date: { gte: threeMonthsAgo },
      },
      orderBy: { date: 'desc' },
    });

    // Lấy tạm ứng lương
    const advances = await prisma.salaryAdvance.findMany({
      where: { employeeId: id },
      orderBy: { date: 'desc' },
    });

    // Lấy lịch sử thanh toán lương tháng
    const payments = await prisma.salaryPayment.findMany({
      where: { employeeId: id },
      orderBy: { monthKey: 'desc' },
    });

    res.status(200).json({
      success: true,
      data: {
        attendances,
        advances,
        payments,
      },
    });
  } catch (error) {
    next(error);
  }
};

// 11. Tạo đường dẫn tra cứu Lương, Chế độ và Ngày nghỉ gửi qua Zalo cho nhân viên
const getEmployeeShareLink = async (req, res, next) => {
  try {
    const { id } = req.params;
    const userId = req.effectiveUserId;

    const employee = await prisma.employee.findFirst({
      where: { id, userId, isActive: true },
      include: {
        user: {
          select: { id: true, name: true, phone: true }
        }
      }
    });

    if (!employee) {
      throw new NotFoundError('Không tìm thấy nhân viên.');
    }

    // Tạo token mã hóa chứa thông tin nhân viên
    const token = jwt.sign(
      {
        employeeId: employee.id,
        userId: employee.userId,
        type: 'EMPLOYEE_SALARY',
      },
      PORTAL_SESSION_SECRET,
      { expiresIn: '365d' }
    );

    const { ownerCode, employees: allEmps } = await ensureSalaryPortalCodes(userId);
    const matchedEmp = allEmps.find((e) => e.id === employee.id);
    const accessCode = matchedEmp?.accessCode || employee.accessCode;

    const cleanPhone = (employee.phone || '').replace(/[^0-9]/g, '');
    const suggestedPin = cleanPhone.length >= 4 ? cleanPhone.slice(-4) : accessCode;

    res.status(200).json({
      success: true,
      data: {
        token,
        employeeId: employee.id,
        name: employee.name,
        phone: employee.phone,
        role: employee.role,
        accessCode,
        ownerCode,
        suggestedPin,
        merchantName: employee.user?.name || 'Cửa hàng',
      },
    });
  } catch (error) {
    next(error);
  }
};

// 12. Ghi nhận nhân viên xin nghỉ và tự động trừ buổi lương
const recordLeave = async (req, res, next) => {
  try {
    const userId = req.effectiveUserId;
    const { employeeId, date, shift = 'FULL', note } = req.body;

    if (!employeeId || !date) {
      throw new BadRequestError('employeeId và date là bắt buộc.');
    }

    const emp = await prisma.employee.findFirst({
      where: { id: employeeId, userId, isActive: true },
    });

    if (!emp) {
      throw new NotFoundError('Không tìm thấy nhân viên.');
    }

    const targetDate = parseFlexibleDate(date);
    if (!targetDate || isNaN(targetDate.getTime())) {
      throw new BadRequestError('Định dạng ngày xin nghỉ không hợp lệ.');
    }
    targetDate.setHours(0, 0, 0, 0);

    const existing = await prisma.attendance.findFirst({
      where: {
        employeeId,
        date: {
          gte: new Date(targetDate.getTime()),
          lte: new Date(targetDate.getTime() + 24 * 60 * 60 * 1000 - 1),
        },
      },
    });

    let leaveRecord;
    const shiftVal = shift === 'HALF' ? 'HALF' : 'FULL';

    if (existing) {
      leaveRecord = await prisma.attendance.update({
        where: { id: existing.id },
        data: {
          status: 'ABSENT',
          shift: shiftVal,
          note: note ? note.trim() : null,
        },
      });
    } else {
      leaveRecord = await prisma.attendance.create({
        data: {
          employeeId,
          date: targetDate,
          status: 'ABSENT',
          shift: shiftVal,
          note: note ? note.trim() : null,
        },
      });
    }

    const dateStr = targetDate.toISOString().split('T')[0];
    void logActivity(
      userId,
      'RECORD_EMPLOYEE_LEAVE',
      `Ghi nhận xin nghỉ: Nhân viên ${emp.name}, ngày ${dateStr}, ca ${shiftVal === 'HALF' ? 'Nửa ngày (0.5 buổi)' : 'Cả ngày (1 buổi)'}${note ? ` - Lý do: ${note}` : ''}`
    );

    res.status(200).json({
      success: true,
      data: leaveRecord,
      message: 'Ghi nhận xin nghỉ thành công.',
    });
  } catch (error) {
    next(error);
  }
};

// 13. Xóa bản ghi xin nghỉ
const deleteLeave = async (req, res, next) => {
  try {
    const userId = req.effectiveUserId;
    const { id } = req.params;

    const leave = await prisma.attendance.findUnique({
      where: { id },
      include: { employee: true },
    });

    if (!leave || leave.employee.userId !== userId) {
      throw new NotFoundError('Không tìm thấy bản ghi nghỉ phép hoặc bạn không có quyền xóa.');
    }

    await prisma.attendance.delete({
      where: { id },
    });

    void logActivity(
      userId,
      'DELETE_EMPLOYEE_LEAVE',
      `Xóa bản ghi xin nghỉ của nhân viên ${leave.employee.name} ngày ${leave.date.toISOString().split('T')[0]}`
    );

    res.status(200).json({
      success: true,
      message: 'Đã xóa bản ghi nghỉ phép thành công.',
    });
  } catch (error) {
    next(error);
  }
};

// 14. Tạo đường dẫn chung cho toàn bộ nhân sự (kèm mã xác thực riêng cho từng nhân viên & mã Chủ cơ sở)
const getGeneralEmployeeShareLink = async (req, res, next) => {
  try {
    const userId = req.effectiveUserId;

    const { user, ownerCode, employees } = await ensureSalaryPortalCodes(userId);

    if (!user) {
      throw new NotFoundError('Không tìm thấy thông tin cửa hàng.');
    }

    // Tạo token chung cho cửa hàng/chủ buôn
    const token = jwt.sign(
      {
        userId,
        type: 'STAFF_PORTAL',
      },
      PORTAL_SESSION_SECRET,
      { expiresIn: '365d' }
    );

    res.status(200).json({
      success: true,
      data: {
        token,
        merchantName: user.name || 'Cửa hàng',
        totalEmployees: employees.length,
        ownerCode,
        employees: employees.map((e) => ({
          id: e.id,
          name: e.name,
          role: e.role || 'Nhân viên',
          phone: e.phone,
          accessCode: e.accessCode,
        })),
      },
    });
  } catch (error) {
    next(error);
  }
};

// 15. Cấp lại hoặc cập nhật mã xác thực tra cứu lương (cho Chủ cơ sở hoặc cho từng Nhân viên)
const regenerateSalaryAccessCode = async (req, res, next) => {
  try {
    const userId = req.effectiveUserId;
    const { targetType = 'EMPLOYEE', employeeId, customCode } = req.body;

    const { ownerCode: currentOwnerCode, employees } = await ensureSalaryPortalCodes(userId);
    const usedCodes = new Set();
    if (currentOwnerCode) usedCodes.add(currentOwnerCode);
    employees.forEach((e) => {
      if (e.accessCode) usedCodes.add(e.accessCode);
    });

    const cleanCustom = customCode ? customCode.toString().trim() : '';
    if (cleanCustom) {
      if (cleanCustom.length < 4 || cleanCustom.length > 10) {
        throw new BadRequestError('Mã xác thực phải có từ 4 đến 10 ký tự.');
      }
      const isDuplicateOwner = targetType !== 'OWNER' && cleanCustom === currentOwnerCode;
      const isDuplicateEmp = employees.some(
        (e) => e.accessCode === cleanCustom && (targetType === 'OWNER' || e.id !== employeeId)
      );
      if (isDuplicateOwner || isDuplicateEmp) {
        throw new BadRequestError('Mã xác thực này đã được sử dụng cho người khác. Vui lòng chọn mã khác.');
      }
    }

    const newCode = cleanCustom || generateUnique4DigitCode(usedCodes);

    if (targetType === 'OWNER') {
      await prisma.user.update({
        where: { id: userId },
        data: { salaryPortalOwnerCode: newCode },
      });
    } else {
      if (!employeeId) {
        throw new BadRequestError('Vui lòng chọn nhân viên cần cấp lại mã.');
      }
      const targetEmp = employees.find((e) => e.id === employeeId);
      if (!targetEmp) {
        throw new NotFoundError('Không tìm thấy nhân viên.');
      }
      await prisma.employee.update({
        where: { id: employeeId },
        data: { accessCode: newCode },
      });
    }

    const updatedData = await ensureSalaryPortalCodes(userId);

    res.status(200).json({
      success: true,
      message: targetType === 'OWNER'
        ? `Đã đổi mã xác thực của Chủ cơ sở thành: ${newCode}`
        : `Đã cấp mã xác thực mới: ${newCode}`,
      data: {
        newCode,
        ownerCode: updatedData.ownerCode,
        employees: updatedData.employees.map((e) => ({
          id: e.id,
          name: e.name,
          role: e.role || 'Nhân viên',
          phone: e.phone,
          accessCode: e.accessCode,
        })),
      },
    });
  } catch (error) {
    next(error);
  }
};

// Lấy danh sách nhân viên đến kỳ trả lương định kỳ theo ngày (ví dụ 10 ngày/lần)
const getSalaryCycleDueEmployees = async (req, res, next) => {
  try {
    const userId = req.effectiveUserId;
    const cycleEmployees = await prisma.employee.findMany({
      where: {
        userId,
        isActive: true,
        salaryCycleDays: { gt: 0 },
      },
      select: {
        id: true,
        name: true,
        phone: true,
        role: true,
        baseSalary: true,
        startDate: true,
        salaryCycleDays: true,
        createdAt: true,
      },
      orderBy: { name: 'asc' },
    });

    if (cycleEmployees.length === 0) {
      return res.status(200).json({
        success: true,
        data: { totalDueCount: 0, items: [] },
      });
    }

    const empIds = cycleEmployees.map((e) => e.id);
    const paidPayments = await prisma.salaryPayment.findMany({
      where: {
        employeeId: { in: empIds },
        status: 'PAID',
      },
      select: {
        employeeId: true,
        toDate: true,
        paidAt: true,
        createdAt: true,
      },
      orderBy: [{ toDate: 'desc' }, { paidAt: 'desc' }, { createdAt: 'desc' }],
    });

    const latestPaidByEmpId = new Map();
    for (const p of paidPayments) {
      if (!latestPaidByEmpId.has(p.employeeId)) {
        latestPaidByEmpId.set(p.employeeId, p);
      }
    }

    const now = new Date();
    const dueItems = [];
    for (const emp of cycleEmployees) {
      const cycleStatus = evaluateEmployeeSalaryCycle(emp, latestPaidByEmpId.get(emp.id) || null, now);
      if (cycleStatus && cycleStatus.isDue) {
        dueItems.push({
          employeeId: emp.id,
          id: emp.id,
          name: emp.name,
          phone: emp.phone,
          role: emp.role,
          baseSalary: parseFloat(emp.baseSalary || 0),
          startDate: emp.startDate,
          ...cycleStatus,
        });
      }
    }

    // Sắp xếp người quá hạn nhiều nhất lên đầu
    dueItems.sort((a, b) => a.daysRemaining - b.daysRemaining);

    return res.status(200).json({
      success: true,
      data: {
        totalDueCount: dueItems.length,
        items: dueItems,
      },
    });
  } catch (error) {
    next(error);
  }
};

module.exports = {
  getEligibleDaysForEmployee,
  evaluateEmployeeSalaryCycle,
  calculateCarryOver,
  ensureSalaryPortalCodes,
  getEmployees,
  getSalaryCycleDueEmployees,
  createEmployee,
  updateEmployee,
  deleteEmployee,
  getAttendances,
  saveAttendance,
  recordLeave,
  deleteLeave,
  createSalaryAdvance,
  calculateSalary,
  previewSalary,
  paySalary,
  getEmployeeHistory,
  getEmployeeShareLink,
  getGeneralEmployeeShareLink,
  regenerateSalaryAccessCode,
};
