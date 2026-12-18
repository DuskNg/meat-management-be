// meat-management-be/src/controllers/transaction.js
const prisma = require('../utils/db');
const { BadRequestError, NotFoundError, ForbiddenError } = require('../utils/errors');
const { logActivity } = require('../utils/activityLogger');
const { emitWorkspaceEvent } = require('../utils/socket');
const { isCloudStorageConfigured, uploadToCloudStorage, deleteFromCloudStorage } = require('../utils/cloudStorage');
const { autoDeductPreviousOrderIfEnabled } = require('../services/autoDeductOrderService');

// Helper gửi socket event thông báo giao dịch / nợ khách hàng thay đổi
const notifyCustomerUpdate = (userId, action, payload = {}) => {
  emitWorkspaceEvent(userId, 'CUSTOMER_UPDATED', {
    action,
    userId,
    timestamp: new Date().toISOString(),
    ...payload,
  });
};


// 1. Tạo đơn hàng ghi nợ mới (Transaction)
const createTransaction = async (req, res, next) => {
  try {
    const userId = req.effectiveUserId;
    const { customerId, date, note, items, source, isBatch, profitPercent, priceChangeReason, updateCustomPrice } = req.body;

    if (!customerId) {
      throw new BadRequestError('Mã khách hàng là bắt buộc.');
    }

    if (!items || !Array.isArray(items) || items.length === 0) {
      throw new BadRequestError('Đơn hàng phải có ít nhất một dòng mặt hàng.');
    }

    // Kiểm tra khách hàng có tồn tại và thuộc chủ buôn này không
    const customer = await prisma.customer.findFirst({
      where: { id: customerId, userId, isActive: true },
    });

    if (!customer) {
      throw new NotFoundError('Không tìm thấy khách hàng hoặc khách hàng đã bị xóa.');
    }

    // Lấy danh mục sản phẩm đầy đủ của chủ buôn này (dùng chung cho cả xác thực ID và so khớp khi sửa tên)
    const allUserProducts = await prisma.product.findMany({
      where: { userId, isActive: true },
    });
    const productMap = new Map(allUserProducts.map((p) => [p.id, p]));

    // Kiểm tra tính hợp lệ và tính tổng tiền, tổng vốn, tổng lãi của từng dòng mặt hàng
    let calculatedTotal = 0;
    let calculatedTotalCost = 0;
    let calculatedTotalProfit = 0;
    const formattedItems = [];

    for (const item of items) {
      const { productId, productName, quantity: reqQuantity, price: reqPrice, costPrice: reqCostPrice } = item;

      if (reqQuantity === undefined || reqPrice === undefined) {
        throw new BadRequestError('Mỗi dòng mặt hàng phải chứa thông tin số lượng và giá bán.');
      }

      let finalProductId = productId;
      const isQuickDebtItem = Boolean(
        req.body.isQuickDebt ||
        item.isQuickDebt ||
        (req.body.note === 'Ghi nợ nhanh' && !productId && Number(item.quantity) === 1)
      );

      // Nếu là đơn nợ nhanh, luôn giữ nguyên sản phẩm ảo "Tiền hàng", tuyệt đối không tạo loại thịt mới từ text mô tả
      if (isQuickDebtItem) {
        let tienHangProd = allUserProducts.find(
          (p) => p.name.toLowerCase().replace(/\s+/g, '') === 'tiềnhàng'
        );
        if (!tienHangProd) {
          tienHangProd = await prisma.product.create({
            data: {
              userId,
              createdBy: req.user.id,
              name: 'Tiền hàng',
              defaultPrice: 0,
              costPrice: 0,
              unit: 'kg',
            },
          });
          allUserProducts.push(tienHangProd);
          productMap.set(tienHangProd.id, tienHangProd);
        }
        finalProductId = tienHangProd.id;
      } else if (productName && productName.trim()) {
        const trimmedName = productName.trim();
        const normScanned = trimmedName.toLowerCase().replace(/\s+/g, '');

        // Kiểm tra xem tên mới có trùng khớp với sản phẩm hiện tại của productId hay không
        const currentProd = productId ? productMap.get(productId) : null;
        const currentProdNameNorm = currentProd ? currentProd.name.toLowerCase().replace(/\s+/g, '') : '';

        if (!currentProd || currentProdNameNorm !== normScanned) {
          // Người dùng đã sửa hoặc nhập tên sản phẩm mới! Tìm sản phẩm tương ứng trong danh sách của chủ buôn
          let matchedProduct = allUserProducts.find(
            (p) => p.name.toLowerCase().replace(/\s+/g, '') === normScanned
          );

          if (!matchedProduct) {
            // Tạo sản phẩm mới với đúng tên người dùng nhập để lưu lại chính xác
            matchedProduct = await prisma.product.create({
              data: {
                userId,
                createdBy: req.user.id,
                name: trimmedName,
                defaultPrice: parseFloat(reqPrice) || 0,
                costPrice: reqCostPrice !== undefined ? parseFloat(reqCostPrice) : 0,
                unit: 'kg',
              },
            });
            allUserProducts.push(matchedProduct);
            productMap.set(matchedProduct.id, matchedProduct);
          }
          finalProductId = matchedProduct.id;
        }
      }

      if (!finalProductId) {
        throw new BadRequestError('Không thể xác định hoặc tạo mới sản phẩm cho dòng mặt hàng này.');
      }

      // Xác thực lại sản phẩm
      let product = productMap.get(finalProductId);
      if (!product) {
        product = allUserProducts.find((p) => p.id === finalProductId);
      }

      if (!product) {
        throw new NotFoundError(`Sản phẩm thịt không tồn tại hoặc đã bị ẩn.`);
      }

      const quantity = parseFloat(reqQuantity);
      const price = parseFloat(reqPrice);
      const costPrice = reqCostPrice !== undefined ? parseFloat(reqCostPrice) : (parseFloat(product.costPrice) || 0);

      if (quantity <= 0 || price < 0) {
        throw new BadRequestError('Số lượng thịt phải lớn hơn 0 và đơn giá không được âm.');
      }

      const amount = Math.round(quantity * price);
      const itemCost = Math.round(quantity * costPrice);
      const itemProfit = amount - itemCost;

      calculatedTotal += amount;
      calculatedTotalCost += itemCost;
      calculatedTotalProfit += itemProfit;

      formattedItems.push({
        productId: finalProductId,
        quantity,
        price,
        costPrice,
        amount,
        profit: itemProfit,
      });
    }

    // Xử lý % lợi nhuận nếu người dùng nhập riêng (áp dụng cho nợ nhanh)
    let finalProfitPercent = profitPercent !== undefined && profitPercent !== null && profitPercent !== '' ? parseFloat(profitPercent) : null;
    let finalTotalCost = calculatedTotalCost;
    let finalTotalProfit = calculatedTotalProfit;

    if (finalProfitPercent !== null && !isNaN(finalProfitPercent)) {
      finalTotalProfit = Math.round(calculatedTotal * (finalProfitPercent / 100));
      finalTotalCost = calculatedTotal - finalTotalProfit;
      if (formattedItems.length === 1) {
        formattedItems[0].profit = finalTotalProfit;
        formattedItems[0].costPrice = Math.round(finalTotalCost / formattedItems[0].quantity);
      }
    }

    // Thực hiện lưu giao dịch và các chi tiết dòng vào database sử dụng Prisma Transaction
    const newTransaction = await prisma.$transaction(async (tx) => {
      const transaction = await tx.transaction.create({
        data: {
          userId,
          createdBy: req.user.id,
          customerId,
          date: date ? new Date(date) : new Date(),
          note: note || null,
          totalAmount: calculatedTotal,
          profitPercent: finalProfitPercent,
          totalCost: finalTotalCost,
          totalProfit: finalTotalProfit,
          items: {
            create: formattedItems,
          },
        },
        include: {
          items: {
            include: {
              product: {
                select: {
                  name: true,
                  unit: true,
                },
              },
            },
          },
        },
      });

      // Cập nhật hoặc lưu mới đơn giá thịt của loại thịt này cho khách hàng này nếu được phép (mặc định true, nếu updateCustomPrice === false thì chỉ áp dụng cho lần nợ này)
      // Tuyệt đối KHÔNG lưu "Tiền hàng" / "Trả hàng nhanh" vào bảng giá riêng CustomerProductPrice
      if (updateCustomPrice !== false) {
        const isQuickItemName = (name) => {
          const n = (name || '').trim().toLowerCase();
          return n === 'tiền hàng' || n.startsWith('tiền') || n === 'trả hàng nhanh' || n === 'ghi nợ nhanh';
        };
        const quickProductIds = new Set(
          (transaction.items || [])
            .filter((it) => isQuickItemName(it.product?.name))
            .map((it) => it.productId)
        );
        const uniquePriceByProduct = new Map();
        for (const item of formattedItems) {
          if (!quickProductIds.has(item.productId)) {
            uniquePriceByProduct.set(item.productId, item);
          }
        }
        const targetProductIds = Array.from(uniquePriceByProduct.keys());
        const existingCustomPrices = targetProductIds.length > 0
          ? await tx.customerProductPrice.findMany({
              where: { customerId, productId: { in: targetProductIds } },
              select: { productId: true, price: true },
            })
          : [];
        const existingCppMap = new Map(existingCustomPrices.map((cp) => [cp.productId, Number(cp.price)]));

        await Promise.all(
          Array.from(uniquePriceByProduct.values())
            .filter((item) => {
              // Nếu món này ĐÃ có giá riêng bằng đúng đơn giá đang lưu -> giữ nguyên bản ghi cũ (không ghi đè changeReason/updatedAt)
              if (existingCppMap.has(item.productId)) {
                return Math.abs(existingCppMap.get(item.productId) - Number(item.price)) > 0.01;
              }
              return true;
            })
            .map((item) =>
              tx.customerProductPrice.upsert({
                where: {
                  customerId_productId: {
                    customerId,
                    productId: item.productId,
                  },
                },
                update: {
                  price: item.price,
                  ...(priceChangeReason !== undefined ? { changeReason: priceChangeReason?.trim() || null } : {}),
                },
                create: {
                  customerId,
                  productId: item.productId,
                  price: item.price,
                  changeReason: priceChangeReason?.trim() || null,
                },
              })
            )
        );
      }

      // Tự động tạo phiếu trừ đúng tiền của 1 đơn gần nhất thuộc ngày trước (nếu khách bật tùy chọn gộp đơn cũ)
      await autoDeductPreviousOrderIfEnabled(tx, {
        userId,
        createdBy: req.user.id,
        customerId,
        newTransactionId: transaction.id,
        newTransactionDate: transaction.date,
      });

      // Tự động gắn các ảnh hóa đơn chưa được liên kết của khách này trong cùng ngày vào đơn nợ vừa tạo
      // (CHỈ gắn các ảnh hóa đơn đơn nợ chưa liên kết, TUYỆT ĐỐI KHÔNG gắn ảnh/video trả hàng của Payment có tag [paymentId:])
      try {
        const txDateVN = new Date(transaction.date.getTime() + 7 * 60 * 60 * 1000);
        const startDayUTC = new Date(Date.UTC(txDateVN.getUTCFullYear(), txDateVN.getUTCMonth(), txDateVN.getUTCDate(), 0, 0, 0, 0) - 7 * 60 * 60 * 1000);
        const endDayUTC = new Date(Date.UTC(txDateVN.getUTCFullYear(), txDateVN.getUTCMonth(), txDateVN.getUTCDate(), 23, 59, 59, 999) - 7 * 60 * 60 * 1000);

        await tx.transactionInvoice.updateMany({
          where: {
            userId,
            customerId,
            transactionId: null,
            date: { gte: startDayUTC, lte: endDayUTC },
            OR: [
              { note: null },
              { NOT: { note: { contains: '[paymentId:' } } },
            ],
          },
          data: {
            transactionId: transaction.id,
          },
        });
      } catch (_) {}

      return transaction;
    });

    let methodTag = '[Ghi nợ thủ công]';
    if (source === 'BATCH_QUICK') {
      methodTag = '[Nhập nợ hàng loạt - Nợ nhanh]';
    } else if (source === 'BATCH_DETAIL') {
      methodTag = '[Nhập nợ hàng loạt - Nợ chi tiết]';
    } else if (isBatch || (note && note.toLowerCase().includes('hàng loạt'))) {
      methodTag = '[Nhập nợ hàng loạt]';
    } else if (source === 'SCAN_AI' || (note && note.toLowerCase().includes('tích kê'))) {
      methodTag = '[Chụp ảnh tích kê AI]';
    } else if (source === 'VOICE_AI' || (note && note.toLowerCase().includes('giọng nói'))) {
      methodTag = '[Giọng nói AI]';
    }

    const transDate = date ? new Date(date) : new Date();
    const dateStr = new Intl.DateTimeFormat('vi-VN', { timeZone: 'Asia/Ho_Chi_Minh' }).format(transDate);

    void logActivity(
      userId,
      'CREATE_TRANSACTION',
      `${methodTag} Ghi nợ đơn hàng ngày ${dateStr} cho khách ${customer.name}: Tổng tiền ${calculatedTotal.toLocaleString('vi-VN')}đ`
    );
    notifyCustomerUpdate(userId, 'CREATE_TRANSACTION', { customerId, transactionId: newTransaction.id });

    res.status(201).json({
      success: true,
      data: newTransaction,
    });
  } catch (error) {
    next(error);
  }
};

