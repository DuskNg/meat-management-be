// meat-management-be/src/services/monthlyPriceAuditService.js
// Hệ thống theo dõi ngầm và quét đối soát đồng bộ đơn giá các mặt hàng thịt trong cả tháng cho từng nhà hàng
// Tự động kích hoạt khi nhập/cập nhật công nợ của NGÀY CUỐI CÙNG TRONG THÁNG trên Zalo Portal (100% chỉ đọc, không làm thay đổi giá riêng).

const prisma = require('../utils/db');

// Chuẩn hóa chuỗi tiếng Việt không dấu để nhóm sản phẩm an toàn khi thiếu productId
const normalizeName = (str) =>
  String(str || '')
    .normalize('NFD')
    .replace(/[\u0300-\u036f]/g, '')
    .replace(/đ/gi, 'd')
    .toLowerCase()
    .trim();

// Bóc tách ngày/tháng/năm theo chuẩn múi giờ Việt Nam (UTC+7) và kiểm tra có phải ngày cuối tháng không
const getVNDateComponents = (dateInput) => {
  if (!dateInput) return null;
  const d = new Date(dateInput);
  if (isNaN(d.getTime())) return null;

  const vn = new Date(d.getTime() + 7 * 60 * 60 * 1000);
  const year = vn.getUTCFullYear();
  const month = vn.getUTCMonth() + 1; // 1..12
  const day = vn.getUTCDate(); // 1..31
  const lastDay = new Date(Date.UTC(year, month, 0)).getUTCDate(); // 28, 29, 30 hoặc 31

  const dd = String(day).padStart(2, '0');
  const mm = String(month).padStart(2, '0');
  const lastDD = String(lastDay).padStart(2, '0');

  return {
    year,
    month,
    day,
    lastDay,
    isLastDayOfMonth: day === lastDay,
    dateStr: `${dd}/${mm}`,
    fullDateStr: `${dd}/${mm}/${year}`,
    monthKey: `${mm}/${year}`,
    lastDayStr: `${lastDD}/${mm}/${year}`,
    monthStart: new Date(`${year}-${mm}-01T00:00:00.000+07:00`),
    monthEnd: new Date(`${year}-${mm}-${lastDD}T23:59:59.999+07:00`),
  };
};

// Kiểm tra một dòng hàng có phải là món thịt thực sự (loại bỏ dòng ảo "Tiền hàng" / "Nhập nhanh")
const isRealMeatItem = (item) => {
  if (!item) return false;
  const qty = parseFloat(item.quantity);
  const price = Math.round(Number(item.price || 0));
  if (isNaN(qty) || qty <= 0 || isNaN(price) || price <= 0) return false;
  const rawName = String(item.product?.name || item.productName || item.name || '').trim();
  const norm = normalizeName(rawName);
  if (!norm || norm === 'tien hang' || norm.startsWith('tien ') || norm === 'nhap nhanh') {
    return false;
  }
  return true;
};

/**
 * Hàm thuần: Quét toàn bộ giao dịch trong tháng của 1 nhà hàng để kiểm tra độ đồng bộ đơn giá từng loại thịt.
 * @param {object} customer - { id, name }
 * @param {Array} transactions - Danh sách giao dịch DEBT trong tháng (kèm items)
 * @param {number} year
 * @param {number} month - 1..12
 * @returns {object} Báo cáo đối soát đồng bộ giá tháng
 */
