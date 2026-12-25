// meat-management-be/src/utils/preParsedSubmissionHelper.js
// Bộ hàm thuần (không import Prisma/DB) chuẩn hóa kết quả phân tích hóa đơn sẵn từ AI cục bộ
// trước khi đưa vào nhánh tái sử dụng rawAiResponse (0đ Gemini API) của aiInvoiceParser.

const {
  STATIC_IMAGE_INVOICE_RULES,
  STATIC_VIDEO_INVOICE_RULES,
  formatDeterministicSortedList,
} = require('./aiInvoicePromptHelper');

/**
 * Chuyển giá trị số hoặc chuỗi số kiểu Việt Nam (VD: "5,56", "10.433.050") sang Number hợp lệ hoặc null
 */
const toFiniteNumberOrNull = (val) => {
  if (val === null || val === undefined || val === '') return null;
  if (typeof val === 'number') {
    return Number.isFinite(val) ? val : null;
  }
  const raw = String(val).trim();
  if (!raw) return null;
  // Chỉ chuyển dấu phẩy thập phân sang dấu chấm nếu là dạng số thập phân đơn giản (VD: "5,56")
  const normalized = /^\d+,\d+$/.test(raw) ? raw.replace(',', '.') : raw.replace(/\s+/g, '');
  const parsed = Number(normalized);
  return Number.isFinite(parsed) ? parsed : null;
};

/**
 * Chuẩn hóa chặt chẽ object kết quả phân tích sẵn (preParsedResult) về đúng schema whitelisted
 * mà parseStaffSubmission đọc từ rawAiResponse:
 * - Loại bỏ toàn bộ trường phụ (needs_review, review_reason, confidence, reasoning...) để tránh
 *   vô tình kích hoạt importRegex / returnRegex khi parseStaffSubmission quét chuỗi rawAiResponse.
 * - Với đơn bán bình thường (không trả hàng, không nhập hàng, hóa đơn hợp lệ), ép note = null
 *   để đảm bảo không bị nhận nhầm thành đơn nhập/trả bởi chữ mô tả tự do.
 */
const normalizePreParsedInvoicePayload = (rawInput, { fileType = 'IMAGE' } = {}) => {
  const isVideo = String(fileType || 'IMAGE').toUpperCase() === 'VIDEO';
  let source = rawInput;

  if (typeof source === 'string') {
    const trimmed = source.trim().replace(/^```(?:json)?\s*/i, '').replace(/\s*```$/i, '');
    if (!trimmed) {
      throw new Error('preParsedResult không được để chuỗi rỗng.');
    }
    try {
      source = JSON.parse(trimmed);
    } catch (err) {
      throw new Error(`preParsedResult không phải JSON hợp lệ: ${err.message}`);
    }
  }

  if (!source || typeof source !== 'object' || Array.isArray(source)) {
    throw new Error('preParsedResult bắt buộc phải là object JSON hợp lệ.');
  }

  const isValidInvoice = isVideo ? true : source.is_valid_invoice !== false;
  const isImport = isValidInvoice && source.is_import === true;
  const isReturn = isValidInvoice && !isImport && source.is_return === true;
  const isQuickDebt = isValidInvoice && source.is_quick_debt === true;

  const customerName =
    typeof source.customer_name === 'string' && source.customer_name.trim().length > 0
      ? source.customer_name.trim()
      : null;

  const invoiceDate =
    typeof source.invoice_date === 'string' && source.invoice_date.trim().length > 0
      ? source.invoice_date.trim()
      : null;

  const hasSignature =
    typeof source.has_signature === 'boolean' ? source.has_signature : null;

  // Chuẩn hóa danh sách số tiền con cho đơn nợ nhanh (nếu có)
  let subAmounts = null;
  if (Array.isArray(source.sub_amounts)) {
    const cleanedSubAmounts = source.sub_amounts
      .map(toFiniteNumberOrNull)
      .filter((n) => n !== null && n > 0);
    if (cleanedSubAmounts.length > 0) {
      subAmounts = cleanedSubAmounts;
    }
  }

  // Chuẩn hóa danh sách món thịt theo đúng thứ tự trên xuống dưới
  const rawItems = Array.isArray(source.items) ? source.items : [];
  const items = [];
  for (const item of rawItems) {
    if (!item || typeof item !== 'object') continue;
    const name = typeof item.name === 'string' ? item.name.trim() : '';
    const quantity = toFiniteNumberOrNull(item.quantity);
    const price = toFiniteNumberOrNull(item.price);
    const amount = toFiniteNumberOrNull(item.amount);
    // Bỏ qua dòng hoàn toàn rỗng không có tên, không có số kg và không có tiền
    if (!name && quantity === null && price === null && amount === null) continue;
    items.push({
      name: name || (isQuickDebt ? 'Tiền hàng' : 'Thịt lẻ'),
      quantity,
      price,
      amount,
    });
  }

  // Chỉ giữ note cho các tình huống đặc biệt (không phải hóa đơn / trả hàng / nhập hàng)
  // Đơn bán thường để note = null để không làm nhiễu importRegex / returnRegex ở hậu xử lý
  let note = null;
  if (!isValidInvoice) {
    note =
      typeof source.note === 'string' && source.note.trim().length > 0
        ? source.note.trim()
        : 'Ảnh không có bố cục hóa đơn bán hàng (giấy nháp/mặt sau)';
  } else if (isImport) {
    note = 'Nhập hàng';
  } else if (isReturn) {
    const rawNote = typeof source.note === 'string' ? source.note.trim() : '';
    note = /nhập\s*hàng|nhap\s*hang/i.test(rawNote) ? 'NHẬP HÀNG' : '[Trả lại hàng]';
  }

  const normalized = {
    is_valid_invoice: isValidInvoice,
    customer_name: customerName,
    invoice_date: invoiceDate,
    is_return: isReturn,
    is_import: isImport,
    has_signature: hasSignature,
    note,
    is_quick_debt: isQuickDebt || Boolean(subAmounts && subAmounts.length > 0),
    ...(subAmounts ? { sub_amounts: subAmounts } : {}),
    items: isValidInvoice ? items : [],
  };

  return {
    normalized,
    serializedJson: JSON.stringify(normalized),
  };
};