// 2. Lấy danh sách hóa đơn giao dịch (có thể lọc theo khách hàng, người tạo, ngày hôm nay hoặc ngày cụ thể)
const getTransactions = async (req, res, next) => {
  try {
    const userId = req.effectiveUserId;
    const { customerId, createdBy, todayOnly, date, month } = req.query;

    const whereClause = { userId };
    if (customerId) {
      whereClause.customerId = customerId;
    }

    // Lọc theo người tạo đơn (dùng cho nhân viên xem đơn của mình)
    if (createdBy) {
      whereClause.createdBy = createdBy;
    }

    // Lọc theo ngày cụ thể hoặc tháng cụ thể (dùng chỉ mục date để tối ưu hóa 100x tốc độ)
    if (date) {
      const parts = date.includes('/') ? date.split('/') : date.split('-');
      if (parts.length === 3) {
        const isSlash = date.includes('/');
        const year = parseInt(isSlash ? parts[2] : parts[0], 10);
        const monthVal = parseInt(parts[1], 10) - 1;
        const dayVal = parseInt(isSlash ? parts[0] : parts[2], 10);

        const startUTC = new Date(Date.UTC(year, monthVal, dayVal, 0, 0, 0, 0) - 7 * 60 * 60 * 1000);
        const endUTC = new Date(Date.UTC(year, monthVal, dayVal, 23, 59, 59, 999) - 7 * 60 * 60 * 1000);
        whereClause.date = { gte: startUTC, lte: endUTC };
      }
    } else if (month) {
      const parts = month.split('/');
      if (parts.length === 2) {
        const m = parseInt(parts[0], 10) - 1;
        const y = parseInt(parts[1], 10);
        const startUTC = new Date(Date.UTC(y, m, 1, 0, 0, 0, 0) - 7 * 60 * 60 * 1000);
        const endUTC = new Date(Date.UTC(y, m + 1, 0, 23, 59, 59, 999) - 7 * 60 * 60 * 1000);
        whereClause.date = { gte: startUTC, lte: endUTC };
      }
    } else if (todayOnly === 'true') {
      const now = new Date();
      const nowVN = new Date(now.getTime() + 7 * 60 * 60 * 1000);
      const year = nowVN.getUTCFullYear();
      const monthVal = nowVN.getUTCMonth();
      const dateVal = nowVN.getUTCDate();

      const startUTC = new Date(Date.UTC(year, monthVal, dateVal, 0, 0, 0, 0) - 7 * 60 * 60 * 1000);
      const endUTC = new Date(Date.UTC(year, monthVal, dateVal, 23, 59, 59, 999) - 7 * 60 * 60 * 1000);
      whereClause.date = { gte: startUTC, lte: endUTC };
    }

    // Chống tràn RAM Render: nếu không lọc theo khách/ngày/tháng/hôm nay (và không yêu cầu all=true), giới hạn tối đa 500 đơn gần nhất
    const hasNarrowFilter = Boolean(customerId || createdBy || date || month || todayOnly === 'true');
    const parsedLimit = parseInt(req.query.limit, 10);
    const takeLimit = Number.isFinite(parsedLimit) && parsedLimit > 0
      ? Math.min(parsedLimit, 2000)
      : (!hasNarrowFilter && req.query.all !== 'true' ? 500 : undefined);

    const transactions = await prisma.transaction.findMany({
      where: whereClause,
      ...(takeLimit ? { take: takeLimit } : {}),
      include: {
        customer: {
          select: {
            name: true,
            phone: true,
          },
        },
        items: {
          include: {
            product: {
              select: {
                name: true,
                unit: true,
                defaultPrice: true,
                costPrice: true,
              },
            },
          },
        },
        invoices: {
          where: {
            OR: [
              { note: null },
              { NOT: { note: { contains: '[paymentId:' } } },
            ],
          },
        }, // Bao gồm danh sách ảnh hóa đơn đính kèm đơn nợ (loại trừ video/ảnh trả hàng)
      },
      orderBy: {
        date: 'desc', // Đơn hàng mới nhất hiển thị lên đầu
      },
    });

    // Tự động tính toán fallback lợi nhuận cho các đơn cũ hoặc khi chủ buôn vừa cập nhật giá nhập thịt
    const enrichedTransactions = transactions.map((t) => {
      let totalCost = parseFloat(t.totalCost || 0);
      let totalProfit = parseFloat(t.totalProfit || 0);

      const items = (t.items || []).map((item) => {
        const itemCostNum = parseFloat(item.costPrice || 0);
        const prodCostNum = parseFloat(item.product?.costPrice || 0);
        const costPrice = itemCostNum > 0 ? itemCostNum : prodCostNum;

        const qty = parseFloat(item.quantity || 0);
        const price = parseFloat(item.price || 0);
        const amount = item.amount !== null && item.amount !== undefined ? parseFloat(item.amount) : Math.round(qty * price);
        
        let profit = parseFloat(item.profit || 0);
        if (profit === 0 && costPrice > 0) {
          profit = Math.round(amount - (qty * costPrice));
        }

        return {
          ...item,
          costPrice,
          profit,
        };
      });

      if (totalProfit === 0) {
        const computedItemsProfit = items.reduce((sum, it) => sum + (parseFloat(it.profit) || 0), 0);
        const computedItemsCost = items.reduce((sum, it) => sum + ((parseFloat(it.quantity) || 0) * (parseFloat(it.costPrice) || 0)), 0);
        if (computedItemsProfit > 0) {
          totalProfit = computedItemsProfit;
          totalCost = computedItemsCost;
        }
      }

      return {
        ...t,
        totalCost,
        totalProfit,
        items,
      };
    });

    res.status(200).json({
      success: true,
      data: enrichedTransactions,
    });
  } catch (error) {
    next(error);
  }
};

