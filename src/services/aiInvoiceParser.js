// meat-management-be/src/services/aiInvoiceParser.js
const fs = require('fs');
const path = require('path');
const prisma = require('../utils/db');
const { callGeminiWithRetry, uploadBufferToGeminiFileApi } = require('../utils/geminiHelper');
const { emitWorkspaceEvent } = require('../utils/socket');
const {
  getCustomerBehaviorProfiles,
  resolveAmbiguousProductByBehavior,
  inferSignatureProductByBehavior,
  disambiguateCustomerByBehavior,
  detectBehaviorAnomalies,
} = require('./customerBehaviorService');
let sharp = null;
try { sharp = require('sharp'); } catch {}

// Helper thu gọn ảnh > 350KB trước khi gửi Gemini Vision giúp giảm băng thông và tăng tốc OCR 2-4x
const optimizeImageBufferForGemini = async (buffer, mimeType) => {
  if (!sharp || !buffer || !mimeType || mimeType.startsWith('video/') || buffer.length <= 350 * 1024) {
    return { buffer, mimeType };
  }
  try {
    const compressed = await sharp(buffer)
      .rotate()
      .resize(1600, 1600, { fit: 'inside', withoutEnlargement: true })
      .jpeg({ quality: 85 })
      .toBuffer();
    if (compressed && compressed.length > 0 && compressed.length < buffer.length) {
      return { buffer: compressed, mimeType: 'image/jpeg' };
    }
  } catch (_) {}
  return { buffer, mimeType };
};

// Helper loại bỏ dấu tiếng Việt để so khớp tên khách hàng và tên sản phẩm thịt
const removeDiacritics = (str) => {
  if (!str) return '';
  return str
    .normalize('NFD')
    .replace(/[\u0300-\u036f]/g, '')
    .replace(/đ/g, 'd')
    .replace(/Đ/g, 'D');
};

/**
 * Kiểm tra xem tên AI bóc tách (detectedName) có mâu thuẫn hiển nhiên với tên khách hàng (customerName) không.
 * Ngăn chặn tuyệt đối việc AI gán nhầm hoặc học sai từ điển làm lây lan lệch khách hàng!
 */
const isCustomerNameContradictory = (detectedName, customerName) => {
  if (!detectedName || !customerName) return false;
  const dClean = removeDiacritics(String(detectedName).toLowerCase().trim());
  const cClean = removeDiacritics(String(customerName).toLowerCase().trim());
  const dNoSpace = dClean.replace(/\s+/g, '');
  const cNoSpace = cClean.replace(/\s+/g, '');

  // 1. Bếp 3 miền kim liên
  const isD3Mien = dClean.includes('3 mien') || dClean.includes('ba mien') || dClean.includes('kim lien') || dNoSpace.includes('3mien') || dNoSpace.includes('kimlien');
  const isC3Mien = cClean.includes('3 mien') || cClean.includes('ba mien') || cClean.includes('kim lien') || cNoSpace.includes('3mien') || cNoSpace.includes('kimlien');
  if (isD3Mien && !isC3Mien) return true;

  // 2. Chị hạnh sân bóng hà trì
  const isDHanh = (dClean.includes('hanh') && (dClean.includes('san bong') || dClean.includes('ha tri') || dClean.includes('tri'))) || dClean.includes('san bong');
  const isCHanh = cClean.includes('hanh') && (cClean.includes('san bong') || cClean.includes('ha tri'));
  if (isDHanh && !isCHanh) return true;

  // 3. Cuốn láng hạ
  const isDCuonLangHa = (dClean.includes('cuon') && dClean.includes('lang ha')) || dNoSpace.includes('cuonlangha');
  const isCCuonLangHa = (cClean.includes('cuon') && cClean.includes('lang ha')) || cNoSpace.includes('cuonlangha');
  if (isDCuonLangHa && !isCCuonLangHa) return true;

  // 4. 52 trần thái tông
  const isD52 = (dClean.includes('52') && (dClean.includes('tran thai tong') || dClean.includes('thai tong'))) || (dClean.includes('tran thai tong') && !dClean.includes('47'));
  const isC52 = cClean.includes('52') || cClean.includes('tran thai tong');
  if (isD52 && !isC52) return true;

  // 4b. 47 trần thái tông
  const isD47 = (dClean.includes('47') && (dClean.includes('tran thai tong') || dClean.includes('thai tong'))) || dClean.includes('47tran') || dClean === '47';
  const isC47 = cClean.includes('47') && (cClean.includes('tran thai tong') || cClean.includes('thai tong'));
  if (isD47 && !isC47) return true;
  if (!isD47 && isC47 && (dClean.includes('thao') || !dClean.includes('47'))) return true;

  // 4c. Phân biệt rõ "Cô Thảo" / "Cô thảo(thầy)" với các khách hàng khác (như "47Trần thái tông")
  const isDThao = dClean.includes('thao') || dNoSpace.includes('cothao') || dNoSpace === 'thao' || dClean.includes('thay') || dNoSpace === 'thay';
  const isCThao = cClean.includes('thao');
  if (isDThao && !isCThao) return true;
  if (!isDThao && isCThao) return true;

  // 5. Văn khê / Bún huế văn khê
  const isDVanKhe = dClean.includes('van khe') || dNoSpace.includes('vankhe') || dClean.includes('bun hue');
  const isCVanKhe = cClean.includes('van khe') || cNoSpace.includes('vankhe') || cClean.includes('bun hue');
  if (isDVanKhe && !isCVanKhe) return true;

  // 6. Huyền đô nghĩa
  const isDHuyen = dClean.includes('huyen do nghia') || dClean.includes('do nghia');
  const isCHuyen = cClean.includes('huyen') || cClean.includes('do nghia');
  if (isDHuyen && !isCHuyen) return true;

  // 7. 268 Khương đình
  const isD268 = dClean.includes('268') || dClean.includes('khuong dinh');
  const isC268 = cClean.includes('268') || cClean.includes('khuong dinh');
  if (isD268 && !isC268) return true;

  // 8. 236 Xã đàn
  const isD236 = dClean.includes('236') || dClean.includes('xa dan');
  const isC236 = cClean.includes('236') || cClean.includes('xa dan');
  if (isD236 && !isC236) return true;

  // 9. 126 Nguyễn khánh toàn
  const isD126 = dClean.includes('126') || dClean.includes('nguyen khanh toan');
  const isC126 = cClean.includes('126') || cClean.includes('khanh toan');
  if (isD126 && !isC126) return true;

    // 10. Giảng võ
  const isDGiangVo = dClean.includes('giang vo');
  const isCGiangVo = cClean.includes('giang vo');
  if (isDGiangVo && !isCGiangVo) return true;

  // 11. Na sườn lẩu / Na sườn
  const isDNaSuon = dClean.includes('na suon') || dNoSpace.includes('nasuon');
  const isCNaSuon = cClean.includes('na suon') || cNoSpace.includes('nasuon');
  if (isDNaSuon && !isCNaSuon) return true;

  // 12. Hà trì
  const isDHaTri = (dClean === 'ha tri' || dClean.includes('ha tri')) && !dClean.includes('san bong');
  const isCHaTri = (cClean === 'ha tri' || cClean.includes('ha tri')) && !cClean.includes('san bong');
  if (isDHaTri && !isCHaTri) return true;

  // 13. Phân biệt rõ "Chị Quang Tuyết" và "Chị tuyết(toan nga thái dũng)..."
  const isDQuangTuyet = dClean.includes('quang tuyet') || (dClean.includes('quang') && dClean.includes('tuyet')) || dNoSpace.includes('quangtuyet');
  const isCQuangTuyet = cClean.includes('quang tuyet') || (cClean.includes('quang') && cClean.includes('tuyet')) || cNoSpace.includes('quangtuyet');
  if (isDQuangTuyet !== isCQuangTuyet) return true;

  const isDToanNga = dClean.includes('toan nga') || dClean.includes('thai dung') || dNoSpace.includes('toannga') || dNoSpace.includes('thaidung');
  const isCToanNga = cClean.includes('toan nga') || cClean.includes('thai dung') || cNoSpace.includes('toannga') || cNoSpace.includes('thaidung');
  if (isDToanNga && !isCToanNga) return true;

  // 14. Phở tưởng chị luyến (Phở tưởng, Chị luyến, Luyến)
  // Tuyệt đối không để AI nhận diện là "Phở tưởng" hoặc "chị Luyến" bị gán nhầm sang khách hàng khác (như "Minh trang")!
  const isDPhoTuong = dClean.includes('pho tuong') || dClean.includes('luyen') || dNoSpace.includes('photuong') || dNoSpace.includes('luyen') ||
    (dClean.includes('tuong') && !dClean.includes('tuong mo') && !dClean.includes('anh tuong') && !dClean.includes('tien'));
  const isCPhoTuong = cClean.includes('pho tuong') || cClean.includes('luyen') || cNoSpace.includes('photuong') || cNoSpace.includes('luyen') ||
    (cClean.includes('tuong') && !cClean.includes('tuong mo') && !cClean.includes('anh tuong') && !cClean.includes('tien'));
  if (isDPhoTuong && !isCPhoTuong) return true;
  if (!isDPhoTuong && isCPhoTuong) return true;

  // 15. Minh trang
  const isDMinhTrang = (dClean.includes('minh') && dClean.includes('trang')) || dNoSpace.includes('minhtrang');
  const isCMinhTrang = (cClean.includes('minh') && cClean.includes('trang')) || cNoSpace.includes('minhtrang');
  if (isDMinhTrang && !isCMinhTrang) return true;
  if (!isDMinhTrang && isCMinhTrang && (isDPhoTuong || dClean.includes('tuong') || dClean.includes('luyen'))) return true;

  return false;
};

// Danh sách các từ xưng hô / đệm chung chung không mang tính định danh khách hàng
const COMMON_HONORIFICS = new Set([
  'chi', 'anh', 'em', 'co', 'chu', 'bac', 'ba', 'ong',
  'quan', 'nha', 'hang', 'bep', 'tiem', 'cua', 'don', 'pho', 'bun', 'com'
]);

// Helper tính điểm tương đồng giữa 2 chuỗi đã chuẩn hóa (không dấu)
const scoreNormalizedCustomerPair = (dNorm, cNorm) => {
  if (!dNorm || !cNorm) return 0;
  if (dNorm === cNorm || dNorm.replace(/\s+/g, '') === cNorm.replace(/\s+/g, '')) {
    return 1000; // Trùng khớp 100% Exact Match
  }

  const dWords = dNorm.split(' ').filter(Boolean);
  const cWords = cNorm.split(' ').filter(Boolean);

  const dDistinctive = dWords.filter((w) => !COMMON_HONORIFICS.has(w));
  const cDistinctive = cWords.filter((w) => !COMMON_HONORIFICS.has(w));

  if (dDistinctive.length === 0 || cDistinctive.length === 0) {
    return 0;
  }

  let matchedCount = 0;
  for (const dw of dDistinctive) {
    if (cDistinctive.includes(dw)) {
      matchedCount++;
    }
  }

  if (matchedCount === 0) return 0;

  let extraInCandidate = 0;
  for (const cw of cDistinctive) {
    if (!dDistinctive.includes(cw)) {
      extraInCandidate++;
    }
  }

  let missingInCandidate = 0;
  for (const dw of dDistinctive) {
    if (!cDistinctive.includes(dw)) {
      missingInCandidate++;
    }
  }

  const totalDistinctive = new Set([...dDistinctive, ...cDistinctive]).size;
  let score = (matchedCount / totalDistinctive) * 100;

  score -= (extraInCandidate * 35);
  score -= (missingInCandidate * 15);

  if (missingInCandidate === 0 && dDistinctive.length >= 2) {
    score += 30;
  }

  return Math.max(0, Math.round(score));
};

/**
 * Thuật toán tính điểm tương đồng tổng quát (Token Specificity Scoring)
 * Đảm bảo phân biệt chính xác từng khách hàng, phạt nặng từ thừa đặc trưng
 * Ngăn chặn 100% hiện tượng lấy nhầm khách khác chỉ vì có chung 1 từ (như "Tuyết" vs "Quang Tuyết")
 * Đồng thời bỏ qua phần ghi chú trong ngoặc đơn như "(zalo loantt)" nếu tên chính ngoài ngoặc đã có >= 2 từ đặc trưng
 */
const calculateCustomerMatchScore = (detectedName, customerName) => {
  if (!detectedName || !customerName) return 0;

  const cleanStr = (str) => removeDiacritics(String(str).toLowerCase().trim())
    .replace(/[()\-–—:+*.,/\\_]/g, ' ')
    .replace(/\s+/g, ' ')
    .trim();

  const dNorm = cleanStr(detectedName);
  const cNormFull = cleanStr(customerName);
  const fullScore = scoreNormalizedCustomerPair(dNorm, cNormFull);

  // Nếu tên khách hàng có ghi chú trong ngoặc đơn (VD: "Bếp trung kính (zalo loantt)"),
  // so khớp thêm với tên chính ngoài ngoặc KHI tên chính có >= 2 từ đặc trưng (tránh mở rộng cho tên 1 từ như "Chị tuyết(...)")
  const strippedParens = String(customerName).replace(/\([^)]*\)/g, ' ').trim();
  const cNormMain = cleanStr(strippedParens);
  let mainScore = 0;
  if (cNormMain && cNormMain !== cNormFull) {
    const mainDistinctive = cNormMain.split(' ').filter((w) => w && !COMMON_HONORIFICS.has(w));
    if (mainDistinctive.length >= 2) {
      mainScore = scoreNormalizedCustomerPair(dNorm, cNormMain);
    }
  }

  return Math.max(fullScore, mainScore);
};



// Danh sách các từ khóa chung chung không được phép lưu làm tên viết tắt khách hàng
const GENERIC_ALIAS_BLACKLIST = new Set([
  'khach le',
  'khach hang',
  'khach',
  'tien hang',
  'thit le',
  'thit bo',
  'hoa don',
  'ban le',
  'nhap hang',
  'tra hang',
  'tra lai hang',
  'khong ro',
  'chua ro',
  'null',
  'undefined',
  'none',
]);

/**
 * Chuẩn hóa cụm từ tên khách hàng AI đọc được từ tích kê để lưu/tra cứu trong bảng CustomerAiAlias
 */