/**
 * Đóng gói ngữ cảnh danh bạ & từ điển gọn nhẹ phục vụ AI đọc cục bộ (0đ Gemini API)
 */
const buildAiParseContextPayload = ({
  customers = [],
  products = [],
  suppliers = [],
  safeCustomerAliases = [],
  safeProductAliases = [],
  includeRules = false,
} = {}) => {
  const customerMap = new Map(customers.map((c) => [c.id, c]));
  const productMap = new Map(products.map((p) => [p.id, p]));

  const customerAliasPairs = safeCustomerAliases
    .map((a) => {
      const cust = customerMap.get(a.customerId);
      if (!a?.rawAlias || !cust) return null;
      return { rawAlias: a.rawAlias, targetName: cust.name };
    })
    .filter(Boolean);

  const productAliasPairs = safeProductAliases
    .map((a) => {
      const prod = productMap.get(a.productId);
      if (!a?.rawAlias || !prod) return null;
      return { rawAlias: a.rawAlias, targetName: prod.name };
    })
    .filter(Boolean);

  return {
    generatedAt: new Date().toISOString(),
    counts: {
      customers: customers.length,
      suppliers: suppliers.length,
      products: products.length,
      customerAliases: customerAliasPairs.length,
      productAliases: productAliasPairs.length,
    },
    customerNames: formatDeterministicSortedList(customers.map((c) => c.name), ', '),
    supplierNames: formatDeterministicSortedList(suppliers.map((s) => s.name), ', '),
    productNames: formatDeterministicSortedList(products.map((p) => p.name), ', '),
    learnedCustomerAliases: formatDeterministicSortedList(
      customerAliasPairs.map((p) => `"${p.rawAlias}" => "${p.targetName}"`),
      '; '
    ),
    learnedProductAliases: formatDeterministicSortedList(
      productAliasPairs.map((p) => `"${p.rawAlias}" => "${p.targetName}"`),
      '; '
    ),
    ...(includeRules
      ? {
          rules: {
            image: STATIC_IMAGE_INVOICE_RULES,
            video: STATIC_VIDEO_INVOICE_RULES,
          },
        }
      : {}),
  };
};

module.exports = {
  toFiniteNumberOrNull,
  normalizePreParsedInvoicePayload,
  buildAiParseContextPayload,
};
