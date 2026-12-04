// meat-management-be/src/services/supplierBehaviorService.js
// Hệ thống tự học hành vi nhập hàng Nhà cung cấp (100% động theo dữ liệu lịch sử, tự thích nghi với NCC mới)
// và phát hiện các đơn nhập bất thường (trùng ngày, sai kiểu nhập, lệch khoảng tiền, món lạ, trùng tiền lệch ±2 ngày).

const prisma = require('../utils/db');

// Từ khóa nhận diện các đơn chuyển sổ / nợ cũ / đầu kỳ để loại trừ khỏi mô hình học hành vi (tránh làm méo khoảng tiền chuẩn)
const OPENING_BALANCE_REGEX = /(?:chuyển sổ|chuyen so|nợ cũ|no cu|đầu kỳ|dau ky|tồn cũ|ton cu|tổng hợp cũ|chốt sổ cũ|giấy ghi|từ trước)/i;

// Đánh dấu đơn đã được chủ buôn xác nhận hợp lệ sau khi kiểm tra cảnh báo
const CONFIRMED_VALID_TAG = '[Đã kiểm tra hợp lệ]';

// Helper chuẩn hóa chuỗi tiếng Việt không dấu để so khớp tên thịt
const normalizeText = (str) =>
  String(str || '')
    .normalize('NFD')
    .replace(/[\u0300-\u036f]/g, '')
    .replace(/đ/gi, 'd')
    .toLowerCase()
    .trim();

// Helper chuyển ngày sang chuỗi YYYY-MM-DD theo múi giờ Việt Nam (UTC+7)
const toVNDateKey = (dateInput) => {
  if (!dateInput) return '';
  if (typeof dateInput === 'string' && /^\d{4}-\d{2}-\d{2}$/.test(dateInput.trim())) {
    return dateInput.trim();
  }
  if (typeof dateInput === 'string' && /^\d{1,2}\/\d{1,2}\/\d{4}$/.test(dateInput.trim())) {
    const [d, m, y] = dateInput.trim().split('/');
    return `${y}-${String(m).padStart(2, '0')}-${String(d).padStart(2, '0')}`;
  }
  const d = new Date(dateInput);
  if (isNaN(d.getTime())) return '';
  const vn = new Date(d.getTime() + 7 * 60 * 60 * 1000);
  return `${vn.getUTCFullYear()}-${String(vn.getUTCMonth() + 1).padStart(2, '0')}-${String(vn.getUTCDate()).padStart(2, '0')}`;
};

// Tính khoảng cách số ngày giữa 2 chuỗi YYYY-MM-DD
const diffDaysYMD = (ymdA, ymdB) => {
  if (!ymdA || !ymdB) return 9999;
  const a = new Date(`${ymdA}T00:00:00Z`).getTime();
  const b = new Date(`${ymdB}T00:00:00Z`).getTime();
  if (isNaN(a) || isNaN(b)) return 9999;
  return Math.round(Math.abs(a - b) / (24 * 60 * 60 * 1000));
};

// Format số tiền ngắn gọn (VD: 49tr, 20,5tr, 3,1tr)
const formatCompactVND = (val) => {
  const num = Math.round(Number(val) || 0);
  if (num >= 1000000) {
    const m = num / 1000000;
    const formatted = m >= 100 ? Math.round(m).toString() : (Math.round(m * 10) / 10).toString().replace('.', ',');
    return `${formatted}tr`;
  }
  return `${new Intl.NumberFormat('vi-VN').format(num)}đ`;
};

// Format số tiền đầy đủ có dấu chấm
const formatFullVND = (val) => `${new Intl.NumberFormat('vi-VN').format(Math.round(Number(val) || 0))} đ`;

// Tính phân vị trên mảng số đã sắp xếp tăng dần
const percentile = (sortedArr, p) => {
  if (!sortedArr.length) return 0;
  if (sortedArr.length === 1) return sortedArr[0];
  const idx = (sortedArr.length - 1) * p;
  const lo = Math.floor(idx);
  const hi = Math.ceil(idx);
  if (lo === hi) return sortedArr[lo];
  return Math.round(sortedArr[lo] + (sortedArr[hi] - sortedArr[lo]) * (idx - lo));
};

