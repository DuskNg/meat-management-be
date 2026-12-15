// meat-management-be/src/services/customerBehaviorService.js
// Hệ thống tự học hành vi mua hàng của Khách hàng (100% động theo lịch sử 60 ngày gần nhất, tự lọc khách lâu không lấy hàng)
// Phục vụ bổ trợ cho AI đọc tích kê / video (giải mã viết tắt, điền món tủ, phân biệt khách trùng tên, cảnh báo lệch số cân/tiền, nhận diện khách nhập nhanh).

const prisma = require('../utils/db');

// Thời gian lưu cache hồ sơ hành vi trong RAM (5 phút) để không truy vấn lặp khi AI xử lý nhiều tích kê liên tiếp
const CACHE_TTL_MS = 5 * 60 * 1000;
const profileCache = new Map(); // userId -> { expiresAt, profilesMap, activeList }

// Danh sách tên món chung chung / không mang nghĩa loại thịt cụ thể
const GENERIC_ITEM_NAMES = new Set([
  '',
  'thit',
  'thit bo',
  'thit le',
  'mon le',
  'tien hang',
  'nhap nhanh',
  'hang',
  'bo',
]);

// Chuẩn hóa chuỗi tiếng Việt không dấu, chữ thường để so khớp ổn định
const normalizeText = (str) =>
  String(str || '')
    .normalize('NFD')
    .replace(/[\u0300-\u036f]/g, '')
    .replace(/đ/gi, 'd')
    .toLowerCase()
    .replace(/[()\-–—:+*.,/\\_]/g, ' ')
    .replace(/\s+/g, ' ')
    .trim();

// Tính phân vị trên mảng số thực đã sắp xếp tăng dần
const percentileFloat = (sortedArr, p) => {
  if (!sortedArr || sortedArr.length === 0) return 0;
  if (sortedArr.length === 1) return sortedArr[0];
  const idx = (sortedArr.length - 1) * p;
  const lo = Math.floor(idx);
  const hi = Math.ceil(idx);
  if (lo === hi) return sortedArr[lo];
  return sortedArr[lo] + (sortedArr[hi] - sortedArr[lo]) * (idx - lo);
};

// Làm tròn số kg gọn gàng (tối đa 2 chữ số thập phân)
const roundQty = (val) => Math.round((Number(val) || 0) * 100) / 100;

// Format số tiền ngắn gọn phục vụ thông điệp cảnh báo (VD: 2,4tr hoặc 450.000đ)
const formatCompactVND = (val) => {
  const num = Math.round(Number(val) || 0);
  if (num >= 1000000) {
    const m = num / 1000000;
    const formatted = m >= 100 ? Math.round(m).toString() : (Math.round(m * 10) / 10).toString().replace('.', ',');
    return `${formatted}tr`;
  }
  return `${new Intl.NumberFormat('vi-VN').format(num)}đ`;
};

// Kiểm tra một dòng item có phải là món thịt thực sự (có productId và số kg > 0) hay không
const isRealMeatTransactionItem = (item) => {
  if (!item || !item.productId) return false;
  const qty = parseFloat(item.quantity);
  if (isNaN(qty) || qty <= 0) return false;
  const name = normalizeText(item.product?.name || item.productName || '');
  if (!name || name === 'tien hang' || name === 'nhap nhanh') return false;
  return true;
};

/**
 * Xây dựng hồ sơ hành vi cho 1 khách hàng từ danh sách giao dịch DEBT (hàm thuần, dễ kiểm thử).
 * @param {object} customer - { id, name }
 * @param {Array} transactions - Danh sách giao dịch DEBT trong cửa sổ thời gian (60 ngày)
 * @param {object} options - { now, activeWithinDays = 30, minOrders = 2 }
 * @returns {object|null} Hồ sơ hành vi hoặc null nếu khách không còn hoạt động / quá ít đơn
 */
