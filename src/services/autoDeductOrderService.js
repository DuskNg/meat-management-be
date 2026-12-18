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
 * Nếu khách hàng bật tùy chọn autoDeductPreviousOrder:
 * - Tìm NGÀY gần nhất trước ngày của đơn mới (date < đầu ngày đơn mới theo giờ VN) có phát sinh đơn nợ
 * - Lấy TOÀN BỘ các đơn nợ trong chính ngày gần nhất trước đó (ví dụ ngày 16/12 có 2 đơn -> cộng tổng cả 2 đơn)
 * - Chống trừ trùng: bỏ qua nếu ngày đó đã được tự động trừ ([autoDeductDate:DD/MM/YYYY]),
 *   và loại trừ mọi đơn lẻ đã từng bị trừ theo tag cũ ([autoDeductTxId:<id>])
 * - Tạo 1 bản ghi Payment bằng đúng tổng tiền các đơn chưa trừ của ngày đó (giữ nguyên toàn bộ lịch sử đơn cũ)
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
    select: { id: true, name: true, autoDeductPreviousOrder: true },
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

  const deductAmount = Math.round(
    unDeductedOrders.reduce((sum, o) => {
      const val = Number(o.totalAmount);
      return sum + (Number.isFinite(val) && val > 0 ? val : 0);
    }, 0) * 100
  ) / 100;

  if (!Number.isFinite(deductAmount) || deductAmount <= 0) {
    return null;
  }

  const noteText = unDeductedOrders.length > 1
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
};