// Bóc tách danh sách món thịt thực sự (loại bỏ mục ảo "Tiền hàng" hoặc món không có số kg)
const extractRealMeatItems = (itemsInput) => {
  let parsed = [];
  if (Array.isArray(itemsInput)) {
    parsed = itemsInput;
  } else if (typeof itemsInput === 'string' && itemsInput.trim()) {
    try {
      const json = JSON.parse(itemsInput);
      if (Array.isArray(json)) parsed = json;
    } catch {
      parsed = [];
    }
  }

  return parsed
    .map((it) => {
      const name = String(it?.productName || it?.rawName || it?.name || '').trim();
      const qty = parseFloat(it?.quantity);
      const norm = normalizeText(name);
      const isVirtual = !name || norm === 'tien hang' || norm.startsWith('tien ') || norm === 'nhap nhanh';
      return { name, norm, qty: isNaN(qty) ? 0 : qty, isVirtual };
    })
    .filter((it) => !it.isVirtual && it.qty > 0);
};

/**
 * Xây dựng hồ sơ hành vi tự học cho một danh sách giao dịch của một nhà cung cấp (hàm thuần, dễ kiểm thử)
 */
const buildSupplierProfileFromTransactions = (supplier, transactions = []) => {
  const validTxs = (transactions || []).filter((tx) => {
    const amt = Math.round(Number(tx.totalAmount || 0));
    if (amt <= 0) return false;
    // Loại trừ đơn chuyển sổ / nợ đầu kỳ khỏi tập học để không làm lệch mức tiền chuẩn
    if (OPENING_BALANCE_REGEX.test(tx.note || '')) return false;
    return true;
  });

  if (validTxs.length === 0) {
    return {
      supplierId: supplier.id,
      supplierName: supplier.name,
      sampleCount: 0,
      hasEnoughHistory: false,
      preferredMode: 'UNKNOWN', // 'DETAILED' | 'QUICK' | 'MIXED' | 'UNKNOWN'
      detailCount: 0,
      quickCount: 0,
      detailRatio: 0,
      quickRatio: 0,
      medianAmount: 0,
      p15Amount: 0,
      p85Amount: 0,
      minAmount: 0,
      maxAmount: 0,
      topProducts: [],
      knownProductNorms: [],
      multiOrderDayRatio: 0,
      usuallySinglePerDay: true,
      summaryText: 'Nhà cung cấp mới (đang tự học thói quen nhập hàng...)',
    };
  }

  // Bước 1: Tính sơ bộ trung vị toàn bộ để loại trừ các ngoại lai cực lớn (kiểu đơn chuyển sổ cũ không ghi chú > 5x trung vị)
  const rawAmounts = validTxs.map((tx) => Math.round(Number(tx.totalAmount || 0))).sort((a, b) => a - b);
  const roughMedian = percentile(rawAmounts, 0.5);

  const learningTxs = validTxs.length >= 5
    ? validTxs.filter((tx) => {
      const amt = Math.round(Number(tx.totalAmount || 0));
      // Bỏ qua ngoại lai cực đoan (> 6 lần trung vị) khi tính phân vị học thói quen
      return roughMedian <= 0 || amt <= roughMedian * 6;
    })
    : validTxs;

  const activeSet = learningTxs.length >= 3 ? learningTxs : validTxs;

  let detailCount = 0;
  let quickCount = 0;
  const amounts = [];
  const productFreq = new Map();
  const productDisplay = new Map();
  const dayCounts = new Map();

  for (const tx of activeSet) {
    const amt = Math.round(Number(tx.totalAmount || 0));
    amounts.push(amt);
    const dKey = toVNDateKey(tx.date);
    if (dKey) {
      dayCounts.set(dKey, (dayCounts.get(dKey) || 0) + 1);
    }

    const meatItems = extractRealMeatItems(tx.items);
    if (meatItems.length > 0) {
      detailCount += 1;
      for (const it of meatItems) {
        productFreq.set(it.norm, (productFreq.get(it.norm) || 0) + 1);
        if (!productDisplay.has(it.norm)) {
          productDisplay.set(it.norm, it.name);
        }
      }
    } else {
      quickCount += 1;
    }
  }

  amounts.sort((a, b) => a - b);
  const sampleCount = activeSet.length;
  const detailRatio = sampleCount > 0 ? detailCount / sampleCount : 0;
  const quickRatio = sampleCount > 0 ? quickCount / sampleCount : 0;

  let preferredMode = 'MIXED';
  if (sampleCount < 2) {
    preferredMode = detailCount > 0 ? 'DETAILED' : 'QUICK';
  } else if (detailRatio >= 0.75) {
    preferredMode = 'DETAILED';
  } else if (quickRatio >= 0.75) {
    preferredMode = 'QUICK';
  }

  const medianAmount = percentile(amounts, 0.5);
  const p15Amount = percentile(amounts, 0.15);
  const p85Amount = percentile(amounts, 0.85);
  const minAmount = amounts[0] || 0;
  const maxAmount = amounts[amounts.length - 1] || 0;

  const sortedProducts = Array.from(productFreq.entries())
    .sort((a, b) => b[1] - a[1])
    .map(([norm, count]) => ({
      name: productDisplay.get(norm),
      norm,
      count,
    }));

  const totalDays = dayCounts.size || 1;
  let multiOrderDays = 0;
  for (const cnt of dayCounts.values()) {
    if (cnt > 1) multiOrderDays += 1;
  }
  const multiOrderDayRatio = multiOrderDays / totalDays;
  const usuallySinglePerDay = multiOrderDayRatio < 0.2;

  // Tạo câu tóm tắt thói quen ngắn gọn 1 dòng hiển thị ngay dưới ô chọn NCC
  const modeLabel =
    preferredMode === 'DETAILED'
      ? `Nhập chi tiết${sortedProducts.length > 0 ? ` (${sortedProducts.slice(0, 3).map((p) => p.name).join(', ')})` : ''}`
      : preferredMode === 'QUICK'
        ? 'Nhập nhanh theo tiền'
        : 'Nhập chi tiết & nhanh';
  const freqLabel = usuallySinglePerDay ? '1 đơn/ngày' : 'hay nhập nhiều chuyến/ngày';
  const summaryText =
    sampleCount >= 3
      ? `${modeLabel} • TB ~${formatCompactVND(medianAmount)}/đơn • ${freqLabel}`
      : `Mới có ${sampleCount} đơn (đang tự học • TB ~${formatCompactVND(medianAmount)})`;

  return {
    supplierId: supplier.id,
    supplierName: supplier.name,
    sampleCount,
    hasEnoughHistory: sampleCount >= 3,
    preferredMode,
    detailCount,
    quickCount,
    detailRatio: Math.round(detailRatio * 100) / 100,
    quickRatio: Math.round(quickRatio * 100) / 100,
    medianAmount,
    p15Amount,
    p85Amount,
    minAmount,
    maxAmount,
    topProducts: sortedProducts.slice(0, 8),
    knownProductNorms: sortedProducts.map((p) => p.norm),
    multiOrderDayRatio: Math.round(multiOrderDayRatio * 100) / 100,
    usuallySinglePerDay,
    summaryText,
  };
};