const buildCustomerProfileFromTransactions = (customer, transactions = [], options = {}) => {
  const now = options.now ? new Date(options.now) : new Date();
  const activeWithinDays = options.activeWithinDays ?? 30;
  const minOrders = options.minOrders ?? 2;

  const validTxs = (transactions || []).filter((tx) => {
    const amt = Math.round(Number(tx.totalAmount || 0));
    return amt > 0 && tx.date;
  });

  if (validTxs.length < minOrders) return null;

  // Tìm ngày đặt hàng gần nhất để loại trừ các khách lâu không lấy hàng
  let lastOrderTime = 0;
  for (const tx of validTxs) {
    const t = new Date(tx.date).getTime();
    if (!isNaN(t) && t > lastOrderTime) lastOrderTime = t;
  }
  if (!lastOrderTime) return null;

  const daysSinceLastOrder = (now.getTime() - lastOrderTime) / (24 * 60 * 60 * 1000);
  if (daysSinceLastOrder > activeWithinDays) {
    return null;
  }

  // Tính trung vị sơ bộ để lọc ngoại lai cực lớn (> 6x trung vị) khi tính khoảng tiền chuẩn
  const rawAmounts = validTxs.map((tx) => Math.round(Number(tx.totalAmount || 0))).sort((a, b) => a - b);
  const roughMedian = percentileFloat(rawAmounts, 0.5);
  const filteredAmounts = validTxs.length >= 5 && roughMedian > 0
    ? rawAmounts.filter((a) => a <= roughMedian * 6)
    : rawAmounts;
  const activeAmounts = filteredAmounts.length >= 3 ? filteredAmounts : rawAmounts;

  let detailCount = 0;
  let quickCount = 0;
  // Thống kê từng món: đếm số đơn chứa món đó (orderHits) và danh sách số kg từng lần lấy
  const productStats = new Map(); // productId -> { productId, productName, normName, orderHits, qtys: [] }

  for (const tx of validTxs) {
    const realItems = (tx.items || []).filter(isRealMeatTransactionItem);
    if (realItems.length > 0) {
      detailCount += 1;
      const seenProductInTx = new Set();
      for (const it of realItems) {
        const pid = it.productId;
        const pName = String(it.product?.name || it.productName || '').trim();
        const qty = parseFloat(it.quantity);
        if (!productStats.has(pid)) {
          productStats.set(pid, {
            productId: pid,
            productName: pName,
            normName: normalizeText(pName),
            orderHits: 0,
            qtys: [],
          });
        }
        const stat = productStats.get(pid);
        stat.qtys.push(qty);
        if (!seenProductInTx.has(pid)) {
          stat.orderHits += 1;
          seenProductInTx.add(pid);
        }
      }
    } else {
      quickCount += 1;
    }
  }

  const orderCount = validTxs.length;
  const detailRatio = detailCount / orderCount;
  const quickRatio = quickCount / orderCount;

  let preferredMode = 'MIXED';
  if (detailRatio >= 0.75) {
    preferredMode = 'DETAILED';
  } else if (quickRatio >= 0.75) {
    preferredMode = 'QUICK';
  }

  // Tổng hợp top mặt hàng theo tần suất xuất hiện trong các đơn chi tiết
  const denomForProductFreq = Math.max(1, detailCount);
  const topProducts = Array.from(productStats.values())
    .map((stat) => {
      const sortedQtys = [...stat.qtys].sort((a, b) => a - b);
      return {
        productId: stat.productId,
        productName: stat.productName,
        normName: stat.normName,
        count: stat.orderHits,
        lineCount: sortedQtys.length,
        freqRatio: Math.round((stat.orderHits / denomForProductFreq) * 1000) / 1000,
        medianQty: roundQty(percentileFloat(sortedQtys, 0.5)),
        p15Qty: roundQty(percentileFloat(sortedQtys, 0.15)),
        p85Qty: roundQty(percentileFloat(sortedQtys, 0.85)),
        minQty: roundQty(sortedQtys[0] || 0),
        maxQty: roundQty(sortedQtys[sortedQtys.length - 1] || 0),
      };
    })
    .sort((a, b) => b.count - a.count || b.lineCount - a.lineCount);

  // Xác định "món tủ" (Signature Product): khách chuyên lấy 1 món chiếm >= 90% đơn chi tiết (ít nhất 3 đơn chi tiết)
  const signatureProduct =
    preferredMode === 'DETAILED' &&
    detailCount >= 3 &&
    topProducts.length > 0 &&
    topProducts[0].freqRatio >= 0.9 &&
    (topProducts.length === 1 || topProducts[1].freqRatio <= 0.25)
      ? topProducts[0]
      : null;

  return {
    customerId: customer.id,
    customerName: customer.name,
    orderCount,
    detailCount,
    quickCount,
    lastOrderDate: new Date(lastOrderTime),
    daysSinceLastOrder: Math.round(daysSinceLastOrder),
    preferredMode, // 'DETAILED' | 'QUICK' | 'MIXED'
    detailRatio: Math.round(detailRatio * 1000) / 1000,
    quickRatio: Math.round(quickRatio * 1000) / 1000,
    medianAmount: Math.round(percentileFloat(activeAmounts, 0.5)),
    p15Amount: Math.round(percentileFloat(activeAmounts, 0.15)),
    p85Amount: Math.round(percentileFloat(activeAmounts, 0.85)),
    topProducts,
    signatureProduct,
  };
};