// 3. Cập nhật thông tin đơn ghi nợ (thay toàn bộ items, ngày, ghi chú)
const updateTransaction = async (req, res, next) => {
  try {
    const userId = req.effectiveUserId;
    const { id } = req.params;
    const { date, note, items, profitPercent, priceChangeReason, updateCustomPrice } = req.body;

    if (!items || !Array.isArray(items) || items.length === 0) {
      throw new BadRequestError('Đơn hàng phải có ít nhất một dòng mặt hàng.');
    }

    // Kiểm tra đơn hàng có tồn tại và thuộc quyền quản lý của chủ buôn này không
    const existingTransaction = await prisma.transaction.findFirst({
      where: {
        id,
        userId,
      },
      include: {
        customer: { select: { id: true, name: true } },
        items: {
          include: {
            product: { select: { name: true, unit: true } },
          },
        },
      },
    });

    if (!existingTransaction) {
      throw new NotFoundError('Không tìm thấy đơn hàng hoặc bạn không có quyền chỉnh sửa.');
    }

    // Lấy danh mục sản phẩm đầy đủ của chủ buôn này (dùng chung cho cả xác thực ID và so khớp khi sửa tên)
    const allUserProducts = await prisma.product.findMany({
      where: { userId, isActive: true },
    });
    const productMap = new Map(allUserProducts.map((p) => [p.id, p]));

    let calculatedTotal = 0;
    let calculatedTotalCost = 0;
    let calculatedTotalProfit = 0;
    const formattedItems = [];

    for (const item of items) {
      const { productId, productName, quantity: reqQuantity, price: reqPrice, costPrice: reqCostPrice } = item;

      if (reqQuantity === undefined || reqPrice === undefined) {
        throw new BadRequestError('Mỗi dòng mặt hàng phải chứa thông tin số lượng và giá bán.');
      }

      let finalProductId = productId;
      const isQuickDebtItem = Boolean(
        req.body.isQuickDebt ||
        item.isQuickDebt ||
        (req.body.note === 'Ghi nợ nhanh' && !productId && Number(item.quantity) === 1)
      );

      // Nếu là đơn nợ nhanh, luôn giữ nguyên sản phẩm ảo "Tiền hàng", tuyệt đối không tạo loại thịt mới từ text mô tả
      if (isQuickDebtItem) {
        let tienHangProd = allUserProducts.find(
          (p) => p.name.toLowerCase().replace(/\s+/g, '') === 'tiềnhàng'
        );
        if (!tienHangProd) {
          tienHangProd = await prisma.product.create({
            data: {
              userId,
              createdBy: req.user.id,
              name: 'Tiền hàng',
              defaultPrice: 0,
              costPrice: 0,
              unit: 'kg',
            },
          });
          allUserProducts.push(tienHangProd);
          productMap.set(tienHangProd.id, tienHangProd);
        }
        finalProductId = tienHangProd.id;
      } else if (productName && productName.trim()) {
        const trimmedName = productName.trim();
        const normScanned = trimmedName.toLowerCase().replace(/\s+/g, '');

        // Kiểm tra xem tên mới có trùng khớp với sản phẩm hiện tại của productId hay không
        const currentProd = productId ? productMap.get(productId) : null;
        const currentProdNameNorm = currentProd ? currentProd.name.toLowerCase().replace(/\s+/g, '') : '';

        if (!currentProd || currentProdNameNorm !== normScanned) {
          // Người dùng đã sửa hoặc nhập tên sản phẩm mới! Tìm sản phẩm tương ứng trong danh sách của chủ buôn
          let matchedProduct = allUserProducts.find(
            (p) => p.name.toLowerCase().replace(/\s+/g, '') === normScanned
          );

          if (!matchedProduct) {
            // Tạo sản phẩm mới với đúng tên người dùng nhập
            matchedProduct = await prisma.product.create({
              data: {
                userId,
                createdBy: req.user.id,
                name: trimmedName,
                defaultPrice: parseFloat(reqPrice) || 0,
                costPrice: reqCostPrice !== undefined ? parseFloat(reqCostPrice) : 0,
                unit: 'kg',
              },
            });
            allUserProducts.push(matchedProduct);
            productMap.set(matchedProduct.id, matchedProduct);
          }
          finalProductId = matchedProduct.id;
        }
      }

      if (!finalProductId || !productMap.has(finalProductId)) {
        const nameToMatch = (productName || 'Tiền hàng').trim();
        const normScanned = nameToMatch.toLowerCase().replace(/\s+/g, '');

        let matchedProduct = allUserProducts.find(
          (p) => p.name.toLowerCase().replace(/\s+/g, '') === normScanned
        );

        if (matchedProduct) {
          finalProductId = matchedProduct.id;
        } else {
          let createdProd = await prisma.product.create({
            data: {
              userId,
              createdBy: req.user.id,
              name: nameToMatch,
              defaultPrice: parseFloat(reqPrice) || 0,
              costPrice: reqCostPrice !== undefined ? parseFloat(reqCostPrice) : 0,
              unit: 'kg',
            },
          });
          allUserProducts.push(createdProd);
          productMap.set(createdProd.id, createdProd);
          finalProductId = createdProd.id;
        }
      }

      const product = allUserProducts.find((p) => p.id === finalProductId);
      if (!product) {
        throw new NotFoundError(`Sản phẩm không tồn tại hoặc đã bị ẩn.`);
      }

      const quantity = parseFloat(reqQuantity);
      const price = parseFloat(reqPrice);
      const costPrice = reqCostPrice !== undefined ? parseFloat(reqCostPrice) : (parseFloat(product.costPrice) || 0);

      if (quantity <= 0 || price < 0) {
        throw new BadRequestError('Số lượng phải > 0 và đơn giá không được âm.');
      }

      const amount = Math.round(quantity * price);
      const itemCost = Math.round(quantity * costPrice);
      const itemProfit = amount - itemCost;

      calculatedTotal += amount;
      calculatedTotalCost += itemCost;
      calculatedTotalProfit += itemProfit;

      formattedItems.push({ productId: finalProductId, quantity, price, costPrice, amount, profit: itemProfit });
    }

    // Xử lý % lợi nhuận nếu có
    let finalProfitPercent = profitPercent !== undefined && profitPercent !== null && profitPercent !== '' ? parseFloat(profitPercent) : null;
    let finalTotalCost = calculatedTotalCost;
    let finalTotalProfit = calculatedTotalProfit;

    if (finalProfitPercent !== null && !isNaN(finalProfitPercent)) {
      finalTotalProfit = Math.round(calculatedTotal * (finalProfitPercent / 100));
      finalTotalCost = calculatedTotal - finalTotalProfit;
      if (formattedItems.length === 1) {
        formattedItems[0].profit = finalTotalProfit;
        formattedItems[0].costPrice = Math.round(finalTotalCost / formattedItems[0].quantity);
      }
    }

    // Cập nhật trong Prisma Transaction: xoá items cũ, tạo items mới
    const updated = await prisma.$transaction(async (tx) => {
      // Xóa toàn bộ items cũ của đơn hàng này
      await tx.transactionItem.deleteMany({ where: { transactionId: id } });

      // Cập nhật transaction và tạo items mới
      const transaction = await tx.transaction.update({
        where: { id },
        data: {
          date: date ? new Date(date) : existingTransaction.date,
          note: note !== undefined ? (note || null) : existingTransaction.note,
          totalAmount: calculatedTotal,
          profitPercent: finalProfitPercent,
          totalCost: finalTotalCost,
          totalProfit: finalTotalProfit,
          items: { create: formattedItems },
        },
        include: {
          items: {
            include: {
              product: { select: { name: true, unit: true, defaultPrice: true, costPrice: true } },
            },
          },
        },
      });

      // Đồng bộ lại ngày của các ảnh hóa đơn đính kèm đơn nợ nếu ngày giao dịch thay đổi
      if (date) {
        await tx.transactionInvoice.updateMany({
          where: { transactionId: id },
          data: { date: new Date(date) },
        });
      }

      // Đồng bộ ngược lại vào StaffSubmission và StaffSubmissionItem nếu đơn nợ này được tạo từ hóa đơn nhân viên gửi
      const linkedStaffSub = await tx.staffSubmission.findFirst({
        where: { transactionId: id },
      });
      if (linkedStaffSub) {
        await tx.staffSubmission.update({
          where: { id: linkedStaffSub.id },
          data: {
            date: date ? new Date(date) : existingTransaction.date,
            note: note !== undefined ? (note || null) : existingTransaction.note,
            matchedCustomerId: existingTransaction.customerId,
          },
        });

        // Xóa và tạo lại StaffSubmissionItem theo items mới đã sửa
        await tx.staffSubmissionItem.deleteMany({
          where: { submissionId: linkedStaffSub.id },
        });

        const baseItemTime = Date.now();
        const subItemsToCreate = formattedItems.map((it, idx) => {
          const matchedProd = productMap.get(it.productId) || allUserProducts.find((p) => p.id === it.productId);
          return {
            submissionId: linkedStaffSub.id,
            rawName: matchedProd?.name || 'Thịt',
            matchedProductId: it.productId,
            quantity: it.quantity,
            price: it.price,
            amount: it.amount,
            createdAt: new Date(baseItemTime + idx * 50),
            updatedAt: new Date(baseItemTime + idx * 50),
          };
        });

        if (subItemsToCreate.length > 0) {
          await tx.staffSubmissionItem.createMany({
            data: subItemsToCreate,
          });
        }
      }

      // Cập nhật hoặc lưu mới đơn giá bán thực tế CHỈ cho các món thực sự bị sửa đơn giá (hoặc món thêm mới)
      // Bảo toàn tuyệt đối giá riêng và lý do đổi giá của các món không đụng tới trong đơn hàng
      if (updateCustomPrice !== false) {
        const isQuickItemName = (name) => {
          const n = (name || '').trim().toLowerCase();
          return n === 'tiền hàng' || n.startsWith('tiền') || n === 'trả hàng nhanh' || n === 'ghi nợ nhanh';
        };
        const customerId = existingTransaction.customerId;
        const oldTxPriceByProduct = new Map();
        for (const oldIt of existingTransaction.items || []) {
          if (oldIt.productId) {
            oldTxPriceByProduct.set(oldIt.productId, Number(oldIt.price));
          }
        }

        const nonQuickItems = formattedItems.filter((item) => {
          const matchedProd = productMap.get(item.productId);
          return !isQuickItemName(matchedProd?.name);
        });
        const nonQuickProductIds = [...new Set(nonQuickItems.map((it) => it.productId).filter(Boolean))];
        const existingCustomPrices = nonQuickProductIds.length > 0
          ? await tx.customerProductPrice.findMany({
              where: { customerId, productId: { in: nonQuickProductIds } },
              select: { productId: true, price: true },
            })
          : [];
        const existingCppMap = new Map(existingCustomPrices.map((cp) => [cp.productId, Number(cp.price)]));

        for (const item of nonQuickItems) {
          const matchedProd = productMap.get(item.productId);
          const wasEditedOnTx =
            !oldTxPriceByProduct.has(item.productId) ||
            Math.abs(Number(item.price) - Number(oldTxPriceByProduct.get(item.productId))) > 0.01;
          const hasExistingCpp = existingCppMap.has(item.productId);

          // Món không bị sửa giá trên đơn này -> tuyệt đối không ghi đè giá riêng hoặc lý do đổi giá cũ
          if (!wasEditedOnTx) continue;
          // Nếu đã có giá riêng bằng đúng giá mới -> không ghi đè changeReason/updatedAt
          if (hasExistingCpp && Math.abs(existingCppMap.get(item.productId) - Number(item.price)) <= 0.01) continue;
          // Nếu chưa có giá riêng và giá vẫn bằng giá chung mặc định -> không cần tạo mới thừa nếu không có lý do
          if (!hasExistingCpp && Math.abs(Number(item.price) - Number(matchedProd?.defaultPrice || 0)) <= 0.01) continue;

          await tx.customerProductPrice.upsert({
            where: {
              customerId_productId: {
                customerId,
                productId: item.productId,
              },
            },
            update: {
              price: item.price,
              ...(priceChangeReason !== undefined ? { changeReason: priceChangeReason?.trim() || null } : {}),
            },
            create: {
              customerId,
              productId: item.productId,
              price: item.price,
              changeReason: priceChangeReason?.trim() || null,
            },
          });
        }
      }

      return transaction;
    });

    const customerName = existingTransaction.customer?.name || 'ẩn';

    // Xây dựng chuỗi tóm tắt món trước và sau khi sửa
    const oldItemsSummary = (existingTransaction.items || [])
      .map((it) => `${it.product?.name || 'Món'}: ${it.quantity}${it.product?.unit || 'kg'} x ${Number(it.price).toLocaleString('vi-VN')}đ`)
      .join(', ');
    const newItemsSummary = (updated.items || [])
      .map((it) => `${it.product?.name || 'Món'}: ${it.quantity}${it.product?.unit || 'kg'} x ${Number(it.price).toLocaleString('vi-VN')}đ`)
      .join(', ');

    const oldTotalStr = `${Number(existingTransaction.totalAmount).toLocaleString('vi-VN')}đ`;
    const newTotalStr = `${Number(calculatedTotal).toLocaleString('vi-VN')}đ`;

    const oldDateStr = existingTransaction.date
      ? new Intl.DateTimeFormat('vi-VN', { timeZone: 'Asia/Ho_Chi_Minh' }).format(new Date(existingTransaction.date))
      : '';
    const newDateStr = date
      ? new Intl.DateTimeFormat('vi-VN', { timeZone: 'Asia/Ho_Chi_Minh' }).format(new Date(date))
      : oldDateStr;

    const extraChanges = [];
    if (date && oldDateStr !== newDateStr) {
      extraChanges.push(`Đổi ngày: ${oldDateStr} ➔ ${newDateStr}`);
    }
    if (note !== undefined && (note || '') !== (existingTransaction.note || '')) {
      extraChanges.push(`Ghi chú: "${existingTransaction.note || 'Không'}" ➔ "${note || 'Không'}"`);
    }
    const extraInfoStr = extraChanges.length > 0 ? ` (${extraChanges.join(' | ')})` : '';

    const dateDisplay = oldDateStr ? ` ngày ${oldDateStr}` : '';
    const logDetail = `Cập nhật đơn nợ${dateDisplay} của khách hàng ${customerName}${extraInfoStr}:\n• Trước: ${oldTotalStr} [${oldItemsSummary || 'Trống'}]\n• Sau: ${newTotalStr} [${newItemsSummary || 'Trống'}]`;

    void logActivity(
      userId,
      'UPDATE_TRANSACTION',
      logDetail
    );
    notifyCustomerUpdate(userId, 'UPDATE_TRANSACTION', { customerId: existingTransaction.customerId, transactionId: id });

    res.status(200).json({ success: true, data: updated });
  } catch (error) {
    next(error);
  }
};