const analyzeMonthlyPriceConsistency = (customer, transactions = [], year, month) => {
  const mm = String(month).padStart(2, '0');
  const lastDay = new Date(Date.UTC(year, month, 0)).getUTCDate();
  const lastDD = String(lastDay).padStart(2, '0');

  const productMap = new Map(); // key -> { productId, productName, occurrences: [{ price, dateStr, fullDateStr, dayNum }] }
  let totalOrdersInMonth = 0;

  for (const tx of transactions || []) {
    const txParts = getVNDateComponents(tx.date);
    if (!txParts) continue;
    const realItems = (tx.items || []).filter(isRealMeatItem);
    if (realItems.length === 0) continue;

    totalOrdersInMonth += 1;

    for (const it of realItems) {
      const productName = String(it.product?.name || it.productName || it.name || '').trim();
      const key = it.productId || `name:${normalizeName(productName)}`;
      const unitPrice = Math.round(Number(it.price || 0));

      if (!productMap.has(key)) {
        productMap.set(key, {
          productId: it.productId || null,
          productName,
          occurrences: [],
        });
      }
      productMap.get(key).occurrences.push({
        price: unitPrice,
        dateStr: txParts.dateStr,
        fullDateStr: txParts.fullDateStr,
        dayNum: txParts.day,
      });
    }
  }

  const products = Array.from(productMap.values()).map((entry) => {
    // Gom các mức giá khác nhau trong tháng cho món thịt này
    const variantMap = new Map(); // price -> { price, count, latestDay, dateSet: Set<string>, dayPairs: Map<dayNum, dateStr> }
    for (const occ of entry.occurrences) {
      if (!variantMap.has(occ.price)) {
        variantMap.set(occ.price, {
          price: occ.price,
          count: 0,
          latestDay: 0,
          dayPairs: new Map(),
        });
      }
      const v = variantMap.get(occ.price);
      v.count += 1;
      if (occ.dayNum > v.latestDay) v.latestDay = occ.dayNum;
      v.dayPairs.set(occ.dayNum, occ.dateStr);
    }

    // Sắp xếp mức giá phổ biến nhất lên đầu (nếu số lần bằng nhau -> ưu tiên mức giá mới nhất trong tháng)
    const variants = Array.from(variantMap.values())
      .sort((a, b) => b.count - a.count || b.latestDay - a.latestDay)
      .map((v, idx) => {
        const sortedDates = Array.from(v.dayPairs.entries())
          .sort((a, b) => a[0] - b[0])
          .map(([, dStr]) => dStr);
        return {
          price: v.price,
          count: v.count,
          dates: sortedDates,
          isMain: idx === 0,
        };
      });

    const mainPrice = variants[0]?.price || 0;
    const isConsistent = variants.length <= 1;

    // Liệt kê chi tiết các ngày bị lệch giá so với mức giá chuẩn (mainPrice)
    const mismatchedDates = [];
    if (!isConsistent) {
      const seenDayPrice = new Set();
      const sortedOccs = [...entry.occurrences].sort((a, b) => a.dayNum - b.dayNum);
      for (const occ of sortedOccs) {
        if (occ.price !== mainPrice) {
          const dedupKey = `${occ.dayNum}_${occ.price}`;
          if (!seenDayPrice.has(dedupKey)) {
            seenDayPrice.add(dedupKey);
            mismatchedDates.push({
              dateStr: occ.dateStr,
              fullDateStr: occ.fullDateStr,
              price: occ.price,
              diff: occ.price - mainPrice,
            });
          }
        }
      }
    }

    return {
      productId: entry.productId,
      productName: entry.productName,
      mainPrice,
      totalLines: entry.occurrences.length,
      isConsistent,
      priceVariants: variants,
      mismatchedDates,
    };
  });

  // Đẩy các món bị lệch giá lên đầu bảng để chủ buôn thấy ngay lập tức
  products.sort((a, b) => {
    if (a.isConsistent !== b.isConsistent) return a.isConsistent ? 1 : -1;
    return b.totalLines - a.totalLines || a.productName.localeCompare(b.productName, 'vi');
  });

  const mismatchedCount = products.filter((p) => !p.isConsistent).length;

  return {
    customerId: customer?.id || null,
    customerName: customer?.name || 'Nhà hàng',
    monthKey: `${mm}/${year}`,
    lastDayOfMonth: `${lastDD}/${mm}/${year}`,
    totalOrdersInMonth,
    totalProducts: products.length,
    isAllConsistent: mismatchedCount === 0,
    mismatchedCount,
    products,
  };
};

/**
 * Quét đồng bộ đơn giá cả tháng của 1 nhà hàng từ Database.
 * Mặc định CHỈ chạy khi ngày giao dịch là NGÀY CUỐI CÙNG CỦA THÁNG (trừ khi truyền options.force = true).
 */
const auditCustomerMonthlyPrices = async (customerId, dateInput, options = {}) => {
  if (!customerId || !dateInput) return null;
  const parts = getVNDateComponents(dateInput);
  if (!parts) return null;

  // Chỉ tự động kích hoạt khi là ngày cuối cùng của tháng (28/29/30/31 tùy tháng)
  if (!options.force && !parts.isLastDayOfMonth) {
    return null;
  }

  const [customer, transactions] = await Promise.all([
    prisma.customer.findUnique({
      where: { id: customerId },
      select: { id: true, name: true },
    }),
    prisma.transaction.findMany({
      where: {
        customerId,
        date: {
          gte: parts.monthStart,
          lte: parts.monthEnd,
        },
      },
      select: {
        id: true,
        date: true,
        items: {
          select: {
            productId: true,
            quantity: true,
            price: true,
            product: { select: { name: true } },
          },
        },
      },
      orderBy: { date: 'asc' },
    }),
  ]);

  if (!customer) return null;

  const report = analyzeMonthlyPriceConsistency(customer, transactions, parts.year, parts.month);
  // Nếu cả tháng khách chỉ ghi nợ nhanh (không có dòng thịt nào có đơn giá) thì không cần bật popup thừa
  if (report.totalProducts === 0) return null;

  return report;
};

module.exports = {
  getVNDateComponents,
  analyzeMonthlyPriceConsistency,
  auditCustomerMonthlyPrices,
};