/**
 * Xóa cache hồ sơ hành vi của 1 chủ buôn (hoặc toàn bộ nếu không truyền userId)
 */
const invalidateCustomerBehaviorCache = (userId = null) => {
  if (userId) {
    profileCache.delete(userId);
  } else {
    profileCache.clear();
  }
};

/**
 * Lấy bản đồ hồ sơ hành vi cho toàn bộ khách hàng đang hoạt động của chủ buôn (có cache 5 phút)
 * @param {string} userId
 * @param {object} options - { lookbackDays = 60, activeWithinDays = 30, minOrders = 2, forceRefresh = false }
 * @returns {Promise<{ profilesMap: Map<string, object>, activeList: Array<object> }>}
 */
const getCustomerBehaviorProfiles = async (userId, options = {}) => {
  if (!userId) {
    return { profilesMap: new Map(), activeList: [] };
  }

  const nowMs = Date.now();
  const cached = profileCache.get(userId);
  if (!options.forceRefresh && cached && cached.expiresAt > nowMs) {
    return { profilesMap: cached.profilesMap, activeList: cached.activeList };
  }

  const lookbackDays = options.lookbackDays ?? 60;
  const activeWithinDays = options.activeWithinDays ?? 30;
  const minOrders = options.minOrders ?? 2;
  const cutoffDate = new Date(nowMs - lookbackDays * 24 * 60 * 60 * 1000);

  // Truy vấn danh sách khách hàng đang hoạt động (không nợ xấu) và các đơn DEBT trong 60 ngày gần nhất
  const [customers, transactions] = await Promise.all([
    prisma.customer.findMany({
      where: { userId, isActive: true, isBadDebt: false },
      select: { id: true, name: true },
    }),
    prisma.transaction.findMany({
      where: {
        userId,
        date: { gte: cutoffDate },
        customer: { isActive: true, isBadDebt: false },
      },
      select: {
        id: true,
        customerId: true,
        date: true,
        totalAmount: true,
        items: {
          select: {
            productId: true,
            quantity: true,
            product: { select: { name: true } },
          },
        },
      },
    }),
  ]);

  // Gom giao dịch theo từng khách hàng
  const txByCustomer = new Map();
  for (const tx of transactions) {
    if (!tx.customerId) continue;
    if (!txByCustomer.has(tx.customerId)) {
      txByCustomer.set(tx.customerId, []);
    }
    txByCustomer.get(tx.customerId).push(tx);
  }

  const profilesMap = new Map();
  const activeList = [];

  for (const cust of customers) {
    const custTxs = txByCustomer.get(cust.id) || [];
    const profile = buildCustomerProfileFromTransactions(cust, custTxs, {
      now: new Date(nowMs),
      activeWithinDays,
      minOrders,
    });
    if (profile) {
      profilesMap.set(cust.id, profile);
      activeList.push(profile);
    }
  }

  // Sắp xếp danh sách khách hoạt động theo số đơn giảm dần
  activeList.sort((a, b) => b.orderCount - a.orderCount);

  profileCache.set(userId, {
    expiresAt: nowMs + CACHE_TTL_MS,
    profilesMap,
    activeList,
  });

  return { profilesMap, activeList };
};