// 4. Xóa giao dịch ghi nợ thịt (Transaction) theo ID
const deleteTransaction = async (req, res, next) => {
  try {
    const userId = req.effectiveUserId;
    const { id } = req.params;

    // Kiểm tra giao dịch có tồn tại và thuộc chủ buôn này không
    const existing = await prisma.transaction.findFirst({
      where: { id, userId },
      include: {
        items: {
          include: {
            product: { select: { name: true, unit: true } },
          },
        },
      },
    });
    if (!existing) {
      throw new NotFoundError('Giao dịch không tồn tại hoặc không thuộc quyền quản lý của bạn.');
    }

    const customer = await prisma.customer.findUnique({
      where: { id: existing.customerId },
    });

    // Kiểm tra bảo vệ dữ liệu chéo: Nhân viên chỉ được xóa dữ liệu do chính mình tạo. Chủ Workspace và Admin tối cao có toàn quyền.
    const actorId = req.user.id;
    const actorIsAdmin = req.user.isAdmin === true;
    if (!actorIsAdmin && existing.createdBy !== actorId && actorId !== existing.userId) {
      throw new ForbiddenError('Tài khoản của bạn không có quyền xóa dữ liệu do người khác tạo.');
    }

    // Thực hiện xóa giao dịch (bảng transaction_items tự động xóa theo cascade)
    await prisma.transaction.delete({
      where: { id },
    });

    const transDateStr = existing.date
      ? new Intl.DateTimeFormat('vi-VN', { timeZone: 'Asia/Ho_Chi_Minh' }).format(new Date(existing.date))
      : '';
    const dateDisplay = transDateStr ? ` ngày ${transDateStr}` : '';
    const itemsSummary = (existing.items || [])
      .map((it) => `${it.product?.name || 'Món'}: ${it.quantity}${it.product?.unit || 'kg'} x ${Number(it.price).toLocaleString('vi-VN')}đ`)
      .join(', ');
    const itemsStr = itemsSummary ? ` [${itemsSummary}]` : '';

    void logActivity(
      userId,
      'DELETE_TRANSACTION',
      `Xóa đơn nợ${dateDisplay} của khách hàng ${customer?.name || 'ẩn'}: Số tiền ${Number(existing.totalAmount).toLocaleString('vi-VN')}đ${itemsStr}`
    );
    notifyCustomerUpdate(userId, 'DELETE_TRANSACTION', { customerId: existing.customerId, transactionId: id });

    res.status(200).json({
      success: true,
      message: 'Xóa giao dịch thành công.',
    });
  } catch (error) {
    next(error);
  }
};