/**
 * Tìm NCC phù hợp nhất với đơn đang nhập (khi NCC đang chọn có dấu hiệu bất thường về kiểu nhập / số tiền / món thịt)
 */
const findBestMatchingOtherSupplier = ({
  currentSupplierId,
  entryMode,
  totalAmount,
  realMeatItems,
  profiles,
}) => {
  let best = null;
  let bestScore = 0;

  for (const profile of profiles) {
    if (profile.supplierId === currentSupplierId) continue;
    if (!profile.hasEnoughHistory) continue;

    let score = 0;
    const reasons = [];

    // 1. Khớp kiểu nhập (Nhập nhanh / Nhập chi tiết)
    if (profile.preferredMode === entryMode) {
      score += 3;
      reasons.push(entryMode === 'QUICK' ? 'chuyên nhập nhanh' : 'chuyên nhập chi tiết');
    } else if (profile.preferredMode !== 'MIXED') {
      continue; // Nếu NCC kia ngược hẳn kiểu nhập thì không gợi ý
    }

    // 2. Khớp khoảng tiền quen thuộc (ưu tiên gần trung vị nhất)
    if (totalAmount > 0 && profile.medianAmount > 0) {
      const lower = Math.min(profile.p15Amount * 0.65, profile.medianAmount * 0.45);
      const upper = Math.max(profile.p85Amount * 1.45, profile.medianAmount * 1.8);
      if (totalAmount >= lower && totalAmount <= upper) {
        const closeness = 1 - Math.min(1, Math.abs(totalAmount - profile.medianAmount) / Math.max(profile.medianAmount, 1));
        score += 3 + closeness * 2;
        reasons.push(`mức tiền quen ~${formatCompactVND(profile.medianAmount)}`);
      }
    }

    // 3. Khớp món thịt quen thuộc (nếu nhập chi tiết)
    if (entryMode === 'DETAILED' && realMeatItems.length > 0 && profile.knownProductNorms.length > 0) {
      const matchedCount = realMeatItems.filter((it) => profile.knownProductNorms.includes(it.norm)).length;
      if (matchedCount > 0) {
        score += (matchedCount / realMeatItems.length) * 4;
        reasons.push(`hay giao ${realMeatItems.slice(0, 2).map((i) => i.name).join(', ')}`);
      }
    }

    if (score >= 5 && score > bestScore) {
      bestScore = score;
      best = {
        supplierId: profile.supplierId,
        supplierName: profile.supplierName,
        medianAmount: profile.medianAmount,
        preferredMode: profile.preferredMode,
        reason: reasons.join(', '),
      };
    }
  }

  return best;
};