/**
 * MỤC 1 (Nhóm 1): Giải mã tên món viết tắt / chữ mờ / tên chưa khớp dựa trên hồ sơ hành vi khách hàng.
 * Chỉ dùng làm phương án bổ trợ khi logic chuẩn hiện tại chưa khớp được hoặc gặp chữ viết tắt mơ hồ.
 * @param {string} rawItemName - Tên món AI bóc tách được
 * @param {object} profile - Hồ sơ hành vi của khách hàng đã khớp
 * @param {Array} products - Danh mục sản phẩm hiện có của chủ buôn
 * @returns {{ product: object, reason: string, confidence: number } | null}
 */
const resolveAmbiguousProductByBehavior = (rawItemName, profile, products = []) => {
  if (!profile || !Array.isArray(profile.topProducts) || profile.topProducts.length === 0) {
    return null;
  }
  const clean = normalizeText(rawItemName);
  if (!clean || GENERIC_ITEM_NAMES.has(clean)) return null;

  const productById = new Map((products || []).map((p) => [p.id, p]));
  const candidates = [];

  for (const tp of profile.topProducts) {
    // Chỉ xét các món khách thực sự có thói quen lấy (>= 15% đơn hoặc >= 3 lần)
    if (tp.freqRatio < 0.15 && tp.count < 3) continue;
    const prod = productById.get(tp.productId);
    if (!prod) continue;

    const pNorm = tp.normName;
    const pWords = pNorm.split(' ').filter(Boolean);
    const firstWord = pWords[0] || '';
    const initials = pWords.map((w) => w[0]).join('');

    let matchQuality = 0;
    let matchType = '';

    // 1. Viết tắt 1 ký tự (VD: "s" -> Sườn / Sườn xg; "t" -> Tái / Thăn; "g" -> Gầu / Gân; "c" -> Chín / Cổ bò)
    if (clean.length === 1) {
      if (firstWord.startsWith(clean)) {
        matchQuality = 0.7;
        matchType = 'single_initial';
      }
    }
    // 2. Viết tắt chữ cái đầu các từ (VD: "bb" -> Bắp bò, "tb" -> Thăn bò, "db" -> Diềm bò, "sx" -> Sườn xg)
    else if (clean.length <= 3 && initials.startsWith(clean)) {
      matchQuality = 0.8;
      matchType = 'acronym';
    }
    // 3. Khớp tiền tố của từ đầu tiên hoặc chứa trọn từ khóa (VD: "vai" -> Lạc vai / Lá vai, "suon" -> Sườn / Sườn xg, "be" -> Bê sữa / Bê ba chỉ)
    else if (firstWord.startsWith(clean) || pNorm.includes(clean) || clean.includes(firstWord)) {
      matchQuality = 0.85;
      matchType = 'prefix_or_substring';
    }
    // 4. Khớp từng từ rời trong cụm từ (VD: "ba chi" -> Bê ba chỉ)
    else {
      const cWords = clean.split(' ').filter((w) => w.length >= 2);
      if (cWords.length > 0 && cWords.every((w) => pWords.some((pw) => pw.startsWith(w)))) {
        matchQuality = 0.8;
        matchType = 'token_prefix';
      }
    }

    if (matchQuality > 0) {
      // Điểm tổng hợp = chất lượng khớp chữ * tần suất lấy hàng của khách
      const score = matchQuality * (0.4 + tp.freqRatio * 0.6);
      candidates.push({
        product: prod,
        topProduct: tp,
        score,
        matchType,
      });
    }
  }

  if (candidates.length === 0) return null;

  candidates.sort((a, b) => b.score - a.score || b.topProduct.freqRatio - a.topProduct.freqRatio);
  const best = candidates[0];
  const second = candidates[1];

  // Chỉ tự tin chọn nếu chỉ có 1 ứng viên HOẶC ứng viên số 1 vượt trội rõ rệt về tần suất (>= 1.5x so với số 2)
  if (second && best.topProduct.freqRatio < second.topProduct.freqRatio * 1.5) {
    return null;
  }

  return {
    product: best.product,
    reason: `Hành vi khách "${profile.customerName}": "${rawItemName}" → "${best.product.name}" (${Math.round(best.topProduct.freqRatio * 100)}% đơn)`,
    confidence: Math.min(0.95, Math.round(best.score * 100) / 100),
    matchType: best.matchType,
  };
};