// 4b. Xóa hàng loạt giao dịch ghi nợ thịt (Bulk Delete Transactions)
const deleteTransactionsBulk = async (req, res, next) => {
  try {
    const userId = req.effectiveUserId;
    const { ids } = req.body;

    if (!ids || !Array.isArray(ids) || ids.length === 0) {
      throw new BadRequestError('Vui lòng cung cấp danh sách ID đơn nợ cần xóa.');
    }

    // Tìm các đơn nợ thuộc workspace của user
    const existingTransactions = await prisma.transaction.findMany({
      where: {
        id: { in: ids },
        userId,
      },
      include: {
        customer: { select: { id: true, name: true } },
      },
    });

    if (existingTransactions.length === 0) {
      throw new NotFoundError('Không tìm thấy đơn nợ nào phù hợp để xóa.');
    }

    // Kiểm tra bảo vệ quyền: Nếu là nhân viên thì chỉ được xóa đơn do chính mình tạo
    const actorId = req.user.id;
    const actorIsAdmin = req.user.isAdmin === true;
    for (const tx of existingTransactions) {
      if (!actorIsAdmin && tx.createdBy !== actorId && actorId !== tx.userId) {
        throw new ForbiddenError(`Tài khoản của bạn không có quyền xóa đơn nợ của khách "${tx.customer?.name || 'ẩn'}" do người khác tạo.`);
      }
    }

    const validIds = existingTransactions.map((tx) => tx.id);

    // Xóa hàng loạt đơn nợ (transaction_items & invoices tự động xóa theo cascade)
    await prisma.transaction.deleteMany({
      where: {
        id: { in: validIds },
        userId,
      },
    });

    const totalDeletedAmount = existingTransactions.reduce((sum, tx) => sum + Number(tx.totalAmount || 0), 0);
    const customerNames = [...new Set(existingTransactions.map((tx) => tx.customer?.name).filter(Boolean))].join(', ');

    void logActivity(
      userId,
      'DELETE_TRANSACTIONS_BULK',
      `Xóa hàng loạt ${validIds.length} đơn nợ (Tổng tiền: ${Number(totalDeletedAmount).toLocaleString('vi-VN')}đ) của khách: ${customerNames || 'ẩn'}`
    );

    // Bắn socket thông báo realtime cho các khách hàng bị ảnh hưởng
    const affectedCustomerIds = [...new Set(existingTransactions.map((tx) => tx.customerId).filter(Boolean))];
    affectedCustomerIds.forEach((cId) => {
      notifyCustomerUpdate(userId, 'DELETE_TRANSACTION', { customerId: cId });
    });

    res.status(200).json({
      success: true,
      message: `Xóa thành công ${validIds.length} đơn nợ.`,
      deletedCount: validIds.length,
    });
  } catch (error) {
    next(error);
  }
};

