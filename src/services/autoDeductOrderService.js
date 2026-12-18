// meat-management-be/src/services/autoDeductOrderService.js
// Nghiệp vụ: Khi tạo đơn nợ mới cho khách hàng bật tùy chọn autoDeductPreviousOrder,
// tự động tạo 1 phiếu thu/trừ nợ bằng TỔNG TIỀN toàn bộ các đơn của NGÀY GẦN NHẤT TRƯỚC ĐÓ
// (tuyệt đối KHÔNG trừ đơn cùng ngày hiện tại và KHÔNG trừ trùng 2 lần khi trong ngày có >= 2 đơn).

const VN_OFFSET_MS = 7 * 60 * 60 * 1000;
const DAY_MS = 24 * 60 * 60 * 1000;

/**
 * Tính mốc bắt đầu ngày hiện tại theo múi giờ Việt Nam (UTC+7) quy về đối tượng Date UTC.
 * @param {Date|string|number} refDate
 * @returns {Date}
 */
const getVietnamStartOfDayUtc = (refDate) => {
  const d = refDate ? new Date(refDate) : new Date();
  const validMs = Number.isNaN(d.getTime()) ? Date.now() : d.getTime();
  const vnShifted = new Date(validMs + VN_OFFSET_MS);
  const year = vnShifted.getUTCFullYear();
  const month = vnShifted.getUTCMonth();
  const day = vnShifted.getUTCDate();
  return new Date(Date.UTC(year, month, day, 0, 0, 0, 0) - VN_OFFSET_MS);
};

/**
 * Định dạng ngày DD/MM/YYYY theo múi giờ Việt Nam để hiển thị trong ghi chú phiếu trừ nợ.
 */
const formatVietnamDate = (dateInput) => {
  const d = dateInput ? new Date(dateInput) : new Date();
  const vnShifted = new Date(d.getTime() + VN_OFFSET_MS);
  const dd = String(vnShifted.getUTCDate()).padStart(2, '0');
  const mm = String(vnShifted.getUTCMonth() + 1).padStart(2, '0');
  const yyyy = vnShifted.getUTCFullYear();
  return `${dd}/${mm}/${yyyy}`;
};

/**
 * Kiểm tra xem ghi chú phiếu thu có phải là phiếu thanh toán tay nhắm đích danh ngày dateStr (DD/MM/YYYY) hay không
 * (ví dụ: "Thanh toán nợ ngày 17/12/2026", "Thanh toán nợ ngày 16/12/2026, 17/12/2026").
 * Không tính các phiếu tự động trừ (đã kiểm tra riêng bằng tag) và không nhầm với phiếu trả hàng.
 */
const isManualPaymentForDate = (note, dateStr) => {
  if (!note || !dateStr) return false;
  const text = String(note);
  if (text.includes('[autoDeductDate:') || text.includes('[autoDeductTxId:')) return false;
  if (!text.includes(dateStr)) return false;
  return /(?:thanh\s*toán|trả\s*nợ|tra\s*no|thu\s*nợ|thu\s*tiền)/i.test(text);
};

/**
 * Nếu khách hàng bật tùy chọn autoDeductPreviousOrder:
 * - Tìm NGÀY gần nhất trước ngày của đơn mới (date < đầu ngày đơn mới theo giờ VN) có phát sinh đơn nợ
 * - Lấy TOÀN BỘ các đơn nợ trong chính ngày gần nhất trước đó (ví dụ ngày 16/12 có 2 đơn -> cộng tổng cả 2 đơn)
 * - Chống trừ trùng & chống âm sang ngày mới bằng 3 lớp bảo vệ:
 *   (1) Bỏ qua nếu ngày đó đã từng tự động trừ ([autoDeductDate:DD/MM/YYYY]) hoặc đơn đã có tag cũ ([autoDeductTxId:<id>])
 *   (2) Kiểm tra tổng công nợ thực tế của CÁC NGÀY TRƯỚC ĐÓ (manualDebt + Σ đơn ngày trước − Σ thanh toán hiện có):
 *       nếu nợ cũ <= 0 (đã thanh toán hết) thì dừng ngay; số tiền trừ tuyệt đối không vượt quá nợ cũ thực tế
 *   (3) Trừ bớt các phiếu thanh toán tay nhắm đích danh ngày trước đó (ví dụ "Thanh toán nợ ngày 17/12/2026")
 *       để không bao giờ thu trùng 2 lần dù khách vẫn còn nợ từ tháng trước
 *
 * @param {object} tx - Prisma transaction client
 * @param {object} params
 * @param {string} params.userId - ID chủ workspace
 * @param {string} params.createdBy - ID người thao tác
 * @param {string} params.customerId - ID khách hàng
 * @param {string} params.newTransactionId - ID đơn nợ mới vừa tạo
 * @param {Date|string} params.newTransactionDate - Ngày của đơn nợ mới
 * @returns {Promise<{ payment: object, deductedTransaction: object, deductedTransactions: object[] } | null>}
 */