/**
 * MỤC 2 (Nhóm 1): Tự điền tên món tủ khi tích kê chỉ ghi số cân (không ghi tên hàng hoặc tên chung chung)
 * Chỉ áp dụng với khách chuyên lấy 1 món chiếm >= 90% đơn (VD: Hương mỹ đình -> xô, Bún riêu HA -> Diềm bò, 794 -> Bắp bò, Bếp tổng -> Sườn xg).
 */
const inferSignatureProductByBehavior = (rawItemName, qty, profile, products = []) => {
  if (!profile || !profile.signatureProduct) return null;
  if (profile.preferredMode !== 'DETAILED') return null;
  const numQty = parseFloat(qty);
  if (isNaN(numQty) || numQty <= 0) return null;

  const clean = normalizeText(rawItemName);
  if (!GENERIC_ITEM_NAMES.has(clean)) return null;

  const prod = (products || []).find((p) => p.id === profile.signatureProduct.productId);
  if (!prod) return null;

  return {
    product: prod,
    reason: `Món tủ của "${profile.customerName}": tự điền "${prod.name}" (${Math.round(profile.signatureProduct.freqRatio * 100)}% đơn, ~${profile.signatureProduct.medianQty}kg)`,
    confidence: Math.min(0.95, profile.signatureProduct.freqRatio),
  };
};

/**
 * MỤC 3 (Nhóm 1): Phân biệt khách hàng trùng tên / gần giống tên dựa vào tập món thịt trong đơn.
 * Chỉ dùng làm phương án bổ trợ khi logic so khớp tên hiện tại chưa chốt được khách (matchedCustomerId === null).
 * @param {string} detectedName - Tên khách AI đọc được (VD: "Chị Tuyết", "Sành lẩu", "Gia Hưng")
 * @param {Array} rawItems - Các dòng món AI đọc được [{ name, quantity }]
 * @param {Array} customers - Danh sách khách hàng active
 * @param {Map} profilesMap - Map<customerId, CustomerProfile>
 * @param {Function} isContradictoryFn - Hàm kiểm tra mâu thuẫn danh tính từ aiInvoiceParser (tùy chọn)
 * @returns {{ customer: object, reason: string, score: number } | null}
 */