// 5. Tải lên hàng loạt ảnh hóa đơn, lưu đĩa và tự động đính kèm vào đơn công nợ trong ngày của từng khách hàng
const uploadBatchInvoices = async (req, res, next) => {
  try {
    const userId = req.effectiveUserId;
    const { items } = req.body; // Mảng: [{ customerId, date, imageBase64, note }]

    if (!items || !Array.isArray(items) || items.length === 0) {
      throw new BadRequestError('Vui lòng gửi danh sách ảnh hóa đơn hợp lệ.');
    }

    const fs = require('fs');
    const path = require('path');
    const crypto = require('crypto');

    // Đường dẫn thư mục lưu trữ file ảnh hóa đơn uploads/invoices
    const uploadsDir = path.join(__dirname, '../../uploads/invoices');
    if (!fs.existsSync(uploadsDir)) {
      fs.mkdirSync(uploadsDir, { recursive: true });
    }

    // Xử lý song song các tệp trong lô để tối ưu thời gian tải lên Cloudflare R2
    const uploadPromises = items.map(async (item, index) => {
      const { customerId, date, imageBase64, note, transactionId, paymentId } = item;

      if (!customerId) {
        throw new BadRequestError(`Tệp số ${index + 1} chưa được chọn khách hàng.`);
      }
      if (!imageBase64) {
        throw new BadRequestError(`Tệp số ${index + 1} không có dữ liệu hình ảnh hoặc video.`);
      }

      // Xác thực khách hàng tồn tại trong danh bạ
      const customer = await prisma.customer.findFirst({
        where: { id: customerId, userId, isActive: true },
      });
      if (!customer) {
        throw new NotFoundError(`Không tìm thấy khách hàng cho tệp số ${index + 1}.`);
      }

      // Nhận diện loại tệp: Video hoặc Hình ảnh
      let fileExt = 'jpg';
      let isVideo = false;
      let mimeType = 'image/jpeg';
      let cleanBase64 = imageBase64;

      if (typeof imageBase64 === 'string') {
        if (imageBase64.startsWith('data:video/')) {
          isVideo = true;
          const match = imageBase64.match(/^data:video\/([a-zA-Z0-9+.\-_]+);base64,(.+)$/);
          if (match && match.length === 3) {
            const subType = match[1].toLowerCase();
            fileExt = subType === 'quicktime' ? 'mov' : subType.split('+')[0];
            mimeType = `video/${match[1]}`;
            cleanBase64 = match[2];
          } else {
            fileExt = 'mp4';
            mimeType = 'video/mp4';
            cleanBase64 = imageBase64.split(',')[1] || imageBase64;
          }
        } else if (imageBase64.startsWith('data:image/')) {
          const match = imageBase64.match(/^data:image\/([a-zA-Z0-9+.\-_]+);base64,(.+)$/);
          if (match && match.length === 3) {
            const subType = match[1].toLowerCase();
            fileExt = subType === 'jpeg' ? 'jpg' : subType;
            mimeType = `image/${match[1]}`;
            cleanBase64 = match[2];
          } else {
            fileExt = 'jpg';
            mimeType = 'image/jpeg';
            cleanBase64 = imageBase64.split(',')[1] || imageBase64;
          }
        } else if (item.mediaType === 'video') {
          isVideo = true;
          fileExt = item.fileExt || 'mp4';
          mimeType = `video/${fileExt}`;
        }
      }

      // Lưu file dự phòng vào thư mục máy chủ uploads/invoices
      const prefix = isVideo ? 'vid' : 'inv';
      const fileName = `${prefix}_${Date.now()}_${crypto.randomBytes(6).toString('hex')}.${fileExt}`;
      const filePath = path.join(uploadsDir, fileName);
      const buffer = Buffer.from(cleanBase64, 'base64');
      await fs.promises.writeFile(filePath, buffer);

      let imageUrl = `/uploads/invoices/${fileName}`;

      // Nếu đã cấu hình Cloudflare R2, tải ảnh/video lên đám mây và lưu link Cloudflare R2 vĩnh viễn (res.cloudinary.com)
      let cloudUploadFailed = false;
      if (isCloudStorageConfigured()) {
        try {
          const dataUri = `data:${mimeType};base64,${cleanBase64}`;
          const uploadRes = await uploadToCloudStorage(dataUri, {
            folder: isVideo ? 'meat_invoices/videos' : 'meat_invoices',
            resource_type: isVideo ? 'video' : 'image',
          });
          if (uploadRes && uploadRes.secure_url) {
            imageUrl = uploadRes.secure_url;
          }
        } catch (cloudErr) {
          console.warn('[UPLOAD] Lỗi tải lên Cloudflare R2, giữ đường dẫn file máy chủ tạm:', cloudErr.message);
          cloudUploadFailed = true;
        }
      }

      // Xử lý ngày hóa đơn
      let invoiceDate = date ? new Date(date) : new Date();
      if (isNaN(invoiceDate.getTime())) {
        invoiceDate = new Date();
      }

      // Tính khoảng thời gian 00:00:00 - 23:59:59 của ngày theo giờ Việt Nam
      const dateVN = new Date(invoiceDate.getTime() + 7 * 60 * 60 * 1000);
      const year = dateVN.getUTCFullYear();
      const monthVal = dateVN.getUTCMonth();
      const dayVal = dateVN.getUTCDate();

      const startUTC = new Date(Date.UTC(year, monthVal, dayVal, 0, 0, 0, 0) - 7 * 60 * 60 * 1000);
      const endUTC = new Date(Date.UTC(year, monthVal, dayVal, 23, 59, 59, 999) - 7 * 60 * 60 * 1000);

      // Tìm đơn nợ Transaction hoặc đơn trả hàng Payment của khách này để đính kèm
      let targetPaymentId = paymentId || null;
      let existingTransaction = null;

      if (transactionId) {
        existingTransaction = await prisma.transaction.findFirst({
          where: {
            id: transactionId,
            userId,
          },
        });
        if (!existingTransaction && !targetPaymentId) {
          const checkPayment = await prisma.payment.findFirst({
            where: { id: transactionId, customer: { userId } },
          });
          if (checkPayment) {
            targetPaymentId = checkPayment.id;
          }
        }
      }

      if (!existingTransaction && !targetPaymentId) {
        existingTransaction = await prisma.transaction.findFirst({
          where: {
            userId,
            customerId,
            date: { gte: startUTC, lte: endUTC },
          },
          orderBy: { createdAt: 'desc' },
        });

        // Nếu không có đơn nợ nhưng có đơn trả hàng / thanh toán của khách trong ngày
        if (!existingTransaction) {
          const existingPayment = await prisma.payment.findFirst({
            where: {
              customerId,
              customer: { userId },
              paidAt: { gte: startUTC, lte: endUTC },
            },
            orderBy: { createdAt: 'desc' },
          });
          if (existingPayment) {
            targetPaymentId = existingPayment.id;
          }
        }
      }

      let finalNote = note || null;
      if (targetPaymentId) {
        finalNote = `[paymentId:${targetPaymentId}] ` + (note ? `${note}` : 'Đơn trả hàng');
      }

      const invoiceRecord = await prisma.transactionInvoice.create({
        data: {
          userId,
          customerId,
          date: invoiceDate,
          imageUrl,
          note: finalNote,
          transactionId: existingTransaction ? existingTransaction.id : null,
        },
        include: {
          customer: { select: { id: true, name: true } },
          transaction: { select: { id: true, totalAmount: true, date: true } },
        },
      });

      return invoiceRecord;
    });

    const savedInvoices = await Promise.all(uploadPromises);

    // Nếu có hóa đơn nào Cloudflare R2 thất bại lúc upload ban đầu → trigger retry ngay trong background
    // để tránh phụ thuộc hoàn toàn vào scheduler 3 phút (file có thể mất nếu server restart trước đó)
    setImmediate(async () => {
      const { recoverStuckSubmissions } = require('../schedulers/staffSubmissionRecoveryScheduler');
      try {
        await recoverStuckSubmissions();
      } catch (_) {}
    });

    // Ghi log nhật ký hoạt động
    void logActivity(
      userId,
      'UPLOAD_INVOICE_IMAGES',
      `Tải lên ${savedInvoices.length} ảnh hóa đơn đính kèm đơn nợ khách hàng.`
    );

    // Thông báo sự kiện socket cập nhật danh sách
    notifyCustomerUpdate(userId, 'INVOICES_UPLOADED', {
      count: savedInvoices.length,
    });

    return res.status(201).json({
      success: true,
      message: `Đã lưu thành công ${savedInvoices.length} ảnh hóa đơn.`,
      data: savedInvoices,
    });
  } catch (error) {
    next(error);
  }
};

// 9. Xóa một ảnh hóa đơn đã lưu
const deleteInvoiceImage = async (req, res, next) => {
  try {
    const userId = req.effectiveUserId;
    const { id } = req.params;

    const invoice = await prisma.transactionInvoice.findFirst({
      where: { id, userId },
      include: { customer: { select: { name: true } } },
    });

    if (!invoice) {
      throw new NotFoundError('Không tìm thấy ảnh hóa đơn hoặc bạn không có quyền xóa.');
    }

    // Xóa file vật lý trên ổ đĩa máy chủ (nếu có)
    const fs = require('fs');
    const path = require('path');
    try {
      const filePath = path.join(__dirname, '../../', invoice.imageUrl);
      if (fs.existsSync(filePath)) {
        await fs.promises.unlink(filePath);
      }
    } catch (_) {}

    // Xóa file trên đám mây Cloudflare R2 nếu được lưu trữ qua Cloudflare R2
    if (isCloudStorageConfigured() && invoice.imageUrl && invoice.imageUrl.startsWith('http')) {
      try {
        const isVideo = invoice.imageUrl.includes('/video/') || /\.(mp4|mov|webm|m4v)($|\?)/i.test(invoice.imageUrl);
        await deleteFromCloudStorage(invoice.imageUrl, { resource_type: isVideo ? 'video' : 'image' });
      } catch (cErr) {
        console.warn('[CLOUD_STORAGE DELETE ERROR]', cErr.message);
      }
    }

    // Xóa bản ghi trong database
    await prisma.transactionInvoice.delete({
      where: { id },
    });

    void logActivity(
      userId,
      'DELETE_INVOICE_IMAGE',
      `Xóa ảnh hóa đơn của khách hàng ${invoice.customer?.name || 'ẩn'}`
    );

    notifyCustomerUpdate(userId, 'INVOICE_DELETED', {
      invoiceId: id,
      customerId: invoice.customerId,
      transactionId: invoice.transactionId,
    });

    return res.status(200).json({
      success: true,
      message: 'Đã xóa ảnh hóa đơn thành công.',
    });
  } catch (error) {
    next(error);
  }
};

// 10. Lấy danh sách ảnh hóa đơn đã lưu của chủ buôn (hỗ trợ lọc theo khách hàng, khoảng ngày, tìm kiếm)
const getInvoiceImages = async (req, res, next) => {
  try {
    const userId = req.effectiveUserId;
    const { customerId, fromDate, toDate, search } = req.query;

    const where = {
      userId,
    };

    if (customerId) {
      where.customerId = customerId;
    }

    const parseParamDate = (str, isEnd = false) => {
      if (!str) return null;
      if (str.includes('/')) {
        const parts = str.split('/');
        if (parts.length === 3) {
          const [d, m, y] = parts.map(Number);
          return new Date(y, m - 1, d, isEnd ? 23 : 0, isEnd ? 59 : 0, isEnd ? 59 : 0, isEnd ? 999 : 0);
        }
      }
      const dt = new Date(str);
      if (!isNaN(dt.getTime())) {
        if (isEnd) dt.setHours(23, 59, 59, 999);
        else dt.setHours(0, 0, 0, 0);
        return dt;
      }
      return null;
    };

    if (fromDate || toDate) {
      where.date = {};
      const fromD = parseParamDate(fromDate, false);
      if (fromD) {
        where.date.gte = fromD;
      }
      const toD = parseParamDate(toDate, true);
      if (toD) {
        where.date.lte = toD;
      }
    }

    if (search && search.trim()) {
      where.customer = {
        name: {
          contains: search.trim(),
          mode: 'insensitive',
        },
      };
    }

    const invoices = await prisma.transactionInvoice.findMany({
      where,
      include: {
        customer: {
          select: {
            id: true,
            name: true,
            phone: true,
          },
        },
        transaction: {
          select: {
            id: true,
            totalAmount: true,
          },
        },
      },
      orderBy: [
        { date: 'desc' },
        { createdAt: 'desc' },
      ],
    });

    return res.status(200).json({
      success: true,
      data: invoices,
    });
  } catch (error) {
    next(error);
  }
};