/**
 * Đánh giá bất thường cho 1 đơn nhập hàng NCC (dùng chung cho cả chặn trước khi lưu lẫn hậu kiểm 7 ngày)
 */
const evaluateTransactionAnomalies = ({
  supplierId,
  totalAmount,
  date,
  items,
  mode,
  note,
  excludeTransactionId = null,
  profilesMap,
  allProfiles,
  recentTransactions,
}) => {
  const warnings = [];
  const amt = Math.round(Number(totalAmount || 0));
  if (amt <= 0) return { hasAnomaly: false, warnings: [], suggestedSupplier: null };

  // Bỏ qua nếu ghi chú là đơn chuyển sổ / nợ đầu kỳ hoặc đã xác nhận hợp lệ
  if (OPENING_BALANCE_REGEX.test(note || '') || String(note || '').includes(CONFIRMED_VALID_TAG)) {
    return { hasAnomaly: false, warnings: [], suggestedSupplier: null };
  }

  const profile = profilesMap.get(supplierId);
  const realMeatItems = extractRealMeatItems(items);
  const entryMode = mode === 'QUICK' || mode === 'DETAILED'
    ? mode
    : (realMeatItems.length > 0 ? 'DETAILED' : 'QUICK');
  const targetDateKey = toVNDateKey(date || new Date());

  // Lọc bỏ chính đơn đang kiểm tra (khi sửa đơn hoặc chạy hậu kiểm)
  const peerTxs = (recentTransactions || []).filter((tx) => tx.id !== excludeTransactionId);

  // ── QUY TẮC 1: Trùng đơn trong cùng ngày cho cùng 1 NCC ──
  const sameDaySameSupplier = peerTxs.filter(
    (tx) => tx.supplierId === supplierId && toVNDateKey(tx.date) === targetDateKey
  );
  if (sameDaySameSupplier.length > 0) {
    const existingAmounts = sameDaySameSupplier.map((t) => formatFullVND(t.totalAmount)).join(', ');
    const isRareMultiDay = !profile || profile.usuallySinglePerDay;
    warnings.push({
      code: 'DUPLICATE_SAME_DAY',
      severity: isRareMultiDay ? 'HIGH' : 'MEDIUM',
      title: `Trùng đơn cùng ngày (${targetDateKey.split('-').reverse().join('/')})`,
      message: `${profile?.supplierName || 'NCC này'} đã có ${sameDaySameSupplier.length} đơn trong ngày (${existingAmounts})${isRareMultiDay ? ' — bình thường chỉ nhập 1 đơn/ngày' : ''}.`,
    });
  }

  // ── QUY TẮC 2: Sai kiểu nhập quen thuộc (Nhập chi tiết <-> Nhập nhanh) ──
  let needsSuggestion = false;
  if (profile && profile.hasEnoughHistory) {
    if (profile.preferredMode === 'DETAILED' && entryMode === 'QUICK') {
      needsSuggestion = true;
      warnings.push({
        code: 'MODE_MISMATCH',
        severity: 'HIGH',
        title: 'Khác kiểu nhập quen thuộc',
        message: `${profile.supplierName} có ${Math.round(profile.detailRatio * 100)}% đơn là nhập chi tiết theo món (${profile.topProducts.slice(0, 3).map((p) => p.name).join(', ')}), nhưng đơn này lại nhập nhanh tiền hàng.`,
      });
    } else if (profile.preferredMode === 'QUICK' && entryMode === 'DETAILED') {
      needsSuggestion = true;
      warnings.push({
        code: 'MODE_MISMATCH',
        severity: 'MEDIUM',
        title: 'Khác kiểu nhập quen thuộc',
        message: `${profile.supplierName} có ${Math.round(profile.quickRatio * 100)}% đơn là nhập nhanh theo tiền, nhưng đơn này lại nhập chi tiết theo món thịt.`,
      });
    }

    // ── QUY TẮC 3: Số tiền lệch bất thường so với khoảng tiền quen thuộc (chặn cả nhầm giữa Đăng ~107tr <-> Vẻ ~49tr và lỗi gõ thiếu/dư số 0) ──
    const highThreshold = Math.max(profile.p85Amount * 1.4, profile.medianAmount * 2.0);
    const lowThreshold = Math.min(profile.p15Amount * 0.85, profile.medianAmount * 0.55);
    if (profile.medianAmount > 0 && amt > highThreshold) {
      needsSuggestion = true;
      const ratio = (amt / profile.medianAmount).toFixed(1).replace('.', ',');
      warnings.push({
        code: 'AMOUNT_TOO_HIGH',
        severity: 'HIGH',
        title: 'Số tiền cao bất thường',
        message: `Số tiền ${formatFullVND(amt)} cao gấp ${ratio} lần mức trung bình của ${profile.supplierName} (~${formatCompactVND(profile.medianAmount)}/đơn). Kiểm tra lại NCC hoặc có bị dư số 0 không!`,
      });
    } else if (profile.medianAmount >= 2000000 && lowThreshold > 0 && amt < lowThreshold) {
      needsSuggestion = true;
      warnings.push({
        code: 'AMOUNT_TOO_LOW',
        severity: 'MEDIUM',
        title: 'Số tiền thấp bất thường',
        message: `Số tiền ${formatFullVND(amt)} thấp hơn nhiều so với mức quen thuộc của ${profile.supplierName} (~${formatCompactVND(profile.medianAmount)}/đơn). Kiểm tra lại có bị thiếu số 0 không!`,
      });
    }

    // ── QUY TẮC 4: Nhập món thịt lạ chưa từng có trong lịch sử NCC (khi NCC đã có >= 5 đơn chi tiết) ──
    if (entryMode === 'DETAILED' && profile.detailCount >= 5 && realMeatItems.length > 0) {
      const unknownItems = realMeatItems.filter((it) => !profile.knownProductNorms.includes(it.norm));
      if (unknownItems.length > 0) {
        needsSuggestion = true;
        warnings.push({
          code: 'UNUSUAL_PRODUCT',
          severity: 'MEDIUM',
          title: 'Món thịt lạ với NCC này',
          message: `${profile.supplierName} chưa từng nhập: ${unknownItems.map((u) => u.name).join(', ')} (thường nhập: ${profile.topProducts.slice(0, 4).map((p) => p.name).join(', ')}).`,
        });
      }
    }
  }

  // ── QUY TẮC 5: Trùng số tiền y hệt ở NCC khác trong khoảng lệch ±2 ngày ──
  if (amt >= 500000 && targetDateKey) {
    const crossMatches = peerTxs.filter((tx) => {
      if (tx.supplierId === supplierId) return false;
      const otherAmt = Math.round(Number(tx.totalAmount || 0));
      if (Math.abs(otherAmt - amt) > 1000) return false;
      const otherDateKey = toVNDateKey(tx.date);
      return diffDaysYMD(targetDateKey, otherDateKey) <= 2;
    });

    if (crossMatches.length > 0) {
      const m = crossMatches[0];
      const otherName = m.supplier?.name || profilesMap.get(m.supplierId)?.supplierName || 'NCC khác';
      const otherDateDisplay = toVNDateKey(m.date).split('-').reverse().join('/');
      warnings.push({
        code: 'CROSS_SUPPLIER_SAME_AMOUNT',
        severity: 'HIGH',
        title: 'Trùng số tiền với NCC khác (±2 ngày)',
        message: `Số tiền ${formatFullVND(amt)} trùng khớp với đơn của NCC "${otherName}" ngày ${otherDateDisplay}. Kiểm tra tránh nhập nhầm hoặc nhập đúp!`,
      });
    }
  }

  // Gợi ý NCC phù hợp nhất nếu có dấu hiệu nhầm NCC
  const suggestedSupplier = needsSuggestion
    ? findBestMatchingOtherSupplier({
      currentSupplierId: supplierId,
      entryMode,
      totalAmount: amt,
      realMeatItems,
      profiles: allProfiles,
    })
    : null;

  return {
    hasAnomaly: warnings.length > 0,
    warnings,
    suggestedSupplier,
  };
};