const disambiguateCustomerByBehavior = (
  detectedName,
  rawItems = [],
  customers = [],
  profilesMap = new Map(),
  isContradictoryFn = null
) => {
  if (!detectedName || !Array.isArray(rawItems) || rawItems.length === 0) return null;
  if (!profilesMap || profilesMap.size === 0) return null;

  const cleanDetected = normalizeText(detectedName);
  if (!cleanDetected) return null;

  const honorifics = new Set(['chi', 'anh', 'em', 'co', 'chu', 'bac', 'ba', 'ong', 'quan', 'nha', 'hang', 'bep', 'pho', 'bun']);
  const detectedTokens = cleanDetected.split(' ').filter((w) => w.length >= 2 && !honorifics.has(w));
  if (detectedTokens.length === 0) return null;

  // Tìm các ứng viên khách hàng có chung ít nhất 1 từ khóa định danh với tên AI đọc được và có hồ sơ hành vi
  const candidateCustomers = (customers || []).filter((c) => {
    if (!profilesMap.has(c.id)) return false;
    if (typeof isContradictoryFn === 'function' && isContradictoryFn(detectedName, c.name)) {
      return false;
    }
    const cNorm = normalizeText(c.name);
    const cTokens = cNorm.split(' ').filter(Boolean);
    return detectedTokens.some((dt) => cTokens.includes(dt) || cNorm.includes(dt));
  });

  if (candidateCustomers.length === 0) return null;

  // Chuẩn hóa danh sách món trong đơn hiện tại
  const itemNorms = rawItems
    .map((it) => ({
      norm: normalizeText(it?.name || it?.rawName || ''),
      qty: parseFloat(it?.quantity) || null,
    }))
    .filter((it) => it.norm && !GENERIC_ITEM_NAMES.has(it.norm));

  if (itemNorms.length === 0) return null;

  // Chấm điểm mức độ khớp combo món thịt của từng ứng viên
  const scored = candidateCustomers
    .map((cust) => {
      const profile = profilesMap.get(cust.id);
      if (!profile || !profile.topProducts || profile.topProducts.length === 0) {
        return { customer: cust, profile, itemScore: 0, matchedNames: [] };
      }

      let totalWeight = 0;
      const matchedNames = [];

      for (const it of itemNorms) {
        const matchedTp = profile.topProducts.find((tp) => {
          if (tp.normName === it.norm) return true;
          if (tp.normName.includes(it.norm) || it.norm.includes(tp.normName)) return true;
          const tpFirst = tp.normName.split(' ')[0];
          const itFirst = it.norm.split(' ')[0];
          return tpFirst.length >= 3 && tpFirst === itFirst;
        });

        if (matchedTp) {
          let w = 0.5 + matchedTp.freqRatio; // Món càng hay lấy điểm càng cao
          // Thưởng thêm nếu số kg cũng nằm gần trung vị của khách này
          if (it.qty != null && matchedTp.medianQty > 0) {
            const ratio = it.qty / matchedTp.medianQty;
            if (ratio >= 0.4 && ratio <= 2.2) {
              w += 0.25;
            }
          }
          totalWeight += w;
          matchedNames.push(matchedTp.productName);
        }
      }

      const avgScore = totalWeight / itemNorms.length;
      return { customer: cust, profile, itemScore: avgScore, matchedNames };
    })
    .filter((s) => s.itemScore >= 0.55)
    .sort((a, b) => b.itemScore - a.itemScore || b.profile.orderCount - a.profile.orderCount);

  if (scored.length === 0) return null;

  const best = scored[0];
  const second = scored[1];

  // Nếu có từ 2 ứng viên trở lên thì ứng viên đứng đầu phải vượt trội rõ rệt (>= 1.4x) để tránh đoán nhầm
  if (second && best.itemScore < second.itemScore * 1.4) {
    return null;
  }

  return {
    customer: best.customer,
    score: Math.round(best.itemScore * 100) / 100,
    reason: `Phân biệt khách "${detectedName}" → "${best.customer.name}" nhờ combo món quen (${[...new Set(best.matchedNames)].join(', ')})`,
  };
};

/**
 * MỤC 4 & MỤC 5 (Nhóm 1): Kiểm tra bất thường số kg / tổng tiền & nhận diện khách chuyên NHẬP NHANH.
 * Tuyệt đối KHÔNG tự ý sửa số liệu — chỉ trả về danh sách cảnh báo để người dùng kiểm tra nhanh trước khi duyệt.
 */