const normalizeCustomerAliasText = (rawName) => {
  if (!rawName || typeof rawName !== 'string') return null;

  // Làm sạch các từ khóa trả hàng / nhập hàng nếu dính vào tên khách
  const cleanRaw = rawName
    .replace(/\b(nhập thịt|nhập hàng|mua thịt|mua hàng|nhập vào|mua vào|nhập về|mua về|lấy vào|lấy thịt về|lấy hàng về|nhập lô|nhập kho|nhập lò|mua lò|nhap thit|nhap hang|mua thit|mua hang|nhap vao|mua vao|nhap ve|mua ve|lay vao|nhap kho|nhap lo|mua lo|nhập|nhap|mua|trả hàng|gửi về|trả về|trả lại|gửi lại|hàng trả|thu hồi|bắn về|quay đầu|đổi trả|hoàn hàng|tra hang|gui ve|tra ve|tra lai|gui lai|hang tra|quay dau|doi tra|hoan hang|trả|tra)\b/gi, ' ')
    .replace(/\s+/g, ' ')
    .trim();

  if (!cleanRaw) return null;

  const normalizedAlias = removeDiacritics(cleanRaw.toLowerCase())
    .replace(/^\[test\]_/, '')
    .replace(/[-–—:(),.;'"!?/\\[\]{}]/g, ' ')
    .replace(/\s+/g, ' ')
    .trim();

  const compactAlias = normalizedAlias.replace(/[^a-z0-9]/g, '');

  if (!compactAlias || compactAlias.length < 2) return null;
  if (GENERIC_ALIAS_BLACKLIST.has(normalizedAlias) || GENERIC_ALIAS_BLACKLIST.has(compactAlias)) {
    return null;
  }

  return {
    cleanRaw,
    normalizedAlias,
    compactAlias,
  };
};

/**
 * Kiểm tra xem một cặp alias khách hàng (rawAlias -> targetCustomerId) có bị nhiễm độc chéo hay không:
 * - Bị coi là nhiễm độc nếu rawAlias (sau khi chuẩn hóa bỏ ngoặc/dấu) trùng 100% với tên của MỘT KHÁCH HÀNG THẬT KHÁC
 *   (ví dụ "Bếp hàng xóm 2(b2)" trỏ sang "Chị hạnh sân bóng hà trì") HOẶC trùng tên Nhà cung cấp (ví dụ "Minh thuần").
 */
const isPoisonedCustomerAlias = (rawAlias, targetCustomerId, customers = [], suppliers = []) => {
  const norm = normalizeCustomerAliasText(rawAlias);
  if (!norm) return true;

  const targetCust = (customers || []).find((c) => c.id === targetCustomerId);
  if (targetCust) {
    const targetNorm = normalizeCustomerAliasText(targetCust.name);
    if (targetNorm && (targetNorm.normalizedAlias === norm.normalizedAlias || targetNorm.compactAlias === norm.compactAlias)) {
      return false;
    }
  }

  // Trùng tên nhà cung cấp đang hoạt động -> cấm tuyệt đối
  const conflictSupplier = (suppliers || []).find((s) => {
    if (s.isActive === false) return false;
    const sNorm = normalizeCustomerAliasText(s.name);
    return sNorm && (sNorm.normalizedAlias === norm.normalizedAlias || sNorm.compactAlias === norm.compactAlias);
  });
  if (conflictSupplier) return true;

  // Trùng 100% tên (hoặc tên chính ngoài ngoặc đơn) của một khách hàng đang hoạt động KHÁC -> cấm tuyệt đối
  const conflictOther = (customers || []).find((c) => {
    if (c.id === targetCustomerId || c.isActive === false || c.isBadDebt === true) return false;
    const cNorm = normalizeCustomerAliasText(c.name);
    if (cNorm && (cNorm.normalizedAlias === norm.normalizedAlias || cNorm.compactAlias === norm.compactAlias)) {
      return true;
    }
    const stripped = String(c.name || '').replace(/\([^)]*\)/g, ' ').trim();
    const mainNorm = stripped && stripped !== c.name ? normalizeCustomerAliasText(stripped) : null;
    return Boolean(mainNorm && (mainNorm.normalizedAlias === norm.normalizedAlias || mainNorm.compactAlias === norm.compactAlias));
  });
  if (conflictOther) return true;

  // Chặn alias chứa số nhà / mã cơ sở (VD: "794", "52", "47", "268") không có trong tên khách đích
  // nhưng lại thuộc tên một khách hàng đang hoạt động KHÁC (VD: "794 láng hạ" -> "Bà bé" bị chặn vì "794" thuộc "the industree(794 đl)")
  const aliasNums = norm.normalizedAlias.match(/\b\d{2,4}\b/g) || [];
  if (aliasNums.length > 0 && targetCust) {
    const targetNormText = normalizeCustomerAliasText(targetCust.name)?.normalizedAlias || '';
    for (const numToken of aliasNums) {
      const numRe = new RegExp(`\\b${numToken}\\b`);
      if (!numRe.test(targetNormText)) {
        const ownerOther = (customers || []).find((c) => {
          if (c.id === targetCustomerId || c.isActive === false || c.isBadDebt === true) return false;
          const cNormText = normalizeCustomerAliasText(c.name)?.normalizedAlias || '';
          return numRe.test(cNormText);
        });
        if (ownerOther) return true;
      }
    }
  }

  return false;
};

/**
 * Kiểm tra xem một cặp alias món thịt (rawAlias -> targetProductId) có bị nhiễm độc chéo với sản phẩm thật khác hay không.
 */
const isPoisonedProductAlias = (rawAlias, targetProductId, products = []) => {
  const norm = normalizeProductAliasText(rawAlias);
  if (!norm) return true;

  const targetProd = (products || []).find((p) => p.id === targetProductId);
  if (targetProd) {
    const targetNorm = normalizeProductAliasText(targetProd.name);
    if (targetNorm && (targetNorm.normalizedAlias === norm.normalizedAlias || targetNorm.compactAlias === norm.compactAlias)) {
      return false;
    }
  }

  // Chặn các alias chung chung gây loạn nghiêm trọng (ví dụ "Lạm" -> "Thăn bò", "Bò" -> "Mông bò")
  if (norm.normalizedAlias === 'lam' && targetProd && !removeDiacritics(targetProd.name.toLowerCase()).includes('lam') && !removeDiacritics(targetProd.name.toLowerCase()).includes('nam')) {
    return true;
  }
  if (norm.normalizedAlias === 'bo') return true;

  const conflictOther = (products || []).find((p) => {
    if (p.id === targetProductId || p.isActive === false) return false;
    const pNorm = normalizeProductAliasText(p.name);
    return pNorm && (pNorm.normalizedAlias === norm.normalizedAlias || pNorm.compactAlias === norm.compactAlias);
  });
  return Boolean(conflictOther);
};

/**
 * Tra cứu khách hàng từ danh sách Từ điển AI tự học (CustomerAiAlias)
 */
const matchCustomerFromAiAliases = (rawDetectedName, aliases, customers, suppliers = []) => {
  if (!rawDetectedName || !Array.isArray(aliases) || aliases.length === 0 || !Array.isArray(customers) || customers.length === 0) {
    return null;
  }

  const norm = normalizeCustomerAliasText(rawDetectedName);
  if (!norm) return null;

  // 0a. Ưu tiên tuyệt đối: Nếu tên AI đọc ra khớp chính xác 100% tên một khách hàng đang hoạt động -> giữ nguyên khách thật, không cho alias nhiễm độc ghi đè!
  const exactCustomer = customers.find((c) => {
    if (c.isActive === false) return false;
    const cNorm = normalizeCustomerAliasText(c.name);
    if (!cNorm) return false;
    return cNorm.normalizedAlias === norm.normalizedAlias || cNorm.compactAlias === norm.compactAlias;
  });
  if (exactCustomer) {
    return { customer: exactCustomer, alias: null, isExactMatch: true };
  }

  // 0b. Khớp chính xác 100% từ Bảng từ điển AI tự học (CustomerAiAlias), bỏ qua tuyệt đối các alias bị nhiễm độc chéo
  const exactAlias = aliases.find(
    (a) => (a.normalizedAlias === norm.normalizedAlias || (a.compactAlias && a.compactAlias === norm.compactAlias)) &&
      !isPoisonedCustomerAlias(a.rawAlias || a.normalizedAlias, a.customerId, customers, suppliers)
  );
  if (exactAlias) {
    const foundCust = customers.find((c) => c.id === exactAlias.customerId && c.isActive !== false);
    if (foundCust && !isCustomerNameContradictory(rawDetectedName, foundCust.name)) {
      return { customer: foundCust, alias: exactAlias };
    }
  }

  // 2. Khớp cụm từ khóa đã học (chỉ áp dụng cho alias có độ dài >= 4 ký tự và không bị nhiễm độc)
  const sortedAliases = [...aliases]
    .filter((a) => a.compactAlias && a.compactAlias.length >= 4 && !isPoisonedCustomerAlias(a.rawAlias || a.normalizedAlias, a.customerId, customers, suppliers))
    .sort((a, b) => (b.compactAlias.length - a.compactAlias.length) || ((b.usageCount || 0) - (a.usageCount || 0)));

  const detectedWords = norm.normalizedAlias.split(' ').filter(Boolean);
  for (const a of sortedAliases) {
    const aliasWords = (a.normalizedAlias || '').split(' ').filter(Boolean);
    const isWordBoundaryMatch = aliasWords.length > 0 && aliasWords.every((w) => detectedWords.includes(w));
    if (isWordBoundaryMatch || (a.normalizedAlias.length >= 5 && norm.normalizedAlias.includes(a.normalizedAlias))) {
      const foundCust = customers.find((c) => c.id === a.customerId);
      if (foundCust && !isCustomerNameContradictory(rawDetectedName, foundCust.name)) {
        return { customer: foundCust, alias: a };
      }
    }
  }

  return null;
};

/**
 * Tự động ghi nhớ cặp từ khóa chữ viết tay AI đọc được (rawDetectedName) => Khách hàng chuẩn (customerId)
 * khi chủ buôn sửa khách hàng và bấm Duyệt / Lưu đơn.
 * Đồng thời tự động cập nhật ngay các đơn khác đang chờ duyệt có cùng chữ viết tay!
 */
const learnCustomerAiAlias = async (userId, rawDetectedName, customerId, excludeSubmissionId = null) => {
  try {
    if (!userId || !rawDetectedName || !customerId) return null;

    const norm = normalizeCustomerAliasText(rawDetectedName);
    if (!norm) return null;

    // Chỉ học alias cho khách hàng đang hoạt động (tuyệt đối KHÔNG học cho khách nợ xấu isBadDebt=true)
    const customer = await prisma.customer.findFirst({
      where: { id: customerId, userId, isActive: true, isBadDebt: false },
      select: { id: true, name: true, phone: true },
    });
    if (!customer) return null;
    if (isCustomerNameContradictory(rawDetectedName, customer.name)) return null;

    // CHẶN TUYỆT ĐỐI ĐẦU ĐỘC TỪ ĐIỂN: Kiểm tra trùng với khách hàng thật khác (chuẩn hóa đồng nhất cả dấu ngoặc đơn) hoặc trùng Nhà cung cấp!
    const [allUserCustomers, allUserSuppliers] = await Promise.all([
      prisma.customer.findMany({
        where: { userId, isActive: true, isBadDebt: false },
        select: { id: true, name: true, _count: { select: { transactions: true } } },
      }),
      prisma.supplier.findMany({
        where: { userId, isActive: true },
        select: { id: true, name: true },
      }),
    ]);

    // Cấm học tên Nhà cung cấp (ví dụ "MINH THUẦN") thành alias của Khách hàng
    const exactSupplier = allUserSuppliers.find((s) => {
      const sNorm = normalizeCustomerAliasText(s.name);
      return sNorm && (sNorm.normalizedAlias === norm.normalizedAlias || sNorm.compactAlias === norm.compactAlias);
    });
    if (exactSupplier) {
      console.warn(`[AI LEARN BLOCKED] Chặn không lưu alias '${rawDetectedName}' -> '${customer.name}' vì trùng tên Nhà cung cấp '${exactSupplier.name}'!`);
      return null;
    }

    // Chặn học nhầm tên chuỗi chung (ví dụ chỉ ghi 'Trường Hoàng' khi có >= 2 cơ sở cùng mang tên chuỗi đó)
    const chainMatches = allUserCustomers.filter((c) => {
      const cNormObj = normalizeCustomerAliasText(c.name);
      return cNormObj && (cNormObj.normalizedAlias === norm.normalizedAlias || cNormObj.normalizedAlias.includes(norm.normalizedAlias));
    });
    if (chainMatches.length >= 2 && norm.normalizedAlias.split(' ').length <= 3) {
      const hasExactSingleMatch = allUserCustomers.some((c) => {
        const cNormObj = normalizeCustomerAliasText(c.name);
        return cNormObj && cNormObj.normalizedAlias === norm.normalizedAlias;
      });
      if (!hasExactSingleMatch) {
        console.warn(`[AI LEARN BLOCKED] Bỏ qua alias chung '${rawDetectedName}' vì khớp nhiều chi nhánh (${chainMatches.length} cơ sở).`);
        return null;
      }
    }
    const exactOther = allUserCustomers.find((c) => {
      if (c.id === customer.id) return false;
      const cNormObj = normalizeCustomerAliasText(c.name);
      return cNormObj && (cNormObj.normalizedAlias === norm.normalizedAlias || cNormObj.compactAlias === norm.compactAlias);
    });
    if (exactOther) {
      console.warn(`[AI LEARN BLOCKED] Chặn tuyệt đối không lưu alias '${rawDetectedName}' -> '${customer.name}' vì trùng khớp 100% với khách hàng thật '${exactOther.name}'!`);
      return null;
    }

    const savedAlias = await prisma.customerAiAlias.upsert({
      where: {
        userId_normalizedAlias: {
          userId,
          normalizedAlias: norm.normalizedAlias,
        },
      },
      update: {
        customerId: customer.id,
        rawAlias: norm.cleanRaw,
        compactAlias: norm.compactAlias,
        usageCount: { increment: 1 },
      },
      create: {
        userId,
        customerId: customer.id,
        rawAlias: norm.cleanRaw,
        normalizedAlias: norm.normalizedAlias,
        compactAlias: norm.compactAlias,
        usageCount: 1,
      },
    });

    // Tự động áp dụng ngay tức khắc cho các hóa đơn khác đang chờ duyệt (READY_FOR_REVIEW / PENDING) có cùng chữ viết tay
    const pendingSubmissions = await prisma.staffSubmission.findMany({
      where: {
        userId,
        status: { in: ['READY_FOR_REVIEW', 'PENDING'] },
        detectedCustomerName: { not: null },
        ...(excludeSubmissionId ? { id: { not: excludeSubmissionId } } : {}),
      },
      select: {
        id: true,
        detectedCustomerName: true,
        matchedCustomerId: true,
        rawAiResponse: true,
      },
    });

    const autoUpdatedIds = [];
    for (const sub of pendingSubmissions) {
      const subNorm = normalizeCustomerAliasText(sub.detectedCustomerName);
      if (
        subNorm &&
        (subNorm.normalizedAlias === norm.normalizedAlias || subNorm.compactAlias === norm.compactAlias) &&
        !isCustomerNameContradictory(sub.detectedCustomerName, customer.name)
      ) {
        let updatedRawJson = sub.rawAiResponse;
        try {
          const parsed = sub.rawAiResponse ? JSON.parse(sub.rawAiResponse) : {};
          parsed.matched_by_ai_alias = true;
          parsed.learned_alias = norm.cleanRaw;
          updatedRawJson = JSON.stringify(parsed);
        } catch {}

        await prisma.staffSubmission.update({
          where: { id: sub.id },
          data: {
            matchedCustomerId: customer.id,
            rawAiResponse: updatedRawJson,
          },
        });
        autoUpdatedIds.push(sub.id);
      }
    }

    return {
      alias: savedAlias,
      customer,
      autoUpdatedIds,
    };
  } catch (err) {
    console.warn('[AI_ALIAS_LEARN_WARN] Lỗi khi lưu từ điển AI tự học:', err.message);
    return null;
  }
};

// Danh sách các từ khóa món thịt chung chung không được phép lưu làm tên viết tắt sản phẩm
const GENERIC_PRODUCT_ALIAS_BLACKLIST = new Set([
  'thit',
  'thit le',
  'thit bo',
  'mon le',
  'tien hang',
  'tien',
  'tra hang',
  'tra hang nhanh',
  'thit tra lai',
  'thit nhap',
  'nhap hang',
  'hoa don',
  'khach le',
  'khong ro',
  'chua ro',
  'null',
  'undefined',
  'none',
]);

/**
 * Chuẩn hóa cụm từ tên món thịt AI đọc được từ tích kê/video để lưu/tra cứu trong bảng ProductAiAlias
 */
const normalizeProductAliasText = (rawMeatName) => {
  if (!rawMeatName || typeof rawMeatName !== 'string') return null;

  // Làm sạch các từ khóa hành động/trả hàng/nhập hàng nếu dính vào tên món thịt
  const cleanRaw = rawMeatName
    .replace(/\b(lay them|lấy thêm|lay|lấy|them|thêm|cho chi tuyet|cho chị tuyết|chi tuyet|chị tuyết|cua chi tuyet|của chị tuyết|gui ve|gửi về|tra hang|trả hàng|tra ve|trả về|tra lai|trả lại|gui lai|gửi lại|hang tra|hàng trả|thu hoi|thu hồi|quay dau|quay đầu|doi tra|đổi trả|hoan hang|hoàn hàng|nhap hang|nhập hàng|nhap thit|nhập thịt|tra|trả)\b/gi, ' ')
    .replace(/\s+/g, ' ')
    .trim();

  if (!cleanRaw) return null;

  const normalizedAlias = removeDiacritics(cleanRaw.toLowerCase())
    .replace(/^\[test\]_/, '')
    .replace(/[-–—:(),.;'"!?/\\[\]{}]/g, ' ')
    .replace(/\s+/g, ' ')
    .trim();

  const compactAlias = normalizedAlias.replace(/[^a-z0-9]/g, '');

  // Không học chuỗi quá ngắn (< 2 ký tự) hoặc chuỗi toàn chữ số
  if (!compactAlias || compactAlias.length < 2 || /^\d+$/.test(compactAlias)) return null;
  if (GENERIC_PRODUCT_ALIAS_BLACKLIST.has(normalizedAlias) || GENERIC_PRODUCT_ALIAS_BLACKLIST.has(compactAlias)) {
    return null;
  }

  return {
    cleanRaw,
    normalizedAlias,
    compactAlias,
  };
};

/**
 * Tra cứu sản phẩm thịt từ danh sách Từ điển AI tự học (ProductAiAlias)
 */
const matchProductFromAiAliases = (rawDetectedMeatName, aliases, products) => {
  if (!rawDetectedMeatName || !Array.isArray(aliases) || aliases.length === 0 || !Array.isArray(products) || products.length === 0) {
    return null;
  }

  const norm = normalizeProductAliasText(rawDetectedMeatName);
  if (!norm) return null;

  // 1. Ưu tiên khớp chính xác 100% theo normalizedAlias hoặc compactAlias
  const exactAlias = aliases.find(
    (a) => a.normalizedAlias === norm.normalizedAlias || (a.compactAlias && a.compactAlias === norm.compactAlias)
  );
  if (exactAlias) {
    const foundProd = products.find((p) => p.id === exactAlias.productId);
    if (foundProd) {
      return { product: foundProd, alias: exactAlias };
    }
  }

  // 2. Khớp cụm từ khóa đã học (chỉ áp dụng cho alias có độ dài >= 4 ký tự để tránh khớp nhầm từ ngắn)
  const sortedAliases = [...aliases]
    .filter((a) => a.compactAlias && a.compactAlias.length >= 4)
    .sort((a, b) => (b.compactAlias.length - a.compactAlias.length) || ((b.usageCount || 0) - (a.usageCount || 0)));

  const detectedWords = norm.normalizedAlias.split(' ').filter(Boolean);
  for (const a of sortedAliases) {
    const aliasWords = (a.normalizedAlias || '').split(' ').filter(Boolean);
    const isWordBoundaryMatch = aliasWords.length > 0 && aliasWords.every((w) => detectedWords.includes(w));
    if (isWordBoundaryMatch || (a.normalizedAlias.length >= 5 && norm.normalizedAlias.includes(a.normalizedAlias))) {
      const foundProd = products.find((p) => p.id === a.productId);
      if (foundProd) {
        return { product: foundProd, alias: a };
      }
    }
  }

  return null;
};

/**
 * Tự động ghi nhớ cặp từ khóa chữ viết tay món thịt AI đọc được (rawDetectedMeatName) => Sản phẩm chuẩn (productId)
 * khi chủ buôn sửa món thịt và bấm Duyệt / Lưu đơn.
 * Đồng thời tự động cập nhật ngay các dòng món thịt trong các đơn khác đang chờ duyệt có cùng chữ viết tay (kèm giá riêng)!
 */
const learnProductAiAlias = async (userId, rawDetectedMeatName, productId, excludeSubmissionId = null) => {
  try {
    if (!userId || !rawDetectedMeatName || !productId) return null;

    const norm = normalizeProductAliasText(rawDetectedMeatName);
    if (!norm) return null;

    const activeProducts = await prisma.product.findMany({
      where: { userId, isActive: true },
      select: { id: true, name: true, defaultPrice: true, unit: true },
    });

    const product = activeProducts.find((p) => p.id === productId);
    if (!product) return null;

    const prodLower = removeDiacritics(product.name.toLowerCase().trim());
    if (prodLower === 'tien hang' || prodLower.startsWith('tien ')) return null;

    // Bảo vệ an toàn: Nếu từ khóa rawDetectedMeatName trùng khớp 100% với tên chính thức của MỘT SẢN PHẨM KHÁC
    // đang hoạt động trong danh mục, thì KHÔNG ghi đè tên gốc của sản phẩm kia thành alias của sản phẩm này!
    const exactOtherProduct = activeProducts.find((p) => {
      if (p.id === product.id) return false;
      const otherNorm = normalizeProductAliasText(p.name);
      if (!otherNorm) return false;
      return otherNorm.normalizedAlias === norm.normalizedAlias || otherNorm.compactAlias === norm.compactAlias;
    });
    if (exactOtherProduct) {
      return null;
    }

    const savedAlias = await prisma.productAiAlias.upsert({
      where: {
        userId_normalizedAlias: {
          userId,
          normalizedAlias: norm.normalizedAlias,
        },
      },
      update: {
        productId: product.id,
        rawAlias: norm.cleanRaw,
        compactAlias: norm.compactAlias,
        usageCount: { increment: 1 },
      },
      create: {
        userId,
        productId: product.id,
        rawAlias: norm.cleanRaw,
        normalizedAlias: norm.normalizedAlias,
        compactAlias: norm.compactAlias,
        usageCount: 1,
      },
    });

    // Tự động áp dụng ngay tức khắc cho các dòng món thịt trong các hóa đơn khác đang chờ duyệt (READY_FOR_REVIEW / PENDING)
    const pendingSubmissions = await prisma.staffSubmission.findMany({
      where: {
        userId,
        status: { in: ['READY_FOR_REVIEW', 'PENDING'] },
        ...(excludeSubmissionId ? { id: { not: excludeSubmissionId } } : {}),
      },
      include: {
        items: {
          orderBy: { createdAt: 'asc' },
        },
      },
    });

    // Nạp bảng giá riêng cho sản phẩm vừa học để đảm bảo Nguyên Tắc Bảo Toàn Giá Riêng
    const customPricesForProduct = await prisma.customerProductPrice.findMany({
      where: { productId: product.id },
      select: { customerId: true, price: true },
    });
    const customPriceByCustomer = new Map(
      customPricesForProduct.map((cp) => [cp.customerId, parseFloat(cp.price)])
    );

    const autoUpdatedSubmissionIds = [];
    for (const sub of pendingSubmissions) {
      let parsedAiItems = [];
      try {
        if (sub.rawAiResponse) {
          const parsed = JSON.parse(sub.rawAiResponse);
          if (Array.isArray(parsed.items)) parsedAiItems = parsed.items;
        }
      } catch {}

      let subUpdated = false;
      for (let idx = 0; idx < (sub.items || []).length; idx++) {
        const subItem = sub.items[idx];
        const aiRawItemName = parsedAiItems[idx]?.name || '';
        const itemNorm1 = normalizeProductAliasText(subItem.rawName);
        const itemNorm2 = normalizeProductAliasText(aiRawItemName);

        const isMatchedAlias =
          (itemNorm1 && (itemNorm1.normalizedAlias === norm.normalizedAlias || itemNorm1.compactAlias === norm.compactAlias)) ||
          (itemNorm2 && (itemNorm2.normalizedAlias === norm.normalizedAlias || itemNorm2.compactAlias === norm.compactAlias));

        if (isMatchedAlias) {
          const qty = subItem.quantity != null ? parseFloat(subItem.quantity) : null;
          const custCustomPrice = sub.matchedCustomerId ? customPriceByCustomer.get(sub.matchedCustomerId) : null;
          let newPrice = subItem.price != null ? parseFloat(subItem.price) : null;
          let newAmount = subItem.amount != null ? parseFloat(subItem.amount) : null;

          // Ưu tiên áp giá riêng của khách hàng cho món thịt vừa học
          if (custCustomPrice != null && custCustomPrice > 0) {
            newPrice = custCustomPrice;
            if (qty != null && qty > 0) {
              newAmount = Math.round(qty * custCustomPrice);
            }
          } else if ((newPrice == null || newPrice <= 0) && product.defaultPrice != null && parseFloat(product.defaultPrice) > 0) {
            newPrice = parseFloat(product.defaultPrice);
            if (qty != null && qty > 0) {
              newAmount = Math.round(qty * newPrice);
            }
          }

          await prisma.staffSubmissionItem.update({
            where: { id: subItem.id },
            data: {
              matchedProductId: product.id,
              rawName: product.name,
              price: newPrice,
              amount: newAmount,
            },
          });
          subUpdated = true;
        }
      }

      if (subUpdated) {
        autoUpdatedSubmissionIds.push(sub.id);
      }
    }

    return {
      alias: savedAlias,
      product,
      autoUpdatedSubmissionIds,
    };
  } catch (err) {
    console.warn('[AI_PRODUCT_ALIAS_LEARN_WARN] Lỗi khi lưu từ điển món thịt AI tự học:', err.message);
    return null;
  }
};

// Helper chuẩn hóa khối lượng cân thịt (xử lý trường hợp đọc liên tiếp các số cân điện tử: 1 9 5 -> 1.95, 1 6 9 2 -> 16.92)
/**
 * Phiên bản tối ưu hàng loạt cho learnProductAiAlias: chỉ query DB 1 lần cho toàn bộ món trong đơn
 */
const learnProductAiAliasesBatch = async (userId, entries = [], excludeSubmissionId = null) => {
  try {
    if (!userId || !Array.isArray(entries) || entries.length === 0) return [];

    const normalizedEntries = [];
    const seenPair = new Set();
    for (const entry of entries) {
      if (!entry || !entry.rawName || !entry.productId) continue;
      const norm = normalizeProductAliasText(entry.rawName);
      if (!norm) continue;
      const pairKey = `${norm.normalizedAlias}::${entry.productId}`;
      if (seenPair.has(pairKey)) continue;
      seenPair.add(pairKey);
      normalizedEntries.push({ rawName: entry.rawName, productId: entry.productId, norm });
    }
    if (normalizedEntries.length === 0) return [];

    const targetProductIds = [...new Set(normalizedEntries.map((e) => e.productId))];
    const [activeProducts, pendingSubmissions, customPricesForProducts] = await Promise.all([
      prisma.product.findMany({
        where: { userId, isActive: true },
        select: { id: true, name: true, defaultPrice: true, unit: true },
      }),
      prisma.staffSubmission.findMany({
        where: {
          userId,
          status: { in: ['READY_FOR_REVIEW', 'PENDING'] },
          ...(excludeSubmissionId ? { id: { not: excludeSubmissionId } } : {}),
        },
        include: { items: { orderBy: { createdAt: 'asc' } } },
      }),
      prisma.customerProductPrice.findMany({
        where: { productId: { in: targetProductIds } },
        select: { customerId: true, productId: true, price: true },
      }),
    ]);

    const productById = new Map(activeProducts.map((p) => [p.id, p]));
    const customPriceMap = new Map(
      customPricesForProducts.map((cp) => [`${cp.customerId}_${cp.productId}`, parseFloat(cp.price)])
    );

    const validEntries = [];
    for (const entry of normalizedEntries) {
      const product = productById.get(entry.productId);
      if (!product) continue;
      const prodLower = removeDiacritics(product.name.toLowerCase().trim());
      if (prodLower === 'tien hang' || prodLower.startsWith('tien ')) continue;
      const exactOther = activeProducts.find((p) => {
        if (p.id === product.id) return false;
        const otherNorm = normalizeProductAliasText(p.name);
        return otherNorm && (otherNorm.normalizedAlias === entry.norm.normalizedAlias || otherNorm.compactAlias === entry.norm.compactAlias);
      });
      if (exactOther) continue;
      validEntries.push({ ...entry, product });
    }
    if (validEntries.length === 0) return [];

    const savedAliases = await Promise.all(
      validEntries.map((e) =>
        prisma.productAiAlias.upsert({
          where: { userId_normalizedAlias: { userId, normalizedAlias: e.norm.normalizedAlias } },
          update: { productId: e.product.id, rawAlias: e.norm.cleanRaw, compactAlias: e.norm.compactAlias, usageCount: { increment: 1 } },
          create: { userId, productId: e.product.id, rawAlias: e.norm.cleanRaw, normalizedAlias: e.norm.normalizedAlias, compactAlias: e.norm.compactAlias, usageCount: 1 },
        })
      )
    );

    const entryByNorm = new Map();
    validEntries.forEach((e, idx) => {
      entryByNorm.set(e.norm.normalizedAlias, { ...e, alias: savedAliases[idx] });
      entryByNorm.set(e.norm.compactAlias, { ...e, alias: savedAliases[idx] });
    });

    const autoUpdatedByProduct = new Map();
    const itemUpdates = [];
    for (const sub of pendingSubmissions) {
      let parsedAiItems = [];
      try {
        if (sub.rawAiResponse) {
          const parsed = JSON.parse(sub.rawAiResponse);
          if (Array.isArray(parsed.items)) parsedAiItems = parsed.items;
        }
      } catch {}

      for (let idx = 0; idx < (sub.items || []).length; idx++) {
        const subItem = sub.items[idx];
        const aiRawItemName = parsedAiItems[idx]?.name || '';
        const n1 = normalizeProductAliasText(subItem.rawName);
        const n2 = normalizeProductAliasText(aiRawItemName);
        const matched = (n1 && (entryByNorm.get(n1.normalizedAlias) || entryByNorm.get(n1.compactAlias))) ||
          (n2 && (entryByNorm.get(n2.normalizedAlias) || entryByNorm.get(n2.compactAlias)));
        if (!matched) continue;

        const { product } = matched;
        const qty = subItem.quantity != null ? parseFloat(subItem.quantity) : null;
        const custCustomPrice = sub.matchedCustomerId ? customPriceMap.get(`${sub.matchedCustomerId}_${product.id}`) : null;
        let newPrice = subItem.price != null ? parseFloat(subItem.price) : null;
        let newAmount = subItem.amount != null ? parseFloat(subItem.amount) : null;
        if (custCustomPrice != null && custCustomPrice > 0) {
          newPrice = custCustomPrice;
          if (qty != null && qty > 0) newAmount = Math.round(qty * custCustomPrice);
        } else if ((newPrice == null || newPrice <= 0) && product.defaultPrice != null && parseFloat(product.defaultPrice) > 0) {
          newPrice = parseFloat(product.defaultPrice);
          if (qty != null && qty > 0) newAmount = Math.round(qty * newPrice);
        }

        itemUpdates.push(
          prisma.staffSubmissionItem.update({
            where: { id: subItem.id },
            data: { matchedProductId: product.id, rawName: product.name, price: newPrice, amount: newAmount },
          })
        );
        if (!autoUpdatedByProduct.has(product.id)) autoUpdatedByProduct.set(product.id, new Set());
        autoUpdatedByProduct.get(product.id).add(sub.id);
      }
    }

    if (itemUpdates.length > 0) {
      await Promise.all(itemUpdates);
    }

    return validEntries.map((e, idx) => ({
      alias: savedAliases[idx],
      product: e.product,
      autoUpdatedSubmissionIds: Array.from(autoUpdatedByProduct.get(e.product.id) || []),
    }));
  } catch (err) {
    console.warn('[AI_PRODUCT_ALIAS_BATCH_WARN]', err.message);
    return [];
  }
};

const normalizeWeightQuantity = (val) => {
  if (val == null) return null;
  let str = String(val).trim();
  if (!str) return null;

  // Thay dấu phẩy tiếng Việt thành dấu chấm
  str = str.replace(',', '.');

  // Nếu đã là số có dấu chấm thập phân hợp lệ (ví dụ: "1.95", "16.92", "4.84")
  if (/^\d+\.\d+$/.test(str)) {
    const num = parseFloat(str);
    return isNaN(num) ? null : num;
  }

  // Trường hợp chuỗi có khoảng trắng giữa các chữ số (ví dụ: "1 9 5", "1 6 9 2", "16 92", "4 8 4")
  const digitsOnly = str.replace(/\s+/g, '');
  if (/^\d+$/.test(digitsOnly)) {
    const len = digitsOnly.length;
    // Nếu có 3 chữ số liên tiếp (ví dụ "195" -> 1.95, "484" -> 4.84, "370" -> 3.7)
    if (len === 3) {
      const num = parseFloat(`${digitsOnly.slice(0, 1)}.${digitsOnly.slice(1)}`);
      return isNaN(num) ? null : num;
    }
    // Nếu có 4 chữ số liên tiếp (ví dụ "1692" -> 16.92, "2015" -> 20.15)
    if (len === 4) {
      const num = parseFloat(`${digitsOnly.slice(0, 2)}.${digitsOnly.slice(2)}`);
      return isNaN(num) ? null : num;
    }
    // Nếu là số lớn bất thường do AI ghép chữ số liền nhau không có dấu chấm (100 - 9999)
    const rawNum = parseFloat(digitsOnly);
    if (rawNum >= 100 && rawNum < 1000) {
      return parseFloat((rawNum / 100).toFixed(2));
    }
    if (rawNum >= 1000 && rawNum < 10000) {
      return parseFloat((rawNum / 100).toFixed(2));
    }
    return isNaN(rawNum) ? null : rawNum;
  }

  const parsed = parseFloat(str);
  if (!isNaN(parsed)) {
    if (parsed >= 100 && parsed < 1000) {
      return parseFloat((parsed / 100).toFixed(2));
    }
    if (parsed >= 1000 && parsed < 10000) {
      return parseFloat((parsed / 100).toFixed(2));
    }
    return parsed;
  }
  return null;
};

/**
 * So khớp sản phẩm với danh mục sản phẩm của chủ buôn theo từ khóa chuẩn xác,
 * ngăn chặn triệt để tình trạng nhận nhầm chéo (ví dụ: Diềm bò thành Thăn bò, Lá vai thành Lạc vai).
 */
const matchProductByName = (cleanItemName, products, customerPriceMap = new Map(), productAiAliases = [], frequentProductIds = null) => {
  if (!cleanItemName || !Array.isArray(products) || products.length === 0) return null;

  // 0. Ưu tiên tuyệt đối số 0: So khớp từ Bảng Từ Điển Món Thịt AI Tự Học (ProductAiAlias) do chủ buôn đã dạy
  if (Array.isArray(productAiAliases) && productAiAliases.length > 0) {
    const learnedMatch = matchProductFromAiAliases(cleanItemName, productAiAliases, products);
    if (learnedMatch && learnedMatch.product) {
      return learnedMatch.product;
    }
  }

  const cleanLower = removeDiacritics(cleanItemName.toLowerCase().trim());
  const cleanNoSpace = cleanLower.replace(/\s+/g, '');

  // 1. So khớp 100% chính xác tuyệt đối (exact match)
  const exactMatches = products.filter((p) => {
    const pClean = removeDiacritics(p.name.toLowerCase().trim());
    return pClean === cleanLower || pClean.replace(/\s+/g, '') === cleanNoSpace;
  });
  if (exactMatches.length > 0) {
    if (customerPriceMap && customerPriceMap.size > 0) {
      const customMatch = exactMatches.find((p) => customerPriceMap.has(p.id));
      if (customMatch) return customMatch;
    }
    return exactMatches[0];
  }

  // 2. Bảo vệ đặc thù: Từ khóa "diềm" (diem) - BẮT BUỘC chỉ khớp Diềm bò / Diềm bò thái, CẤM nhảy sang Thăn bò!
  if (cleanLower.includes('diem')) {
    const isThai = cleanLower.includes('thai');
    const diemProds = products.filter((p) => removeDiacritics(p.name.toLowerCase()).includes('diem'));
    if (diemProds.length > 0) {
      if (customerPriceMap && customerPriceMap.size > 0) {
        const customDiem = diemProds.find((p) => customerPriceMap.has(p.id) && (isThai ? removeDiacritics(p.name.toLowerCase()).includes('thai') : !removeDiacritics(p.name.toLowerCase()).includes('thai')));
        if (customDiem) return customDiem;
      }
      if (isThai) {
        return diemProds.find((p) => removeDiacritics(p.name.toLowerCase()).includes('thai')) || diemProds[0];
      }
      return diemProds.find((p) => !removeDiacritics(p.name.toLowerCase()).includes('thai')) || diemProds[0];
    }
  }

  // 3. Bảo vệ đặc thù: Từ khóa "lá" (la / la vai / lá vai) - BẮT BUỘC khớp Lá vai, CẤM nhảy sang Lạc vai!
  if (cleanLower === 'la' || cleanLower === 'la vai' || cleanLower === 'thit la vai' || cleanLower === 'thit la' || (cleanLower.includes('la vai') && !cleanLower.includes('lac'))) {
    const laVaiProd = products.find((p) => {
      const pClean = removeDiacritics(p.name.toLowerCase().trim());
      return pClean === 'la vai' || (pClean.includes('la vai') && !pClean.includes('lac'));
    });
    if (laVaiProd) return laVaiProd;
  }

  // 4. Từ khóa "lạc vai" / "vai" / "vai bò" - BẮT BUỘC khớp Lạc vai
  if (cleanLower === 'vai' || cleanLower === 'lac vai' || cleanLower === 'thit vai' || cleanLower === 'thit lac vai' || cleanLower === 'vai bo') {
    const lacVaiProd = products.find((p) => {
      const pClean = removeDiacritics(p.name.toLowerCase().trim());
      return pClean === 'lac vai' || pClean.includes('lac vai');
    }) || products.find((p) => {
      const pClean = removeDiacritics(p.name.toLowerCase().trim());
      return pClean.includes('vai') && !pClean.includes('xay') && !pClean.includes('suon') && !pClean.includes('la') && !pClean.includes('u');
    });
    if (lacVaiProd) return lacVaiProd;
  }

  // 5. Từ khóa "xay" / "bò xay" / "vai xay" - BẮT BUỘC khớp bò xay
  if (cleanLower.includes('xay')) {
    const xayProd = products.find((p) => removeDiacritics(p.name.toLowerCase()).includes('xay'));
    if (xayProd) return xayProd;
  }

  // 6. Từ khóa "chín" / "thịt chín" - BẮT BUỘC ưu tiên Chín(vai + lạm) hoặc Chín
  if (cleanLower.includes('chin')) {
    if (customerPriceMap && customerPriceMap.size > 0) {
      const customChin = products.find((p) => customerPriceMap.has(p.id) && removeDiacritics(p.name.toLowerCase()).includes('chin'));
      if (customChin) return customChin;
    }
    const chinProd = products.find((p) => removeDiacritics(p.name.toLowerCase()).includes('chin'));
    if (chinProd) return chinProd;
  }

  // 7. Từ khóa "Xg Bò" / "x" / "xg" / "xương bò" vs "sườn xg"
  // ĐẶC BIỆT: Nếu tên món chỉ có 1 ký tự duy nhất (như chữ 'x' viết ngoáy thành r, v, y, t, c...) => BẮT BUỘC là "Xg Bò" (trừ chữ 's' là Sườn)
  const isSingleCharXg = cleanLower.length === 1 && cleanLower !== 's';
  if (isSingleCharXg || cleanLower === 'x' || cleanLower === 'xg' || cleanLower === 'xg bo' || cleanLower === 'xuong' || cleanLower === 'xuong bo') {
    const xgBoProd = products.find((p) => {
      const pClean = removeDiacritics(p.name.toLowerCase());
      return (pClean.includes('xg bo') || pClean === 'xg' || pClean === 'xuong bo' || pClean === 'xuong') && !pClean.includes('suon');
    });
    if (xgBoProd) return xgBoProd;
  }
  if (cleanLower.includes('xg') || cleanLower.includes('xuong')) {
    const xgProd = products.find((p) => {
      const pClean = removeDiacritics(p.name.toLowerCase());
      return pClean.includes('suon xg') || (pClean.includes('suon') && (pClean.includes('xg') || pClean.includes('xuong')));
    }) || products.find((p) => removeDiacritics(p.name.toLowerCase()).includes('xg bo'));
    if (xgProd) return xgProd;
  }
  if (cleanLower === 'suon' || cleanLower === 'thit suon') {
    const suonProd = products.find((p) => removeDiacritics(p.name.toLowerCase().trim()) === 'suon');
    if (suonProd) return suonProd;
  }
  if (cleanLower.includes('suon bo')) {
    const suonBoProd = products.find((p) => removeDiacritics(p.name.toLowerCase().trim()) === 'suon bo');
    if (suonBoProd) return suonBoProd;
  }

  // 8. Từ khóa "bắp giây" vs "bắp bò"
  if (cleanLower.includes('giay') || cleanLower.includes('day')) {
    const bapGiayProd = products.find((p) => removeDiacritics(p.name.toLowerCase()).includes('bap giay'));
    if (bapGiayProd) return bapGiayProd;
  }
  if (cleanLower === 'bap' || cleanLower === 'bap bo' || cleanLower === 'thit bap') {
    const bapBoProd = products.find((p) => removeDiacritics(p.name.toLowerCase().trim()) === 'bap bo');
    if (bapBoProd) return bapBoProd;
  }

  // 9. Từ khóa "gầu cộc" vs "gầu bò"
  if (cleanLower.includes('coc')) {
    const gauCocProd = products.find((p) => removeDiacritics(p.name.toLowerCase()).includes('gau coc'));
    if (gauCocProd) return gauCocProd;
  }
  if (cleanLower === 'gau' || cleanLower === 'gau bo' || cleanLower === 'thit gau') {
    const gauBoProd = products.find((p) => removeDiacritics(p.name.toLowerCase().trim()) === 'gau bo');
    if (gauBoProd) return gauBoProd;
  }

  // 10. Từ khóa "lạm gầu" vs "lạm"
  if (cleanLower.includes('lam gau') || cleanLower.includes('nam gau')) {
    const lamGauProd = products.find((p) => removeDiacritics(p.name.toLowerCase()).includes('lam gau'));
    if (lamGauProd) return lamGauProd;
  }
  if (cleanLower === 'lam' || cleanLower === 'thit lam' || cleanLower === 'nam') {
    const lamProd = products.find((p) => {
      const pClean = removeDiacritics(p.name.toLowerCase().trim());
      return pClean === 'lam' || pClean === 'nam';
    });
    if (lamProd) return lamProd;
  }

  // 11. Từ khóa "thăn bò" vs "thăn"
  if (cleanLower === 'than' || cleanLower === 'than bo' || cleanLower === 'thit than') {
    const thanBoProd = products.find((p) => removeDiacritics(p.name.toLowerCase().trim()) === 'than bo') ||
      products.find((p) => removeDiacritics(p.name.toLowerCase().trim()) === 'than');
    if (thanBoProd) return thanBoProd;
  }

  // 12. Từ khóa "tái (bò)" vs "tái"
  if (cleanLower === 'tai' || cleanLower === 'tai bo' || cleanLower === 'tai (bo)' || cleanLower === 'thit tai') {
    const taiProd = products.find((p) => {
      const pClean = removeDiacritics(p.name.toLowerCase().trim());
      return pClean === 'tai (bo)' || pClean === 'tai bo' || pClean === 'tai';
    });
    if (taiProd) return taiProd;
  }

  // 13. Ưu tiên trong bảng giá riêng nếu có so khớp một phần
  if (customerPriceMap && customerPriceMap.size > 0) {
    const customProd = products.find((p) => {
      if (!customerPriceMap.has(p.id)) return false;
      const pClean = removeDiacritics(p.name.toLowerCase().trim());
      return pClean.includes(cleanLower) || cleanLower.includes(pClean);
    });
    if (customProd) return customProd;
  }

  // 13b. Tự học thói quen khách hàng: Ưu tiên các món khách này hay lấy trong 30 ngày gần nhất nếu khớp một phần
  if (frequentProductIds && frequentProductIds.size > 0) {
    const habitProd = products.find((p) => {
      if (!frequentProductIds.has(p.id)) return false;
      const pClean = removeDiacritics(p.name.toLowerCase().trim());
      return pClean.includes(cleanLower) || cleanLower.includes(pClean);
    });
    if (habitProd) return habitProd;
  }

  // 14. Fallback chung cuối cùng: So khớp bao hàm chuỗi
  return products.find((p) => {
    const pClean = removeDiacritics(p.name.toLowerCase().trim());
    return pClean.includes(cleanLower) || cleanLower.includes(pClean);
  }) || null;
};

// Helper phát hiện và gộp lỗi lặp dòng ảo (Hallucination Repetition Loop) của Gemini AI
// Ví dụ 1: AI lặp 6-20 dòng y hệt nhau kiểu [{name:"Diềm bò", quantity:null}, {name:"Diềm bò", quantity:3.5} x6]
// Ví dụ 2: AI lặp 2-3 dòng rỗng y hệt nhau kiểu [{name:"Tái (bò)", quantity:null, amount:null} x3]
const collapseAiHallucinationLoop = (items = []) => {
  if (!Array.isArray(items) || items.length < 2) return items;

  const getKey = (it) => {
    const n = removeDiacritics(String(it?.name || '').toLowerCase().trim());
    const q = it?.quantity != null && !isNaN(parseFloat(it.quantity)) ? parseFloat(it.quantity) : 'null';
    const a = it?.amount != null && !isNaN(parseFloat(it.amount)) ? parseFloat(it.amount) : 'null';
    return { n, q, a, sig: `${n}::${q}::${a}` };
  };

  const result = [];
  let i = 0;
  while (i < items.length) {
    const cur = getKey(items[i]);
    let j = i + 1;
    while (j < items.length && getKey(items[j]).sig === cur.sig) {
      j++;
    }
    const runLen = j - i;
    const isEmptyRow = cur.q === 'null' && cur.a === 'null';
    // Thu gọn nếu: (a) cùng món & cùng số cân/tiền lặp liên tiếp >= 4 lần, HOẶC (b) dòng rỗng (không có kg & tiền) lặp liên tiếp >= 2 lần
    if (cur.n && (runLen >= 4 || (isEmptyRow && runLen >= 2))) {
      // Nếu dòng ngay trước vòng lặp là dòng rỗng (cùng tên món nhưng quantity=null & amount=null) -> bỏ dòng rỗng ma đó
      if (result.length > 0 && !isEmptyRow) {
        const prev = getKey(result[result.length - 1]);
        if (prev.n === cur.n && prev.q === 'null' && prev.a === 'null' && cur.q !== 'null') {
          result.pop();
        }
      }
      result.push(items[i]);
    } else {
      for (let k = i; k < j; k++) {
        result.push(items[k]);
      }
    }
    i = j;
  }

  // Bước hậu kiểm: Nếu cùng 1 tên món đã có ít nhất 1 dòng có dữ liệu hợp lệ (có số kg hoặc thành tiền)
  // thì loại bỏ các dòng rỗng thừa (quantity=null & amount=null) của chính món đó
  const namesWithValidData = new Set();
  for (const it of result) {
    const k = getKey(it);
    if (k.n && (k.q !== 'null' || k.a !== 'null')) {
      namesWithValidData.add(k.n);
    }
  }
  return result.filter((it) => {
    const k = getKey(it);
    if (k.n && k.q === 'null' && k.a === 'null' && namesWithValidData.has(k.n)) {
      return false;
    }
    return true;
  });
};

// Helper tải file từ URL thành base64 để gửi tới Gemini inlineData (đọc trực tiếp đĩa cứng nếu là file cục bộ)
const fetchFileAsBase64 = async (url) => {
  if (!url) return null;
  if (url.startsWith('data:')) {
    const [header, data] = url.split(',');
    const mimeMatch = header.match(/data:(.*?);/);
    let mimeType = mimeMatch ? mimeMatch[1] : 'image/jpeg';

    // Tự động kiểm tra Magic Bytes từ base64
    if (data && data.length >= 24) {
      try {
        const sampleBuf = Buffer.from(data.substring(0, 64), 'base64');
        if (sampleBuf.length >= 8) {
          const tag = sampleBuf.subarray(4, 8).toString('ascii');
          if (tag === 'ftyp' || tag === 'moov' || tag === 'mdat' || tag === 'wide') {
            const brand = sampleBuf.length >= 12 ? sampleBuf.subarray(8, 12).toString('ascii').toLowerCase() : '';
            if (!['heic', 'heix', 'heim', 'heis', 'mif1', 'msf1'].includes(brand)) {
              mimeType = 'video/mp4';
            }
          } else if (sampleBuf[0] === 0x1a && sampleBuf[1] === 0x45 && sampleBuf[2] === 0xdf && sampleBuf[3] === 0xa3) {
            mimeType = 'video/webm';
          }
        }
      } catch { }
    }

    return {
      mimeType,
      base64Data: data,
    };
  }

  // Nếu là file cục bộ trên máy chủ (ví dụ /uploads/staff_submissions/...)
  if (url.startsWith('/uploads/')) {
    try {
      const filePath = path.join(__dirname, '../..', url);
      if (fs.existsSync(filePath)) {
        const buffer = fs.readFileSync(filePath);
        let isVideo = /\.(mp4|mov|webm|avi|mkv)$/i.test(url);

        // Kiểm tra Magic Bytes nhị phân phòng trường hợp file video bị lưu tên đuôi .jpg
        if (!isVideo && buffer.length >= 8) {
          const tag = buffer.subarray(4, 8).toString('ascii');
          if (tag === 'ftyp' || tag === 'moov' || tag === 'mdat' || tag === 'wide') {
            const brand = buffer.length >= 12 ? buffer.subarray(8, 12).toString('ascii').toLowerCase() : '';
            if (!['heic', 'heix', 'heim', 'heis', 'mif1', 'msf1'].includes(brand)) {
              isVideo = true;
            }
          } else if (buffer[0] === 0x1a && buffer[1] === 0x45 && buffer[2] === 0xdf && buffer[3] === 0xa3) {
            isVideo = true;
          }
        }

        const rawMime = isVideo ? 'video/mp4' : (url.endsWith('.png') ? 'image/png' : 'image/jpeg');
        const opt = await optimizeImageBufferForGemini(buffer, rawMime);
        // Với video > 2MB: không tạo chuỗi base64 sẵn để tránh nhân đôi RAM (sẽ đẩy trực tiếp Buffer qua Gemini File API)
        const shouldSkipEagerBase64 = opt.mimeType.startsWith('video/') && opt.buffer.length > 2 * 1024 * 1024;
        return {
          mimeType: opt.mimeType,
          buffer: opt.buffer,
          base64Data: shouldSkipEagerBase64 ? null : opt.buffer.toString('base64'),
        };
      }
    } catch (fsErr) {
      console.warn('[AI_PARSER] Lỗi đọc file cục bộ, chuyển sang fetch URL:', fsErr.message);
    }
  }

  // Nếu URL là đường dẫn cục bộ /uploads/ nhưng file không còn trên ổ đĩa
  // (do server restart trên Render), tuyệt đối KHÔNG gọi fetch() với URL tương đối
  // vì Node.js fetch() chỉ chấp nhận URL tuyệt đối (http/https)
  if (url.startsWith('/uploads/')) {
    throw new Error('File ảnh/video đã bị xóa khỏi máy chủ (server restart). Nhân viên cần gửi lại ảnh hóa đơn.');
  }

  // Tải tệp từ đám mây với cơ chế tự động thử lại 3 lần (chống lỗi "fetch failed" khi kết nối mạng chập chờn tạm thời)
  let response = null;
  let lastFetchError = null;
  for (let attempt = 1; attempt <= 3; attempt++) {
    try {
      const fetchCtrl = new AbortController();
      const fetchTimer = setTimeout(() => fetchCtrl.abort(), 15000);
      try { response = await fetch(url, { signal: fetchCtrl.signal }); } finally { clearTimeout(fetchTimer); }
      if (response.ok) break;
      lastFetchError = new Error(`Không thể tải file từ URL: ${url} (Mã lỗi: ${response.status})`);
      if (response.status === 404) throw lastFetchError;
    } catch (fetchErr) {
      lastFetchError = fetchErr;
      if (fetchErr.message && fetchErr.message.includes('Mã lỗi: 404')) throw fetchErr;
      console.warn(`[AI_PARSER] Lỗi mạng khi tải file từ URL (Lần ${attempt}/3): ${fetchErr.message}`);
    }
    if (attempt < 3) {
      await new Promise((r) => setTimeout(r, 1500 * attempt));
    }
  }
  if (!response || !response.ok) {
    throw lastFetchError || new Error(`Không thể tải file từ URL: ${url}`);
  }
  const arrayBuffer = await response.arrayBuffer();
  const buffer = Buffer.from(arrayBuffer);
  let contentType = response.headers.get('content-type') || 'image/jpeg';
  let mimeType = contentType.split(';')[0];

  // Kiểm tra Magic Bytes nhị phân của dữ liệu fetch từ Cloudflare R2 / CDN
  if (buffer.length >= 8) {
    const tag = buffer.subarray(4, 8).toString('ascii');
    if (tag === 'ftyp' || tag === 'moov' || tag === 'mdat' || tag === 'wide') {
      const brand = buffer.length >= 12 ? buffer.subarray(8, 12).toString('ascii').toLowerCase() : '';
      if (!['heic', 'heix', 'heim', 'heis', 'mif1', 'msf1'].includes(brand)) {
        mimeType = 'video/mp4';
      }
    } else if (buffer[0] === 0x1a && buffer[1] === 0x45 && buffer[2] === 0xdf && buffer[3] === 0xa3) {
      mimeType = 'video/webm';
    }
  }

  const opt = await optimizeImageBufferForGemini(buffer, mimeType);
  // Với video > 2MB: không tạo chuỗi base64 sẵn để tránh nhân đôi RAM (sẽ đẩy trực tiếp Buffer qua Gemini File API)
  const shouldSkipEagerBase64 = opt.mimeType.startsWith('video/') && opt.buffer.length > 2 * 1024 * 1024;
  return {
    mimeType: opt.mimeType,
    buffer: opt.buffer,
    base64Data: shouldSkipEagerBase64 ? null : opt.buffer.toString('base64'),
  };
};

/**
 * Phân tích hóa đơn / video được gửi từ nhân viên bằng Google Gemini AI
 * @param {string} submissionId - ID bản ghi StaffSubmission cần phân tích
 */
const parseStaffSubmission = async (submissionId, options = {}) => {
  const submission = await prisma.staffSubmission.findUnique({
    where: { id: submissionId },
    include: {
      user: true,
    },
  });

  if (!submission) {
    console.warn(`[AI_PARSER] Không tìm thấy submissionId: ${submissionId}`);
    return;
  }

  const userId = submission.userId;

  try {
    // 1. Cập nhật trạng thái đang phân tích
    await prisma.staffSubmission.update({
      where: { id: submissionId },
      data: { status: 'ANALYZING', aiError: null },
    });

    emitWorkspaceEvent(userId, 'STAFF_SUBMISSION_ANALYZING', { id: submissionId });

    // 2. Lấy danh sách khách hàng ĐANG HOẠT ĐỘNG (isBadDebt: false — tuyệt đối không đưa khách nợ xấu/lưu trữ vào AI khớp nhầm!),
    // sản phẩm, nhà cung cấp và Từ điển AI tự học (CustomerAiAlias & ProductAiAlias) của chủ buôn
    const [customers, products, suppliers, customerAiAliases, productAiAliases] = await Promise.all([
      prisma.customer.findMany({
        where: { userId, isActive: true, isBadDebt: false },
        select: {
          id: true,
          name: true,
          phone: true,
          isActive: true,
          isBadDebt: true,
          portalLinkCustomers: {
            select: {
              portalLink: {
                select: { name: true },
              },
            },
          },
        },
      }),
      prisma.product.findMany({
        where: { userId, isActive: true },
        select: { id: true, name: true, defaultPrice: true, unit: true },
      }),
      prisma.supplier.findMany({
        where: { userId, isActive: true },
        select: { id: true, name: true, phone: true },
      }),
      prisma.customerAiAlias.findMany({
        where: { userId },
        orderBy: [{ usageCount: 'desc' }, { updatedAt: 'desc' }],
      }).catch(() => []),
      prisma.productAiAlias.findMany({
        where: { userId },
        orderBy: [{ usageCount: 'desc' }, { updatedAt: 'desc' }],
      }).catch(() => []),
    ]);

    // Tải hồ sơ hành vi tự học của khách hàng phục vụ HẬU XỬ LÝ thuần bằng code (0 tốn token prompt, 0 nhiễu AI, bọc try/catch độc lập)
    let customerBehaviorData = { profilesMap: new Map(), activeList: [] };
    try {
      customerBehaviorData = await getCustomerBehaviorProfiles(userId);
    } catch (behaviorErr) {
      console.warn('[AI_PARSER] Bỏ qua hồ sơ hành vi khách hàng do lỗi tải:', behaviorErr?.message);
    }
    const behaviorAppliedHints = [];

    const customerNamesList = customers.map((c) => c.name).join(', ');
    const productNamesList = products.map((p) => p.name).join(', ');
    const supplierNamesList = suppliers.map((s) => s.name).join(', ');
    const customerMapById = new Map(customers.map((c) => [c.id, c]));
    const pickBalancedAliases = (list) => {
      const arr = Array.isArray(list) ? list : [];
      const topUsed = arr.slice(0, 50);
      const seen = new Set(topUsed.map((a) => a.id));
      const recent = [...arr]
        .sort((a, b) => new Date(b.updatedAt || 0) - new Date(a.updatedAt || 0))
        .filter((a) => !seen.has(a.id))
        .slice(0, 30);
      return [...topUsed, ...recent];
    };
    // Lọc sạch mọi alias nhiễm độc (trùng tên khách thật khác / trùng nhà cung cấp) trước khi đưa vào Prompt gửi Gemini
    const safeCustomerAliases = (customerAiAliases || []).filter(
      (a) => a && a.rawAlias && !isPoisonedCustomerAlias(a.rawAlias, a.customerId, customers, suppliers)
    );
    const learnedAliasesPromptList = pickBalancedAliases(safeCustomerAliases)
      .map((a) => {
        if (!a || !a.rawAlias) return null;
        const cust = customerMapById.get(a.customerId);
        if (!cust) return null;
        return `"${a.rawAlias}" => "${cust.name}"`;
      })
      .filter(Boolean)
      .join('; ');
    const productMapById = new Map(products.map((p) => [p.id, p]));
    const safeProductAliases = (productAiAliases || []).filter(
      (a) => a && a.rawAlias && !isPoisonedProductAlias(a.rawAlias, a.productId, products)
    );
    const learnedProductAliasesPromptList = pickBalancedAliases(safeProductAliases)
      .map((a) => {
        if (!a || !a.rawAlias) return null;
        const prod = productMapById.get(a.productId);
        if (!prod) return null;
        return `"${a.rawAlias}" => "${prod.name}"`;
      })
      .filter(Boolean)
      .join('; ');

    const forceAi = Boolean(options?.forceAi);
    const hasCachedRawAi = !forceAi && Boolean(submission.rawAiResponse && submission.rawAiResponse.trim().length > 0);
    let isVideo = submission.fileType === 'VIDEO';
    let geminiResult = null;
    let retryMediaContext = null;

    if (hasCachedRawAi) {
      console.log(`[AI_PARSER] ♻️ Tái sử dụng rawAiResponse đã lưu cho submission ${submissionId} (0đ chi phí AI).`);
      geminiResult = { text: submission.rawAiResponse, model: 'cached-raw-ai', usageMetadata: {} };
    } else {
    // 3. Tải tệp thành Base64
    const filePayload = await fetchFileAsBase64(submission.fileUrl);
    if (!filePayload) {
      throw new Error('Không có dữ liệu tệp hợp lệ để phân tích.');
    }

      isVideo = submission.fileType === 'VIDEO' || filePayload.mimeType.startsWith('video/');

    // Tự động đồng bộ lại DB nếu phát hiện file thực tế là Video nhưng DB đang lưu nhầm IMAGE
    if (isVideo && submission.fileType !== 'VIDEO') {
      await prisma.staffSubmission.update({
        where: { id: submissionId },
        data: { fileType: 'VIDEO' },
      }).catch((syncErr) => console.warn('[SYNC_FILETYPE_ERR]', syncErr.message));
    }

    // 4. Chuẩn bị System Instruction và User Prompt theo chuẩn Google Gemini
    let systemInstruction = '';
    const userPrompt = isVideo
      ? 'Hãy phân tích video bán thịt đính kèm (kết hợp âm thanh giọng nói và quan sát mặt cân điện tử) theo đúng các quy tắc hệ thống đã định nghĩa.'
      : 'Hãy đọc và trích xuất dữ liệu từ hình ảnh hóa đơn / tích kê bán thịt đính kèm theo đúng các quy tắc hệ thống đã định nghĩa.';

    if (isVideo) {
      systemInstruction = `Bạn là trợ lý AI chuyên gia phân tích VIDEO BÁN/GIAO THỊT BÒ (kết hợp âm thanh giọng nói và hình ảnh mặt cân điện tử / miếng thịt).

DANH BẠ THAM CHIẾU CỬA HÀNG:
- Khách hàng quen: [${customerNamesList || 'Chưa có'}]
- Nhà cung cấp: [${supplierNamesList || 'Chưa có'}]
- Món thịt thường bán: [${productNamesList || 'Chưa có'}]
- Từ điển chữ viết tay & tên viết tắt khách hàng chủ buôn đã dạy AI (ƯU TIÊN SỐ 1): [${learnedAliasesPromptList || 'Chưa có'}]
- Từ điển chữ viết tay & tên gọi món thịt chủ buôn đã dạy AI (ƯU TIÊN SỐ 1): [${learnedProductAliasesPromptList || 'Chưa có'}]

I. XÁC ĐỊNH TÊN KHÁCH HÀNG (customer_name) TỪ GIỌNG NÓI:
1. Quy tắc nhận diện theo tên gọi:
- "Hương" / "Hương Mỹ Đình" => "Hương mỹ đình(xô 230)".
- "Trường Hoàng" / "Nguyễn Khuyến Trường Hoàng" => "Trường hoàng(nguyễn khuyến)".
- "Thầy" / "Cô Thảo" / "Cô Hảo" / "Cô Thảo thầy" => "Cô thảo(thầy)".
- "Chị Tuyết" / "Tuyết" => "Chị Tuyết".
- "Văn Khê" / "Van Khê" / "Van Hle" => "văn khê" (nếu nói "Bún huế văn khê" hoặc có "Bún Huế" => "Bún huế van khe").
- "3Mien" / "3 Miền" / "Kim Liên" => "Bếp 3 miền kim liên".
- "B1", "bếp 1" => "Bếp hàng xóm 1"; "B2" => "Bếp hàng xóm 2"; "B3" => "Bếp hàng xóm 3"; "B4" / "Vườn xanh" => "Nhà hàng vườn xanh".
- "Hà Trì" => "Hà Trì" (phân biệt rõ: KHÔNG nhầm sang "Chị hạnh sân bóng hà trì" và KHÔNG nhầm sang "Cồ hải").
- "Cồ Hải" / "Cổ Hải" => "Cồ hải".
- "Hạnh" / "Chị Hạnh" / "Hạnh sân bóng" => "Chị hạnh sân bóng hà trì".
- "Huyền" / "Huyền Đô Nghĩa" => "Huyền Đô Nghĩa".
- "Phở Tưởng" / "Chị Luyến" => "Phở tưởng(chị Luyến)" (KHÔNG đọc thành "Phở Tiến").
- "Chinga" / "Chị Thúy Nga" / "Cô Nga" => "Chị Thúy Nga".
- "Anh Nghĩa" / "Thăn Bình Đà" => "Thăn bình đà(anh Nghĩa)".
- "52" / "52 Trần Thái Tông" => "52  trần thái tông".
- "268" / "268 Khương Đình" / "Khương Đình" / "268 Lương P.h" => "268 khương đình".
- "Minh" / "Minh Trang" => "Minh trang".
- "Trung Kính" / "Bếp Trung Kính" => "Trung kính".
- "Thái Hà" => "Thái hà".
- "Anh Thắng phố cổ" => "Anh thắng phố cổ".
- "Phở Đông" / "phở Đg" / "phở ĐS" / "pho dg" / "pho ds" => "Phở đông".
- "Anh Bình" / "Akb" / "AK b" / "A kb" / "ak b" / "a bình" / "a.binh" / "anh binh" / "a binh" / "ak binh" => "Anh bình" (chữ viết tắt của Anh Bình, KHÔNG nhầm sang "Thăn bình đà").
- "236 Xã Đàn" / "Xã Đàn" / "Xã Pan" / "Xa Pan" / "236 Xã Pan" => "236 xã đàn".
- "Tài" / "lai" / "lại" / "tai" => "Tài".
- "Gia Hưng CS2" => "Gia Hưng cs2".
- "Giảng Võ" / "Giang Võ" => "Giảng võ".
- "794" / "794 Láng Hạ" / "The Industree" / "Industree" => "794 láng hạ".
- "Cuốn An Khánh" / "An Khang" => "Cuốn an khánh".
- "Phùng Khoang" / "Phung Khoang" / "Phùng Khong" / "Phung Khong" / "Phùng Khơng" / "Phung Khơng" / "Phùng Khang" / "Phung Khang" => "lk01 phùng khoang".
- "Sành CS1" / "Sách CS1" / "Sành lẩu CS1" / "Sành 1" => "sành lẩu cs1".
- "Sành CS2" / "Sách CS2" / "Sành lẩu CS2" / "Sành 2" => "sành lẩu cs2".
- Nếu không nhắc tên khách: trả về customer_name = null.

II. BÓC TÁCH MÓN THỊT (items):
1. Nguyên tắc sống còn: Luôn phải có tên món thịt (name). Tuyệt đối không để trống hoặc trả về rỗng nếu có thịt trên cân.
2. Nhận diện kết hợp:
- Lắng nghe từ ngữ chỉ món thịt.
- Quan sát thị giác miếng thịt trên cân: Thịt luộc chín/nâu sẫm => "Thịt chín"; Nạc đỏ tươi => "Thăn" hoặc "Tái"; Có mỡ trắng/vàng viền quanh => "Gầu Bò" hoặc "Thịt lạm"; Bắp tròn vân hoa => "Bắp Bò"; Tảng có xương => "Sườn"; Xay nhuyễn => "bò xay"; Da mỏng => "Bê ba chỉ".
- Trường hợp không nghe rõ hoặc camera chỉ chĩa mặt cân:
  + Khách Hương: auto món "xô" (đơn giá mặc định 230000).
  + Khách Chị Tuyết: Lấy > 10kg, hoặc trả hàng, hoặc không đọc tên thịt => auto món "Thịt chín". Chỉ điền món khác khi nói rõ tên món và <= 10kg.
  + Khách Cồ Hải: auto món "Thịt lạm" (hoặc "Lạm gầu").
  + Khách Phở Tưởng: auto món "Gầu Bò" (hoặc "Thịt lạm").
  + Khách Thăn Bình Đà: auto món "Thăn".
  + Khách "794 láng hạ" / "the industree": Hiện tại TUYỆT ĐỐI KHÔNG lấy "Bê ba chỉ". Khách chỉ lấy "Bê sữa", "Bắp bò", "Bê thăn", "Xg bò"... Nếu đọc món "bê" thì BẮT BUỘC ĐÓ LÀ "Bê sữa" (hoặc "Bê thăn"), TUYỆT ĐỐI CẤM gán món "Bê ba chỉ".
  + Khách khác: Chọn món phù hợp nhất trong danh mục món thịt thường bán.
3. Chuẩn hóa tên món thịt:
- "vai" / "lạc vai" => "Lạc vai".
- "chín" / "thịt chín" => "Thịt chín" (từ "chín" là tên món thịt chín, KHÔNG phải số 9).
- "lạm" => "Thịt lạm"; "lạm gầu" => "Lạm gầu".
- "gầu" / "gàu" / "gâu" => "Gầu Bò".
- "bê" / "thịt bê" => "Bê ba chỉ" (LƯU Ý ĐẶC BIỆT: Riêng khách "794 láng hạ" / "The Industree" hiện tại TUYỆT ĐỐI KHÔNG lấy "Bê ba chỉ". Nếu là khách này mà có món bê thì BẮT BUỘC ĐÓ LÀ "Bê sữa" (hoặc "Bê thăn"), TUYỆT ĐỐI CẤM trả về "Bê ba chỉ").
- "diềm" / "diềm thăn" => "Diềm bò" ("diềm thái" => "Diềm bò thái"). TUYỆT ĐỐI CẤM trả về "Thăn bò".
- "lá" / "la" / "lá vai" => "Lá vai".
- "bò xay" / "vai xay" / "xay" => "bò xay".
- "thăn" / "thịt thăn" => "Thăn bò".
- "tái" / "thịt tái" => "Tái (bò)".
- "xg" / "xương" / "x" => "Xg Bò". Xương bò luôn bán số lượng lớn (>= 5kg) và LUÔN LÀ SỐ NGUYÊN (5, 10, 12, 15, 17, 20...). KHÔNG BAO GIỜ có số lẻ dưới 5kg (1.5kg, 1.7kg, 1.2kg...); nếu viết 17, 15, 12, 10 mà có nét gạch/móc giống 1.7, 1.5, 1.2 thì BẮT BUỘC ĐỌC LÀ SỐ NGUYÊN 17, 15, 12, 10 (đối chiếu thành tiền: ví dụ 425k / 25k = 17kg).

III. ĐỌC SỐ CÂN (quantity) VÀ MẶT CÂN ĐIỆN TỬ:
- 3 chữ số liên tiếp X Y Z => hiểu là X.YZ kg (ví dụ: "tái 1 9 5" => món "Tái", quantity: 1.95; "4 8 4" => 4.84; "3 7 0" => 3.7).
- 4 chữ số liên tiếp AB CD => hiểu là AB.CD kg (ví dụ: "1 6 9 2" => 16.92; "2 0 1 5" => 20.15; "1 2 5 0" => 12.5).
- Khẩu ngữ "lẻ": "6 lẻ 69" => 6.69; "4 lẻ 5" => 4.5; "3 lẻ 05" => 3.05.
- Nếu không đọc số cân: Đọc trực tiếp màn hình LED đỏ trên cân điện tử (ô Khối lượng kg, Đơn giá đ/kg, Thành tiền đ).

IV. ĐƠN TRẢ HÀNG & NHẬP HÀNG:
- Trả hàng ("gửi lại", "gửi về", "trả hàng", "trả về", "hàng trả", "quay đầu"): Đặt "is_return": true, "note": "[Trả lại hàng]". (Khách Chị Tuyết trả hàng không đọc tên thịt => auto "Thịt chín").
- Nhập hàng:
  + Nếu là Khách hàng quen đọc "nhập hàng/nhập thịt": bản chất là khách trả hàng => "is_return": true, "is_import": false, "note": "NHẬP HÀNG".
  + Nếu là Nhà cung cấp / Lò mổ: "is_import": true, "is_return": false, "note": "Nhập hàng", gán customer_name là tên nhà cung cấp.`;
    } else {
      systemInstruction = `Bạn là trợ lý AI chuyên gia hàng đầu về đọc và phân tích hóa đơn, tích kê bán buôn thịt bò viết tay (Trường Nga).

DANH BẠ THAM CHIẾU CỬA HÀNG:
- Khách hàng quen: [${customerNamesList || 'Chưa có'}]
- Nhà cung cấp: [${supplierNamesList || 'Chưa có'}]
- Món thịt thường bán: [${productNamesList || 'Chưa có'}]
- Từ điển chữ viết tay & tên viết tắt khách hàng chủ buôn đã dạy AI (ƯU TIÊN SỐ 1): [${learnedAliasesPromptList || 'Chưa có'}]
- Từ điển chữ viết tay & tên gọi món thịt chủ buôn đã dạy AI (ƯU TIÊN SỐ 1): [${learnedProductAliasesPromptList || 'Chưa có'}]

0. KIỂM TRA BỐ CỤC HÓA ĐƠN BÁN HÀNG:
- Chỉ bóc tách khi ảnh có bố cục hóa đơn bán hàng tiêu chuẩn: Có tiêu đề in "HÓA ĐƠN BÁN HÀNG", bảng biểu kẻ ô chia cột (STT, Tên hàng, Số lượng, Đơn giá, Thành tiền) hoặc dòng in "Tên khách hàng:".
- Nếu là giấy nháp trắng, mặt sau/mặt lưng hóa đơn, số tính nhẩm linh tinh => Đặt "is_valid_invoice": false, "customer_name": null, "items": [], "note": "Ảnh không có bố cục hóa đơn bán hàng (giấy nháp/mặt sau)".

1. BÓC TÁCH MÓN THỊT & SỐ LIỆU:
- Thứ tự dòng: Bắt buộc bóc tách từ trên xuống dưới (Top-to-Bottom), tuyệt đối không đảo lộn dòng (dòng 1 là items[0], dòng 2 là items[1]...).
- Tự động xoay ảnh nếu ảnh chụp nghiêng hoặc ngược chiều.
- Chuẩn hóa tên món thịt viết tay:
  + "bắp" / "Bắp" => "Bắp Bò".
  + "Gầu" / "Gàu" / "Gau" => "Gầu Bò".
  + "Nam" / "Nạm" / "Lạm" => "Thịt lạm" (nếu ghi "lạm gầu" => "Lạm gầu").
  + "bằng" / "quả bằng" => "quả bằng".
  + "Trắng" / "quả trắng" => "quả trắng".
  + "Quạt" => "quạt".
  + "Thăn" / "thăn bò" => "Thăn bò".
  + "xg" / "x" / "xương" / bất kỳ dòng nào cột Tên hàng hóa CHỈ CÓ 1 KÝ TỰ DUY NHẤT (chữ "x" viết ngoáy/thảo nhìn giống r, v, y, t, c hoặc 1 nét móc/tick đơn lẻ, trừ chữ "s" là Sườn) => BẮT BUỘC ĐÓ LÀ "Xg Bò". XƯƠNG BÒ LUÔN BÁN SỐ LƯỢNG LỚN (>= 5kg) VÀ LUÔN LÀ SỐ NGUYÊN (5, 10, 12, 15, 17, 20...). KHÔNG BAO GIỜ BÁN LẺ DƯỚI 5KG (không có 1.5kg, 1.7kg, 1.2kg...); Nếu chữ viết tay 17, 15, 12, 10 có nét móc/gạch giống 1.7, 1.5, 1.2 thì BẮT BUỘC ĐỌC LÀ SỐ NGUYÊN 17, 15, 12, 10 (bắt buộc đối chiếu với cột THÀNH TIỀN: ví dụ thành tiền 425k / đơn giá 25k = 17kg, tuyệt đối không đọc 1.7).
  + "Tai" / "Tái" => "Tái (bò)".
  + "bắp giây" / "bắp dây" => "Bắp giây".
  + "Lá" / "lá vai" / "thịt la" => "Lá vai".
  + "vai" / "lạc vai" => "Lạc vai" (KHÔNG nhầm sang "Lá vai" hay "bò xay").
  + "Sườn" => "Sườn".
  + "Sườn xg" (kể cả chữ viết xG/KG/kg có gạch chân dễ nhầm đơn vị) => "Sườn xg".
  + "bò xay" / "vai xay" => "bò xay".
  + "bê" / "bê ba chỉ" => "Bê ba chỉ" (LƯU Ý ĐẶC BIỆT: Riêng khách "794 láng hạ" / "the industree" hiện tại TUYỆT ĐỐI KHÔNG lấy "Bê ba chỉ". Nếu hóa đơn/tích kê của khách này có chữ "bê", "bê sữa", "thịt bê", hoặc chữ viết ngoáy dễ nhầm thì BẮT BUỘC ĐÓ LÀ "Bê sữa" (hoặc "Bê thăn"), TUYỆT ĐỐI CẤM nhận diện thành "Bê ba chỉ").
  + "chín" / "thịt chín" => "Thịt chín".

2. QUY TẮC ĐƠN NỢ NHANH & SỐ TIỀN:
- Các con số hàng trăm (959, 836, 341...) HOÀN TOÀN KHÔNG CÓ DẤU CHẤM/PHẨY thập phân, phía dưới có đường gạch chân tổng tiền (ví dụ tổng 2136):
  => ĐÂY LÀ TIỀN (VNĐ = số * 1000), KHÔNG PHẢI SỐ CÂN (CẤM biến thành 9.59kg hay 8.36kg).
  => Trả về quantity: null, price và amount = số * 1000 (ví dụ 959 => 959000).
- Hóa đơn chỉ có các con số tiền cộng lại không ghi tên món (ví dụ 756, 1118, 390 => tổng 2264):
  => "is_quick_debt": true, "sub_amounts": [756000, 1118000, 390000], items gồm 1 dòng: name: "Tiền hàng", quantity: null, price: 2264000, amount: 2264000.
- Hóa đơn chỉ có 1 con số tổng duy nhất ở đáy (ví dụ 1146, 3814): Trả về 1 dòng "Thịt lẻ" với quantity: 1, price = amount = tổng * 1000.
- Hóa đơn có số kg thập phân (ví dụ 5.2, 1.95) và đơn giá: amount = Math.round(quantity * price).

3. NHẬN DIỆN TÊN KHÁCH HÀNG & NÉT CHỮ VIẾT TAY:
- "phở Tưởng" (chữ g có đuôi sổ thòng sâu xuống dưới dòng) => "Phở tưởng(chị Luyến)" (TUYỆT ĐỐI CẤM đọc thành "Phở Tiến").
- "Cô Thảo" / "Cô Hảo" / "Thảo" / "Hảo" / "Thầy" (nét chữ viết tay "Cô Thảo" hay bị nhìn nhầm thành "Cô Hảo") => "Cô thảo(thầy)".
- "Van khê" / "Văn Khê" / "Van Hle" / "Van Hie" / "Van khz" / "Van khe" (chữ viết tay "Van khê" hay bị nhìn nhầm thành "Van Hle" / "Van Hie") => "văn khê" (nếu có chữ "Bún Huế" đi kèm mới là "Bún huế văn khê", còn ghi riêng lẻ "Van khê" / "Văn Khê" / "Van Hle" => "văn khê").
- "3Mien" / "3 Miền" / "Kim Liên" => "Bếp 3 miền kim liên".
- "ABh" / "Abh" / "ABH" / "ABình" / "Abình" / "A Bình" / "a bình" / "A bình" / "Anh bình" (chữ viết tay tên khách hàng "A Bình" hoặc "ABình", nét chữ "ình" viết thảo nhanh giống chữ "h" hoặc "ih" nên dễ nhìn nhầm thành "ABh" hoặc "ABH") => BẮT BUỘC ĐÓ LÀ KHÁCH HÀNG "Anh bình".
- "H.C.U." / "H.C.U" / "HCU" / "H.Q.V." / "H.Q.V" / "HQV" / "H.C.V." / "H.C.V" / "HCV" / "H.U.V" / "hong hanh hqv" / "Hồng Hạnh HQV" (chữ viết tắt tên khách hàng "Hồng Hạnh HQV" / "H.Q.V.", nét chữ viết tay chữ Q uốn cong giống chữ C hoặc chữ U, chữ V nhọn đáy giống U nên AI hay đọc nhầm thành "H.C.U." hoặc "H.C.V.") => BẮT BUỘC ĐÓ LÀ KHÁCH HÀNG "Hồng hạnh hqv".
- "Chị Huy Ga" / "Chi Huy Ga" / "Chị Huy Gà" / "Chi Huy Gà" / "Huy Ga" / "Huy Gà" / "C Huy Ga" / "C Huy Gà" / "Chị Thủy Gà" / "Chi Thuy Ga" / "C Thủy Gà" / "C Thuy Ga" / "Thủy Gà" / "Thuy Ga" / "Thủy Lê" / "Thuy Le" (chữ viết tay tên khách hàng "Chị Thủy Gà" hoặc "C Thủy Gà", nét chữ Th viết hoa hoặc nét T nối h-u-y hay bị AI đọc nhầm thành chữ H-u-y => "Huy Ga" / "Chị Huy Ga" / "C Huy Ga") => BẮT BUỘC ĐÓ LÀ KHÁCH HÀNG "Thuỷ gà(thủy lê zalo nhóm bò)".
- Chữ viết tắt "b1" => "Bếp hàng xóm 1"; "b2" => "Bếp hàng xóm 2"; "b3" => "Bếp hàng xóm 3"; "b4" => "Nhà hàng vườn xanh".
- "Huyền" / "Huyền Đô Nghĩa" => "Huyền Đô Nghĩa" (chỉ quan tâm con số tổng cuối cùng ở đáy => dòng "Thịt lẻ", quantity: 1).
- "chinga" / "Chị Nga" / "Thúy Nga" => "Chị Thúy Nga".
- "anh nghĩa" / "bình đà" => "Thăn bình đà(anh Nghĩa)".
- "An Khang" / "Cuốn an khang" => "Cuốn an khánh".
- "ba luu" / "bà lưu" / "ba liu" => "Bà lưu".
- "Nguyễn Khuyến" đi kèm "Trường Hoàng" => "Nguyễn khuyến trường hoàng".
- Chỉ có "Nguyễn Khuyến" đơn độc (KHÔNG có Hoàng/Trường) => "Sành lẩu CS1".
- "Sành CS1" / "Sách CS1" / "Sanh CS1" / "Sach CS1" / "Sành CS 1" / "Sách CS 1" / "Sành 1" / "Sách 1" (chữ viết tay tên khách hàng "Sành CS1", nét chữ 'ành' viết móc thon/nhọn thường bị AI nhìn nhầm thành chữ 'ách' => "Sách CS1") => BẮT BUỘC ĐÓ LÀ KHÁCH HÀNG "sành lẩu cs1".
- "Sành CS2" / "Sách CS2" / "Sanh CS2" / "Sach CS2" / "Sành CS 2" / "Sách CS 2" / "Sành 2" / "Sách 2" => BẮT BUỘC ĐÓ LÀ KHÁCH HÀNG "sành lẩu cs2".
- Số "52" (hoặc "52 trần thái tông") => "52  trần thái tông".
- Số "268" (hoặc "268 khương đình", "268 Khương Đình", "268 Lương P.h", "268...") (chữ viết tay nét chữ Khương Đình thường bị AI nhìn nhầm thành Lương P.h hoặc chỉ thấy số 268) => BẮT BUỘC ĐÓ LÀ KHÁCH HÀNG "268 khương đình" (hoặc khách hàng có chứa "268" trong danh bạ).
- "minh" / "mih" / "Minh trang" => "Minh trang".
- "Tuy kh" / "Trung kh" / "Trung kính" => "Trung kính".
- "Thái Hà" / "Hkú Hà" / "Thai Ha" => "Thái hà".
- "Hà Trì" => "Hà Trì" (KHÔNG nhầm sang "Chị hạnh sân bóng hà trì" và KHÔNG nhầm sang "Cồ hải").
- "Hạnh" / "chị Hạnh sân bóng" => "Chị hạnh sân bóng hà trì".
- "Cồ Hải" / "Cổ Hải" => "Cồ hải".
- "Giang Võ" / "Giang Đỏ" / "Giảng Võ" => "Giảng võ".
- "phở Đg" / "phở ĐS" / "phở Đông" / "pho dg" / "pho ds" (chữ viết tắt "phở Đg" hay bị đọc nhầm thành "phở ĐS") => "Phở đông".
- "Akb" / "AK b" / "A kb" / "ak b" / "a bình" / "a.binh" / "Anh Bình" / "anh binh" / "a binh" / "ak binh" (chữ viết tay viết tắt "Akb" / "AK b") => "Anh bình".
- "Xã Pan" / "Xa Pan" / "Xã pan" / "xa pan" / "Xã Ban" / "Xa Ban" / "Xã Đàn" / "Xa Dan" / "236 Xã Đàn" / "236 Xã Pan" / "236 xa dan" / "236 xa pan" (chữ viết tay tên khách hàng "Xã Đàn" hoặc "236 Xã Đàn", chữ "Đàn" viết ngoáy/thảo nét chữ Đ và à-n hay bị AI nhìn nhầm thành chữ P-a-n => "Xã Pan" / "Xa Pan") => BẮT BUỘC ĐÓ LÀ KHÁCH HÀNG "236 xã đàn".
- "Tài" / "lai" / "lại" / "tai" / "tài" (chữ viết tay "Tài" chữ T hoa viết thảo hay bị nhìn nhầm thành chữ "l" => "lai") => "Tài".
- "Phùng Khoang" / "Phung Khoang" / "Phùng Khong" / "Phung Khong" / "Phùng Khơng" / "Phung Khơng" / "Phùng Khang" / "Phung Khang" / "lk01 phùng khoang" (chữ viết tay tên khách hàng "Phùng Khoang", chữ "Khoang" viết thảo nét nối o-a-n-g hay bị AI nhìn nhầm thành "Phùng Khong" hoặc "Phung Khong") => BẮT BUỘC ĐÓ LÀ KHÁCH HÀNG "lk01 phùng khoang" (hoặc khách hàng có chứa "Phùng Khoang" trong danh bạ).
- Có 3 chữ số "794" (794 lang ha / 794 láng hạ) / "The Industree" / "Industree" => "794 láng hạ" (TUYỆT ĐỐI CẤM nhận diện thành "Cuốn láng hạ").
  * ĐẶC BIỆT VỀ MÓN THỊT CỦA KHÁCH "794 LÁNG HẠ" / "THE INDUSTREE": Khách hàng này hiện tại TUYỆT ĐỐI KHÔNG lấy "Bê ba chỉ" (chỉ lấy "Bắp bò", "Bê sữa", "Bê thăn", "Xg bò"...). Nếu trên tích kê/hóa đơn có chữ "bê" hoặc nét chữ tương tự thì BẮT BUỘC bóc tách là "Bê sữa" (hoặc "Bê thăn"), TUYỆT ĐỐI KHÔNG ĐƯỢC NHẬN DIỆN THÀNH "Bê ba chỉ".
- Tiêu đề "LÒ MỔ MINH THUẤN" / "LÒ MỔ MINH THUẦN" => Nhà cung cấp "Minh thuần" (viết tắt B: Bắp bò, sx/sn: Sườn).
- ĐẶC BIỆT CHÚ Ý CHỮ KÝ Ở CHÂN TRANG / ĐÁY HÓA ĐƠN:
  + Quan sát kỹ khu vực đáy hóa đơn (cuối trang): Thường có chữ ký người nhận / người giao hàng kèm tên viết tay bên dưới chữ ký.
  + Nếu phần đầu hóa đơn không ghi tên khách hoặc bị mờ, BẮT BUỘC trích xuất tên khách hàng từ chữ ký ở đáy trang để đối chiếu với danh bạ khách hàng quen.
  + Đặt "has_signature": true nếu trên hóa đơn có chữ ký tay xác nhận của người nhận hàng (thường ở cuối/góc hóa đơn), ngược lại đặt "has_signature": false.
- Ngày hóa đơn: Đọc định dạng DD/MM/YYYY. Bỏ qua nét gạch chéo khóa sổ.

4. ĐƠN TRẢ HÀNG & PHIẾU NHẬP LÒ MỔ:
- Trả hàng ("trả", "trả lại", "gửi về", "hàng trả", dấu trừ "-"): "is_return": true, "is_import": false, "note": "[Trả lại hàng]". (Khách Chị Tuyết trả hàng không ghi tên thịt => auto món "Thịt chín").
- Nhập hàng:
  + Khách hàng quen ghi "nhập/nhập thịt": bản chất là khách trả hàng => "is_return": true, "is_import": false, "note": "NHẬP HÀNG".
  + Nhà cung cấp / Lò mổ: "is_import": true, "is_return": false, "note": "Nhập hàng", bóc tách tên nhà cung cấp vào customer_name.`;
    }

    // 5. Chuẩn bị media part: video > 2MB ưu tiên tải thẳng Buffer qua Gemini File API (không mã hóa Base64 gây tràn RAM Render)
    let mediaPart = null;
    if (isVideo && filePayload.buffer && filePayload.buffer.length > 2 * 1024 * 1024) {
      const uploadedFile = await uploadBufferToGeminiFileApi(filePayload.buffer, filePayload.mimeType, process.env.GEMINI_API_KEY);
      if (uploadedFile && uploadedFile.fileUri) {
        mediaPart = {
          fileData: {
            mimeType: uploadedFile.mimeType,
            fileUri: uploadedFile.fileUri,
          },
        };
        // Giải phóng ngay Buffer video khỏi RAM sau khi đã upload lên Gemini File API
        filePayload.buffer = null;
      }
    }
    if (!mediaPart) {
      const inlineBase64 = filePayload.base64Data || (filePayload.buffer ? filePayload.buffer.toString('base64') : '');
      mediaPart = {
        inlineData: {
          mimeType: filePayload.mimeType,
          data: inlineBase64,
        },
      };
      // Giải phóng Buffer nhị phân gốc khi đã có inlineData để giảm đỉnh RAM
      filePayload.buffer = null;
    }

    // Lưu ngữ cảnh media/prompt để dự phòng gọi nhanh lại nếu kết quả lần 1 bị rỗng hoàn toàn
    retryMediaContext = { systemInstruction, userPrompt, mediaPart };

    // Gửi sang Gemini Vision theo chuẩn System Instruction & User Prompt tách biệt
      geminiResult = await callGeminiWithRetry({
      apiKey: process.env.GEMINI_API_KEY,
      timeoutMs: isVideo ? 90000 : 45000,
      systemInstruction,
      contents: [
        {
          parts: [
            { text: userPrompt },
            mediaPart,
          ],
        },
      ],
      generationConfig: {
        temperature: 0.1,
        // Nới maxOutputTokens lên 16384 để có đủ không gian cho cả thinkingTokens + JSON đầu ra, không bao giờ bị cắt cụt
        maxOutputTokens: 16384,
        // Cấp ngân sách suy luận riêng: Video cần 4096 để nghe giọng nói + đọc mặt cân + tính trừ bì; Ảnh cần 2048 để đọc chữ viết tay
        thinkingConfig: { thinkingBudget: isVideo ? 4096 : 2048 },
        responseSchema: {
          type: 'OBJECT',
          properties: {
            is_valid_invoice: { type: 'BOOLEAN', nullable: true },
            customer_name: { type: 'STRING', nullable: true },
            invoice_date: { type: 'STRING', nullable: true },
            is_return: { type: 'BOOLEAN', nullable: true },
            is_import: { type: 'BOOLEAN', nullable: true },
            has_signature: { type: 'BOOLEAN', nullable: true },
            note: { type: 'STRING', nullable: true },
            // Khai báo để AI được phép trả về cờ đơn nợ nhanh (trước đây bị schema loại bỏ)
            is_quick_debt: { type: 'BOOLEAN', nullable: true },
            sub_amounts: { type: 'ARRAY', nullable: true, items: { type: 'NUMBER' } },
            items: {
              type: 'ARRAY',
              items: {
                type: 'OBJECT',
                properties: {
                  name: { type: 'STRING' },
                  // Cho phép null: đơn nợ nhanh chỉ có tiền, không có số cân (prompt yêu cầu quantity: null)
                  quantity: { type: 'NUMBER', nullable: true },
                  price: { type: 'NUMBER', nullable: true },
                  amount: { type: 'NUMBER', nullable: true },
                },
                required: ['name'],
              },
            },
          },
          required: ['items'],
        },
      },
    });

    // Lưu ngay kết quả thô từ Gemini vào DB trước khi đối chiếu hậu kỳ để không bao giờ mất dữ liệu đã tốn phí API
    if (geminiResult?.text) {
      await prisma.staffSubmission.update({
        where: { id: submissionId },
        data: { rawAiResponse: geminiResult.text },
      }).catch(() => {});
    }
    }

    // Helper phân tích JSON an toàn, tự động khôi phục nếu Gemini trả về chuỗi JSON bị cắt ngang
    const parseGeminiJsonSafely = (rawInput) => {
      const rawText = (rawInput || '').trim().replace(/^```(?:json)?\s*/i, '').replace(/\s*```$/i, '');
      if (!rawText) return { parsed: {}, wasTruncated: true };
      try {
        return { parsed: JSON.parse(rawText), wasTruncated: false };
      } catch (jsonErr) {
        console.warn('[AI_PARSER] JSON trả về bị cắt ngang, đang tự động khôi phục:', jsonErr.message);
        const recovered = { items: [] };
        const custMatch = rawText.match(/"customer_name"\s*:\s*(?:"([^"\\]*(?:\\.[^"\\]*)*)"|null)/);
        if (custMatch && custMatch[1] !== undefined) recovered.customer_name = custMatch[1];
        const dateMatch = rawText.match(/"invoice_date"\s*:\s*"([^"]+)"/);
        if (dateMatch) recovered.invoice_date = dateMatch[1];
        const validMatch = rawText.match(/"is_valid_invoice"\s*:\s*(true|false)/);
        if (validMatch) recovered.is_valid_invoice = validMatch[1] === 'true';
        const returnMatch = rawText.match(/"is_return"\s*:\s*(true|false)/);
        if (returnMatch) recovered.is_return = returnMatch[1] === 'true';
        const importMatch = rawText.match(/"is_import"\s*:\s*(true|false)/);
        if (importMatch) recovered.is_import = importMatch[1] === 'true';
        const quickMatch = rawText.match(/"is_quick_debt"\s*:\s*(true|false)/);
        if (quickMatch) recovered.is_quick_debt = quickMatch[1] === 'true';
        const itemsIdx = rawText.indexOf('"items"');
        if (itemsIdx !== -1) {
          const itemsSlice = rawText.substring(itemsIdx);
          const itemBlocks = itemsSlice.match(/\{[^{}]*"name"\s*:\s*"[^"]*"[^{}]*\}/g) || [];
          for (const block of itemBlocks) {
            try {
              const parsedItem = JSON.parse(block);
              if (parsedItem && parsedItem.name) recovered.items.push(parsedItem);
            } catch {}
          }
        }
        return { parsed: recovered, wasTruncated: true };
      }
    };

    let { parsed: parsedJson, wasTruncated } = parseGeminiJsonSafely(geminiResult.text);

    // Kiểm tra kết quả AI có bị lỗi rỗng, lỗi số cân bằng 0 hoặc siêu nhỏ (0 / 7.5e-10 / 4.8e-44 do bug responseSchema NUMBER của Gemini),
    // hoặc đơn chi tiết có danh sách món nhưng mất sạch toàn bộ số kg & thành tiền -> tự động quét lại 1 lần không dùng responseSchema
    const isTinyGlitchQty = (q) => {
      if (q == null || q === '') return false;
      const n = parseFloat(String(q).replace(',', '.'));
      return Number.isFinite(n) && n >= 0 && n < 0.01;
    };
    const hasValidQtyOrAmt = (json) => {
      if (Array.isArray(json?.sub_amounts) && json.sub_amounts.length > 0) return true;
      const its = Array.isArray(json?.items) ? json.items : [];
      return its.some((it) => {
        const q = it?.quantity != null ? parseFloat(String(it.quantity).replace(',', '.')) : null;
        const a = it?.amount != null ? parseFloat(String(it.amount)) : null;
        return (q != null && Number.isFinite(q) && q >= 0.01 && q <= 5000) || (a != null && Number.isFinite(a) && a > 0);
      });
    };

    const parsedItemsList = Array.isArray(parsedJson.items) ? parsedJson.items : [];
    const isEmptyParse =
      (!parsedJson.customer_name) &&
      (parsedItemsList.length === 0) &&
      (!Array.isArray(parsedJson.sub_amounts) || parsedJson.sub_amounts.length === 0) &&
      (isVideo || parsedJson.is_valid_invoice !== false);
    const hasTinyQtyGlitch = parsedItemsList.some((it) => isTinyGlitchQty(it?.quantity));
    const isMissingAllQtyOnDetailed =
      (isVideo || parsedJson.is_valid_invoice !== false) &&
      parsedJson.is_quick_debt !== true &&
      (!Array.isArray(parsedJson.sub_amounts) || parsedJson.sub_amounts.length === 0) &&
      parsedItemsList.length > 0 &&
      !hasValidQtyOrAmt(parsedJson);

    if ((isEmptyParse || hasTinyQtyGlitch || isMissingAllQtyOnDetailed) && retryMediaContext) {
      try {
        const retryThinkingBudget = isVideo ? 2048 : 1024;
        const retryReason = isEmptyParse
          ? 'rỗng hoàn toàn'
          : hasTinyQtyGlitch
            ? 'lỗi số cân siêu nhỏ (1e-10)'
            : 'mất sạch số kg trên đơn chi tiết';
        console.warn(`[AI_PARSER] Kết quả lần 1 ${retryReason} cho ${submissionId}, đang quét lại không dùng responseSchema (thinkingBudget=${retryThinkingBudget})...`);
        const retryResult = await callGeminiWithRetry({
          apiKey: process.env.GEMINI_API_KEY,
          timeoutMs: isVideo ? 60000 : 35000,
          maxRetries: 1,
          systemInstruction: retryMediaContext.systemInstruction,
          contents: [
            {
              parts: [
                { text: retryMediaContext.userPrompt },
                retryMediaContext.mediaPart,
              ],
            },
          ],
          generationConfig: {
            temperature: 0.1,
            maxOutputTokens: 8192,
            thinkingConfig: { thinkingBudget: retryThinkingBudget },
          },
        });
        if (retryResult?.text) {
          const retryParsed = parseGeminiJsonSafely(retryResult.text);
          const retryImproved = isEmptyParse
            ? Boolean(retryParsed.parsed.customer_name || (Array.isArray(retryParsed.parsed.items) && retryParsed.parsed.items.length > 0))
            : hasValidQtyOrAmt(retryParsed.parsed);
          if (retryImproved) {
            parsedJson = retryParsed.parsed;
            wasTruncated = retryParsed.wasTruncated;
            geminiResult = retryResult;
            // Cập nhật lại rawAiResponse bằng kết quả quét lại thành công
            await prisma.staffSubmission.update({
              where: { id: submissionId },
              data: { rawAiResponse: retryResult.text },
            }).catch(() => {});
          }
        }
      } catch (retryErr) {
        console.warn(`[AI_PARSER] Quét lại nhanh thất bại cho ${submissionId}:`, retryErr.message);
      }
    }
    // Giải phóng ngay ngữ cảnh media/base64 để GC thu hồi RAM sớm
    retryMediaContext = null;

    // Kiểm tra xem ảnh có bố cục của một hóa đơn bán hàng hợp lệ không
    const isValidInvoice = isVideo || parsedJson.is_valid_invoice !== false;
    const rawItems = (isValidInvoice && Array.isArray(parsedJson.items))
      ? collapseAiHallucinationLoop(parsedJson.items)
      : [];
    const isQuickDebtParsed = Boolean(
      parsedJson.is_quick_debt === true ||
      (Array.isArray(parsedJson.sub_amounts) && parsedJson.sub_amounts.length > 0) ||
      (rawItems.length > 0 && rawItems.every((it) => {
        const cName = (it.name || '').toLowerCase().trim();
        return (!cName || cName === 'thịt lẻ' || cName === 'thit le' || cName === 'tiền hàng' || cName === 'tien hang') && (!it.quantity || parseFloat(it.quantity) <= 0);
      }))
    );
    if (isQuickDebtParsed) {
      parsedJson.is_quick_debt = true;
    }
    const detectedCustomerName = isValidInvoice ? (parsedJson.customer_name || null) : null;
    let aiErrorMsg = (!isVideo && !isValidInvoice)
      ? (parsedJson.note || 'Ảnh không có bố cục của một hóa đơn bán hàng (giấy nháp/mặt sau), AI đã bỏ qua không quét.')
      : null;
    // Nếu sau khi thử lại vẫn bị cắt cụt rỗng hoàn toàn -> đánh dấu aiError rõ ràng để nút "Quét lại đơn lỗi" có thể nhận diện
    if (!aiErrorMsg && wasTruncated && !detectedCustomerName && rawItems.length === 0) {
      aiErrorMsg = 'AI trả về JSON bị cắt cụt/rỗng. Bấm quét lại AI để thử lại.';
    }

    // Nhận diện đơn NHẬP HÀNG (chủ buôn nhập thịt / mua thịt từ nhà cung cấp)
    const importRegex = /(?:nhập hàng|nhap hang|nhập thịt|nhap thit|mua hàng|mua hang|mua thịt|mua thit|nhập vào|nhap vao|mua vào|mua vao|nhập về|nhap ve|mua về|mua ve|lấy vào|lay vao|nhập kho|nhap kho|nhập lò|nhap lo|mua lò|mua lo|lấy thịt về|lay thit ve|lấy hàng về|lay hang ve|nhập lô|nhap lo|\bnhập\b|\bnhap\b|\bmua thịt\b|\bmua hàng\b|\bmua vào\b|\bmua về\b|\bmua\b)/i;
    let isImportOrder = isValidInvoice && Boolean(
      parsedJson.is_import === true ||
      (parsedJson.note && importRegex.test(parsedJson.note)) ||
      (submission.note && importRegex.test(submission.note)) ||
      importRegex.test(geminiResult.text || '')
    );

    // Nhận diện đơn trả hàng (khi khách đọc hoặc viết: gửi về, trả hàng, trả về, trả lại, gửi lại, hàng trả, thu hồi, quay đầu, đổi trả, hoàn hàng...)
    const returnRegex = /(trả hàng|gửi về|trả về|trả lại|gửi lại|hàng trả|thu hồi|bắn về|quay đầu|đổi trả|hoàn hàng|tra hang|gui ve|tra ve|tra lai|gui lai|hang tra|quay dau|doi tra|hoan hang)/i;
    let isReturnOrder = !isImportOrder && isValidInvoice && Boolean(
      parsedJson.is_return === true ||
      (parsedJson.note && returnRegex.test(parsedJson.note)) ||
      (submission.note && returnRegex.test(submission.note)) ||
      (detectedCustomerName && returnRegex.test(detectedCustomerName)) ||
      rawItems.some((it) => returnRegex.test(it.name || '')) ||
      returnRegex.test(geminiResult.text || '')
    );

    // Làm sạch tên đối tác nếu dính các từ khóa trả hàng / nhập hàng
    let cleanDetectedCustomerName = detectedCustomerName;
    if (cleanDetectedCustomerName && (isReturnOrder || isImportOrder)) {
      cleanDetectedCustomerName = cleanDetectedCustomerName
        .replace(/\b(nhập thịt|nhập hàng|mua thịt|mua hàng|nhập vào|mua vào|nhập về|mua về|lấy vào|lấy thịt về|lấy hàng về|nhập lô|nhập kho|nhập lò|mua lò|nhap thit|nhap hang|mua thit|mua hang|nhap vao|mua vao|nhap ve|mua ve|lay vao|nhap kho|nhap lo|mua lo|nhập|nhap|mua|trả hàng|gửi về|trả về|trả lại|gửi lại|hàng trả|thu hồi|bắn về|quay đầu|đổi trả|hoàn hàng|tra hang|gui ve|tra ve|tra lai|gui lai|hang tra|quay dau|doi tra|hoan hang|trả|tra)\b/gi, '')
        .replace(/[-–—:()]/g, ' ')
        .replace(/\s+/g, ' ')
        .trim();
    }

    // So khớp đối tác trước: Xác định Nhà cung cấp vs Khách hàng
    let matchedCustomerId = null;
    let matchedSupplier = null;
    const customerNameToMatch = cleanDetectedCustomerName || detectedCustomerName;

    // Nếu ban đầu nghi ngờ là đơn nhập hàng: Kiểm tra xem có phải thực sự là NCC không
    if (isImportOrder && customerNameToMatch) {
      const cleanDetected = removeDiacritics(customerNameToMatch.toLowerCase().trim());
      const cleanDetectedNoSpace = cleanDetected.replace(/\s+/g, '');

      if (suppliers && suppliers.length > 0) {
        matchedSupplier = suppliers.find((s) => {
          const sClean = removeDiacritics(s.name.toLowerCase().trim());
          const sNoSpace = sClean.replace(/\s+/g, '');
          return sClean === cleanDetected || sNoSpace === cleanDetectedNoSpace || sClean.includes(cleanDetected) || cleanDetected.includes(sClean);
        });
      }

      // Nếu không khớp bất kỳ Nhà cung cấp nào:
      // Bản chất đơn "nhập hàng" của khách hàng là TRẢ HÀNG (trừ nợ), chỉ thay text ghi chú là "NHẬP HÀNG"!
      if (!matchedSupplier) {
        isImportOrder = false;
        isReturnOrder = true;
      }
    }

    if (isImportOrder) {
      parsedJson.is_import = true;
      parsedJson.is_return = false;
      parsedJson.target_type = 'supplier';
    } else if (isReturnOrder) {
      parsedJson.is_return = true;
      parsedJson.is_import = false;
      parsedJson.target_type = 'customer';
    } else {
      parsedJson.is_return = false;
      parsedJson.is_import = false;
      parsedJson.target_type = 'customer';
    }

    // Chuẩn bị note của submission:
    // - Đơn nhập hàng của khách hàng: Ghi chú "NHẬP HÀNG", loại đơn TRẢ HÀNG
    // - Đơn trả hàng: Ghi chú "Trả hàng"
    // - Đơn nhập nhà cung cấp: Ghi chú "Nhập hàng"
    // - Đơn nợ mới: để trống
    let submissionNote = '';
    if (!isValidInvoice) {
      submissionNote = '[Không phải hóa đơn] Giấy nháp / Mặt sau';
    } else if (isImportOrder) {
      submissionNote = 'Nhập hàng';
      parsedJson.note = 'Nhập hàng';
    } else if (isReturnOrder) {
      const hasImportWord = (
        (parsedJson.note && importRegex.test(parsedJson.note)) ||
        (submission.note && importRegex.test(submission.note)) ||
        importRegex.test(geminiResult.text || '')
      );
      submissionNote = hasImportWord ? 'NHẬP HÀNG' : 'Trả hàng';
      parsedJson.note = submissionNote;
    } else {
      submissionNote = ''; // Đơn nợ mới: không cần nhập gì
    }

    // 6. Giữ nguyên ngày nộp hiện tại của submission
    const submissionDate = submission.date || new Date();

    // 7. Gán kết quả khớp đối tác
    if (isImportOrder) {
      if (matchedSupplier) {
        parsedJson.matched_supplier_id = matchedSupplier.id;
        parsedJson.supplier_name = matchedSupplier.name;
      } else {
        parsedJson.supplier_name = customerNameToMatch;
      }
    } else if (customerNameToMatch) {
      const cleanDetected = removeDiacritics(customerNameToMatch.toLowerCase().trim());
      const cleanDetectedNoSpace = cleanDetected.replace(/\s+/g, '');

      // 00. ƯU TIÊN TUYỆT ĐỐI SỐ 1: Tra cứu trong Bảng Từ Điển AI Tự Học (CustomerAiAlias) do chủ buôn đã duyệt trước đó
      const learnedMatch = matchCustomerFromAiAliases(customerNameToMatch, customerAiAliases, customers);
      if (learnedMatch && learnedMatch.customer) {
        matchedCustomerId = learnedMatch.customer.id;
        parsedJson.matched_by_ai_alias = Boolean(learnedMatch.alias);
        if (learnedMatch?.alias?.rawAlias) parsedJson.learned_alias = learnedMatch.alias.rawAlias; // Nhánh khớp chính xác tên khách thật trả về alias = null
      }

      // 00b. ĐẶC BIỆT: Khớp ưu tiên khách "Phở tưởng (chị Luyến)" nếu AI nhận diện là "phở tưởng" hoặc "chị luyến" hoặc "luyến"
      // LƯU Ý: TUYỆT ĐỐI không để "anh tường mỗ" bị nhầm vào rule này!
      const isDetectedPhoTuongLuyen = (
        cleanDetected.includes('pho tuong') ||
        cleanDetectedNoSpace.includes('photuong') ||
        cleanDetected.includes('luyen') ||
        cleanDetectedNoSpace.includes('luyen') ||
        (cleanDetected.includes('tuong') && !cleanDetected.includes('tuong mo') && !cleanDetected.includes('anh tuong') && !cleanDetected.includes('tien')) ||
        (cleanDetectedNoSpace.includes('tuong') && !cleanDetectedNoSpace.includes('tuongmo') && !cleanDetectedNoSpace.includes('anhtuong'))
      );
      if (!matchedCustomerId && isDetectedPhoTuongLuyen) {
        const phoTuongCust = customers.find((c) => {
          const cClean = removeDiacritics(c.name.toLowerCase());
          return (cClean.includes('tuong') || cClean.includes('pho tuong')) && cClean.includes('luyen');
        }) || customers.find((c) => {
          const cClean = removeDiacritics(c.name.toLowerCase());
          return cClean.includes('luyen');
        }) || customers.find((c) => {
          const cClean = removeDiacritics(c.name.toLowerCase());
          return cClean.includes('tuong') && !cClean.includes('tuong mo') && !cClean.includes('anh tuong') && !cClean.includes('tien');
        }) || null;

        if (phoTuongCust) {
          matchedCustomerId = phoTuongCust.id;
        }
      }

      // 0a. ĐẶC BIỆT: Khớp ưu tiên khách "Bếp trung kính" nếu AI nhận diện là "Trung kính", "trung kh", "tuy kh", "trungkinh"...
      // BẮT BUỘC ưu tiên tìm khách có chứa "bep trung kinh" / "bep" + "trung" + "kinh" trước,
      // TUYỆT ĐỐI không để Rule 0 (Exact Match) khớp nhầm vào khách "Trungkinh"!
      const isDetectedTrungKinh =
        cleanDetected.includes('trung kinh') ||
        cleanDetected.includes('bep trung kinh') ||
        cleanDetected.includes('tuy kinh') ||
        cleanDetected.includes('tung kinh') ||
        cleanDetected.includes('truy kinh') ||
        cleanDetected.includes('tug kinh') ||
        cleanDetected.includes('trung kh') ||
        cleanDetected.includes('tuy kh') ||
        cleanDetected.includes('tuy ks') ||
        cleanDetected.includes('tug kh') ||
        cleanDetected.includes('tung kh') ||
        cleanDetected.includes('truy kh') ||
        cleanDetectedNoSpace === 'trungkinh' ||
        cleanDetectedNoSpace === 'tuykinh' ||
        cleanDetectedNoSpace === 'tungkinh' ||
        cleanDetectedNoSpace === 'truykinh' ||
        cleanDetectedNoSpace === 'tugkinh' ||
        cleanDetectedNoSpace === 'tuykh' ||
        cleanDetectedNoSpace === 'tuykhs' ||
        cleanDetectedNoSpace === 'tuyks' ||
        cleanDetectedNoSpace === 'tugkh' ||
        cleanDetectedNoSpace === 'tungkh' ||
        cleanDetectedNoSpace === 'truykh' ||
        cleanDetectedNoSpace.includes('trungkinh') ||
        cleanDetectedNoSpace.includes('tuykinh') ||
        cleanDetectedNoSpace.includes('beptrungkinh') ||
        (cleanDetected.includes('trung') && cleanDetected.includes('kinh'));

      if (!matchedCustomerId && isDetectedTrungKinh) {
        const bepTrungKinhCust = customers.find((c) => {
          const cClean = removeDiacritics(c.name.toLowerCase().trim());
          return cClean.includes('bep trung kinh') || (cClean.includes('bep') && cClean.includes('trung') && cClean.includes('kinh'));
        }) || customers.find((c) => {
          const cClean = removeDiacritics(c.name.toLowerCase().trim());
          return cClean.includes('trung kinh') || cClean === 'trungkinh';
        }) || null;

        if (bepTrungKinhCust) {
          matchedCustomerId = bepTrungKinhCust.id;
        }
      }

if (!matchedCustomerId) {
        // Ưu tiên khớp khách "sành lẩu cs1" nếu AI nhận diện là "Sách CS1", "Sach CS1", "Sành CS1", "Sanh CS1", "sach cs1", "sanh cs1"...
        const isDetectedSanhLauCS1 =
          cleanDetected.includes('sach cs1') ||
          cleanDetected.includes('sanh cs1') ||
          cleanDetected.includes('sach cs 1') ||
          cleanDetected.includes('sanh cs 1') ||
          cleanDetected.includes('sanh lau cs1') ||
          cleanDetected.includes('sach lau cs1') ||
          cleanDetectedNoSpace === 'sachcs1' ||
          cleanDetectedNoSpace === 'sanhcs1' ||
          cleanDetectedNoSpace === 'sach1' ||
          cleanDetectedNoSpace === 'sanh1';

        if (isDetectedSanhLauCS1) {
          const sanhLauCS1Cust = customers.find((c) => {
            const cClean = removeDiacritics(c.name.toLowerCase().trim());
            return cClean.includes('sanh lau cs1') || (cClean.includes('sanh') && cClean.includes('cs1'));
          }) || null;

          if (sanhLauCS1Cust) {
            matchedCustomerId = sanhLauCS1Cust.id;
          }
        }
      }

      if (!matchedCustomerId) {
        // Ưu tiên khớp khách "sành lẩu cs2" nếu AI nhận diện là "Sách CS2", "Sach CS2", "Sành CS2", "Sanh CS2", "sach cs2", "sanh cs2"...
        const isDetectedSanhLauCS2 =
          cleanDetected.includes('sach cs2') ||
          cleanDetected.includes('sanh cs2') ||
          cleanDetected.includes('sach cs 2') ||
          cleanDetected.includes('sanh cs 2') ||
          cleanDetected.includes('sanh lau cs2') ||
          cleanDetected.includes('sach lau cs2') ||
          cleanDetectedNoSpace === 'sachcs2' ||
          cleanDetectedNoSpace === 'sanhcs2' ||
          cleanDetectedNoSpace === 'sach2' ||
          cleanDetectedNoSpace === 'sanh2';

        if (isDetectedSanhLauCS2) {
          const sanhLauCS2Cust = customers.find((c) => {
            const cClean = removeDiacritics(c.name.toLowerCase().trim());
            return cClean.includes('sanh lau cs2') || (cClean.includes('sanh') && cClean.includes('cs2'));
          }) || null;

          if (sanhLauCS2Cust) {
            matchedCustomerId = sanhLauCS2Cust.id;
          }
        }
      }

      if (!matchedCustomerId) {
        // Ưu tiên khớp khách "Cuốn an khánh" nếu AI nhận diện là "An Khang", "an khang", "ankhang", "an khanh", "cuon an khang"...
        if (
          cleanDetectedNoSpace === 'ankhang' ||
          cleanDetectedNoSpace === 'ankhanh' ||
          cleanDetected.includes('an khang') ||
          cleanDetected.includes('an khanh') ||
          cleanDetectedNoSpace.includes('ankhang') ||
          cleanDetectedNoSpace.includes('ankhanh') ||
          cleanDetected.includes('cuon an khang')
        ) {
          const cuonAnKhanhCust = customers.find((c) => {
            const cClean = removeDiacritics(c.name.toLowerCase());
            return cClean.includes('cuon an khanh') || (cClean.includes('an khanh') && cClean.includes('cuon'));
          }) || customers.find((c) => {
            const cClean = removeDiacritics(c.name.toLowerCase());
            return cClean.includes('an khanh');
          });
          if (cuonAnKhanhCust) {
            matchedCustomerId = cuonAnKhanhCust.id;
          }
        }
      }

      if (!matchedCustomerId) {
        // Ưu tiên khớp khách "Anh bình" nếu AI nhận diện là "ABh", "Abh", "ABH", "a binh", "abinh", "a.binh", "ab", "anh binh"...
        const isDetectedAnhBinh = (
          cleanDetectedNoSpace === 'abh' ||
          cleanDetectedNoSpace === 'ab' ||
          cleanDetectedNoSpace === 'abinh' ||
          cleanDetectedNoSpace === 'anhbinh' ||
          cleanDetected === 'abh' ||
          cleanDetected === 'ab' ||
          cleanDetected === 'a binh' ||
          cleanDetected === 'a.binh' ||
          cleanDetected === 'anh binh' ||
          cleanDetected.startsWith('a binh') ||
          cleanDetected.startsWith('anh binh') ||
          cleanDetectedNoSpace.startsWith('abinh') ||
          cleanDetectedNoSpace.startsWith('anhbinh')
        ) && !cleanDetected.includes('da') && !cleanDetected.includes('nghia') && !cleanDetected.includes('bao');

        if (isDetectedAnhBinh) {
          const anhBinhCust = customers.find((c) => {
            const cClean = removeDiacritics(c.name.toLowerCase().trim());
            return (cClean === 'anh binh' || cClean === 'a binh') && !cClean.includes('da') && !cClean.includes('nghia') && !cClean.includes('bao');
          }) || customers.find((c) => {
            const cClean = removeDiacritics(c.name.toLowerCase().trim());
            return cClean.includes('binh') && (cClean.includes('anh') || cClean.startsWith('a ')) && !cClean.includes('da') && !cClean.includes('nghia') && !cClean.includes('bao');
          }) || customers.find((c) => {
            const cClean = removeDiacritics(c.name.toLowerCase().trim());
            return cClean.includes('binh') && !cClean.includes('da') && !cClean.includes('bao') && !cClean.includes('nghia');
          }) || null;

          if (anhBinhCust) {
            matchedCustomerId = anhBinhCust.id;
          }
        }
      }

      if (!matchedCustomerId) {
        // Ưu tiên khớp khách "Hồng hạnh hqv" nếu AI nhận diện là "H.C.U.", "HCU", "H.Q.V.", "HQV", "H.C.V.", "HCV", "H.U.V.", "hong hanh hqv"...
        const isDetectedHongHanhHQV = (
          cleanDetectedNoSpace === 'hcu' ||
          cleanDetectedNoSpace === 'hqv' ||
          cleanDetectedNoSpace === 'hcv' ||
          cleanDetectedNoSpace === 'huv' ||
          cleanDetectedNoSpace === 'honghanhhqv' ||
          cleanDetectedNoSpace === 'hanhhqv' ||
          cleanDetected === 'h.c.u.' ||
          cleanDetected === 'h.c.u' ||
          cleanDetected === 'h.q.v.' ||
          cleanDetected === 'h.q.v' ||
          cleanDetected === 'h.c.v.' ||
          cleanDetected === 'h.c.v' ||
          cleanDetected === 'h.u.v.' ||
          cleanDetected === 'h.u.v' ||
          cleanDetected === 'hcu' ||
          cleanDetected === 'hqv' ||
          cleanDetected === 'hcv' ||
          cleanDetected === 'huv' ||
          cleanDetected.includes('hqv') ||
          cleanDetected.includes('h.q.v') ||
          cleanDetected.includes('h.c.u') ||
          cleanDetected.includes('h.c.v') ||
          cleanDetectedNoSpace.includes('hqv') ||
          cleanDetectedNoSpace.includes('hcu') ||
          cleanDetectedNoSpace.includes('hcv') ||
          (cleanDetected.includes('hong hanh') && (cleanDetected.includes('hqv') || cleanDetected.includes('hcu') || cleanDetected.includes('hcv')))
        );

        if (isDetectedHongHanhHQV) {
          const hongHanhCust = customers.find((c) => {
            const cClean = removeDiacritics(c.name.toLowerCase().trim());
            return cClean.includes('hong hanh') && cClean.includes('hqv');
          }) || customers.find((c) => {
            const cClean = removeDiacritics(c.name.toLowerCase().trim());
            return cClean.includes('hong hanh');
          }) || null;

          if (hongHanhCust) {
            matchedCustomerId = hongHanhCust.id;
          }
        }
      }

      if (!matchedCustomerId) {
        // Ưu tiên khớp khách "Thuỷ gà(thủy lê zalo nhóm bò)" nếu AI nhận diện là "Chị Huy Ga", "Huy Ga", "Chi Huy Ga", "C Huy Ga", "Chị Thủy Gà", "Thuỷ Gà", "Thuy Ga", "Thuy Le"...
        // LƯU Ý: Tuyệt đối loại trừ "Chị Thúy Nga" (không chứa 'nga') để tránh nhầm do 'nga' chứa chuỗi con 'ga'!
        const isDetectedThuyGa = !cleanDetected.includes('nga') && !cleanDetectedNoSpace.includes('nga') && (
          cleanDetectedNoSpace === 'chihuyga' ||
          cleanDetectedNoSpace === 'chuyga' ||
          cleanDetectedNoSpace === 'huyga' ||
          cleanDetectedNoSpace === 'chithuyga' ||
          cleanDetectedNoSpace === 'cthuyga' ||
          cleanDetectedNoSpace === 'thuyga' ||
          cleanDetectedNoSpace === 'thuyle' ||
          cleanDetectedNoSpace === 'thuygazalo' ||
          cleanDetectedNoSpace === 'thuylezalo' ||
          cleanDetected === 'chi huy ga' ||
          cleanDetected === 'c huy ga' ||
          cleanDetected === 'huy ga' ||
          cleanDetected === 'chi thuy ga' ||
          cleanDetected === 'c thuy ga' ||
          cleanDetected === 'thuy ga' ||
          cleanDetected === 'thuy le' ||
          (cleanDetected.includes('huy') && /\bga\b/.test(cleanDetected)) ||
          (cleanDetected.includes('thuy') && /\bga\b/.test(cleanDetected)) ||
          (cleanDetected.includes('thuy') && cleanDetected.includes('le')) ||
          cleanDetectedNoSpace.includes('huyga') ||
          cleanDetectedNoSpace.includes('thuyga') ||
          cleanDetectedNoSpace.includes('thuyle')
        );

        if (isDetectedThuyGa) {
          const thuyGaCust = customers.find((c) => {
            const cClean = removeDiacritics(c.name.toLowerCase().trim());
            if (cClean.includes('nga')) return false;
            return (
              (cClean.includes('thuy') && /\bga\b/.test(cClean)) ||
              (cClean.includes('thuy') && cClean.includes('le')) ||
              cClean.includes('thuy ga') ||
              cClean.includes('thuy le')
            );
          }) || customers.find((c) => {
            const cClean = removeDiacritics(c.name.toLowerCase().trim());
            if (cClean.includes('nga')) return false;
            return /\bga\b/.test(cClean) && (cClean.includes('thuy') || cClean.includes('huy'));
          }) || null;

          if (thuyGaCust) {
            matchedCustomerId = thuyGaCust.id;
          }
        }
      }

      if (!matchedCustomerId) {
        // Ưu tiên khớp khách "lk01 phùng khoang" / "Phùng Khoang" nếu AI nhận diện là "Phùng Khong", "Phung Khong", "Phùng Khoang", "Phung Khoang", "Phùng Khơng", "Phùng Khang", "phung khong", "phungkhoang", "phungkhong"...
        const isDetectedPhungKhoang = (
          cleanDetected.includes('phung khoang') ||
          cleanDetected.includes('phung khong') ||
          cleanDetected.includes('phung khang') ||
          cleanDetected.includes('phung khơng') ||
          cleanDetectedNoSpace === 'phungkhoang' ||
          cleanDetectedNoSpace === 'phungkhong' ||
          cleanDetectedNoSpace === 'phungkhang' ||
          cleanDetectedNoSpace.includes('phungkhoang') ||
          cleanDetectedNoSpace.includes('phungkhong') ||
          cleanDetectedNoSpace.includes('phungkhang') ||
          (cleanDetected.includes('phung') && (
            cleanDetected.includes('khoang') ||
            cleanDetected.includes('khong') ||
            cleanDetected.includes('khang') ||
            cleanDetected.includes('khơng')
          ))
        );

        if (isDetectedPhungKhoang) {
          const phungKhoangCust = customers.find((c) => {
            const cClean = removeDiacritics(c.name.toLowerCase().trim());
            return cClean.includes('phung khoang') || (cClean.includes('phung') && cClean.includes('khoang')) || cClean.includes('phung khong');
          }) || customers.find((c) => {
            const cClean = removeDiacritics(c.name.toLowerCase().trim());
            return cClean.includes('khoang');
          }) || null;

          if (phungKhoangCust) {
            matchedCustomerId = phungKhoangCust.id;
          }
        }
      }

      if (!matchedCustomerId) {
        // Khớp ưu tiên khách "268 Khương đình" nếu AI nhận diện có số 268 (ví dụ: "268 Lương P.h", "268 Khương Đình", "268"...) hoặc "khương đình"
        const isDetectedKhuongDinh = (
          cleanDetected.includes('268') ||
          cleanDetectedNoSpace.includes('268') ||
          cleanDetected.includes('khuong dinh') ||
          cleanDetectedNoSpace.includes('khuongdinh')
        );

        if (isDetectedKhuongDinh) {
          const cust268 = customers.find((c) => {
            const cClean = removeDiacritics(c.name.toLowerCase().trim()).replace(/^\[test\]_/, '');
            return (cClean.includes('268') && (cClean.includes('khuong') || cClean.includes('dinh')));
          }) || customers.find((c) => {
            const cClean = removeDiacritics(c.name.toLowerCase().trim()).replace(/^\[test\]_/, '');
            return cClean.includes('268');
          }) || customers.find((c) => {
            const cClean = removeDiacritics(c.name.toLowerCase().trim()).replace(/^\[test\]_/, '');
            return cClean.includes('khuong dinh') || (cClean.includes('khuong') && cClean.includes('dinh'));
          }) || null;

          if (cust268) {
            matchedCustomerId = cust268.id;
          }
        }
      }

      if (!matchedCustomerId) {
        // 0. BẮT BUỘC ƯU TIÊN KHỚP CHÍNH XÁC 100% (Exact Match) TRƯỚC TIÊN
        // Nếu tên khách AI bóc tách trùng khớp hoàn toàn với một khách trong DB (ví dụ: "Hồng hạnh hqv")
        // thì chọn ngay khách này, TUYỆT ĐỐI không để các rule heuristic phía dưới ghi đè!
        const exactCust = customers.find((c) => {
          const cClean = removeDiacritics(c.name.toLowerCase().trim());
          const cCleanNoSpace = cClean.replace(/\s+/g, '');
          return cClean === cleanDetected || cCleanNoSpace === cleanDetectedNoSpace;
        });
        if (exactCust) {
          matchedCustomerId = exactCust.id;
        }
      }

      // Ưu tiên khớp khách Cô thảo(thầy) nếu AI nhận diện là thầy, cô thảo, hoặc bị đọc nhầm thành cô hảo / hảo
      if (
        cleanDetectedNoSpace === 'thay' ||
        cleanDetectedNoSpace === 'cothao' ||
        cleanDetectedNoSpace === 'thao' ||
        cleanDetectedNoSpace === 'cohao' ||
        cleanDetectedNoSpace === 'hao' ||
        cleanDetected.includes('thay') ||
        cleanDetected.includes('thao') ||
        cleanDetected.includes('co hao') ||
        cleanDetected === 'hao'
      ) {
        const coThaoCust = customers.find((c) => {
          const cClean = removeDiacritics(c.name.toLowerCase());
          return cClean.includes('thao') && cClean.includes('thay');
        }) || customers.find((c) => {
          const cClean = removeDiacritics(c.name.toLowerCase());
          return cClean.includes('thao');
        });
        if (coThaoCust) {
          matchedCustomerId = coThaoCust.id;
        }
      }

      if (!matchedCustomerId) {
        // Khớp ưu tiên khách "Bếp 3 Miền Kim Liên" nếu AI nhận diện là 3mien, 3 miền, ba miền, kim liên, bếp 3 miền...
        if (
          cleanDetectedNoSpace === '3mien' ||
          cleanDetectedNoSpace.includes('3mien') ||
          cleanDetectedNoSpace === '3m' ||
          cleanDetected.includes('3 mien') ||
          cleanDetected.includes('ba mien') ||
          cleanDetected.includes('bep 3 mien') ||
          cleanDetected.includes('kim lien') ||
          cleanDetectedNoSpace.includes('kimlien') ||
          cleanDetectedNoSpace.includes('bep3mien') ||
          cleanDetectedNoSpace.includes('bamien')
        ) {
          const bep3MienCust = customers.find((c) => {
            const cClean = removeDiacritics(c.name.toLowerCase());
            const cNoSpace = cClean.replace(/\s+/g, '');
            return (cClean.includes('3 mien') || cNoSpace.includes('3mien') || cClean.includes('ba mien')) && cClean.includes('kim lien');
          }) || customers.find((c) => {
            const cClean = removeDiacritics(c.name.toLowerCase());
            return cClean.includes('kim lien');
          }) || customers.find((c) => {
            const cClean = removeDiacritics(c.name.toLowerCase());
            const cNoSpace = cClean.replace(/\s+/g, '');
            return (cClean.includes('3 mien') || cNoSpace.includes('3mien') || cClean.includes('ba mien') || cClean.includes('bep 3 mien')) && c.name.toLowerCase() !== '3mien';
          });
          if (bep3MienCust) matchedCustomerId = bep3MienCust.id;
        }
      }

      if (!matchedCustomerId) {
        // Khớp ưu tiên khách Tuyết nếu AI nhận diện có chứa chữ "tuyet"
        if (cleanDetected.includes('tuyet') || cleanDetectedNoSpace.includes('tuyet')) {
          const isQuang = cleanDetected.includes('quang') || cleanDetectedNoSpace.includes('quang');
          let tuyetCust = null;
          if (isQuang) {
            tuyetCust = customers.find((c) => {
              const cClean = removeDiacritics(c.name.toLowerCase());
              return cClean.includes('quang') && cClean.includes('tuyet');
            });
          } else {
            tuyetCust = customers.find((c) => {
              const cClean = removeDiacritics(c.name.toLowerCase());
              return (cClean.includes('toan nga') || cClean.includes('thai dung')) && cClean.includes('tuyet');
            }) || customers.find((c) => {
              const cClean = removeDiacritics(c.name.toLowerCase());
              return cClean.includes('tuyet') && !cClean.includes('quang');
            });
          }
          if (tuyetCust) {
            matchedCustomerId = tuyetCust.id;
          }
        }
      }

      if (!matchedCustomerId) {
        // Khớp ưu tiên khách "Minh trang" nếu AI nhận diện là minh, mih, minh trang, mih tuy...
        if (
          cleanDetected.includes('minh trang') ||
          cleanDetected.includes('mih trang') ||
          cleanDetected.includes('minh tuy') ||
          cleanDetected.includes('mih tuy') ||
          cleanDetected === 'mih' ||
        cleanDetected === 'minh' ||
          cleanDetectedNoSpace === 'minh' ||
          cleanDetectedNoSpace === 'mih' ||
          cleanDetectedNoSpace.includes('minhtrang') ||
          cleanDetectedNoSpace.includes('mihtrang') ||
          cleanDetectedNoSpace.includes('mihtuy') ||
          cleanDetectedNoSpace.includes('minhtuy')
        ) {
          const minhTrangCust = customers.find((c) => {
            const cClean = removeDiacritics(c.name.toLowerCase());
            return cClean.includes('minh') && cClean.includes('trang');
          }) || customers.find((c) => {
            const cClean = removeDiacritics(c.name.toLowerCase());
            return cClean === 'minh trang';
          });
          if (minhTrangCust) {
            matchedCustomerId = minhTrangCust.id;
          }
        }
      }

      if (!matchedCustomerId) {
        // Khớp ưu tiên khách "Trung kính" / "Bếp trung kính" nếu AI nhận diện là trung kính, trung kh, tuy kh, tug kh...
        if (
          cleanDetected.includes('trung kinh') ||
          cleanDetected.includes('bep trung kinh') ||
          cleanDetected.includes('trung kh') ||
          cleanDetected.includes('tuy kh') ||
          cleanDetected.includes('tuy ks') ||
          cleanDetected.includes('tug kh') ||
          cleanDetected.includes('tung kh') ||
          cleanDetected.includes('truy kh') ||
          cleanDetectedNoSpace === 'trungkinh' ||
          cleanDetectedNoSpace === 'tuykh' ||
          cleanDetectedNoSpace === 'tuykhs' ||
          cleanDetectedNoSpace === 'tuyks' ||
          cleanDetectedNoSpace === 'tugkh' ||
          cleanDetectedNoSpace === 'tungkh' ||
          cleanDetectedNoSpace === 'truykh' ||
          cleanDetectedNoSpace.includes('trungkinh') ||
          cleanDetectedNoSpace.includes('beptrungkinh')
        ) {
          // Ưu tiên khách có chứa "bep trung kinh" hoặc "trung kinh" (ví dụ: Bếp trung kính (zalo loantt) hoặc Trungkinh)
          const trungKinhCust = customers.find((c) => {
            const cClean = removeDiacritics(c.name.toLowerCase());
            return cClean.includes('bep trung kinh') || (cClean.includes('bep') && cClean.includes('trung') && cClean.includes('kinh'));
          }) || customers.find((c) => {
            const cClean = removeDiacritics(c.name.toLowerCase());
            return cClean.includes('trung kinh') || cClean === 'trungkinh';
          });
          if (trungKinhCust) {
            matchedCustomerId = trungKinhCust.id;
          }
        }
      }

      if (!matchedCustomerId) {
        // Khớp ưu tiên khách "Thái hà" nếu AI nhận diện là thái hà, thai ha, hku ha, hki ha, hai ha...
        if (
          cleanDetected.includes('thai ha') ||
          cleanDetected.includes('thái hà') ||
          cleanDetectedNoSpace.includes('thaiha') ||
          cleanDetected.includes('hku ha') ||
          cleanDetectedNoSpace.includes('hkuha') ||
          cleanDetected.includes('hki ha') ||
          cleanDetectedNoSpace.includes('hkiha') ||
          cleanDetected.includes('hkui ha') ||
          cleanDetectedNoSpace.includes('hkuiha') ||
          cleanDetected.includes('hkai ha') ||
          cleanDetectedNoSpace.includes('hkaiha') ||
          cleanDetected.includes('thki ha') ||
          cleanDetectedNoSpace.includes('thkiha') ||
          cleanDetected.includes('hai ha') ||
          cleanDetectedNoSpace.includes('haiha')
        ) {
          const thaiHaCust = customers.find((c) => {
            const cClean = removeDiacritics(c.name.toLowerCase());
            return cClean === 'thai ha' || (cClean.includes('thai') && cClean.includes('ha') && !cClean.includes('ngoc lam'));
          });
          if (thaiHaCust) {
            matchedCustomerId = thaiHaCust.id;
          }
        }
      }

      if (!matchedCustomerId) {
        // Khớp ưu tiên khách "Anh thắng phố cổ" nếu AI nhận diện là A Thang, A Thắng, ATHang, thang pho co...
        if (
          cleanDetected === 'a thang' ||
          cleanDetected === 'athang' ||
          cleanDetected === 'a.thang' ||
          cleanDetected === 'anh thang' ||
          cleanDetectedNoSpace === 'athang' ||
          cleanDetectedNoSpace === 'anhthang' ||
          cleanDetected.includes('thang pho co') ||
          cleanDetectedNoSpace.includes('thangphoco') ||
          (cleanDetected.includes('thang') && !cleanDetected.includes('chu tu'))
        ) {
          const thangPhoCoCust = customers.find((c) => {
            const cClean = removeDiacritics(c.name.toLowerCase());
            return cClean.includes('thang') && cClean.includes('pho co');
          }) || customers.find((c) => {
            const cClean = removeDiacritics(c.name.toLowerCase());
            return cClean === 'anh thang pho co';
          });
          if (thangPhoCoCust) {
            matchedCustomerId = thangPhoCoCust.id;
          }
        }
      }

      if (!matchedCustomerId) {
        // Khớp ưu tiên khách "Phở đông" nếu AI nhận diện là phở đg, phở đông, phở đs, pho dg, pho dong, pho ds...
        if (
          cleanDetected === 'pho dg' ||
          cleanDetected === 'phodg' ||
          cleanDetected === 'pho dong' ||
          cleanDetected === 'phodong' ||
          cleanDetected === 'pho ds' ||
          cleanDetected === 'phods' ||
          cleanDetected === 'dg' ||
          cleanDetected === 'ds' ||
          cleanDetectedNoSpace === 'phodg' ||
          cleanDetectedNoSpace === 'phodong' ||
          cleanDetectedNoSpace === 'phods' ||
          (cleanDetected.includes('pho') && (cleanDetected.includes('dg') || cleanDetected.includes('dong') || cleanDetected.includes('ds'))) ||
          cleanDetected.includes('pho dong')
        ) {
          const phoDongCust = customers.find((c) => {
            const cClean = removeDiacritics(c.name.toLowerCase());
            return cClean === 'pho dong' || (cClean.includes('pho') && cClean.includes('dong'));
          });
          if (phoDongCust) {
            matchedCustomerId = phoDongCust.id;
          }
        }
      }

      if (!matchedCustomerId) {
        // Khớp ưu tiên khách "Anh bình" nếu AI nhận diện là Akb, AK b, A kb, ak b, a bình, a binh, a.binh, anh binh, ak binh...
        const isDetectedAnhBinh = (
          cleanDetected === 'akb' ||
          cleanDetected === 'ak b' ||
          cleanDetected === 'a kb' ||
          cleanDetected === 'a binh' ||
          cleanDetected === 'anh binh' ||
          cleanDetected === 'a.binh' ||
          cleanDetected === 'ak binh' ||
          cleanDetected === 'anh b' ||
          cleanDetected === 'a b' ||
          cleanDetectedNoSpace === 'akb' ||
          cleanDetectedNoSpace === 'anhbinh' ||
          cleanDetectedNoSpace === 'abinh' ||
          cleanDetectedNoSpace === 'akbinh' ||
          cleanDetected.includes('akb') ||
          (cleanDetected.includes('binh') && (cleanDetected.includes('anh') || cleanDetected.startsWith('a ') || cleanDetected.startsWith('a.')) && !cleanDetected.includes('binh da') && !cleanDetected.includes('da'))
        );

        if (isDetectedAnhBinh) {
          const anhBinhCust = customers.find((c) => {
            const cClean = removeDiacritics(c.name.toLowerCase().trim()).replace(/^\[test\]_/, '');
            return (cClean === 'anh binh' || cClean === 'a binh' || (cClean.includes('binh') && (cClean.includes('anh') || cClean.startsWith('a ')))) && !cClean.includes('binh da') && !cClean.includes('da');
          }) || customers.find((c) => {
            const cClean = removeDiacritics(c.name.toLowerCase().trim()).replace(/^\[test\]_/, '');
            return cClean.includes('binh') && !cClean.includes('binh da') && !cClean.includes('da');
          });
          if (anhBinhCust) {
            matchedCustomerId = anhBinhCust.id;
          }
        }
      }

      if (!matchedCustomerId) {
        // Khớp ưu tiên khách "236 Xã đàn" nếu AI nhận diện là Xã Pan, Xa Pan, Xã Ban, Xa Ban, 236 Xã Đàn, Xã Đàn, 236 xa dan, 236 xa pan...
        const isDetectedXaDan = (
          cleanDetected === 'xa pan' ||
          cleanDetected === 'xapan' ||
          cleanDetected === 'xa ban' ||
          cleanDetected === 'xaban' ||
          cleanDetected === 'xa dan' ||
          cleanDetected === 'xadan' ||
          cleanDetected === '236 xa dan' ||
          cleanDetected === '236 xa pan' ||
          cleanDetected === '236 xaban' ||
          cleanDetected === '236 xadan' ||
          cleanDetectedNoSpace === 'xapan' ||
          cleanDetectedNoSpace === 'xaban' ||
          cleanDetectedNoSpace === 'xadan' ||
          cleanDetectedNoSpace === '236xadan' ||
          cleanDetectedNoSpace === '236xapan' ||
          cleanDetectedNoSpace === '236xaban' ||
          cleanDetected.includes('xa pan') ||
          cleanDetected.includes('xa ban') ||
          cleanDetected.includes('xa dan') ||
          cleanDetected.includes('236 xa dan') ||
          cleanDetected.includes('236 xa pan') ||
          (cleanDetected.includes('236') && (cleanDetected.includes('dan') || cleanDetected.includes('pan') || cleanDetected.includes('ban')))
        );

        if (isDetectedXaDan) {
          const xaDanCust = customers.find((c) => {
            const cClean = removeDiacritics(c.name.toLowerCase().trim()).replace(/^\[test\]_/, '');
            return (cClean.includes('236') && cClean.includes('xa dan')) || cClean === '236 xa dan';
          }) || customers.find((c) => {
            const cClean = removeDiacritics(c.name.toLowerCase().trim()).replace(/^\[test\]_/, '');
            return cClean.includes('xa dan') || cClean.includes('236');
          });
          if (xaDanCust) {
            matchedCustomerId = xaDanCust.id;
          }
        }
      }

      if (!matchedCustomerId) {
        // Khớp ưu tiên khách "Tài" (kể cả khi nét chữ viết tay chữ T thảo bị AI đọc nhầm thành chữ "l" -> lai, lại, tai...)
        if (
          cleanDetected === 'lai' ||
          cleanDetectedNoSpace === 'lai' ||
          cleanDetected === 'tai' ||
          cleanDetectedNoSpace === 'tai' ||
          cleanDetected === 'anh tai' ||
          cleanDetectedNoSpace === 'anhtai' ||
          cleanDetected === 'chu tai' ||
          cleanDetectedNoSpace === 'chutai'
        ) {
          const taiCust = customers.find((c) => {
            const cClean = removeDiacritics(c.name.toLowerCase().trim()).replace(/^\[test\]_/, '');
            return cClean === 'tai' || cClean === 'anh tai';
          }) || customers.find((c) => {
            const cClean = removeDiacritics(c.name.toLowerCase().trim()).replace(/^\[test\]_/, '');
            return (cClean === 'tai' || cClean.includes('tai')) && !cClean.includes('tuyet') && !cClean.includes('tai chinh');
          });
          if (taiCust) {
            matchedCustomerId = taiCust.id;
          }
        }
      }

      if (!matchedCustomerId) {
        // Khớp ưu tiên khách "Gia Hưng cs2" nếu AI nhận diện là Gia Hy CS2, Gia Hưng CS2, Gia Hưng 2...
        const isGiaHungCs2 = (cleanDetected.includes('gia') && (cleanDetected.includes('hung') || cleanDetected.includes('hy')) && (cleanDetected.includes('cs2') || cleanDetected.includes('cs 2') || cleanDetected.includes('co so 2') || cleanDetected.endsWith('2'))) ||
          cleanDetectedNoSpace.includes('giahycs2') ||
          cleanDetectedNoSpace.includes('giahungcs2') ||
          cleanDetected.includes('gia hy cs2') ||
          cleanDetected.includes('gia hung cs2');

        if (isGiaHungCs2) {
          const giaHungCs2Cust = customers.find((c) => {
            const cClean = removeDiacritics(c.name.toLowerCase());
            return cClean === 'gia hung cs2' || (cClean.includes('gia hung') && cClean.includes('cs2'));
          });
          if (giaHungCs2Cust) {
            matchedCustomerId = giaHungCs2Cust.id;
          }
        }
      }

      if (!matchedCustomerId) {
        // Khớp ưu tiên khách "Giảng võ" nếu AI nhận diện là giang vo, giang do, giang đo, giang đỏ, giang đô...
        if (
          cleanDetected.includes('giang vo') ||
          cleanDetected.includes('giang do') ||
          cleanDetected.includes('giang đô') ||
          cleanDetected.includes('giang đo') ||
          cleanDetected.includes('giang đỏ') ||
          cleanDetected.includes('giang dỏ') ||
          cleanDetected.includes('giang võ') ||
          cleanDetected.includes('giảng võ') ||
          cleanDetectedNoSpace === 'giangvo' ||
          cleanDetectedNoSpace === 'giangdo' ||
          cleanDetectedNoSpace === 'giangđo' ||
          cleanDetectedNoSpace === 'giangđỏ' ||
          cleanDetectedNoSpace === 'giangđô' ||
          cleanDetectedNoSpace.includes('giangvo') ||
          cleanDetectedNoSpace.includes('giangdo') ||
          cleanDetectedNoSpace.includes('giangđo') ||
          cleanDetectedNoSpace.includes('giangđỏ')
        ) {
          const giangVoCust = customers.find((c) => {
            const cClean = removeDiacritics(c.name.toLowerCase());
            return cClean === 'giang vo' || cClean.includes('giang vo');
          });
          if (giangVoCust) {
            matchedCustomerId = giangVoCust.id;
          }
        }
      }

      if (!matchedCustomerId) {
        // Khớp ưu tiên khách "the industree(794 đường láng)" / "794 láng hạ" nếu AI nhận diện có số 794 hoặc the industree
        if (
          cleanDetected.includes('794') ||
          cleanDetectedNoSpace.includes('794') ||
          cleanDetected.includes('industree') ||
          (cleanDetected.includes('lang ha') && !cleanDetected.includes('cuon') && !cleanDetected.includes('cuon lang ha'))
        ) {
          const industreeCust = customers.find((c) => {
            const cClean = removeDiacritics(c.name.toLowerCase());
            return cClean.includes('794') || cClean.includes('industree');
          });
          if (industreeCust) {
            matchedCustomerId = industreeCust.id;
          }
        }
      }

      if (!matchedCustomerId) {
        // Phân biệt rõ khách "văn khê" và "Bún huế van khe":
        // 1) Nếu có chữ "bun hue", "bunhue", "bun bo hue", hoặc có cả "bun" và ("van khe" / "van hle") -> Khách "Bún huế van khe"
        const hasBunHue = cleanDetected.includes('bun hue') || cleanDetected.includes('bun bo hue') ||
          cleanDetectedNoSpace.includes('bunhue') || (cleanDetected.includes('bun') && (cleanDetected.includes('van khe') || cleanDetected.includes('van hle')));

        // 2) Nếu là "van khe", hoặc bị đọc nhầm chữ viết tay thành "van hle", "van hie", "van khz", "hle" (hoàn toàn KHÔNG có chữ "bun" hay "hue") -> Khách "văn khê"
        const isOnlyVanKhe = (
          cleanDetected.includes('van khe') ||
          cleanDetectedNoSpace.includes('vankhe') ||
          cleanDetected.includes('van hle') ||
          cleanDetectedNoSpace.includes('vanhle') ||
          cleanDetected.includes('van hie') ||
          cleanDetectedNoSpace.includes('vanhie') ||
          cleanDetected.includes('van khz') ||
          cleanDetectedNoSpace.includes('vankhz') ||
          cleanDetected.includes('van kh2') ||
          cleanDetectedNoSpace.includes('vankh2') ||
          cleanDetected === 'hle' ||
          cleanDetectedNoSpace === 'hle'
        ) && !hasBunHue && !cleanDetected.includes('bun') && !cleanDetected.includes('hue');

        if (isOnlyVanKhe) {
          const vanKheCust = customers.find((c) => {
            const cClean = removeDiacritics(c.name.toLowerCase());
            return cClean === 'van khe' || (cClean.includes('van khe') && !cClean.includes('bun') && !cClean.includes('hue'));
          }) || customers.find((c) => {
            const cClean = removeDiacritics(c.name.toLowerCase());
            return cClean.includes('khe') && !cClean.includes('bun') && !cClean.includes('hue');
          });
          if (vanKheCust) {
            matchedCustomerId = vanKheCust.id;
          }
        } else if (hasBunHue) {
          const bunHueCust = customers.find((c) => {
            const cClean = removeDiacritics(c.name.toLowerCase());
            return (cClean.includes('bun hue') && cClean.includes('van khe')) || (cClean.includes('bun') && cClean.includes('van khe'));
          }) || customers.find((c) => {
            const cClean = removeDiacritics(c.name.toLowerCase());
            return cClean.includes('bun hue');
          });
          if (bunHueCust) {
            matchedCustomerId = bunHueCust.id;
          }
        }
      }

      if (!matchedCustomerId) {
        // Khớp ưu tiên khách "Bếp 3 Miền Kim Liên" nếu AI nhận diện là 3mien, 3 miền, ba miền, kim liên, bếp 3 miền...
        if (
          cleanDetectedNoSpace === '3mien' ||
          cleanDetectedNoSpace.includes('3mien') ||
          cleanDetectedNoSpace === '3m' ||
          cleanDetected.includes('3 mien') ||
          cleanDetected.includes('ba mien') ||
          cleanDetected.includes('bep 3 mien') ||
          cleanDetected.includes('kim lien') ||
          cleanDetectedNoSpace.includes('kimlien') ||
          cleanDetectedNoSpace.includes('bep3mien') ||
          cleanDetectedNoSpace.includes('bamien')
        ) {
          const bep3MienCust = customers.find((c) => {
            const cClean = removeDiacritics(c.name.toLowerCase());
            const cNoSpace = cClean.replace(/\s+/g, '');
            return (cClean.includes('3 mien') || cNoSpace.includes('3mien') || cClean.includes('ba mien')) && cClean.includes('kim lien');
          }) || customers.find((c) => {
            const cClean = removeDiacritics(c.name.toLowerCase());
            const cNoSpace = cClean.replace(/\s+/g, '');
            return cClean.includes('3 mien') || cNoSpace.includes('3mien') || cClean.includes('ba mien') || cClean.includes('bep 3 mien');
          }) || customers.find((c) => {
            const cClean = removeDiacritics(c.name.toLowerCase());
            return cClean.includes('kim lien');
          });
          if (bep3MienCust) matchedCustomerId = bep3MienCust.id;
        }
      }

      if (!matchedCustomerId) {
        // Khớp ưu tiên B1, B2, B3, B4 (Bếp hàng xóm 1, 2, 3 và Nhà hàng vườn xanh)
        if (
          cleanDetectedNoSpace === 'b1' ||
          cleanDetectedNoSpace === 'bep1' ||
          cleanDetectedNoSpace === 'bephangxom1' ||
          cleanDetected.includes('bep hang xom 1') ||
          cleanDetected.includes('truong bo 1')
        ) {
          const cust = customers.find((c) => {
            const cClean = removeDiacritics(c.name.toLowerCase());
            return (cClean.includes('bep hang xom') && cClean.includes('1')) || cClean.includes('b1') || cClean.includes('bep 1');
          });
          if (cust) matchedCustomerId = cust.id;
        } else if (
          cleanDetectedNoSpace === 'b2' ||
          cleanDetectedNoSpace === 'bep2' ||
          cleanDetectedNoSpace === 'bephangxom2' ||
          cleanDetected.includes('bep hang xom 2')
        ) {
          const cust = customers.find((c) => {
            const cClean = removeDiacritics(c.name.toLowerCase());
            return (cClean.includes('bep hang xom') && cClean.includes('2')) || cClean.includes('b2') || cClean.includes('bep 2');
          });
          if (cust) matchedCustomerId = cust.id;
        } else if (
          cleanDetectedNoSpace === 'b3' ||
          cleanDetectedNoSpace === 'bep3' ||
          cleanDetectedNoSpace === 'bephangxom3' ||
          cleanDetected.includes('bep hang xom 3')
        ) {
          const cust = customers.find((c) => {
            const cClean = removeDiacritics(c.name.toLowerCase());
            return (cClean.includes('bep hang xom') && cClean.includes('3')) || cClean.includes('b3') || cClean.includes('bep 3');
          });
          if (cust) matchedCustomerId = cust.id;
        } else if (
          cleanDetectedNoSpace === 'b4' ||
          cleanDetectedNoSpace === 'bep4' ||
          cleanDetectedNoSpace === 'vuonxanh' ||
          cleanDetectedNoSpace === 'nhahangvuonxanh' ||
          cleanDetected.includes('vuon xanh')
        ) {
          const cust = customers.find((c) => {
            const cClean = removeDiacritics(c.name.toLowerCase());
            return cClean.includes('vuon xanh') || cClean.includes('b4') || cClean.includes('bep 4');
          });
          if (cust) matchedCustomerId = cust.id;
        }
      }

      if (!matchedCustomerId) {
        // Khớp ưu tiên khách "Huyền Đô Nghĩa" nếu AI nhận diện là Huyền hoặc Huyền Đô Nghĩa
        if (
          cleanDetected.includes('huyen do nghia') ||
          cleanDetected.includes('huyen do ngia') ||
          cleanDetected.includes('do nghia') ||
          cleanDetectedNoSpace === 'huyen' ||
          cleanDetectedNoSpace === 'chihuyen' ||
          cleanDetected === 'huyen'
        ) {
          const huyenCust = customers.find((c) => {
            const cClean = removeDiacritics(c.name.toLowerCase());
            return cClean.includes('huyen') && (cClean.includes('do nghia') || cClean.includes('do ngia'));
          }) || customers.find((c) => {
            const cClean = removeDiacritics(c.name.toLowerCase());
            return cClean.includes('do nghia') || cClean.includes('do ngia');
          }) || customers.find((c) => {
            const cClean = removeDiacritics(c.name.toLowerCase());
            return cClean.includes('huyen');
          });
          if (huyenCust) {
            matchedCustomerId = huyenCust.id;
          }
        }
      }

      if (!matchedCustomerId) {
        // Khớp ưu tiên khách "Phở tưởng (chị Luyến)" nếu AI nhận diện là phở tưởng hoặc luyến
        // LƯU Ý: TUYỆT ĐỐI không để "anh tường mỗ" bị nhầm vào rule này!
        if (
          cleanDetected.includes('pho tuong') ||
          // Chỉ match 'tuong' khi KHÔNG có 'tuong mo' hoặc 'anh tuong' (để phân biệt "Anh tường mỗ")
          (cleanDetected.includes('tuong') && !cleanDetected.includes('tuong mo') && !cleanDetected.includes('anh tuong')) ||
          cleanDetected.includes('luyen') ||
          cleanDetectedNoSpace.includes('photuong') ||
          // Tương tự với no-space: loại trừ 'anhtuong' và 'tuongmo'
          (cleanDetectedNoSpace.includes('tuong') && !cleanDetectedNoSpace.includes('tuongmo') && !cleanDetectedNoSpace.includes('anhtuong')) ||
          cleanDetectedNoSpace.includes('luyen')
        ) {
          // Luôn ưu tiên khách "Phở tưởng(chị Luyến)" trước mọi khách khác
          const phoTuongCust = customers.find((c) => {
            const cClean = removeDiacritics(c.name.toLowerCase());
            return (cClean.includes('tuong') || cClean.includes('pho tuong')) && cClean.includes('luyen');
          }) || customers.find((c) => {
            const cClean = removeDiacritics(c.name.toLowerCase());
            return cClean.includes('luyen');
          }) || customers.find((c) => {
            const cClean = removeDiacritics(c.name.toLowerCase());
            return cClean.includes('tuong') && !cClean.includes('tien');
          });
          if (phoTuongCust) {
            matchedCustomerId = phoTuongCust.id;
          }
        }
      }

      if (!matchedCustomerId) {
        // Khớp ưu tiên khách "Trường hoàng(nguyễn khuyến)" nếu AI nhận diện là trường hoàng hoặc nguyễn khuyến trường hoàng
        if (
          (cleanDetected.includes('truong') && cleanDetected.includes('hoang')) ||
          cleanDetected.includes('truong hoang') ||
          cleanDetectedNoSpace.includes('truonghoang') ||
          (cleanDetected.includes('khuyen') && cleanDetected.includes('truong'))
        ) {
          const truongHoangCust = customers.find((c) => {
            const cClean = removeDiacritics(c.name.toLowerCase());
            return cClean.includes('truong') && cClean.includes('hoang');
          }) || customers.find((c) => {
            const cClean = removeDiacritics(c.name.toLowerCase());
            return cClean.includes('truong') && cClean.includes('khuyen');
          });
          if (truongHoangCust) {
            matchedCustomerId = truongHoangCust.id;
          }
        }
      }

      if (!matchedCustomerId) {
        // Khớp ưu tiên khách "Chị Thúy Nga" nếu AI nhận diện là chinga, chị nga, nga, thuy nga
        if (
          cleanDetected.includes('chinga') ||
          cleanDetected.includes('chi nga') ||
          cleanDetected.includes('thuy nga') ||
          cleanDetectedNoSpace.includes('chinga') ||
          cleanDetectedNoSpace.includes('thuynga') ||
          cleanDetectedNoSpace === 'nga' ||
          cleanDetected === 'nga'
        ) {
          const thuyNgaCust = customers.find((c) => {
            const cClean = removeDiacritics(c.name.toLowerCase());
            return (cClean.includes('thuy') && cClean.includes('nga')) || cClean === 'chinga';
          }) || customers.find((c) => {
            const cClean = removeDiacritics(c.name.toLowerCase());
            return (cClean.includes('chi nga') || cClean === 'nga' || cClean.startsWith('nga ')) && !cClean.includes('tuyet') && !cClean.includes('toan nga');
          }) || customers.find((c) => {
            const cClean = removeDiacritics(c.name.toLowerCase());
            return cClean.includes('nga') && !cClean.includes('tuyet') && !cClean.includes('toan nga');
          });
          if (thuyNgaCust) {
            matchedCustomerId = thuyNgaCust.id;
          }
        }
      }

      if (!matchedCustomerId) {
        // Khớp ưu tiên khách "Cồ Hải" (Cổ Hải) nếu AI nhận diện là cồ hải, cổ hải, co hai...
        if (
          cleanDetected.includes('co hai') ||
          cleanDetectedNoSpace.includes('cohai') ||
          cleanDetected === 'co hai' ||
          cleanDetectedNoSpace === 'cohai'
        ) {
          const coHaiCust = customers.find((c) => {
            const cClean = removeDiacritics(c.name.toLowerCase().trim());
            return cClean === 'co hai' && c.isActive && !c.isBadDebt;
          }) || customers.find((c) => {
            const cClean = removeDiacritics(c.name.toLowerCase().trim());
            return cClean === 'co hai';
          }) || customers.find((c) => {
            const cClean = removeDiacritics(c.name.toLowerCase().trim());
            return cClean.includes('co hai');
          });
          if (coHaiCust) {
            matchedCustomerId = coHaiCust.id;
          }
        }
      }

      if (!matchedCustomerId) {
        // Khớp ưu tiên khách "Chị hạnh sân bóng hà trì" nếu AI nhận diện là hạnh, chị hạnh, hanh, chi hanh, hạnh sân bóng...
        // TUYỆT ĐỐI không để khớp nhầm sang khách "Hạnh" (isBadDebt=true)
        const isHanhMatch = (
          cleanDetected === 'hanh' ||
          cleanDetected === 'chi hanh' ||
          cleanDetected === 'co hanh' ||
          cleanDetected === 'ba hanh' ||
          cleanDetected === 'em hanh' ||
          cleanDetected.includes('hanh san bong') ||
          cleanDetected.includes('san bong ha tri') ||
          cleanDetected.includes('hanh ha tri') ||
          cleanDetectedNoSpace === 'hanh' ||
          cleanDetectedNoSpace === 'chihanh' ||
          cleanDetectedNoSpace.includes('hanhsanbong') ||
          cleanDetectedNoSpace.includes('sanbonghatri')
        );

        if (isHanhMatch) {
          const hanhCust = customers.find((c) => {
            const cClean = removeDiacritics(c.name.toLowerCase());
            return cClean.includes('hanh') && (cClean.includes('san bong') || cClean.includes('ha tri')) && c.isActive && !c.isBadDebt;
          }) || customers.find((c) => {
            const cClean = removeDiacritics(c.name.toLowerCase());
            return cClean.includes('hanh') && (cClean.includes('san bong') || cClean.includes('ha tri'));
          }) || customers.find((c) => {
            const cClean = removeDiacritics(c.name.toLowerCase());
            return cClean.includes('hanh') && c.isActive && !c.isBadDebt;
          });
          if (hanhCust) {
            matchedCustomerId = hanhCust.id;
          }
        }
      }

      if (!matchedCustomerId) {
        // Khớp ưu tiên khách "Hà Trì" nếu AI nhận diện là ha tri, ha li, ha lu, ha thi...
        if (
          cleanDetected.includes('ha tri') ||
          cleanDetected.includes('ha li') ||
          cleanDetected.includes('ha lu') ||
          cleanDetected.includes('ha thi') ||
          cleanDetectedNoSpace === 'hatri' ||
          cleanDetectedNoSpace === 'hali' ||
          cleanDetectedNoSpace === 'halu' ||
          cleanDetectedNoSpace === 'hathi' ||
          cleanDetectedNoSpace.includes('hatri')
        ) {
          const isHanh = cleanDetected.includes('hanh') || cleanDetected.includes('chi hanh');
          if (isHanh) {
            const hanhCust = customers.find((c) => {
              const cClean = removeDiacritics(c.name.toLowerCase());
              return cClean.includes('hanh');
            });
            if (hanhCust) {
              matchedCustomerId = hanhCust.id;
            }
          } else {
            // Đọc là "Hà Trì" -> ƯU TIÊN khách có tên chính xác là "Hà Trì", TUYỆT ĐỐI không nhầm sang "Chị hạnh sân bóng hà trì"
            const exactHaTriCust = customers.find((c) => {
              const cClean = removeDiacritics(c.name.toLowerCase()).trim();
              return cClean === 'ha tri';
            });
            const haTriCust = exactHaTriCust || customers.find((c) => {
              const cClean = removeDiacritics(c.name.toLowerCase());
              return cClean.includes('ha tri') && !cClean.includes('hanh');
            });
            if (haTriCust) {
              matchedCustomerId = haTriCust.id;
            }
          }
        }
      }

      if (!matchedCustomerId) {
        // Khớp ưu tiên khách "Thăn bình đà(anh Nghĩa)" nếu AI nhận diện là anh nghĩa, anh ngĩa, nghĩa, ngĩa, bình đà...
        if (
          cleanDetected.includes('anh nghia') ||
          cleanDetected.includes('anh ngia') ||
          cleanDetected.includes('binh da') ||
          cleanDetected.includes('than binh da') ||
          cleanDetectedNoSpace.includes('anhnghia') ||
          cleanDetectedNoSpace.includes('anhngia') ||
          cleanDetectedNoSpace === 'nghia' ||
          cleanDetectedNoSpace === 'ngia'
        ) {
          const thanBinhDaCust = customers.find((c) => {
            const cClean = removeDiacritics(c.name.toLowerCase());
            return cClean.includes('binh da') && (cClean.includes('nghia') || cClean.includes('than'));
          }) || customers.find((c) => {
            const cClean = removeDiacritics(c.name.toLowerCase());
            return cClean.includes('binh da');
          });
          if (thanBinhDaCust) {
            matchedCustomerId = thanBinhDaCust.id;
          }
        }
      }

      if (!matchedCustomerId) {
        // Khớp ưu tiên khách "Bà lưu" nếu AI nhận diện là ba luu, bà lưu, luu, hoặc các nét chữ thảo dễ đọc nhầm (ba liu, ba linh, ba lui, ba lieu, ba lu, ba lúc)
        if (
          cleanDetected.includes('ba luu') ||
          cleanDetected.includes('bà lưu') ||
          cleanDetected.includes('ba liu') ||
          cleanDetected.includes('ba lui') ||
          cleanDetected.includes('ba lieu') ||
          cleanDetected.includes('ba linh') ||
          cleanDetected.includes('ba lu') ||
          cleanDetected.includes('ba luc') ||
          cleanDetectedNoSpace === 'baluu' ||
          cleanDetectedNoSpace === 'baliu' ||
          cleanDetectedNoSpace === 'balinh' ||
          cleanDetectedNoSpace === 'balui' ||
          cleanDetectedNoSpace === 'balieu' ||
          cleanDetectedNoSpace === 'balu' ||
          cleanDetectedNoSpace === 'luu' ||
          cleanDetectedNoSpace === 'liu'
        ) {
          const baLuuCust = customers.find((c) => {
            const cClean = removeDiacritics(c.name.toLowerCase());
            return cClean === 'ba luu' || cClean.includes('ba luu');
          });
          if (baLuuCust) {
            matchedCustomerId = baLuuCust.id;
          }
        }
      }

      if (!matchedCustomerId) {
        // Khớp ưu tiên khách "Nguyễn khuyến trường hoàng"
        // Khi đọc được "nguyễn" đi kèm "hoàng", hoặc "khuyến" đi kèm "hoàng", hoặc "nguyễn khuyến", "trường hoàng"...
        const hasNguyenOrKhuyen = cleanDetected.includes('nguyen') || cleanDetected.includes('khuyen') || cleanDetectedNoSpace.includes('nguyen') || cleanDetectedNoSpace.includes('khuyen');
        const hasHoang = cleanDetected.includes('hoang') || cleanDetectedNoSpace.includes('hoang');
        const hasTruongHoang = cleanDetected.includes('truong hoang') || cleanDetectedNoSpace.includes('truonghoang');
        const hasNguyenKhuyen = cleanDetected.includes('nguyen khuyen') || cleanDetectedNoSpace.includes('nguyenkhuyen');

        if ((hasNguyenOrKhuyen && hasHoang) || (hasNguyenKhuyen && hasTruongHoang) || (hasNguyenKhuyen && hasHoang) || cleanDetected.includes('khuyen truong hoang')) {
          const nkCust = customers.find((c) => {
            const cClean = removeDiacritics(c.name.toLowerCase());
            return (cClean.includes('khuyen') && cClean.includes('hoang')) || (cClean.includes('nguyen') && cClean.includes('khuyen') && cClean.includes('hoang'));
          }) || customers.find((c) => {
            const cClean = removeDiacritics(c.name.toLowerCase());
            return cClean.includes('khuyen') && (cClean.includes('truong') || cClean.includes('hoang'));
          }) || customers.find((c) => {
            const cClean = removeDiacritics(c.name.toLowerCase());
            return cClean.includes('nguyen khuyen');
          });
          if (nkCust) {
            matchedCustomerId = nkCust.id;
          }
        }
      }

      if (!matchedCustomerId) {
        // Khớp ưu tiên khách "52  trần thái tông" nếu AI nhận diện là 52, 52 tran thai tong, trần thái tông...
        if (
          (cleanDetected.includes('tran thai tong') || cleanDetectedNoSpace.includes('tranthaitong') || cleanDetectedNoSpace === '52' || cleanDetected === '52' || cleanDetected.startsWith('52 ') || cleanDetected.endsWith(' 52') || cleanDetected.includes(' 52 ')) && !cleanDetected.includes('47') && !cleanDetected.includes('mien') && !cleanDetected.includes('kim lien') && !cleanDetected.includes('hanh') && !cleanDetected.includes('san bong')
        ) {
          if (cleanDetected.includes('52') || cleanDetectedNoSpace.includes('52') || !cleanDetected.includes('47')) {
            const cust52 = customers.find((c) => {
              const cClean = removeDiacritics(c.name.toLowerCase());
              return cClean.includes('52') && (cClean.includes('tran thai tong') || cClean.includes('thai tong') || cClean.includes('tran'));
            }) || customers.find((c) => {
              const cClean = removeDiacritics(c.name.toLowerCase());
              return cClean.includes('52');
            });
            if (cust52) {
              matchedCustomerId = cust52.id;
            }
          }
        }
      }

      if (!matchedCustomerId) {
        // Khớp ưu tiên khách "268 Khương đình" nếu AI nhận diện có số 268 hoặc khương đình
        if (
          cleanDetected.includes('268') ||
          cleanDetectedNoSpace.includes('268') ||
          cleanDetected.includes('khuong dinh') ||
          cleanDetectedNoSpace.includes('khuongdinh')
        ) {
          const cust268 = customers.find((c) => {
            const cClean = removeDiacritics(c.name.toLowerCase().trim()).replace(/^\[test\]_/, '');
            return (cClean.includes('268') && (cClean.includes('khuong') || cClean.includes('dinh')));
          }) || customers.find((c) => {
            const cClean = removeDiacritics(c.name.toLowerCase().trim()).replace(/^\[test\]_/, '');
            return cClean.includes('268');
          }) || customers.find((c) => {
            const cClean = removeDiacritics(c.name.toLowerCase().trim()).replace(/^\[test\]_/, '');
            return cClean.includes('khuong dinh') || (cClean.includes('khuong') && cClean.includes('dinh'));
          }) || null;

          if (cust268) {
            matchedCustomerId = cust268.id;
          }
        }
      }

      if (!matchedCustomerId) {
        // Khớp ưu tiên khách "Bếp trung kính (zalo loantt)" nếu AI đọc được Trung kính / Tuy kh / Trung kh...
        const isDetectedTrungKinh =
          cleanDetected.includes('trung kinh') ||
          cleanDetected.includes('bep trung kinh') ||
          cleanDetected.includes('tuy kinh') ||
          cleanDetected.includes('tung kinh') ||
          cleanDetected.includes('truy kinh') ||
          cleanDetected.includes('tug kinh') ||
          cleanDetected.includes('trung kh') ||
          cleanDetected.includes('tuy kh') ||
          cleanDetectedNoSpace === 'trungkinh' ||
          cleanDetectedNoSpace === 'tuykinh' ||
          cleanDetectedNoSpace === 'tungkinh' ||
          cleanDetectedNoSpace === 'truykinh' ||
          cleanDetectedNoSpace === 'tuykh' ||
          cleanDetectedNoSpace.includes('trungkinh') ||
          cleanDetectedNoSpace.includes('beptrungkinh') ||
          (cleanDetected.includes('trung') && cleanDetected.includes('kinh'));
        if (isDetectedTrungKinh) {
          const bepTkCust = customers.find((c) => {
            const cClean = removeDiacritics(c.name.toLowerCase().trim());
            return cClean.includes('bep trung kinh') || (cClean.includes('bep') && cClean.includes('trung') && cClean.includes('kinh'));
          }) || customers.find((c) => {
            const cClean = removeDiacritics(c.name.toLowerCase().trim());
            return cClean.includes('trung kinh');
          });
          if (bepTkCust) {
            matchedCustomerId = bepTkCust.id;
          }
        }
      }

      if (!matchedCustomerId) {
        // 1. Ưu tiên khớp CHÍNH XÁC 100% (Exact Match) trước (Tránh trường hợp "Kcc" bị nhận nhầm sang "Kcc1")
        const exactCust = customers.find((c) => {
          const cName = removeDiacritics(c.name.toLowerCase().trim());
          const cNameNoSpace = cName.replace(/\s+/g, '');
          return cName === cleanDetected || cNameNoSpace === cleanDetectedNoSpace;
        });
        if (exactCust) {
          matchedCustomerId = exactCust.id;
        }
      }

      if (!matchedCustomerId) {
        // 2. Thuật toán so khớp tính điểm tổng quát (Scoring Matcher)
        // Sắp xếp theo điểm tương đồng cao nhất, chỉ chọn khi điểm đạt ngưỡng an toàn (>= 60),
        // TUYỆT ĐỐI không mâu thuẫn danh tính, và vượt trội rõ ràng so với ứng viên thứ 2 (>= 20 điểm)
        const scoredCusts = customers
          .map((c) => ({
            customer: c,
            score: calculateCustomerMatchScore(cleanDetected, c.name),
          }))
          .filter((item) => item.score >= 60 && !isCustomerNameContradictory(cleanDetected, item.customer.name))
          .sort((a, b) => b.score - a.score);

        if (
          scoredCusts.length === 1 ||
          (scoredCusts.length >= 2 && scoredCusts[0].score >= scoredCusts[1].score + 20)
        ) {
          matchedCustomerId = scoredCusts[0].customer.id;
        }
      }
    }

    // Bổ trợ hành vi khách hàng (Mục 3): Chỉ chạy khi logic chuẩn chưa khớp, KHÔNG phải đơn nhập hàng và tên đọc ra KHÔNG trùng Nhà cung cấp (như MINH THUẦN)
    const isDetectedSupplierName = Boolean(
      customerNameToMatch &&
      (suppliers || []).some((s) => {
        const sNorm = normalizeCustomerAliasText(s.name);
        const dNorm = normalizeCustomerAliasText(customerNameToMatch);
        return sNorm && dNorm && (sNorm.normalizedAlias === dNorm.normalizedAlias || sNorm.compactAlias === dNorm.compactAlias || dNorm.normalizedAlias.includes(sNorm.normalizedAlias));
      })
    );
    if (!matchedCustomerId && !isImportOrder && !isDetectedSupplierName && customerNameToMatch && rawItems.length > 0 && customerBehaviorData.profilesMap.size > 0) {
      try {
        const behaviorCustomerMatch = disambiguateCustomerByBehavior(
          customerNameToMatch,
          rawItems,
          customers,
          customerBehaviorData.profilesMap,
          isCustomerNameContradictory
        );
        if (behaviorCustomerMatch?.customer) {
          matchedCustomerId = behaviorCustomerMatch.customer.id;
          behaviorAppliedHints.push(behaviorCustomerMatch.reason);
          console.log(`[AI_PARSER][BEHAVIOR] ${behaviorCustomerMatch.reason}`);
        }
      } catch (behaviorCustErr) {
        console.warn('[AI_PARSER][BEHAVIOR] Lỗi phân biệt khách bằng hành vi:', behaviorCustErr?.message);
      }
    }

    // Lấy bảng giá riêng của khách hàng nếu đã khớp khách
    const customerPriceMap = new Map();
    if (matchedCustomerId) {
      try {
        const customPrices = await prisma.customerProductPrice.findMany({
          where: { customerId: matchedCustomerId },
        });
        customPrices.forEach((cp) => {
          if (cp.price != null) {
            customerPriceMap.set(cp.productId, parseFloat(cp.price));
          }
        });
      } catch (err) {
        console.warn('[AI_PARSER] Lỗi lấy giá riêng của khách hàng:', err);
      }
    }

    // Xử lý đặc thù cho video khách "Hương": nếu không đọc tên thịt hoặc đọc tên chung chung thì mặc định là thịt "xô", đơn giá 230k
    const cleanCustDetected = detectedCustomerName ? removeDiacritics(detectedCustomerName.toLowerCase().trim()) : '';
    const isHuongCustomer = cleanCustDetected.includes('huong') ||
      (matchedCustomerId && customers.some((c) => c.id === matchedCustomerId && removeDiacritics(c.name.toLowerCase()).includes('huong')));

    if (isVideo && isHuongCustomer) {
      rawItems.forEach((item) => {
        const itemClean = removeDiacritics((item.name || '').toLowerCase().trim());
        if (!itemClean || ['thit', 'thit bo', 'thit le', 'mon le', 'thit xo', 'xo', 'thit thai'].includes(itemClean) || itemClean.includes('xo')) {
          item.name = 'xô';
          item.price = 230000;
          if (item.quantity != null) {
            item.amount = Math.round(item.quantity * 230000);
          }
        }
      });
    }

    // Xử lý đặc thù cho video khách "Chị Tuyết":
    // 1) Khi lấy thịt số lượng lớn > 10kg thì auto là chín
    // 2) Nếu không đọc tên thịt (hoặc tên thịt chung chung), thì auto là chín
    const isTuyetCustomerEarly = cleanCustDetected.includes('tuyet') ||
      (matchedCustomerId && customers.some((c) => c.id === matchedCustomerId && removeDiacritics(c.name.toLowerCase()).includes('tuyet')));

    if (isVideo && isTuyetCustomerEarly) {
      rawItems.forEach((item) => {
        const itemClean = removeDiacritics((item.name || '').toLowerCase().trim());
        const qtyVal = item.quantity != null ? parseFloat(String(item.quantity).replace(',', '.')) : null;
        const isLargeQty = qtyVal != null && qtyVal > 10;
        const isNoMeatName = !itemClean || ['thit', 'thit bo', 'thit le', 'mon le', 'thit thai', ''].includes(itemClean) || !item.name;

        // Khách chị Tuyết: số lượng lớn > 10kg HOẶC không đọc tên thịt -> auto là Thịt chín
        if (isLargeQty || isNoMeatName) {
          item.name = 'Thịt chín';
          // Tìm giá riêng món chín của Tuyết (Chín(vai + lạm) - 145k) trong bảng giá riêng
          const chinProd = products.find((p) => {
            const pClean = removeDiacritics(p.name.toLowerCase().trim());
            return customerPriceMap.has(p.id) && (pClean.includes('chin') || pClean === 'chin');
          }) || products.find((p) => {
            const pClean = removeDiacritics(p.name.toLowerCase().trim());
            return pClean.includes('chin') || pClean === 'chin';
          });
          if (chinProd && customerPriceMap.has(chinProd.id)) {
            item.price = customerPriceMap.get(chinProd.id);
            if (qtyVal != null) {
              item.amount = Math.round(qtyVal * item.price);
            }
          }
        }
      });
    }

    // Xử lý đặc thù cho khách "794 Láng Hạ" / "The Industree": hiện tại không lấy Bê ba chỉ
    const isIndustreeCustomerEarly = cleanCustDetected.includes('794') ||
      cleanCustDetected.includes('industree') ||
      (matchedCustomerId && customers.some((c) => c.id === matchedCustomerId && (
        removeDiacritics(c.name.toLowerCase()).includes('794') ||
        removeDiacritics(c.name.toLowerCase()).includes('industree')
      )));

    if (isVideo && isIndustreeCustomerEarly) {
      rawItems.forEach((item) => {
        const itemClean = removeDiacritics((item.name || '').toLowerCase().trim());
        if (itemClean.includes('be ba chi') || itemClean === 'be' || itemClean === 'thit be') {
          item.name = 'Bê sữa';
        }
      });
    }

    // Fallback thông minh cho video: Nếu có số kg nhưng tên thịt bị bỏ trống hoặc chung chung
    if (isVideo) {
      rawItems.forEach((item) => {
        const itemClean = removeDiacritics((item.name || '').toLowerCase().trim());
        if (!itemClean || ['thit', 'thit bo', 'thit le', 'mon le', 'thit thai', ''].includes(itemClean)) {
          if (isTuyetCustomerEarly) {
            item.name = 'Thịt chín';
          } else if (customerPriceMap.size > 0) {
            const firstProdId = customerPriceMap.keys().next().value;
            const customProd = products.find((p) => p.id === firstProdId);
            if (customProd) {
              item.name = customProd.name;
              if (item.price == null) item.price = customerPriceMap.get(firstProdId);
            }
          } else if (cleanCustDetected.includes('hai')) {
            item.name = 'Thịt lạm';
          } else if (cleanCustDetected.includes('tuong') || cleanCustDetected.includes('luyen')) {
            item.name = 'Gầu Bò';
          } else if (cleanCustDetected.includes('nghia') || cleanCustDetected.includes('binh da')) {
            item.name = 'Thăn';
          }
        }
      });
    }

    // 8. Xóa các items cũ nếu có và thêm items mới đã so khớp sản phẩm
    await prisma.staffSubmissionItem.deleteMany({
      where: { submissionId },
    });

    // Bảng ánh xạ các từ viết tắt / từ lóng đặc thù sang tên chuẩn của chủ buôn
    const SPECIAL_MEAT_MAP = {
      'x': 'Xg Bò',
      'xg': 'Xg Bò',
      'xg bo': 'Xg Bò',
      'xuong': 'Xg Bò',
      'xuong bo': 'Xg Bò',
      'r': 'Xg Bò',
      'v': 'Xg Bò',
      'y': 'Xg Bò',
      't': 'Xg Bò',
      'c': 'Xg Bò',
      'tai': 'Tái (Bò)',
      'tai bo': 'Tái (Bò)',
      'bap': 'Bắp Bò',
      'bap bo': 'Bắp Bò',
      'bắp': 'Bắp Bò',
      'bắp bò': 'Bắp Bò',
      'thit bap': 'Bắp Bò',
      'thịt bắp': 'Bắp Bò',
      'bap hoa': 'Bắp Bò',
      'bắp hoa': 'Bắp Bò',
      'qua bap': 'Bắp Bò',
      'quả bắp': 'Bắp Bò',
      'gau': 'Gầu Bò',
      'gau bo': 'Gầu Bò',
      'gâu': 'Gầu Bò',
      'gâu bò': 'Gầu Bò',
      'gầu': 'Gầu Bò',
      'gầu bò': 'Gầu Bò',
      'gầu': 'Gầu Bò',
      'gầu bò': 'Gầu Bò',
      'gou': 'Gầu Bò',
      'gou bo': 'Gầu Bò',
      'gow': 'Gầu Bò',
      'thit gau': 'Gầu Bò',
      'thịt gầu': 'Gầu Bò',
      'thit gâu': 'Gầu Bò',
      'thịt gâu': 'Gầu Bò',
      's': 'Sườn',
      'suon': 'Sườn',
      'suon bo': 'Sườn',
      // Sườn xg (xườn xg, sườn xg, sườn xương, x lơn x lơng, xldn xldug...)
      'suon xg': 'Sườn xg',
      'sườn xg': 'Sườn xg',
      'xuon xg': 'Sườn xg',
      'xườn xg': 'Sườn xg',
      'suon xuong': 'Sườn xg',
      'sườn xương': 'Sườn xg',
      'xuon xuong': 'Sườn xg',
      'xườn xương': 'Sườn xg',
      'x lon x long': 'Sườn xg',
      'x lơn x lơng': 'Sườn xg',
      'xldn xldug': 'Sườn xg',
      'xlan xg': 'Sườn xg',
      'xuan xg': 'Sườn xg',
      'xion xg': 'Sườn xg',
      'xian xg': 'Sườn xg',
      'xian xdang': 'Sườn xg',
      'x long': 'Sườn xg',
      'x lơng': 'Sườn xg',
      'xdug': 'Sườn xg',
      's xg': 'Sườn xg',
      'sườn x': 'Sườn xg',
      'suon x': 'Sườn xg',
      'x xg': 'Sườn xg',
      'sườn kg': 'Sườn xg',
      'suon kg': 'Sườn xg',
      'sườn k.g': 'Sườn xg',
      'suon k.g': 'Sườn xg',
      'sườn x.g': 'Sườn xg',
      'suon x.g': 'Sườn xg',
      'sườn xq': 'Sườn xg',
      'suon xq': 'Sườn xg',
      'scion xg': 'Sườn xg',
      'scion kg': 'Sườn xg',
      'sian xg': 'Sườn xg',
      'sian kg': 'Sườn xg',
      'sun xg': 'Sườn xg',
      'sùn xg': 'Sườn xg',
      'sùn kg': 'Sườn xg',
      'sun kg': 'Sườn xg',
      'scon xg': 'Sườn xg',
      'scòn xg': 'Sườn xg',
      'sion xg': 'Sườn xg',
      'siơn xg': 'Sườn xg',
      's kg': 'Sườn xg',
      's.kg': 'Sườn xg',
      // Ánh xạ thịt xô
      'xo': 'xô',
      'thit xo': 'xô',
      'thịt xô': 'xô',
      'xo bo': 'xô',
      // Ánh xạ thịt chín
      'chi': 'Thịt chín',
      'chí': 'Thịt chín',
      'thit chi': 'Thịt chín',
      'thịt chí': 'Thịt chín',
      'chin': 'Thịt chín',
      'thit chin': 'Thịt chín',
      'thịt chín': 'Thịt chín',
      'bo chin': 'Thịt chín',
      'bò chín': 'Thịt chín',
      // Phân biệt rõ thịt lạm và lạm gầu
      'lam gau': 'Lạm gầu',
      'lam gau bo': 'Lạm gầu',
      'lam + gau': 'Lạm gầu',
      'lam+gau': 'Lạm gầu',
      'nam gau': 'Lạm gầu',
      'lam': 'Thịt lạm',
      'thit lam': 'Thịt lạm',
      'lam bo': 'Thịt lạm',
      'nam': 'Thịt lạm',
      'thit nam': 'Thịt lạm',
      // Bò & Tiết
      'bo': 'Bò',
      'thit bo': 'Bò',
      'bò': 'Bò',
      'tiet': 'Tiết',
      'tiết': 'Tiết',
      'tiet bo': 'Tiết',
      // Bê -> Bê ba chỉ
      'be': 'Bê ba chỉ',
      'bê': 'Bê ba chỉ',
      'bè': 'Bê ba chỉ',
      'bé': 'Bê ba chỉ',
      'bc': 'Bê ba chỉ',
      'b.': 'Bê ba chỉ',
      'thit be': 'Bê ba chỉ',
      'thịt bê': 'Bê ba chỉ',
      'be ba chi': 'Bê ba chỉ',
      'bê ba chỉ': 'Bê ba chỉ',
      // Quả bằng
      'bang': 'quả bằng',
      'bằng': 'quả bằng',
      'bong': 'quả bằng',
      'bọng': 'quả bằng',
      'qua bang': 'quả bằng',
      'quả bằng': 'quả bằng',
      'thit bang': 'quả bằng',
      'thịt bằng': 'quả bằng',
      // Quả trắng
      'trang': 'quả trắng',
      'trắng': 'quả trắng',
      'trang bo': 'quả trắng',
      'trắng bò': 'quả trắng',
      'trangbo': 'quả trắng',
      'trang bo': 'quả trắng',
      'tráng bò': 'quả trắng',
      'qua trang': 'quả trắng',
      'quả trắng': 'quả trắng',
      'thit trang': 'quả trắng',
      'thịt trắng': 'quả trắng',
      // Quạt
      'quat': 'quạt',
      'quạt': 'quạt',
      'thit quat': 'quạt',
      'thịt quạt': 'quạt',
      'xuong quat': 'quạt',
      'xương quạt': 'quạt',
      // Thăn bò (DB: "Thăn bò")
      'than': 'Thăn bò',
      'thăn': 'Thăn bò',
      'than bo': 'Thăn bò',
      'thăn bò': 'Thăn bò',
      'thit than': 'Thăn bò',
      'thịt thăn': 'Thăn bò',
      // Tái (bò) (DB: "Tái (bò)")
      'tai': 'Tái (bò)',
      'tái': 'Tái (bò)',
      'thit tai': 'Tái (bò)',
      'thịt tái': 'Tái (bò)',
      'bo tai': 'Tái (bò)',
      'bò tái': 'Tái (bò)',
      // Diềm bò & Diềm bò thái (DB: "Diềm bò", "Diềm bò thái")
      // Người dùng đã đổi từ "Diềm thăn" sang "Diềm bò", bắt buộc map mọi biến thể diềm thăn/diềm về Diềm bò
      'diem': 'Diềm bò',
      'diềm': 'Diềm bò',
      'diem bo': 'Diềm bò',
      'diềm bò': 'Diềm bò',
      'diem than': 'Diềm bò',
      'diềm thăn': 'Diềm bò',
      'diem than bo': 'Diềm bò',
      'diềm thăn bò': 'Diềm bò',
      'thit diem': 'Diềm bò',
      'thịt diềm': 'Diềm bò',
      'dt': 'Diềm bò',
      'd bo': 'Diềm bò',
      'd bò': 'Diềm bò',
      'diem thai': 'Diềm bò thái',
      'diềm thái': 'Diềm bò thái',
      'diem bo thai': 'Diềm bò thái',
      'diềm bò thái': 'Diềm bò thái',
      // Lá vai (DB: "Lá vai")
      'la': 'Lá vai',
      'lá': 'Lá vai',
      'thit la': 'Lá vai',
      'thịt lá': 'Lá vai',
      'la vai': 'Lá vai',
      'lá vai': 'Lá vai',
      'thit la vai': 'Lá vai',
      'thịt la vai': 'Lá vai',
      'thit la vay': 'Lá vai',
      'thịt la vây': 'Lá vai',
      'thịt lá vai': 'Lá vai',
      'la bo': 'Lá vai',
      'lá bò': 'Lá vai',
      'la xach': 'Lá vai',
      'lá xách': 'Lá vai',
      'sach': 'Lá vai',
      'sách': 'Lá vai',
      // Sườn
      'suon': 'Sườn',
      'sườn': 'Sườn',
      'suon bo': 'Sườn',
      'sườn bò': 'Sườn',
      'suon vai': 'Sườn bò',
      'sườn vai': 'Sườn bò',
      'suon vay': 'Sườn bò',
      'sườn vay': 'Sườn bò',
      // Lạc vai (Khi ghi hoặc nói là "vai", "thịt vai", "lạc vai")
      'vai': 'Lạc vai',
      'thit vai': 'Lạc vai',
      'thịt vai': 'Lạc vai',
      'lac vai': 'Lạc vai',
      'lạc vai': 'Lạc vai',
      'thit lac vai': 'Lạc vai',
      'thịt lạc vai': 'Lạc vai',
      'vai bo': 'Lạc vai',
      'vai bò': 'Lạc vai',
      // bò xay (DB: "bò xay")
      'bo xay': 'bò xay',
      'bò xay': 'bò xay',
      'thit bo xay': 'bò xay',
      'thịt bò xay': 'bò xay',
      'vai xay': 'bò xay',
      'thit vai xay': 'bò xay',
      'thịt vai xay': 'bò xay',
      'xay': 'bò xay',
      // Bắp giây (DB: "Bắp giây")
      'bap giay': 'Bắp giây',
      'bắp giây': 'Bắp giây',
      'bap day': 'Bắp giây',
      'bắp dây': 'Bắp giây',
      'giay': 'Bắp giây',
      'giây': 'Bắp giây',
      // Gầu cộc (DB: "Gầu cộc")
      'gau coc': 'Gầu cộc',
      'gầu cộc': 'Gầu cộc',
      'gau coc bo': 'Gầu cộc',
      'gầu cộc bò': 'Gầu cộc',
    };

    const baseItemTime = Date.now();
    // Lấy thông tin khách hàng đã so khớp nếu có
    const matchedCustomer = matchedCustomerId ? customers.find((c) => c.id === matchedCustomerId) : null;
    const matchedCustomerProfile = matchedCustomer ? customerBehaviorData.profilesMap.get(matchedCustomer.id) || null : null;
    let frequentProductIds = new Set();
    if (matchedCustomer) {
      try {
        const thirtyDaysAgo = new Date(Date.now() - 30 * 24 * 60 * 60 * 1000);
        const topHabitItems = await prisma.transactionItem.groupBy({
          by: ['productId'],
          where: {
            transaction: {
              customerId: matchedCustomer.id,
              date: { gte: thirtyDaysAgo },
            },
          },
          _count: { productId: true },
          orderBy: { _count: { productId: 'desc' } },
          take: 10,
        });
        frequentProductIds = new Set(topHabitItems.map((h) => h.productId));
        // Bổ sung thêm các món quen thuộc từ hồ sơ hành vi 60 ngày (chỉ cộng thêm, không ghi đè)
        if (matchedCustomerProfile?.topProducts?.length) {
          matchedCustomerProfile.topProducts.slice(0, 8).forEach((tp) => {
            if (tp.productId) frequentProductIds.add(tp.productId);
          });
        }
      } catch (_) {}
    }
    const itemsToCreate = rawItems.map((item, index) => {
      const rawOriginal = (item.name || '').trim();
      const rawLower = rawOriginal.toLowerCase();
      // Loại bỏ các cụm từ hành động/tên khách/trả hàng nếu vô tình lẫn vào tên món (ví dụ: "chín chị tuyết lấy thêm", "chín gửi về", "trả hàng chín", "gửi lại", "hàng trả", "quay đầu")
      const cleanedRaw = rawLower
        .replace(/\b(lay them|lấy thêm|lay|lấy|them|thêm|cho chi tuyet|cho chị tuyết|chi tuyet|chị tuyết|cua chi tuyet|của chị tuyết|gui ve|gửi về|tra hang|trả hàng|tra ve|trả về|tra lai|trả lại|gui lai|gửi lại|hang tra|hàng trả|thu hoi|thu hồi|quay dau|quay đầu|doi tra|đổi trả|hoan hang|hoàn hàng|tra|trả)\b/gi, '')
        .trim();
      const cleanLower = removeDiacritics(cleanedRaw || rawLower);

      // 00. Ưu tiên tuyệt đối số 00: Kiểm tra trong Bảng Từ Điển Món Thịt AI Tự Học (ProductAiAlias) trước mọi rule tĩnh
      const learnedProductMatch =
        matchProductFromAiAliases(rawOriginal, productAiAliases, products) ||
        matchProductFromAiAliases(cleanedRaw, productAiAliases, products);

      // Ưu tiên chuẩn hóa theo từ điển AI tự học, sau đó mới đến quy tắc từ lóng
      let normalizedName = learnedProductMatch
        ? learnedProductMatch.product.name
        : (
          SPECIAL_MEAT_MAP[cleanedRaw] ||
          SPECIAL_MEAT_MAP[rawLower] ||
          SPECIAL_MEAT_MAP[cleanLower] ||
          SPECIAL_MEAT_MAP[removeDiacritics(rawLower)] ||
          (cleanedRaw ? (cleanedRaw.charAt(0).toUpperCase() + cleanedRaw.slice(1)) : rawOriginal || 'Thịt lẻ').trim()
        );

      // Nếu tên món chỉ gồm 1 ký tự duy nhất (như chữ 'x' viết ngoáy thành r, v, y, t, c...) thì auto là "Xg Bò" (trừ 's' là "Sườn")
      if (!learnedProductMatch && cleanLower.length === 1) {
        if (cleanLower === 's') {
          normalizedName = 'Sườn';
        } else {
          normalizedName = 'Xg Bò';
        }
      }

      // Xử lý khối lượng cho từng dòng:
      // normalizeWeightQuantity chỉ áp dụng cho VIDEO khi người nói đọc các chữ số cân điện tử liền nhau
      let qty = isVideo
        ? normalizeWeightQuantity(item.quantity)
        : (item.quantity != null ? parseFloat(String(item.quantity).replace(',', '.')) : null);
      // Loại bỏ số kg bất hợp lệ (NaN, Infinity, <= 0, siêu nhỏ < 0.01 như 7.5e-10 do lỗi Gemini, hoặc > 5000kg)
      // đồng thời làm gọn nhiễu dấu phẩy động kiểu 3.5200000000000005 -> 3.52
      if (qty != null && (!Number.isFinite(qty) || qty < 0.01 || qty > 5000)) {
        qty = null;
      } else if (qty != null) {
        qty = Math.round(qty * 1000) / 1000;
      }

      // QUY TẮC ĐẶC THÙ CHO KHÁCH CHỊ TUYẾT:
      // 1) Khi lấy thịt số lượng lớn > 10kg thì auto là chín
      // 2) Nếu không đọc tên thịt (hoặc tên thịt chung chung), thì auto là chín
      // 3) Khi gửi lại / trả hàng mà không đọc rõ tên thịt, mặc định là Thịt chín
      const isTuyetCustomer = Boolean(
        (customerNameToMatch && removeDiacritics(customerNameToMatch.toLowerCase()).includes('tuyet')) ||
        (matchedCustomer && removeDiacritics(matchedCustomer.name.toLowerCase()).includes('tuyet')) ||
        (cleanCustDetected && cleanCustDetected.includes('tuyet'))
      );

      const isLargeQtyForTuyet = isTuyetCustomer && qty != null && qty > 10;
      const isNoMeatNameForTuyet = isTuyetCustomer && (
        !cleanedRaw ||
        normalizedName === 'Thịt lẻ' ||
        normalizedName === 'Tiền hàng' ||
        normalizedName === '' ||
        !item.name ||
        ['thit', 'thit bo', 'thit le', 'mon le', 'thit thai'].includes(cleanLower)
      );

      if (isTuyetCustomer && (isLargeQtyForTuyet || isNoMeatNameForTuyet || isReturnOrder)) {
        normalizedName = 'Thịt chín';
      }

      // QUY TẮC ĐẶC THÙ CHO KHÁCH "794 LÁNG HẠ" / "THE INDUSTREE":
      // Khách hàng này hiện tại TUYỆT ĐỐI KHÔNG lấy "Bê ba chỉ" (chỉ lấy "Bê sữa", "Bắp bò", "Bê thăn", "Xg bò"...).
      // Nếu AI nhận diện ra món "Bê ba chỉ" hoặc có chữ "be ba chi" / "be", tự động chuẩn hóa sang "Bê sữa".
      const isIndustreeCustomer = Boolean(
        (customerNameToMatch && (
          removeDiacritics(customerNameToMatch.toLowerCase()).includes('794') ||
          removeDiacritics(customerNameToMatch.toLowerCase()).includes('industree')
        )) ||
        (matchedCustomer && (
          removeDiacritics(matchedCustomer.name.toLowerCase()).includes('794') ||
          removeDiacritics(matchedCustomer.name.toLowerCase()).includes('industree')
        )) ||
        (cleanCustDetected && (
          cleanCustDetected.includes('794') ||
          cleanCustDetected.includes('industree')
        ))
      );

      if (isIndustreeCustomer) {
        const itemClean = removeDiacritics(normalizedName.toLowerCase());
        if (
          itemClean === 'be ba chi' ||
          itemClean.includes('be ba chi') ||
          cleanLower === 'be ba chi' ||
          cleanLower === 'be' ||
          cleanLower === 'thit be'
        ) {
          normalizedName = 'Bê sữa';
        }
      }

      // QUY TẮC ĐẶC THÙ CHO CÁC CƠ SỞ THUỘC NHÓM TRƯỜNG HOÀNG:
      // Khi AI phân tích ra thịt vai (hoặc bị nhận nhầm sang "Lá vai") cho cơ sở trong nhóm Trường Hoàng,
      // mặc định LUÔN LUÔN chuẩn hóa thành "Lạc vai", không phải "Lá vai".
      const isTruongHoangCustomer = Boolean(
        (matchedCustomer?.portalLinkCustomers || []).some((plc) =>
          removeDiacritics((plc.portalLink?.name || '').toLowerCase()).includes('truong hoang')
        ) ||
        (matchedCustomer && removeDiacritics(matchedCustomer.name.toLowerCase()).includes('truong hoang')) ||
        (customerNameToMatch && removeDiacritics(customerNameToMatch.toLowerCase()).includes('truong hoang')) ||
        (cleanCustDetected && cleanCustDetected.includes('truong hoang'))
      );

      let forceLacVaiForTruongHoang = false;
      if (isTruongHoangCustomer) {
        const itemClean = removeDiacritics(normalizedName.toLowerCase());
        if (
          itemClean === 'la vai' ||
          itemClean === 'vai' ||
          itemClean === 'thit vai' ||
          itemClean === 'vai bo' ||
          itemClean === 'lac vai' ||
          itemClean.includes('la vai') ||
          ['vai', 'thit vai', 'vai bo', 'la vai', 'thit la vai', 'lac vai', 'thit lac vai'].includes(cleanLower)
        ) {
          normalizedName = 'Lạc vai';
          forceLacVaiForTruongHoang = true;
        }
      }

      const cleanItemName = removeDiacritics(normalizedName.toLowerCase());

      // So khớp với danh mục sản phẩm của chủ buôn (ưu tiên số 1 từ điển AI tự học, sau đó đến matchProductByName)
      let matchedProd = (!forceLacVaiForTruongHoang && learnedProductMatch && learnedProductMatch.product) ||
        matchProductByName(cleanItemName, products, customerPriceMap, productAiAliases, frequentProductIds);

      // Bổ trợ hành vi khách hàng (Mục 1 & Mục 2): Chỉ chạy khi logic chuẩn chưa khớp được sản phẩm (matchedProd === null)
      if (!matchedProd && !forceLacVaiForTruongHoang && matchedCustomerProfile) {
        try {
          const behaviorProdMatch =
            inferSignatureProductByBehavior(rawOriginal, qty, matchedCustomerProfile, products) ||
            resolveAmbiguousProductByBehavior(cleanedRaw || rawOriginal, matchedCustomerProfile, products);
          if (behaviorProdMatch?.product) {
            matchedProd = behaviorProdMatch.product;
            normalizedName = behaviorProdMatch.product.name;
            behaviorAppliedHints.push(behaviorProdMatch.reason);
          }
        } catch (behaviorProdErr) {
          console.warn('[AI_PARSER][BEHAVIOR] Lỗi giải mã món bằng hành vi:', behaviorProdErr?.message);
        }
      }

      const customPriceVal = matchedProd ? customerPriceMap.get(matchedProd.id) : null;

      // QUY TẮC BẢO VỆ ĐẶC BIỆT CHO XG BÒ (XƯƠNG BÒ):
      // Xương bò luôn bán số lượng lớn (>= 5kg) và LUÔN LÀ SỐ NGUYÊN (ví dụ: 5, 10, 12, 15, 17, 20...).
      // Không bao giờ bán lẻ dưới 5kg (không có 1.5kg, 1.7kg, 1.2kg).
      // Nét viết tay số 17, 15, 12, 10 thường có nét móc/gạch khiến AI nhận nhầm thành 1.7, 1.5, 1.2...
      const isSuonXg = cleanLower.includes('suon') || normalizedName === 'Sườn xg';
      const isXgBo = !isSuonXg && Boolean(
        normalizedName === 'Xg Bò' ||
        ['x', 'xg', 'xg bo', 'xuong', 'xuong bo'].includes(cleanLower) ||
        (cleanLower.length === 1 && cleanLower !== 's')
      );
      if (isXgBo && qty != null) {
        // 1. Kiểm tra đối chiếu với Thành tiền nếu hóa đơn có ghi cột Thành tiền (amount)
        let rawAmtForXg = item.amount != null ? parseFloat(item.amount) : null;
        if (rawAmtForXg != null && rawAmtForXg > 0 && rawAmtForXg < 10000) {
          rawAmtForXg = Math.round(rawAmtForXg * 1000); // 425 -> 425000
        }
        const effectiveUnitPrice = customPriceVal || (matchedProd?.defaultPrice ? parseFloat(matchedProd.defaultPrice) : null) || (item.price != null ? parseFloat(item.price) : null);

        let resolvedByAmount = false;
        if (rawAmtForXg != null && rawAmtForXg > 0 && effectiveUnitPrice != null && effectiveUnitPrice > 0) {
          const calcQty = rawAmtForXg / effectiveUnitPrice;
          // Nếu thành tiền chia đơn giá ra số nguyên (hoặc xấp xỉ số nguyên) và >= 5kg (ví dụ 425.000 / 25.000 = 17)
          if (calcQty >= 5 && Math.abs(calcQty - Math.round(calcQty)) < 0.15) {
            qty = Math.round(calcQty);
            resolvedByAmount = true;
          }
        }

        if (!resolvedByAmount) {
          // 2. Nếu AI đọc nhầm các số hàng chục (10 - 49) thành số thập phân có dấu chấm/phẩy:
          if (qty < 5) {
            if (qty >= 1 && qty < 5) {
              qty = Math.round(qty * 10); // 1.7 -> 17, 1.5 -> 15, 1.2 -> 12, 1 -> 10, 2 -> 20...
            }
          }
          // Xương bò luôn là số nguyên (integer)
          if (qty != null) {
            qty = Math.round(qty);
          }
        }
      }

      let price = item.price != null ? parseFloat(item.price) : null;
      let amount = item.amount != null ? parseFloat(item.amount) : null;

      // XỬ LÝ RIÊNG CHO HÓA ĐƠN ẢNH (ĐƠN NỢ NHANH):
      // Nếu số ở ô số lượng là số nguyên hàng trăm (>= 100, ví dụ 959, 836, 341) không có dấu phẩy:
      // ĐÂY LÀ TIỀN (NGHÌN ĐỒNG), KHÔNG PHẢI SỐ CÂN!
      if (!isVideo) {
        if (qty != null && !isNaN(qty) && qty >= 100 && (amount == null || amount === 0)) {
          amount = qty < 10000 ? Math.round(qty * 1000) : Math.round(qty);
          if (price == null || price < 1000) {
            price = amount;
          }
          qty = null; // Đơn nợ nhanh, chỉ quét số tiền, không có số cân
        } else if (amount != null && amount > 0 && amount < 10000) {
          amount = Math.round(amount * 1000);
          if (price != null && price < 10000) {
            price = Math.round(price * 1000);
          }
        }
      }

      // Ưu tiên giá riêng của khách hàng cao nhất (bảo toàn theo nguyên tắc Custom Price Integrity)
      const isQuickDebtItem = !normalizedName || normalizedName === 'Tiền hàng' || normalizedName === 'Thịt lẻ';

      if (customPriceVal != null && (!isQuickDebtItem || (qty != null && qty > 0))) {
        // Khách hàng có giá riêng cho món này: Bắt buộc áp giá riêng và tính lại thành tiền
        price = customPriceVal;
        if (qty != null && qty > 0) {
          amount = Math.round(price * qty);
        }
      } else if (amount != null && amount > 0) {
        // Đơn nợ nhanh tiền hàng hoặc hóa đơn đã có số tiền chốt
        if (price == null) {
          price = (qty != null && qty > 0) ? Math.round(amount / qty) : amount;
        }
      } else if (price == null && amount != null && qty != null && qty > 0) {
        price = Math.round(amount / qty);
      } else if (amount == null && price != null && qty != null && qty > 0) {
        amount = Math.round(price * qty);
      } else if (price == null && matchedProd && matchedProd.defaultPrice) {
        price = parseFloat(matchedProd.defaultPrice);
        if (amount == null && qty != null && qty > 0) {
          amount = Math.round(price * qty);
        }
      }

      return {
        submissionId,
        rawName: normalizedName,
        matchedProductId: matchedProd ? matchedProd.id : null,
        quantity: qty,
        price: price,
        amount: amount,
        // Gán thời gian tuần tự tăng dần để bảo toàn đúng thứ tự các dòng món thịt từ trên xuống dưới trên hóa đơn gốc
        createdAt: new Date(baseItemTime + index * 50),
        updatedAt: new Date(baseItemTime + index * 50),
      };
    });

    if (itemsToCreate.length === 0) {
      itemsToCreate.push({
        submissionId,
        rawName: '',
        matchedProductId: null,
        quantity: null,
        price: null,
        amount: null,
        createdAt: new Date(baseItemTime),
        updatedAt: new Date(baseItemTime),
      });
    }

    await prisma.staffSubmissionItem.createMany({
      data: itemsToCreate,
    });

    // Bổ trợ hành vi khách hàng (Mục 4 & Mục 5): Phát hiện lệch số cân/tổng tiền & gắn nhãn khách nhập nhanh (chỉ đọc, không sửa số liệu)
    try {
      const anomalyReport = detectBehaviorAnomalies(matchedCustomerProfile, itemsToCreate);
      if (parsedJson && typeof parsedJson === 'object') {
        parsedJson._behaviorInsights = {
          customerId: matchedCustomerId || null,
          preferredMode: anomalyReport.preferredMode,
          isQuickModeCustomer: anomalyReport.isQuickModeCustomer,
          hasWarnings: anomalyReport.hasWarnings,
          appliedHints: behaviorAppliedHints,
          warnings: anomalyReport.warnings,
        };
      }
    } catch (behaviorInsightErr) {
      console.warn('[AI_PARSER][BEHAVIOR] Lỗi tạo cảnh báo hành vi:', behaviorInsightErr?.message);
    }

    // 9. Cập nhật trạng thái hoàn thành phân tích
    const updated = await prisma.staffSubmission.update({
      where: { id: submissionId },
      data: {
        status: 'READY_FOR_REVIEW',
        date: submissionDate,
        detectedCustomerName: cleanDetectedCustomerName || detectedCustomerName,
        matchedCustomerId,
        note: submissionNote,
        hasSignature: typeof parsedJson.has_signature === 'boolean' ? parsedJson.has_signature : null,
        rawAiResponse: JSON.stringify(parsedJson),
        aiError: aiErrorMsg,
      },
      include: {
        items: {
          orderBy: { createdAt: 'asc' },
        },
        matchedCustomer: { select: { id: true, name: true, phone: true, requireSignature: true } },
      },
    });

    // Bắn realtime thông báo cho chủ buôn
    emitWorkspaceEvent(userId, 'STAFF_SUBMISSION_READY', updated);

    return updated;
  } catch (error) {
    console.error(`[AI_PARSER ERROR] Lỗi phân tích submissionId ${submissionId}:`, error);

    // Đảm bảo luôn có ít nhất 1 dòng trường nhập liệu cho chủ buôn
    try {
      const existingItemsCount = await prisma.staffSubmissionItem.count({ where: { submissionId } });
      if (existingItemsCount === 0) {
        await prisma.staffSubmissionItem.create({
          data: {
            submissionId,
            rawName: '',
            matchedProductId: null,
            quantity: null,
            price: null,
            amount: null,
          },
        });
      }
    } catch (e) { }

    // Dù lỗi AI, vẫn chuyển sang READY_FOR_REVIEW để chủ buôn tự xem ảnh và nhập tay
    await prisma.staffSubmission.update({
      where: { id: submissionId },
      data: {
        status: 'READY_FOR_REVIEW',
        aiError: error.message || 'Lỗi không xác định khi gọi AI',
      },
    });

    emitWorkspaceEvent(userId, 'STAFF_SUBMISSION_FAILED', {
      id: submissionId,
      error: error.message,
    });
  }
};

module.exports = {
  isCustomerNameContradictory,
  calculateCustomerMatchScore,
  parseStaffSubmission,
  matchProductByName,
  normalizeCustomerAliasText,
  isPoisonedCustomerAlias,
  isPoisonedProductAlias,
  matchCustomerFromAiAliases,
  learnCustomerAiAlias,
  normalizeProductAliasText,
  matchProductFromAiAliases,
  learnProductAiAlias,
  learnProductAiAliasesBatch,
  collapseAiHallucinationLoop,
};