/**
 * Tải toàn bộ hồ sơ hành vi tự học cho tất cả NCC đang hoạt động của workspace
 */
const computeWorkspaceSupplierProfiles = async (userId) => {
  const [suppliers, allTxs] = await Promise.all([
    prisma.supplier.findMany({
      where: { userId, isActive: true },
      select: { id: true, name: true, phone: true },
      orderBy: { name: 'asc' },
    }),
    prisma.supplierTransaction.findMany({
      where: { supplier: { userId, isActive: true } },
      orderBy: { date: 'desc' },
      select: {
        id: true,
        supplierId: true,
        totalAmount: true,
        date: true,
        items: true,
        note: true,
        createdAt: true,
        supplier: { select: { id: true, name: true } },
      },
    }),
  ]);

  const txBySupplier = new Map();
  for (const tx of allTxs) {
    if (!txBySupplier.has(tx.supplierId)) txBySupplier.set(tx.supplierId, []);
    txBySupplier.get(tx.supplierId).push(tx);
  }

  const profiles = suppliers.map((s) => buildSupplierProfileFromTransactions(s, txBySupplier.get(s.id) || []));
  const profilesMap = new Map(profiles.map((p) => [p.supplierId, p]));

  return { suppliers, allTxs, profiles, profilesMap };
};