const detectBehaviorAnomalies = (profile, itemsToCreate = []) => {
  const warnings = [];
  if (!profile) {
    return {
      hasWarnings: false,
      preferredMode: 'UNKNOWN',
      isQuickModeCustomer: false,
      warnings,
    };
  }

  const isQuickModeCustomer = profile.preferredMode === 'QUICK' && profile.orderCount >= 5;
  const topByProductId = new Map((profile.topProducts || []).map((tp) => [tp.productId, tp]));

  let totalOrderAmount = 0;
  let detailedLineCount = 0;

  itemsToCreate.forEach((item, idx) => {
    const qty = item?.quantity != null ? parseFloat(item.quantity) : null;
    const amt = item?.amount != null ? parseFloat(item.amount) : 0;
    if (Number.isFinite(amt) && amt > 0) totalOrderAmount += amt;
    if (qty != null && Number.isFinite(qty) && qty > 0 && item?.matchedProductId) {
      detailedLineCount += 1;
    }

    // Kiểm tra lệch số kg bất thường (dễ gặp khi AI đọc mất/thừa dấu chấm thập phân: VD 0.7kg -> 7kg hoặc 20kg -> 2kg)
    if (item?.matchedProductId && qty != null && Number.isFinite(qty) && qty > 0) {
      const tp = topByProductId.get(item.matchedProductId);
      if (tp && tp.lineCount >= 3 && tp.medianQty > 0) {
        const isTooHigh = qty >= tp.medianQty * 4 && (qty - tp.medianQty) >= 3;
        const isTooLow = tp.medianQty >= 5 && qty <= tp.medianQty / 5;
        if (isTooHigh || isTooLow) {
          warnings.push({
            type: 'QTY_OUTLIER',
            severity: 'warning',
            itemIndex: idx,
            productId: tp.productId,
            productName: tp.productName,
            actualQty: qty,
            expectedMedianQty: tp.medianQty,
            message: `Số cân "${tp.productName}" (${qty}kg) lệch nhiều so với thói quen của "${profile.customerName}" (~${tp.medianQty}kg) — kiểm tra lại dấu chấm thập phân.`,
          });
        }
      }
    }
  });

  // Kiểm tra tổng tiền đơn tăng đột biến (>= 4x trung vị và trung vị >= 300k, có ít nhất 5 đơn mẫu)
  if (
    profile.orderCount >= 5 &&
    profile.medianAmount >= 300000 &&
    totalOrderAmount >= profile.medianAmount * 4
  ) {
    warnings.push({
      type: 'AMOUNT_OUTLIER',
      severity: 'warning',
      actualAmount: Math.round(totalOrderAmount),
      expectedMedianAmount: profile.medianAmount,
      message: `Tổng tiền đơn (${formatCompactVND(totalOrderAmount)}) cao gấp ${Math.round((totalOrderAmount / profile.medianAmount) * 10) / 10} lần mức quen của "${profile.customerName}" (~${formatCompactVND(profile.medianAmount)}).`,
    });
  }

  // Ghi nhận gợi ý kiểu nhập nhanh cho khách chuyên NHẬP NHANH
  if (isQuickModeCustomer && detailedLineCount === 0 && totalOrderAmount > 0) {
    warnings.push({
      type: 'QUICK_MODE_CONFIRMED',
      severity: 'info',
      message: `Khách "${profile.customerName}" thuộc nhóm chuyên NHẬP NHANH tiền hàng (${Math.round(profile.quickRatio * 100)}% đơn, TB ~${formatCompactVND(profile.medianAmount)}).`,
    });
  }

  return {
    hasWarnings: warnings.some((w) => w.severity === 'warning'),
    preferredMode: profile.preferredMode,
    isQuickModeCustomer,
    warnings,
  };
};

/**
 * MỤC 6 (Nhóm 1): Tạo đoạn gợi ý hành vi siêu gọn (ít token) để bơm vào System Instruction của Gemini AI.
 * Ưu tiên các khách có đơn dày hoặc có món tủ đặc trưng để AI đọc chữ viết tay xấu chuẩn xác hơn.
 */
const buildCustomerBehaviorPromptHint = (activeList = [], maxCustomers = 35) => {
  if (!Array.isArray(activeList) || activeList.length === 0) return '';

  // Chọn các khách có hành vi rõ ràng (ưu tiên khách có món chi tiết rõ rệt hoặc khách chuyên nhập nhanh hay gặp)
  const selected = activeList
    .filter((p) => p.orderCount >= 3 && (p.topProducts.length > 0 || p.preferredMode === 'QUICK'))
    .slice(0, maxCustomers);

  if (selected.length === 0) return '';

  const lines = selected.map((p) => {
    if (p.preferredMode === 'QUICK' && p.topProducts.length === 0) {
      return `${p.customerName}: [NHẬP NHANH ~${formatCompactVND(p.medianAmount)}]`;
    }
    const topStr = p.topProducts
      .slice(0, 3)
      .map((tp) => `${tp.productName}(~${tp.medianQty}kg)`)
      .join(', ');
    return `${p.customerName}: ${topStr}`;
  });

  return lines.join(' | ');
};

module.exports = {
  normalizeText,
  buildCustomerProfileFromTransactions,
  getCustomerBehaviorProfiles,
  invalidateCustomerBehaviorCache,
  resolveAmbiguousProductByBehavior,
  inferSignatureProductByBehavior,
  disambiguateCustomerByBehavior,
  detectBehaviorAnomalies,
  buildCustomerBehaviorPromptHint,
};