/**
 * Kiểm tra danh sách cặp (customerId, date) — có công nợ ghi nợ nào trong ngày đó không
 * POST /api/v1/transactions/check-debt-existence
 * Body: { pairs: [{ customerId, date }] }
 * Response: { data: { "customerId_YYYY-MM-DD": true/false, ... } }
 */
const checkDebtExistence = async (req, res, next) => {
  try {
    const userId = req.effectiveUserId;
    const { pairs } = req.body;

    if (!Array.isArray(pairs) || pairs.length === 0) {
      return res.status(400).json({ success: false, message: 'Danh sách pairs không hợp lệ.' });
    }

    const result = {};
    const invoiceCounts = {};

    for (const pair of pairs) {
      const { customerId, date, dateStr } = pair;
      if (!customerId) continue;

      // Xác định khoảng thời gian theo chuẩn múi giờ Việt Nam (UTC+7)
      let dayStart;
      let dayEnd;
      let effectiveDateStr = dateStr;

      if (dateStr && typeof dateStr === 'string' && dateStr.includes('/')) {
        const parts = dateStr.trim().split('/');
        const day = parseInt(parts[0], 10);
        const month = parseInt(parts[1], 10);
        const year = parseInt(parts[2], 10);
        // Bắt đầu ngày theo giờ VN (00:00:00 UTC+7 = 17:00:00 UTC ngày hôm trước)
        dayStart = new Date(Date.UTC(year, month - 1, day, 0, 0, 0) - 7 * 3600 * 1000);
        // Kết thúc ngày theo giờ VN (23:59:59.999 UTC+7 = 16:59:59.999 UTC)
        dayEnd = new Date(Date.UTC(year, month - 1, day, 23, 59, 59, 999) - 7 * 3600 * 1000);
      } else if (date) {
        const d = new Date(date);
        const dateVN = new Date(d.getTime() + 7 * 60 * 60 * 1000);
        const year = dateVN.getUTCFullYear();
        const monthVal = dateVN.getUTCMonth();
        const dayVal = dateVN.getUTCDate();
        dayStart = new Date(Date.UTC(year, monthVal, dayVal, 0, 0, 0, 0) - 7 * 60 * 60 * 1000);
        dayEnd = new Date(Date.UTC(year, monthVal, dayVal, 23, 59, 59, 999) - 7 * 60 * 60 * 1000);
      } else {
        continue;
      }

      // Các key định danh để đảm bảo Frontend luôn tìm thấy dù tra cứu theo dateStr hay isoDate
      const isoKey = `${customerId}_${dayStart.toISOString().split('T')[0]}`;
      const pairKey = effectiveDateStr ? `${customerId}_${effectiveDateStr}` : null;

      // Kiểm tra có bất kỳ giao dịch ghi nợ (Transaction) hoặc đơn trả hàng/thanh toán (Payment) nào của khách trong ngày đó không
      const [transCount, payCount] = await Promise.all([
        prisma.transaction.count({
          where: {
            userId,
            customerId,
            date: {
              gte: dayStart,
              lte: dayEnd,
            },
          },
        }),
        prisma.payment.count({
          where: {
            customerId,
            customer: { userId },
            paidAt: {
              gte: dayStart,
              lte: dayEnd,
            },
          },
        }),
      ]);

      const hasDebt = (transCount + payCount) > 0;
      result[isoKey] = hasDebt;
      if (pairKey) result[pairKey] = hasDebt;

      // Đếm số lượng ảnh/video hóa đơn đã lưu trong ngày của khách hàng này để kiểm tra trùng lặp
      const invCount = await prisma.transactionInvoice.count({
        where: {
          userId,
          customerId,
          date: {
            gte: dayStart,
            lte: dayEnd,
          },
        },
      });

      invoiceCounts[isoKey] = invCount;
      if (pairKey) invoiceCounts[pairKey] = invCount;
    }

    return res.status(200).json({ success: true, data: result, invoiceCounts });
  } catch (error) {
    next(error);
  }
};

/**
 * Đồng bộ ảnh/video hóa đơn TransactionInvoice lên Cloudflare R2 khi còn lưu tạm ở /uploads/
 * POST /invoices/:id/sync-cloud
 */