/**
 * Kiểm tra trước khi lưu một đơn nhập hàng NCC
 */
const checkSupplierTransactionAnomaly = async (userId, payload) => {
  const { supplierId, totalAmount, date, items, mode, note, excludeTransactionId } = payload || {};
  if (!supplierId) {
    return { hasAnomaly: false, warnings: [], suggestedSupplier: null, profile: null };
  }

  const { allTxs, profiles, profilesMap } = await computeWorkspaceSupplierProfiles(userId);
  const result = evaluateTransactionAnomalies({
    supplierId,
    totalAmount,
    date,
    items,
    mode,
    note,
    excludeTransactionId,
    profilesMap,
    allProfiles: profiles,
    recentTransactions: allTxs,
  });

  return {
    ...result,
    profile: profilesMap.get(supplierId) || null,
  };
};

/**
 * Hậu kiểm tự động các đơn nhập hàng NCC bất thường trong N ngày gần nhất (mặc định 7 ngày)
 */
const getRecentSupplierAnomalies = async (userId, lookbackDays = 7) => {
  const { allTxs, profiles, profilesMap } = await computeWorkspaceSupplierProfiles(userId);
  const now = new Date();
  const cutoffMs = now.getTime() - lookbackDays * 24 * 60 * 60 * 1000;

  // Chỉ quét các đơn mới trong vòng lookbackDays gần nhất (tránh báo lại các đơn chuyển sổ cũ)
  const targetTxs = allTxs.filter((tx) => {
    const d = new Date(tx.date);
    return !isNaN(d.getTime()) && d.getTime() >= cutoffMs;
  });

  const anomalies = [];
  for (const tx of targetTxs) {
    const evaluation = evaluateTransactionAnomalies({
      supplierId: tx.supplierId,
      totalAmount: tx.totalAmount,
      date: tx.date,
      items: tx.items,
      note: tx.note,
      excludeTransactionId: tx.id,
      profilesMap,
      allProfiles: profiles,
      recentTransactions: allTxs,
    });

    if (evaluation.hasAnomaly) {
      anomalies.push({
        id: tx.id,
        supplierId: tx.supplierId,
        supplierName: tx.supplier?.name || profilesMap.get(tx.supplierId)?.supplierName || 'NCC',
        date: tx.date,
        totalAmount: Math.round(Number(tx.totalAmount || 0)),
        note: tx.note || '',
        warnings: evaluation.warnings,
        suggestedSupplier: evaluation.suggestedSupplier,
      });
    }
  }

  return {
    totalCount: anomalies.length,
    lookbackDays,
    items: anomalies,
  };
};

module.exports = {
  CONFIRMED_VALID_TAG,
  buildSupplierProfileFromTransactions,
  evaluateTransactionAnomalies,
  computeWorkspaceSupplierProfiles,
  checkSupplierTransactionAnomaly,
  getRecentSupplierAnomalies,
};