const autoDeductPreviousOrderIfEnabled = async (
  tx,
  { userId, createdBy, customerId, newTransactionId, newTransactionDate }
) => {
  if (!tx || !userId || !customerId || !newTransactionId) return null;

  const customer = await tx.customer.findUnique({
    where: { id: customerId },
    select: { id: true, name: true, autoDeductPreviousOrder: true, manualDebt: true },
  });

  if (!customer || !customer.autoDeductPreviousOrder) {
    return null;
  }

  const txDate = newTransactionDate ? new Date(newTransactionDate) : new Date();
  const startOfTxDayUtc = getVietnamStartOfDayUtc(txDate);

  // 1. Tìm đơn nợ mới nhất thuộc CÁC NGÀY TRƯỚC ngày của đơn mới để xác định đúng NGÀY gần nhất trước đó
  const latestPreviousOrder = await tx.transaction.findFirst({
    where: {
      userId,
      customerId,
      id: { not: newTransactionId },
      date: { lt: startOfTxDayUtc },
      totalAmount: { gt: 0 },
    },
    orderBy: [{ date: 'desc' }, { createdAt: 'desc' }],
    select: {
      id: true,
      date: true,
      totalAmount: true,
    },
  });

  if (!latestPreviousOrder) {
    return null;
  }

  // 2. Xác định khung giờ trọn vẹn [00:00, 24:00) giờ VN của ngày gần nhất trước đó
  const startOfPrevDayUtc = getVietnamStartOfDayUtc(latestPreviousOrder.date);
  const endOfPrevDayUtc = new Date(startOfPrevDayUtc.getTime() + DAY_MS);
  const prevDateStr = formatVietnamDate(latestPreviousOrder.date);
  const dayDedupTag = `[autoDeductDate:${prevDateStr}]`;

  // Chống trừ trùng cả ngày nếu trong ngày mới khách có từ 2 đơn trở lên
  const alreadyDeductedDay = await tx.payment.findFirst({
    where: {
      customerId,
      note: { contains: dayDedupTag },
    },
    select: { id: true },
  });

  if (alreadyDeductedDay) {
    return null;
  }

  // 3. Lấy toàn bộ các đơn nợ phát sinh trong chính ngày gần nhất trước đó
  const prevDayOrders = await tx.transaction.findMany({
    where: {
      userId,
      customerId,
      id: { not: newTransactionId },
      date: { gte: startOfPrevDayUtc, lt: endOfPrevDayUtc },
      totalAmount: { gt: 0 },
    },
    orderBy: [{ date: 'asc' }, { createdAt: 'asc' }],
    select: {
      id: true,
      date: true,
      totalAmount: true,
    },
  });

  if (!Array.isArray(prevDayOrders) || prevDayOrders.length === 0) {
    return null;
  }

  // 4. Tương thích ngược với tag cũ [autoDeductTxId:<id>]: loại trừ các đơn đã từng bị trừ trước đó để tuyệt đối không trừ 2 lần
  const legacyDeductPayments = await tx.payment.findMany({
    where: {
      customerId,
      OR: prevDayOrders.map((o) => ({ note: { contains: `[autoDeductTxId:${o.id}]` } })),
    },
    select: { note: true },
  });

  const unDeductedOrders = prevDayOrders.filter((o) => {
    const txTag = `[autoDeductTxId:${o.id}]`;
    return !(legacyDeductPayments || []).some((p) => (p.note || '').includes(txTag));
  });

  if (unDeductedOrders.length === 0) {
    return null;
  }

  const rawPrevDayAmount = Math.round(
    unDeductedOrders.reduce((sum, o) => {
      const val = Number(o.totalAmount);
      return sum + (Number.isFinite(val) && val > 0 ? val : 0);
    }, 0) * 100
  ) / 100;

  if (!Number.isFinite(rawPrevDayAmount) || rawPrevDayAmount <= 0) {
    return null;
  }

  // 5. LỚP BẢO VỆ NỢ CŨ THỰC TẾ: tuyệt đối không trừ vượt quá tổng nợ thực tế của các ngày trước hôm nay
  //    (chống trường hợp chủ đã bấm thu tiền tay trước đó khiến phiếu tự trừ ăn lẹm vào đơn hôm nay gây âm nợ)
  const [priorTxAgg, allPayAgg, manualDayPayments] = await Promise.all([
    tx.transaction.aggregate({
      where: {
        userId,
        customerId,
        id: { not: newTransactionId },
        date: { lt: startOfTxDayUtc },
      },
      _sum: { totalAmount: true },
    }),
    tx.payment.aggregate({
      where: { customerId },
      _sum: { amount: true },
    }),
    tx.payment.findMany({
      where: {
        customerId,
        note: { contains: prevDateStr },
      },
      select: { amount: true, note: true },
    }),
  ]);

  const manualDebtNum = Number(customer.manualDebt) || 0;
  const priorTxTotal = Number(priorTxAgg?._sum?.totalAmount) || 0;
  const existingPayTotal = Number(allPayAgg?._sum?.amount) || 0;
  const priorDaysOutstandingDebt = Math.round((manualDebtNum + priorTxTotal - existingPayTotal) * 100) / 100;

  if (!Number.isFinite(priorDaysOutstandingDebt) || priorDaysOutstandingDebt <= 0) {
    return null;
  }

  // 6. LỚP BẢO VỆ PHIẾU THU TAY ĐÍCH DANH NGÀY: loại trừ khoản đã bấm "Thanh toán nợ ngày DD/MM/YYYY"
  //    (ngay cả khi khách vẫn còn nợ cũ của các tháng trước)
  const manualPaidForPrevDay = (manualDayPayments || []).reduce((sum, p) => {
    if (!isManualPaymentForDate(p.note, prevDateStr)) return sum;
    const amt = Number(p.amount);
    return sum + (Number.isFinite(amt) && amt > 0 ? amt : 0);
  }, 0);

  const remainingPrevDayAmount = Math.round(Math.max(0, rawPrevDayAmount - manualPaidForPrevDay) * 100) / 100;
  const deductAmount = Math.round(Math.min(remainingPrevDayAmount, priorDaysOutstandingDebt) * 100) / 100;

  if (!Number.isFinite(deductAmount) || deductAmount <= 0) {
    return null;
  }

  const isPartialDeduction = deductAmount < rawPrevDayAmount;
  const noteText = isPartialDeduction
    ? `Tự động trừ phần nợ còn lại ngày ${prevDateStr} (gộp vào đơn mới) ${dayDedupTag}`
    : unDeductedOrders.length > 1
      ? `Tự động trừ ${unDeductedOrders.length} đơn cũ ngày ${prevDateStr} (gộp vào đơn mới) ${dayDedupTag}`
      : `Tự động trừ đơn cũ ngày ${prevDateStr} (gộp vào đơn mới) ${dayDedupTag} [autoDeductTxId:${unDeductedOrders[0].id}]`;

  const payment = await tx.payment.create({
    data: {
      customerId,
      createdBy: createdBy || userId,
      amount: deductAmount,
      paidAt: txDate,
      note: noteText,
    },
  });

  return {
    payment,
    deductedTransaction: latestPreviousOrder,
    deductedTransactions: unDeductedOrders,
  };
};

module.exports = {
  autoDeductPreviousOrderIfEnabled,
  getVietnamStartOfDayUtc,
  formatVietnamDate,
  isManualPaymentForDate,
};