const syncCloudInvoice = async (req, res, next) => {
  try {
    const userId = req.effectiveUserId;
    const { id } = req.params;
    const fs = require('fs');
    const path = require('path');

    const invoice = await prisma.transactionInvoice.findFirst({
      where: { id, userId },
    });

    if (!invoice) {
      throw new NotFoundError('Không tìm thấy ảnh hóa đơn hoặc bạn không có quyền truy cập.');
    }

    // Nếu đã có link Cloudflare R2 hoặc HTTP/HTTPS rồi thì trả về luôn
    if (invoice.imageUrl && (invoice.imageUrl.startsWith('http://') || invoice.imageUrl.startsWith('https://'))) {
      return res.json({
        success: true,
        message: 'Tệp đã được lưu trữ trên đám mây.',
        data: { id: invoice.id, imageUrl: invoice.imageUrl },
      });
    }

    // Nếu vẫn còn link /uploads/ cục bộ
    if (invoice.imageUrl && invoice.imageUrl.startsWith('/uploads/')) {
      const relativePath = invoice.imageUrl.replace(/^\//, '');
      const diskPath = path.join(__dirname, '../../', relativePath);

      if (fs.existsSync(diskPath)) {
        const isVideo = /\.(mp4|mov|webm|m4v|avi|mkv)$/i.test(diskPath);
        const uploadRes = await uploadToCloudStorage(diskPath, {
          filePath: diskPath,
          folder: 'meat_invoices/videos',
          resource_type: isVideo ? 'video' : 'image',
        });

        if (uploadRes && uploadRes.secure_url) {
          const cloudUrl = uploadRes.secure_url;
          // Cập nhật TransactionInvoice sang URL Cloudflare R2
          await prisma.transactionInvoice.update({
            where: { id: invoice.id },
            data: { imageUrl: cloudUrl },
          });

          // Đồng bộ ngược sang StaffSubmission nếu có liên kết
          await prisma.staffSubmission.updateMany({
            where: { fileUrl: invoice.imageUrl },
            data: { fileUrl: cloudUrl },
          });

          return res.json({
            success: true,
            message: 'Đồng bộ tệp lên đám mây thành công!',
            data: { id: invoice.id, imageUrl: cloudUrl },
          });
        }
      }

      // File không còn trên đĩa (do server restart/redeploy)
      return res.json({
        success: false,
        isMissingFile: true,
        message: 'Tệp video tạm trên máy chủ đã hết hạn. Dữ liệu đơn nợ vẫn còn nguyên vẹn trong hệ thống.',
        data: { id: invoice.id, imageUrl: invoice.imageUrl },
      });
    }

    return res.json({
      success: true,
      data: { id: invoice.id, imageUrl: invoice.imageUrl },
    });
  } catch (error) {
    next(error);
  }
};

/**
 * Kích hoạt dọn dẹp ảnh và video của các đơn công nợ đã được thu nợ sau 15 ngày
 */
const cleanupPaidDebtMediaAction = async (req, res, next) => {
  try {
    const { cleanupPaidDebtMedia } = require('../schedulers/paidDebtMediaCleanupScheduler');
    const daysThreshold = req.body.daysThreshold ? parseInt(req.body.daysThreshold, 10) : 15;
    const dryRun = Boolean(req.body.dryRun);

    const result = await cleanupPaidDebtMedia({
      userId: req.user.id,
      daysThreshold,
      dryRun,
    });

    return res.json({
      success: true,
      message: dryRun
        ? `Đã quét kiểm tra: Có ${result.totalTransactionsCleaned} đơn nợ đã thu nợ quá ${daysThreshold} ngày với ${result.totalMediaFilesDeleted} tệp media.`
        : `Dọn dẹp thành công ${result.totalMediaFilesDeleted} tệp ảnh/video từ ${result.totalTransactionsCleaned} đơn nợ đã thu nợ quá ${daysThreshold} ngày. Số liệu công nợ được bảo toàn 100%.`,
      data: result,
    });
  } catch (error) {
    next(error);
  }
};

// Lấy danh sách các key đơn trùng đã được xác nhận hợp lệ ("Bằng cân nhưng đúng") của workspace
const getConfirmedDuplicates = async (req, res, next) => {
  try {
    const userId = req.effectiveUserId;
    const rows = await prisma.confirmedDuplicateKey.findMany({
      where: { userId },
      select: { duplicateKey: true },
    });
    return res.status(200).json({
      success: true,
      data: rows.map((r) => r.duplicateKey),
    });
  } catch (error) {
    next(error);
  }
};

// Lưu bổ sung danh sách key đơn trùng đã xác nhận hợp lệ ("Bằng cân nhưng đúng") đồng bộ liên thiết bị
const saveConfirmedDuplicates = async (req, res, next) => {
  try {
    const userId = req.effectiveUserId;
    const { keys } = req.body;
    if (!Array.isArray(keys)) {
      throw new BadRequestError('Danh sách keys không hợp lệ.');
    }

    const cleanKeys = [...new Set(
      keys
        .filter((k) => typeof k === 'string' && k.trim().length > 0)
        .map((k) => k.trim().slice(0, 255))
    )];

    if (cleanKeys.length > 0) {
      await prisma.confirmedDuplicateKey.createMany({
        data: cleanKeys.map((duplicateKey) => ({
          userId,
          duplicateKey,
        })),
        skipDuplicates: true,
      });

      notifyCustomerUpdate(userId, 'CONFIRM_DUPLICATES', { count: cleanKeys.length });
    }

    return res.status(200).json({
      success: true,
      data: cleanKeys,
    });
  } catch (error) {
    next(error);
  }
};

// Mẫu nhận diện tên các cơ sở thuộc nhóm yêu cầu ký nhận (nhóm Trường Hoàng)
const SIGNATURE_REQUIRED_PATTERNS = [
  /236\s*xa\s*dan/i,
  /ham\s*nghi/i,
  /truong\s*hoang/i,
  /chua\s*lang/i,
  /lk01\s*phung\s*khoang/i,
  /huynh\s*thuc\s*khang/i,
  /bep\s*tong/i,
];

const stripDiacriticsLower = (str) =>
  String(str || '')
    .normalize('NFD')
    .replace(/[\u0300-\u036f]/g, '')
    .replace(/đ/gi, 'd')
    .toLowerCase()
    .trim();

/**
 * Lấy danh sách các đơn công nợ CHƯA CÓ KÝ NHẬN của các nhà hàng thuộc nhóm yêu cầu ký nhận (ví dụ: Nhóm Trường Hoàng)
 */
const getUnsignedDebts = async (req, res, next) => {
  try {
    const userId = req.user.id;

    // 1. Tập hợp toàn bộ khách hàng thuộc nhóm yêu cầu ký nhận (từ PortalLink "Nhóm Trường Hoàng" + các mẫu tên cơ sở)
    const [portalLinks, activeCustomers] = await Promise.all([
      prisma.portalLink.findMany({
        where: { userId, isActive: true },
        include: {
          customers: {
            select: { customerId: true },
          },
        },
      }),
      prisma.customer.findMany({
        where: { userId, isActive: true },
        select: { id: true, name: true, requireSignature: true },
      }),
    ]);

    const signatureRequiredCustIds = new Set();
    for (const link of portalLinks) {
      const cleanLinkName = stripDiacriticsLower(link.name);
      if (cleanLinkName.includes('truong hoang') || cleanLinkName.includes('ky nhan')) {
        for (const rel of link.customers || []) {
          if (rel.customerId) signatureRequiredCustIds.add(rel.customerId);
        }
      }
    }
    for (const cust of activeCustomers) {
      if (cust.requireSignature) {
        signatureRequiredCustIds.add(cust.id);
        continue;
      }
      const cleanName = stripDiacriticsLower(cust.name);
      if (SIGNATURE_REQUIRED_PATTERNS.some((pattern) => pattern.test(cleanName))) {
        signatureRequiredCustIds.add(cust.id);
      }
    }

    if (signatureRequiredCustIds.size === 0) {
      return res.status(200).json({
        success: true,
        data: { totalCount: 0, totalAmount: 0, items: [] },
      });
    }

    // 2. Truy vấn các đơn công nợ chưa có ký nhận ([Chưa ký nhận] trên ghi chú hoặc ảnh hóa đơn gắn hasSignature = false mà chưa có [Đã ký nhận])
    const rawUnsigned = await prisma.transaction.findMany({
      where: {
        customerId: { in: Array.from(signatureRequiredCustIds) },
        OR: [
          { note: { contains: '[Chưa ký nhận]', mode: 'insensitive' } },
          { invoices: { some: { hasSignature: false } } },
        ],
      },
      orderBy: [{ date: 'desc' }, { createdAt: 'desc' }],
      take: 100,
      include: {
        customer: { select: { id: true, name: true, phone: true } },
        invoices: {
          select: {
            id: true,
            imageUrl: true,
            date: true,
            note: true,
            hasSignature: true,
          },
          orderBy: { createdAt: 'desc' },
        },
      },
    });

    const filteredUnsigned = rawUnsigned.filter((tx) => !/\[Đã ký nhận\]/i.test(tx.note || ''));

    // Dự phòng lấy fileUrl từ StaffSubmission nếu đơn nào chưa có bản ghi TransactionInvoice đính kèm
    const missingImgTxIds = filteredUnsigned
      .filter((tx) => !Array.isArray(tx.invoices) || tx.invoices.length === 0)
      .map((tx) => tx.id);
    const fallbackSubMap = new Map();
    if (missingImgTxIds.length > 0) {
      const fallbackSubs = await prisma.staffSubmission.findMany({
        where: {
          transactionId: { in: missingImgTxIds },
          fileUrl: { not: null },
        },
        select: { id: true, transactionId: true, fileUrl: true, date: true, hasSignature: true },
        orderBy: { createdAt: 'desc' },
      });
      for (const sub of fallbackSubs) {
        if (!sub.transactionId || !sub.fileUrl) continue;
        if (!fallbackSubMap.has(sub.transactionId)) fallbackSubMap.set(sub.transactionId, []);
        fallbackSubMap.get(sub.transactionId).push({
          id: `sub-${sub.id}`,
          imageUrl: sub.fileUrl,
          date: sub.date,
          note: 'Ảnh đơn nhân viên nộp',
          hasSignature: sub.hasSignature ?? null,
        });
      }
    }

    const items = filteredUnsigned.map((tx) => {
      const directInvoices = (tx.invoices || []).filter((inv) => Boolean(inv?.imageUrl));
      const mergedInvoices = directInvoices.length > 0 ? directInvoices : (fallbackSubMap.get(tx.id) || []);
      return {
        id: tx.id,
        customerId: tx.customerId,
        customerName: tx.customer?.name || 'Nhà hàng',
        customerPhone: tx.customer?.phone || null,
        date: tx.date,
        totalAmount: Math.round(Number(tx.totalAmount || 0)),
        note: tx.note || '',
        invoices: mergedInvoices,
      };
    });

    const totalAmount = items.reduce((sum, it) => sum + it.totalAmount, 0);

    return res.status(200).json({
      success: true,
      data: {
        totalCount: items.length,
        totalAmount,
        items,
      },
    });
  } catch (error) {
    next(error);
  }
};

/**
 * Đánh dấu nhanh một đơn công nợ là ĐÃ KÝ NHẬN từ Trung tâm Thông báo
 */
const markTransactionSigned = async (req, res, next) => {
  try {
    const userId = req.user.id;
    const { id } = req.params;

    const existing = await prisma.transaction.findFirst({
      where: { id, customer: { userId } },
      include: { customer: { select: { id: true, name: true } } },
    });

    if (!existing) {
      throw new NotFoundError('Không tìm thấy đơn công nợ.');
    }

    const cleanNote = (existing.note || '').replace(/\[(?:Đã|Chưa) ký nhận\]/gi, '').trim();
    const updatedNote = cleanNote ? `[Đã ký nhận] ${cleanNote}` : '[Đã ký nhận]';

    const updated = await prisma.transaction.update({
      where: { id },
      data: {
        note: updatedNote,
      },
    });

    // Đồng bộ cờ hasSignature = true cho toàn bộ ảnh hóa đơn và phiếu nhân viên gắn với đơn công nợ này
    await Promise.all([
      prisma.transactionInvoice.updateMany({
        where: { transactionId: id },
        data: { hasSignature: true },
      }),
      prisma.staffSubmission.updateMany({
        where: { transactionId: id },
        data: { hasSignature: true },
      }),
    ]);

    notifyCustomerUpdate(userId, 'TRANSACTION_SIGNED', {
      transactionId: id,
      customerId: existing.customerId,
    });

    return res.status(200).json({
      success: true,
      message: `Đã đánh dấu ký nhận cho đơn của ${existing.customer?.name || 'khách hàng'}.`,
      data: updated,
    });
  } catch (error) {
    next(error);
  }
};

module.exports = {
  createTransaction,
  getTransactions,
  updateTransaction,
  deleteTransaction,
  deleteTransactionsBulk,
  uploadBatchInvoices,
  deleteInvoiceImage,
  getInvoiceImages,
  checkDebtExistence,
  syncCloudInvoice,
  cleanupPaidDebtMediaAction,
  getConfirmedDuplicates,
  saveConfirmedDuplicates,
  getUnsignedDebts,
  markTransactionSigned,
};
