// meat-management-be/src/services/autoDeductOrderService.js
// Nghiệp vụ: Khi tạo đơn nợ mới cho khách hàng bật tùy chọn autoDeductPreviousOrder,
// tự động tạo 1 phiếu thu/trừ nợ bằng đúng số tiền của 1 đơn gần nhất thuộc CÁC NGÀY TRƯỚC ĐÓ
// (tuyệt đối KHÔNG trừ đơn cùng ngày hiện tại và KHÔNG trừ trùng 1 đơn cũ 2 lần).

const VN_OFFSET_MS = 7 * 60 * 60 * 1000;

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
 * - Tìm đúng 1 đơn nợ gần nhất thuộc các ngày trước ngày của đơn mới (date < đầu ngày đơn mới theo giờ VN)
 * - Bỏ qua nếu đơn cũ đó đã từng được tự động trừ trước đó (chống trừ 2 lần khi trong ngày có >= 2 đơn)
 * - Tạo 1 bản ghi Payment bằng đúng totalAmount của đơn cũ đó (giữ nguyên lịch sử đơn cũ)
 *
 * @param {object} tx - Prisma transaction client
 * @param {object} params
 * @param {string} params.userId - ID chủ workspace
 * @param {string} params.createdBy - ID người thao tác
 * @param {string} params.customerId - ID khách hàng
 * @param {string} params.newTransactionId - ID đơn nợ mới vừa tạo
 * @param {Date|string} params.newTransactionDate - Ngày của đơn nợ mới
 * @returns {Promise<{ payment: object, deductedTransaction: object } | null>}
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

  // Chỉ tìm đúng 1 đơn nợ gần nhất thuộc CÁC NGÀY TRƯỚC ngày của đơn mới (không lấy đơn cùng ngày)
  const previousOrder = await tx.transaction.findFirst({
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

  if (!previousOrder) {
    return null;
  }

  const deductAmount = Number(previousOrder.totalAmount);
  if (!Number.isFinite(deductAmount) || deductAmount <= 0) {
    return null;
  }

  // Chống trừ trùng cùng 1 đơn cũ nếu trong cùng 1 ngày khách có từ 2 đơn trở lên
  const dedupTag = `[autoDeductTxId:${previousOrder.id}]`;
  const alreadyDeducted = await tx.payment.findFirst({
    where: {
      customerId,
      note: { contains: dedupTag },
    },
    select: { id: true },
  });

  if (alreadyDeducted) {
    return null;
  }

  const prevDateStr = formatVietnamDate(previousOrder.date);
  const payment = await tx.payment.create({
    data: {
      customerId,
      createdBy: createdBy || userId,
      amount: deductAmount,
      paidAt: txDate,
      note: `Tự động trừ đơn cũ ngày ${prevDateStr} (gộp vào đơn mới) ${dedupTag}`,
    },
  });

  return {
    payment,
    deductedTransaction: previousOrder,
  };
};

module.exports = {
  autoDeductPreviousOrderIfEnabled,
  getVietnamStartOfDayUtc,
  formatVietnamDate,
};
