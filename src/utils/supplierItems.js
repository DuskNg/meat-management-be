// meat-management-be/src/utils/supplierItems.js
// NGUỒN DUY NHẤT đọc danh sách món của đơn nhập NCC (cột supplier_transactions.items lưu dạng chuỗi JSON).
// File thuần — KHÔNG import prisma/db — để test được mà không chạm DB.

/**
 * Đọc chuỗi JSON `items` của đơn nhập NCC thành mảng món, chuẩn hóa tên món
 * cho cả đơn nhập tay (productName) và đơn duyệt từ AI (rawName).
 * Chuỗi rỗng / hỏng / không phải mảng → [] (không ném lỗi).
 *
 * @param {string|Array|null|undefined} itemsInput
 * @returns {Array<object>}
 */
const parseSupplierTxItems = (itemsInput) => {
  let raw = itemsInput;
  if (typeof raw === 'string') {
    if (!raw.trim()) return [];
    try {
      raw = JSON.parse(raw);
    } catch {
      return [];
    }
  }
  if (!Array.isArray(raw)) return [];
  return raw.map((it) => ({
    ...it,
    productName: it?.productName || it?.rawName || it?.product?.name || it?.name || 'Thịt',
  }));
};

module.exports = { parseSupplierTxItems };
