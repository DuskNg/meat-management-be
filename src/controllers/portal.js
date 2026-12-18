// meat-management-be/src/controllers/portal.js
const path = require('path');
const fs = require('fs');
const crypto = require('crypto');
const jwt = require('jsonwebtoken');
const bcrypt = require('bcryptjs');
const prisma = require('../utils/db');
const { BadRequestError, NotFoundError, ForbiddenError, UnauthorizedError } = require('../utils/errors');
const { emitWorkspaceEvent } = require('../utils/socket');
const { logActivity } = require('../utils/activityLogger');
const { syncGroupCustomPricesToNewCustomers } = require('../services/groupPriceSyncService');
const { getEligibleDaysForEmployee, calculateCarryOver, ensureSalaryPortalCodes } = require('./employee');
const { uploadToCloudStorage, isCloudStorageConfigured } = require('../utils/cloudStorage');
const { parseSupplierTxItems } = require('../utils/supplierItems');
const { auditCustomerMonthlyPrices } = require('../services/monthlyPriceAuditService');

// Thư mục lưu trữ ảnh hóa đơn cục bộ
const uploadsDir = path.join(__dirname, '../../uploads/invoices');
if (!fs.existsSync(uploadsDir)) {
  fs.mkdirSync(uploadsDir, { recursive: true });
}

// Helper lưu tệp ảnh hóa đơn (hỗ trợ cả Base64 Data URI và Cloudflare R2)
const processPortalMediaUpload = async (mediaInput) => {
  if (!mediaInput || typeof mediaInput !== 'string') return null;

  // Nếu đã là link web hoặc link server
  if (mediaInput.startsWith('http://') || mediaInput.startsWith('https://') || mediaInput.startsWith('/uploads/')) {
    return mediaInput;
  }

  let fileExt = 'jpg';
  let isVideo = false;
  let mimeType = 'image/jpeg';
  let cleanBase64 = mediaInput;

  if (mediaInput.startsWith('data:video/')) {
    isVideo = true;
    const match = mediaInput.match(/^data:video\/([a-zA-Z0-9+.\-_]+);base64,(.+)$/);
    if (match && match.length === 3) {
      const subType = match[1].toLowerCase();
      fileExt = subType === 'quicktime' ? 'mov' : subType.split('+')[0];
      mimeType = `video/${match[1]}`;
      cleanBase64 = match[2];
    } else {
      fileExt = 'mp4';
      mimeType = 'video/mp4';
      cleanBase64 = mediaInput.split(',')[1] || mediaInput;
    }
  } else if (mediaInput.startsWith('data:image/')) {
    const match = mediaInput.match(/^data:image\/([a-zA-Z0-9+.\-_]+);base64,(.+)$/);
    if (match && match.length === 3) {
      const subType = match[1].toLowerCase();
      fileExt = subType === 'jpeg' ? 'jpg' : subType;
      mimeType = `image/${match[1]}`;
      cleanBase64 = match[2];
    } else {
      fileExt = 'jpg';
      mimeType = 'image/jpeg';
      cleanBase64 = mediaInput.split(',')[1] || mediaInput;
    }
  }

  // Lưu file cục bộ vào thư mục uploads/invoices
  const prefix = isVideo ? 'vid' : 'inv';
  const fileName = `${prefix}_${Date.now()}_${crypto.randomBytes(6).toString('hex')}.${fileExt}`;
  const filePath = path.join(uploadsDir, fileName);
  const buffer = Buffer.from(cleanBase64, 'base64');
  await fs.promises.writeFile(filePath, buffer);

  let finalUrl = `/uploads/invoices/${fileName}`;

  // Đẩy lên Cloudflare R2 nếu có cấu hình
  if (isCloudStorageConfigured()) {
    try {
      const dataUri = `data:${mimeType};base64,${cleanBase64}`;
      const uploadRes = await uploadToCloudStorage(dataUri, {
        filePath,
        folder: isVideo ? 'meat_invoices/videos' : 'meat_invoices',
        resource_type: isVideo ? 'video' : 'image',
      });
      if (uploadRes && (uploadRes.secure_url || uploadRes.url)) {
        finalUrl = uploadRes.secure_url || uploadRes.url;
      }
    } catch (cloudErr) {
      console.warn('[PORTAL_UPLOAD] Lỗi tải lên Cloudflare R2, giữ link cục bộ:', cloudErr.message);
    }
  }

  return finalUrl;
};


const JWT_SECRET = process.env.JWT_ACCESS_SECRET || 'default_access_secret';
const PORTAL_SESSION_SECRET = process.env.JWT_PORTAL_SECRET || process.env.JWT_ACCESS_SECRET || 'meat_manager_portal_secret_key_2026';

// Helper sinh chuỗi token URL-safe ngẫu nhiên 16 ký tự
const generatePortalToken = () => {
  return crypto.randomBytes(12).toString('base64url');
};

// Helper ký session token cho portal khi đã xác thực PIN
const signPortalSession = (portalLinkId, token) => {
  return jwt.sign(
    { portalLinkId, token, type: 'PORTAL_SESSION' },
    PORTAL_SESSION_SECRET,
    { expiresIn: '60d' }
  );
};

// Helper xác thực session token của portal
const verifyPortalSession = (req, portalLink) => {
  if (!portalLink.pin) return true; // Không cài PIN thì luôn hợp lệ
  if (checkIsOwner(req, portalLink)) return true; // Chủ buôn luôn được phép truy cập không cần PIN

  const headers = req.headers || {};
  const query = req.query || {};

  const authHeader = headers['authorization'];
  let sessionToken = headers['x-portal-session'] || null;
  if (!sessionToken && authHeader && authHeader.startsWith('Bearer ')) {
    sessionToken = authHeader.split(' ')[1];
  } else if (query.session) {
    sessionToken = query.session;
  }

  // Cho phép truyền thẳng mã PIN qua header x-portal-pin
  const directPin = headers['x-portal-pin'] || query.pin;
  if (directPin && String(directPin).trim() === String(portalLink.pin).trim()) {
    return true;
  }

  if (!sessionToken) return false;

  try {
    const decoded = jwt.verify(sessionToken, PORTAL_SESSION_SECRET);
    return decoded.portalLinkId === portalLink.id && decoded.token === portalLink.token;
  } catch (err) {
    return false;
  }
};

// ─────────────────────────────────────────────────────────────
// 1. CÁC API CÔNG KHAI DÀNH CHO KHÁCH HÀNG / NCC TRUY CẬP TỪ LINK ZALO
// ─────────────────────────────────────────────────────────────

// [GET] /api/v1/portal/info/:token
// Lấy thông tin cơ bản về link nhóm Zalo
const getPublicPortalInfo = async (req, res, next) => {
  try {
    const { token } = req.params;

    const portalLink = await prisma.portalLink.findUnique({
      where: { token },
      include: {
        user: {
          select: { id: true, name: true, phone: true }
        },
        customers: {
          where: {
            customer: {
              isActive: true,
            },
          },
          include: {
            customer: {
              select: { id: true, name: true, phone: true, address: true, note: true }
            }
          }
        },
        supplier: {
          select: { id: true, name: true, phone: true, address: true }
        }
      }
    });

    if (!portalLink || !portalLink.isActive) {
      throw new NotFoundError('Đường dẫn này không tồn tại hoặc đã bị chủ buôn thu hồi.');
    }

    // Tăng lượt xem và cập nhật thời gian xem gần nhất
    await prisma.portalLink.update({
      where: { id: portalLink.id },
      data: {
        viewCount: { increment: 1 },
        lastViewedAt: new Date()
      }
    });

    const isSessionValid = verifyPortalSession(req, portalLink);

    res.set('Cache-Control', 'no-store, no-cache, must-revalidate, proxy-revalidate');
    res.set('Pragma', 'no-cache');
    res.set('Expires', '0');

    res.status(200).json({
      success: true,
      data: {
        id: portalLink.id,
        name: portalLink.name,
        type: portalLink.type,
        hasPin: Boolean(portalLink.pin),
        isSessionValid,
        owner: {
          name: portalLink.user.name,
          phone: portalLink.user.phone
        },
        customers: portalLink.customers.map(c => c.customer),
        supplier: portalLink.supplier
      }
    });
  } catch (err) {
    next(err);
  }
};

// [POST] /api/v1/portal/verify-pin/:token
// Xác thực mã PIN nhóm Zalo
const verifyPortalPin = async (req, res, next) => {
  try {
    const { token } = req.params;
    const { pin } = req.body;

    const portalLink = await prisma.portalLink.findUnique({
      where: { token }
    });

    if (!portalLink || !portalLink.isActive) {
      throw new NotFoundError('Đường dẫn này không tồn tại hoặc đã bị chủ buôn thu hồi.');
    }

    if (!portalLink.pin) {
      return res.status(200).json({
        success: true,
        message: 'Link không yêu cầu mã PIN.',
        sessionToken: signPortalSession(portalLink.id, portalLink.token)
      });
    }

    if (String(pin).trim() !== String(portalLink.pin).trim()) {
      throw new BadRequestError('Mã PIN không chính xác. Vui lòng kiểm tra lại mã được ghim trong nhóm Zalo.');
    }

    const sessionToken = signPortalSession(portalLink.id, portalLink.token);

    res.status(200).json({
      success: true,
      message: 'Xác thực mã PIN thành công.',
      sessionToken
    });
  } catch (err) {
    next(err);
  }
};

/**
 * Helper xác định request có phải từ localhost / môi trường dev không
 */
const isRequestFromLocalhost = (req) => {
  if (req.headers['x-portal-env'] === 'development') return true;
  const host = String(req.headers['x-forwarded-host'] || req.headers.host || req.hostname || '');
  const origin = String(req.headers.origin || '');
  const referer = String(req.headers.referer || '');
  return (
    host.includes('localhost') ||
    host.includes('127.0.0.1') ||
    origin.includes('localhost') ||
    origin.includes('127.0.0.1') ||
    referer.includes('localhost') ||
    referer.includes('127.0.0.1') ||
    process.env.NODE_ENV === 'development'
  );
};

// Helper xác thực xem người gọi request có phải là chủ buôn sở hữu link này không
const checkIsOwner = (req, portalLink) => {
  if (req.user && (req.user.id === portalLink.userId || req.effectiveUserId === portalLink.userId)) {
    return true;
  }
  const authHeader = req.headers['authorization'];
  if (authHeader && authHeader.startsWith('Bearer ')) {
    const token = authHeader.split(' ')[1];
    try {
      const decoded = jwt.verify(token, JWT_SECRET);
      if (decoded && (decoded.userId === portalLink.userId || decoded.id === portalLink.userId)) {
        return true;
      }
    } catch (e) {
      // Bỏ qua nếu không phải JWT token của chủ buôn
    }
  }
  return false;
};

// Lấy danh sách ảnh/video gắn với các lượt thanh toán / trả hàng
const fetchInvoicesForPayments = async (paymentIds, userId) => {
  const invoicesByPaymentId = {};
  if (!paymentIds || paymentIds.length === 0) return invoicesByPaymentId;

  const paymentIdSet = new Set(paymentIds);
  const [staffSubs, transInvs] = await Promise.all([
    prisma.staffSubmission.findMany({
      where: {
        transactionId: { in: paymentIds },
        fileUrl: { not: '' },
      },
      select: {
        id: true,
        fileUrl: true,
        fileType: true,
        transactionId: true,
        date: true,
        senderName: true,
      },
    }),
    prisma.transactionInvoice.findMany({
      where: {
        userId,
        note: { contains: '[paymentId:' },
      },
      select: {
        id: true,
        imageUrl: true,
        note: true,
        date: true,
      },
    }),
  ]);

  staffSubs.forEach((sub) => {
    if (!invoicesByPaymentId[sub.transactionId]) {
      invoicesByPaymentId[sub.transactionId] = [];
    }
    invoicesByPaymentId[sub.transactionId].push({
      id: sub.id,
      imageUrl: sub.fileUrl,
      fileType: sub.fileType,
      note: sub.senderName ? `NV: ${sub.senderName}` : 'Đơn trả hàng',
      date: sub.date,
    });
  });

  transInvs.forEach((inv) => {
    const match = inv.note?.match(/\[paymentId:([a-f0-9\-]+)\]/i);
    const pid = match ? match[1] : null;
    if (pid && paymentIdSet.has(pid)) {
      if (!invoicesByPaymentId[pid]) {
        invoicesByPaymentId[pid] = [];
      }
      if (!invoicesByPaymentId[pid].some((item) => item.imageUrl === inv.imageUrl)) {
        invoicesByPaymentId[pid].push({
          id: inv.id,
          imageUrl: inv.imageUrl,
          note: inv.note.replace(/\[paymentId:[a-f0-9\-]+\]\s*/i, ''),
          date: inv.date,
        });
      }
    }
  });

  return invoicesByPaymentId;
};

// [GET] /api/v1/portal/data/:token
// Lấy dữ liệu công nợ, đơn hàng, bảng giá thịt an toàn (Zero-leakage)
const getPublicPortalData = async (req, res, next) => {
  try {
    res.set('Cache-Control', 'no-store, no-cache, must-revalidate, proxy-revalidate');
    res.set('Pragma', 'no-cache');
    res.set('Expires', '0');

    const { token } = req.params;
    const { customerId, from, to } = req.query;

    const portalLink = await prisma.portalLink.findUnique({
      where: { token },
      include: {
        customers: {
          where: {
            customer: {
              isActive: true,
            },
          },
          include: { customer: true }
        },
        supplier: true
      }
    });

    if (!portalLink || !portalLink.isActive) {
      throw new NotFoundError('Đường dẫn không tồn tại hoặc đã bị chủ buôn thu hồi.');
    }

    // Kiểm tra bảo mật PIN
    if (portalLink.pin && !verifyPortalSession(req, portalLink)) {
      return res.status(401).json({
        success: false,
        code: 'PIN_REQUIRED',
        message: 'Yêu cầu nhập mã PIN nhóm Zalo để xem số liệu.'
      });
    }

    const isLocalhost = isRequestFromLocalhost(req);
    // Chủ buôn xem Real-time tức thì, Khách hàng xem theo mốc đã công bố (lastPublishedAt)
    const isOwner = isLocalhost || checkIsOwner(req, portalLink);
    const cutoffDate = isOwner ? null : (portalLink.lastPublishedAt || null);

    // Đếm số đơn nợ và khoản thu tiền mới phát sinh chưa công bố (dành riêng cho chủ buôn)
    let unpublishedCount = 0;
    if (isOwner && portalLink.lastPublishedAt) {
      const allowedIds = portalLink.customers.map(c => c.customerId);
      if (allowedIds.length > 0) {
        const [txCount, payCount] = await Promise.all([
          prisma.transaction.count({
            where: {
              customerId: { in: allowedIds },
              createdAt: { gt: portalLink.lastPublishedAt }
            }
          }),
          prisma.payment.count({
            where: {
              customerId: { in: allowedIds },
              createdAt: { gt: portalLink.lastPublishedAt }
            }
          })
        ]);
        unpublishedCount = txCount + payCount;
      }
    }

    // ─── A. CASE: KHÁCH HÀNG / NHÀ HÀNG (BÁN THỊT RA) ───
    if (portalLink.type === 'customer') {
      const allowedCustomerIds = portalLink.customers.map(c => c.customerId);
      if (allowedCustomerIds.length === 0) {
        return res.status(200).json({
          success: true,
          data: {
            type: 'customer',
            customers: [],
            summary: { totalDebt: 0 },
            transactions: [],
            publishInfo: {
              isOwner,
              lastPublishedAt: portalLink.lastPublishedAt ? portalLink.lastPublishedAt.toISOString() : null,
              unpublishedCount: 0,
            }
          }
        });
      }

      // Xử lý bộ lọc ngày
      const dateFilter = {};
      if (from) {
        dateFilter.gte = new Date(from);
      }
      if (to) {
        const toDate = new Date(to);
        toDate.setHours(23, 59, 59, 999);
        dateFilter.lte = toDate;
      }

      // CHỈ xem chế độ toàn chuỗi khi link này liên kết từ 2 cơ sở trở lên VÀ (customerId === 'all' hoặc không truyền)
      const hasMultipleBranches = allowedCustomerIds.length > 1;
      const isViewingAll = hasMultipleBranches && (customerId === 'all' || !customerId);

      if (isViewingAll) {
        // Lấy dữ liệu tổng hợp toàn chuỗi song song thay vì lặp từng chi nhánh tuần tự
        const [txSums, paySums, recentTxs, chainPayments] = await Promise.all([
          prisma.transaction.groupBy({
            by: ['customerId'],
            where: {
              customerId: { in: allowedCustomerIds },
              ...(cutoffDate ? { createdAt: { lte: cutoffDate } } : {})
            },
            _sum: { totalAmount: true }
          }),
          prisma.payment.groupBy({
            by: ['customerId'],
            where: {
              customerId: { in: allowedCustomerIds },
              ...(cutoffDate ? { createdAt: { lte: cutoffDate } } : {})
            },
            _sum: { amount: true }
          }),
          prisma.transaction.findMany({
            where: {
              customerId: { in: allowedCustomerIds },
              ...(Object.keys(dateFilter).length > 0 ? { date: dateFilter } : {}),
              ...(cutoffDate ? { createdAt: { lte: cutoffDate } } : {})
            },
            include: {
              customer: { select: { id: true, name: true } },
              items: {
                include: {
                  product: { select: { id: true, name: true, unit: true } }
                }
              },
              invoices: true, // Bao gồm ảnh hóa đơn đính kèm đơn nợ
            },
            orderBy: { date: 'desc' },
          }),
          prisma.payment.findMany({
            where: {
              customerId: { in: allowedCustomerIds },
              ...(Object.keys(dateFilter).length > 0 ? { paidAt: dateFilter } : {}),
              ...(cutoffDate ? { createdAt: { lte: cutoffDate } } : {})
            },
            include: {
              customer: { select: { id: true, name: true } }
            },
            orderBy: { paidAt: 'desc' }
          })
        ]);

        const txSumMap = new Map(txSums.map(r => [r.customerId, Number(r._sum?.totalAmount || 0)]));
        const paySumMap = new Map(paySums.map(r => [r.customerId, Number(r._sum?.amount || 0)]));

        const allCustomersData = [];
        let grandTotalPurchase = 0;
        let grandTotalPaid = 0;
        let grandTotalDebt = 0;

        for (const item of portalLink.customers) {
          const c = item.customer;
          const totalPurchase = Math.round(txSumMap.get(c.id) || 0);
          const totalPaid = Math.round(paySumMap.get(c.id) || 0);
          let debt = Math.round(totalPurchase - totalPaid + Number(c.manualDebt || 0));
          if (Math.abs(debt) < 1) debt = 0;

          grandTotalPurchase += totalPurchase;
          grandTotalPaid += totalPaid;
          grandTotalDebt += debt;

          allCustomersData.push({
            id: c.id,
            name: c.name,
            phone: c.phone,
            address: c.address,
            roundQty1Decimal: Boolean(c.roundQty1Decimal),
            addExtra5Percent: Boolean(c.addExtra5Percent),
            totalPurchase,
            totalPaid,
            debt
          });
        }

        // Định dạng dữ liệu an toàn (Zero-leakage: không costPrice, không profit)
        const safeTxs = recentTxs.map(tx => ({
          id: tx.id,
          date: tx.date,
          customerName: tx.customer.name,
          customerId: tx.customer.id,
          totalAmount: Number(tx.totalAmount),
          note: tx.note,
          invoices: (tx.invoices || []).map(inv => ({ id: inv.id, imageUrl: inv.imageUrl, note: inv.note, date: inv.date })),
          items: tx.items.map(it => ({
            id: it.id,
            productName: it.product.name,
            unit: it.product.unit,
            quantity: Number(it.quantity),
            price: Number(it.price),
            amount: Number(it.amount)
          }))
        }));

        const chainPaymentInvoices = await fetchInvoicesForPayments(chainPayments.map(p => p.id), portalLink.userId);
        const safePayments = chainPayments.map(pm => ({
          id: pm.id,
          amount: Number(pm.amount),
          paidAt: pm.paidAt,
          note: pm.note,
          method: pm.method,
          customerId: pm.customerId,
          customerName: pm.customer?.name || null,
          invoices: chainPaymentInvoices[pm.id] || [],
        }));

        const chainData = {
          type: 'customer',
          isChainOverview: true,
          summary: {
            totalDebt: grandTotalDebt,
            totalPurchase: grandTotalPurchase,
            totalPaid: grandTotalPaid,
            branchCount: allowedCustomerIds.length
          },
          branches: allCustomersData,
          transactions: safeTxs,
          payments: safePayments,
          publishInfo: {
            isOwner,
            lastPublishedAt: portalLink.lastPublishedAt ? portalLink.lastPublishedAt.toISOString() : null,
            unpublishedCount,
          }
        };

        return res.status(200).json({ success: true, data: chainData });
      }

      // Xử lý xem cụ thể 1 khách hàng / chi nhánh (nếu truyền 'all' mà chỉ có 1 quán thì lấy quán đó)
      const targetCustomerId = (customerId && customerId !== 'all') ? customerId : allowedCustomerIds[0];
      if (!allowedCustomerIds.includes(targetCustomerId)) {
        throw new ForbiddenError('Bạn không có quyền truy cập dữ liệu của chi nhánh này.');
      }

      const targetCustomer = await prisma.customer.findUnique({
        where: { id: targetCustomerId }
      });

      // Tính công nợ thực tế
      const [purchases, paymentsTotal, transactions, payments, customPrices] = await Promise.all([
        prisma.transaction.aggregate({
          where: {
            customerId: targetCustomerId,
            ...(cutoffDate ? { createdAt: { lte: cutoffDate } } : {})
          },
          _sum: { totalAmount: true }
        }),
        prisma.payment.aggregate({
          where: {
            customerId: targetCustomerId,
            ...(cutoffDate ? { createdAt: { lte: cutoffDate } } : {})
          },
          _sum: { amount: true }
        }),
        prisma.transaction.findMany({
          where: {
            customerId: targetCustomerId,
            ...(Object.keys(dateFilter).length > 0 ? { date: dateFilter } : {}),
            ...(cutoffDate ? { createdAt: { lte: cutoffDate } } : {})
          },
          include: {
            items: {
              include: {
                product: { select: { id: true, name: true, unit: true } }
              }
            },
            invoices: true, // Bao gồm ảnh hóa đơn đính kèm đơn nợ
          },
          orderBy: { date: 'desc' }
        }),
        prisma.payment.findMany({
          where: {
            customerId: targetCustomerId,
            ...(Object.keys(dateFilter).length > 0 ? { paidAt: dateFilter } : {}),
            ...(cutoffDate ? { createdAt: { lte: cutoffDate } } : {})
          },
          orderBy: { paidAt: 'desc' }
        }),
        prisma.customerProductPrice.findMany({
          where: { customerId: targetCustomerId },
          include: {
            product: { select: { id: true, name: true, unit: true } }
          },
          orderBy: { product: { name: 'asc' } }
        })
      ]);

      const totalPurchase = Math.round(Number(purchases._sum.totalAmount || 0));
      const totalPaid = Math.round(Number(paymentsTotal._sum.amount || 0));
      let debt = Math.round(totalPurchase - totalPaid + Number(targetCustomer.manualDebt || 0));
      if (Math.abs(debt) < 1) debt = 0;

      // Chuẩn hóa dữ liệu an toàn
      const safeTxs = transactions.map(tx => ({
        id: tx.id,
        date: tx.date,
        totalAmount: Number(tx.totalAmount),
        note: tx.note,
        invoices: (tx.invoices || []).map(inv => ({ id: inv.id, imageUrl: inv.imageUrl, note: inv.note, date: inv.date })),
        items: tx.items.map(it => ({
          id: it.id,
          productName: it.product.name,
          unit: it.product.unit,
          quantity: Number(it.quantity),
          price: Number(it.price),
          amount: Number(it.amount)
        }))
      }));

      const safePrices = customPrices.map(cp => ({
        id: cp.id,
        productName: cp.product.name,
        unit: cp.product.unit,
        price: Number(cp.price),
        changeReason: cp.changeReason || null,
      }));

      const singlePaymentInvoices = await fetchInvoicesForPayments(payments.map(p => p.id), portalLink.userId);
      const safePayments = payments.map(p => ({
        id: p.id,
        paidAt: p.paidAt,
        amount: Number(p.amount),
        note: p.note,
        invoices: singlePaymentInvoices[p.id] || [],
      }));

      const singleCustomerData = {
        type: 'customer',
        isChainOverview: false,
        currentCustomer: {
          id: targetCustomer.id,
          name: targetCustomer.name,
          phone: targetCustomer.phone,
          address: targetCustomer.address,
          roundQty1Decimal: Boolean(targetCustomer.roundQty1Decimal),
          addExtra5Percent: Boolean(targetCustomer.addExtra5Percent)
        },
        summary: {
          debt,
          totalPurchase,
          totalPaid
        },
        transactions: safeTxs,
        prices: safePrices,
        payments: safePayments,
        branches: portalLink.customers.map((item) => ({
          id: item.customer.id,
          name: item.customer.name,
          phone: item.customer.phone,
          roundQty1Decimal: Boolean(item.customer.roundQty1Decimal),
          addExtra5Percent: Boolean(item.customer.addExtra5Percent)
        })),
        publishInfo: {
          isOwner,
          lastPublishedAt: portalLink.lastPublishedAt ? portalLink.lastPublishedAt.toISOString() : null,
          unpublishedCount,
        }
      };

      return res.status(200).json({ success: true, data: singleCustomerData });
    }

    // ─── B. CASE: NHÀ CUNG CẤP (TIỀN MUA HÀNG NỢ NCC) ───
    if (portalLink.type === 'supplier') {
      if (!portalLink.supplierId || !portalLink.supplier) {
        throw new NotFoundError('Chưa gán nhà cung cấp cho link này.');
      }

      const supp = portalLink.supplier;

      const [txSum, paySum, transactions, payments] = await Promise.all([
        prisma.supplierTransaction.aggregate({
          where: { supplierId: supp.id },
          _sum: { totalAmount: true }
        }),
        prisma.supplierPayment.aggregate({
          where: { supplierId: supp.id },
          _sum: { amount: true }
        }),
        // Lấy toàn bộ lịch sử đơn nhập & thanh toán của NCC (giống Portal khách) để phân bổ FIFO xuyên tháng khớp tuyệt đối công nợ thực tế
        prisma.supplierTransaction.findMany({
          where: { supplierId: supp.id },
          orderBy: { date: 'desc' }
        }),
        prisma.supplierPayment.findMany({
          where: { supplierId: supp.id },
          orderBy: { paidAt: 'desc' }
        })
      ]);

      const totalImport = Math.round(Number(txSum._sum.totalAmount || 0));
      const totalPaid = Math.round(Number(paySum._sum.amount || 0));
      const debt = totalImport - totalPaid;

      return res.status(200).json({
        success: true,
        data: {
          type: 'supplier',
          supplier: {
            id: supp.id,
            name: supp.name,
            phone: supp.phone,
            address: supp.address
          },
          summary: {
            debt, // Tiền bên chủ buôn còn nợ NCC
            totalImport,
            totalPaid
          },
          transactions: transactions.map(t => ({
            id: t.id,
            date: t.date,
            totalAmount: Number(t.totalAmount),
            note: t.note,
            // Chi tiết món (tên thịt, kg, đơn giá) để Portal NCC hiển thị giống Portal khách; đơn nhập nhanh không có món → []
            items: parseSupplierTxItems(t.items).map((it) => ({
              productName: it.productName,
              quantity: it.quantity != null ? Number(it.quantity) : null,
              price: it.price != null ? Number(it.price) : null,
              unit: it.unit || 'kg',
              amount: it.amount != null ? Number(it.amount) : null,
            }))
          })),
          payments: payments.map(p => ({
            id: p.id,
            paidAt: p.paidAt,
            amount: Number(p.amount),
            note: p.note
          }))
        }
      });
    }

    throw new BadRequestError('Loại link không hợp lệ.');
  } catch (err) {
    next(err);
  }
};

// [POST] /api/v1/portal/feedback/:token
// Gửi phản hồi / khiếu nại / báo lệch cân từ trang portal về chủ buôn
const submitPortalFeedback = async (req, res, next) => {
  try {
    const { token } = req.params;
    const { customerId, senderName, phone, type, content, imageUrls } = req.body;

    if (!content || !content.trim()) {
      throw new BadRequestError('Nội dung phản hồi không được để trống.');
    }

    const portalLink = await prisma.portalLink.findUnique({
      where: { token },
      include: {
        customers: true,
        user: true
      }
    });

    if (!portalLink || !portalLink.isActive) {
      throw new NotFoundError('Đường dẫn không tồn tại hoặc đã bị thu hồi.');
    }

    // Nếu là link có PIN, xác thực
    if (portalLink.pin && !verifyPortalSession(req, portalLink)) {
      throw new UnauthorizedError('Phiên truy cập đã hết hạn. Vui lòng xác thực mã PIN lại.');
    }

    const feedback = await prisma.portalFeedback.create({
      data: {
        portalLinkId: portalLink.id,
        customerId: customerId || (portalLink.customers[0]?.customerId || null),
        senderName: senderName?.trim() || 'Người trong nhóm Zalo',
        phone: phone?.trim() || null,
        type: type || 'DISCREPANCY',
        content: content.trim(),
        imageUrls: imageUrls ? (typeof imageUrls === 'string' ? imageUrls : JSON.stringify(imageUrls)) : null,
        status: 'pending'
      },
      include: {
        customer: { select: { name: true } }
      }
    });

    // Bắn socket thông báo cho chủ buôn trong app
    emitWorkspaceEvent(portalLink.userId, 'PORTAL_FEEDBACK_RECEIVED', {
      feedbackId: feedback.id,
      groupName: portalLink.name,
      customerName: feedback.customer?.name || null,
      senderName: feedback.senderName,
      type: feedback.type,
      content: feedback.content,
      createdAt: feedback.createdAt
    });

    res.status(201).json({
      success: true,
      message: 'Gửi phản hồi thành công. Chủ buôn đã nhận được thông báo để đối soát.',
      data: feedback
    });
  } catch (err) {
    next(err);
  }
};

// [GET] /api/v1/portal/branches-debt/:token
// Lấy chi tiết công nợ từng chi nhánh/cửa hàng theo tháng và tổng nợ toàn bộ
const getBranchesDebtByMonth = async (req, res, next) => {
  try {
    const { token } = req.params;
    const { month } = req.query; // 'MM/YYYY' hoặc 'YYYY-MM'

    const portalLink = await prisma.portalLink.findUnique({
      where: { token },
      include: {
        customers: {
          where: {
            customer: {
              isActive: true,
            },
          },
          include: { customer: true }
        }
      }
    });

    if (!portalLink || !portalLink.isActive) {
      throw new NotFoundError('Đường dẫn không tồn tại hoặc đã bị thu hồi.');
    }

    // Kiểm tra bảo mật PIN
    if (portalLink.pin && !verifyPortalSession(req, portalLink)) {
      return res.status(401).json({
        success: false,
        code: 'PIN_REQUIRED',
        message: 'Yêu cầu nhập mã PIN nhóm Zalo để xem số liệu.'
      });
    }

    const isLocalhost = isRequestFromLocalhost(req);
    const isOwner = isLocalhost || checkIsOwner(req, portalLink);
    const cutoffDate = isOwner ? null : (portalLink.lastPublishedAt || null);

    const now = new Date();
    let targetMonth = now.getMonth() + 1;
    let targetYear = now.getFullYear();

    if (month) {
      if (month.includes('/')) {
        const parts = month.split('/');
        targetMonth = parseInt(parts[0], 10);
        targetYear = parseInt(parts[1], 10);
      } else if (month.includes('-')) {
        const parts = month.split('-');
        targetYear = parseInt(parts[0], 10);
        targetMonth = parseInt(parts[1], 10);
      }
    }

    // Chuẩn hóa mốc thời gian bắt đầu và kết thúc tháng theo đúng múi giờ Việt Nam (UTC+7)
    // Đầu tháng: 00:00:00 ngày 1 (giờ VN) = 17:00:00 ngày cuối tháng trước (giờ UTC)
    // Cuối tháng: 23:59:59.999 ngày cuối tháng (giờ VN) = 16:59:59.999 ngày cuối tháng (giờ UTC)
    const startOfMonth = new Date(Date.UTC(targetYear, targetMonth - 1, 1, 0, 0, 0, 0) - 7 * 60 * 60 * 1000);
    const endOfMonth = new Date(Date.UTC(targetYear, targetMonth, 0, 23, 59, 59, 999) - 7 * 60 * 60 * 1000);
    const formattedMonth = `${String(targetMonth).padStart(2, '0')}/${targetYear}`;

    let grandTotalDebt = 0;
    let grandMonthPurchase = 0;
    let grandMonthReturn = 0;
    let grandMonthPaid = 0;
    let grandMonthDebt = 0;

    const branchesData = [];

    for (const item of portalLink.customers) {
      const c = item.customer;

      // 1. Toàn bộ lịch sử mua và trả của khách hàng
      const [allPurchases, allPayments, monthPurchases, customerPayments] = await Promise.all([
        prisma.transaction.aggregate({
          where: {
            customerId: c.id,
            ...(cutoffDate ? { createdAt: { lte: cutoffDate } } : {})
          },
          _sum: { totalAmount: true }
        }),
        prisma.payment.aggregate({
          where: {
            customerId: c.id,
            ...(cutoffDate ? { createdAt: { lte: cutoffDate } } : {})
          },
          _sum: { amount: true }
        }),
        prisma.transaction.aggregate({
          where: {
            customerId: c.id,
            date: { gte: startOfMonth, lte: endOfMonth },
            ...(cutoffDate ? { createdAt: { lte: cutoffDate } } : {})
          },
          _sum: { totalAmount: true }
        }),
        prisma.payment.findMany({
          where: {
            customerId: c.id,
            ...(cutoffDate ? { createdAt: { lte: cutoffDate } } : {})
          }
        })
      ]);

      const totalPurchase = Math.round(Number(allPurchases._sum.totalAmount || 0));
      const totalPaid = Math.round(Number(allPayments._sum.amount || 0));
      let totalDebt = Math.round(totalPurchase - totalPaid + Number(c.manualDebt || 0));
      if (Math.abs(totalDebt) < 1) totalDebt = 0;

      const monthPurchase = Math.round(Number(monthPurchases._sum.totalAmount || 0));

      // 2. Phân loại tiền thanh toán và tiền trả hàng thuộc về tháng mục tiêu
      let monthPaid = 0;
      let monthReturn = 0;

      for (const pm of customerPayments) {
        const amt = Number(pm.amount) || 0;
        const note = (pm.note || '').trim();
        const noteLower = note.toLowerCase();

        // Nhận diện đơn trả lại hàng (không phải tiền khách thanh toán nợ)
        const isReturn =
          (note.includes('[Trả lại hàng]') || note.includes('[NHẬP]') || note.includes('[TRẢ]')) ||
          note.includes('[Trả hàng nhanh]') ||
          note.includes('[Trả hàng]') ||
          /\b(trả hàng|trả lại|gửi về|trả về|hàng trả|thu hồi|quay đầu|hoàn hàng)\b/i.test(noteLower);

        if (isReturn) {
          if (pm.paidAt) {
            const pDate = new Date(pm.paidAt);
            if (pDate >= startOfMonth && pDate <= endOfMonth) {
              monthReturn += amt;
            }
          }
        } else {
          // Khoản khách thực tế thanh toán tiền nợ (tiền mặt / chuyển khoản)
          const monthMatch = note.match(/Thanh toán (?:nợ|hóa đơn)?\s*[Tt]háng (\d{2})\/(\d{4})/i);

          if (monthMatch) {
            const pM = parseInt(monthMatch[1], 10);
            const pY = parseInt(monthMatch[2], 10);
            if (pM === targetMonth && pY === targetYear) {
              monthPaid += amt;
            }
          } else if (pm.paidAt) {
            const pDate = new Date(pm.paidAt);
            if (pDate >= startOfMonth && pDate <= endOfMonth) {
              monthPaid += amt;
            }
          }
        }
      }
      monthPaid = Math.round(monthPaid);
      monthReturn = Math.round(monthReturn);

      let monthDebt = Math.round(monthPurchase - monthReturn - monthPaid);
      if (monthDebt < 0) monthDebt = 0;

      grandTotalDebt += totalDebt;
      grandMonthPurchase += monthPurchase;
      grandMonthReturn += monthReturn;
      grandMonthPaid += monthPaid;
      grandMonthDebt += monthDebt;

      branchesData.push({
        id: c.id,
        name: c.name,
        phone: c.phone,
        address: c.address,
        roundQty1Decimal: Boolean(c.roundQty1Decimal),
        addExtra5Percent: Boolean(c.addExtra5Percent),
        monthPurchase,
        monthReturn,
        monthPaid,
        monthDebt,
        totalDebt
      });
    }

    const branchesRes = {
      success: true,
      data: {
        month: formattedMonth,
        targetMonth,
        targetYear,
        summary: {
          monthDebt: grandMonthDebt,
          monthPurchase: grandMonthPurchase,
          monthReturn: grandMonthReturn,
          monthPaid: grandMonthPaid,
          totalDebt: grandTotalDebt,
          branchCount: branchesData.length
        },
        branches: branchesData,
        publishInfo: {
          isOwner,
          lastPublishedAt: portalLink.lastPublishedAt ? portalLink.lastPublishedAt.toISOString() : null,
        }
      }
    };

    res.status(200).json(branchesRes);
  } catch (err) {
    next(err);
  }
};

// ─────────────────────────────────────────────────────────────
// 2. CÁC API QUẢN TRỊ DÀNH CHO CHỦ BUÔN (YÊU CẦU ĐĂNG NHẬP JWT)
// ─────────────────────────────────────────────────────────────

// [GET] /api/v1/portal/manage/links
// Lấy danh sách toàn bộ Link Ghim Zalo của chủ buôn
const getPortalLinks = async (req, res, next) => {
  try {
    const userId = req.effectiveUserId;

    const links = await prisma.portalLink.findMany({
      where: { userId },
      include: {
        customers: {
          where: {
            customer: {
              isActive: true,
            },
          },
          include: {
            customer: { select: { id: true, name: true, phone: true } }
          }
        },
        supplier: {
          select: { id: true, name: true }
        },
        _count: {
          select: {
            feedbacks: { where: { status: 'pending' } }
          }
        }
      },
      orderBy: { createdAt: 'desc' }
    });

    // Gom toàn bộ customerId và mốc thời gian công bố sớm nhất để chỉ query DB 2 lần thay vì 2*N lần
    const customerLinks = links.filter(l => l.type === 'customer' && l.customers.length > 0);
    const allCustomerIds = [...new Set(customerLinks.flatMap(l => l.customers.map(c => c.customer.id)))];
    const hasNullPublished = customerLinks.some(l => !l.lastPublishedAt);
    const minLastPublishedAt = (!hasNullPublished && customerLinks.length > 0)
      ? new Date(Math.min(...customerLinks.map(l => new Date(l.lastPublishedAt).getTime())))
      : null;

    let recentTxsByCust = new Map();
    let recentPaysByCust = new Map();
    if (allCustomerIds.length > 0) {
      const [recentTxs, recentPays] = await Promise.all([
        prisma.transaction.findMany({
          where: {
            userId,
            customerId: { in: allCustomerIds },
            ...(minLastPublishedAt ? { createdAt: { gt: minLastPublishedAt } } : {})
          },
          select: { customerId: true, createdAt: true }
        }),
        prisma.payment.findMany({
          where: {
            customerId: { in: allCustomerIds },
            ...(minLastPublishedAt ? { createdAt: { gt: minLastPublishedAt } } : {})
          },
          select: { customerId: true, createdAt: true }
        })
      ]);
      for (const t of recentTxs) {
        if (!recentTxsByCust.has(t.customerId)) recentTxsByCust.set(t.customerId, []);
        recentTxsByCust.get(t.customerId).push(t.createdAt.getTime());
      }
      for (const pm of recentPays) {
        if (!recentPaysByCust.has(pm.customerId)) recentPaysByCust.set(pm.customerId, []);
        recentPaysByCust.get(pm.customerId).push(pm.createdAt.getTime());
      }
    }

    const formatted = links.map((l) => {
      let unpublishedCount = 0;
      if (l.type === 'customer' && l.customers.length > 0) {
        const cutoffMs = l.lastPublishedAt ? new Date(l.lastPublishedAt).getTime() : null;
        for (const c of l.customers) {
          const cid = c.customer.id;
          const tList = recentTxsByCust.get(cid);
          if (tList) {
            if (cutoffMs === null) unpublishedCount += tList.length;
            else for (const ts of tList) { if (ts > cutoffMs) unpublishedCount++; }
          }
          const pList = recentPaysByCust.get(cid);
          if (pList) {
            if (cutoffMs === null) unpublishedCount += pList.length;
            else for (const ts of pList) { if (ts > cutoffMs) unpublishedCount++; }
          }
        }
      }
      return {
        id: l.id,
        name: l.name,
        token: l.token,
        type: l.type,
        pin: l.pin,
        isActive: l.isActive,
        note: l.note,
        viewCount: l.viewCount,
        lastViewedAt: l.lastViewedAt,
        lastPublishedAt: l.lastPublishedAt,
        unpublishedCount,
        createdAt: l.createdAt,
        customers: l.customers.map(c => c.customer),
        supplier: l.supplier,
        pendingFeedbacksCount: l._count.feedbacks
      };
    });

    res.status(200).json({
      success: true,
      data: formatted
    });
  } catch (err) {
    next(err);
  }
};

// [POST] /api/v1/portal/manage/links
// Tạo một Link Ghim Zalo mới
const createPortalLink = async (req, res, next) => {
  try {
    const userId = req.effectiveUserId;
    const { name, type = 'customer', pin, customerIds = [], supplierId, note } = req.body;

    if (!name || !name.trim()) {
      throw new BadRequestError('Tên nhóm Zalo là bắt buộc (ví dụ: Nhóm Trường Hoàng).');
    }

    if (type === 'customer' && (!customerIds || customerIds.length === 0)) {
      throw new BadRequestError('Vui lòng chọn ít nhất một khách hàng/chi nhánh cho link này.');
    }

    if (type === 'supplier' && !supplierId) {
      throw new BadRequestError('Vui lòng chọn nhà cung cấp cho link này.');
    }

    const token = generatePortalToken();

    const newLink = await prisma.$transaction(async (tx) => {
      const link = await tx.portalLink.create({
        data: {
          userId,
          name: name.trim(),
          token,
          type,
          pin: pin ? String(pin).trim() : null,
          supplierId: type === 'supplier' ? supplierId : null,
          note: note?.trim() || null,
          isActive: true
        }
      });

      if (type === 'customer' && customerIds.length > 0) {
        await tx.portalLinkCustomer.createMany({
          data: customerIds.map(cId => ({
            portalLinkId: link.id,
            customerId: cId
          }))
        });
      }

      return link;
    });

    res.status(201).json({
      success: true,
      message: 'Tạo Link Ghim Zalo thành công.',
      data: newLink
    });
  } catch (err) {
    next(err);
  }
};

// [PUT] /api/v1/portal/manage/links/:id
// Cập nhật thông tin Link Ghim Zalo (Sửa tên, đổi PIN, thêm/bớt cơ sở, bật/tắt)
const updatePortalLink = async (req, res, next) => {
  try {
    const userId = req.effectiveUserId;
    const { id } = req.params;
    const { name, pin, customerIds, supplierId, isActive, note } = req.body;

    const existing = await prisma.portalLink.findFirst({
      where: { id, userId }
    });

    if (!existing) {
      throw new NotFoundError('Không tìm thấy link cần sửa.');
    }

    let syncPriceResult = null;

    const updated = await prisma.$transaction(async (tx) => {
      const link = await tx.portalLink.update({
        where: { id },
        data: {
          name: name !== undefined ? name.trim() : undefined,
          pin: pin !== undefined ? (pin ? String(pin).trim() : null) : undefined,
          isActive: isActive !== undefined ? Boolean(isActive) : undefined,
          note: note !== undefined ? note?.trim() : undefined,
          supplierId: supplierId !== undefined ? supplierId : undefined
        }
      });

      if (customerIds && Array.isArray(customerIds)) {
        // Lấy danh sách thành viên hiện tại của nhóm trước khi cập nhật
        const existingMembers = await tx.portalLinkCustomer.findMany({
          where: { portalLinkId: id },
          select: { customerId: true }
        });
        const existingCustomerIds = existingMembers.map(m => m.customerId);

        // Phát hiện các nhà hàng mới được thêm vào nhóm
        const newCustomerIds = customerIds.filter(cId => !existingCustomerIds.includes(cId));

        // Kiểm tra thêm các nhà hàng đã có trong nhóm nhưng chưa có bản ghi giá riêng nào
        const existingWithoutPrice = [];
        for (const cId of customerIds) {
          if (!newCustomerIds.includes(cId)) {
            const count = await tx.customerProductPrice.count({
              where: { customerId: cId }
            });
            if (count === 0) {
              existingWithoutPrice.push(cId);
            }
          }
        }

        const targetIdsToSync = [...newCustomerIds, ...existingWithoutPrice];
        const sourceIds = customerIds.filter(cId => !targetIdsToSync.includes(cId));

        // Tự động thiết lập bộ giá riêng của nhóm cho các nhà hàng cần áp dụng
        if (targetIdsToSync.length > 0 && sourceIds.length > 0) {
          syncPriceResult = await syncGroupCustomPricesToNewCustomers({
            userId,
            groupName: name || existing.name,
            sourceCustomerIds: sourceIds,
            targetCustomerIds: targetIdsToSync,
            tx,
          });
        }

        await tx.portalLinkCustomer.deleteMany({ where: { portalLinkId: id } });
        if (customerIds.length > 0) {
          await tx.portalLinkCustomer.createMany({
            data: customerIds.map(cId => ({
              portalLinkId: id,
              customerId: cId
            }))
          });
        }
      }

      return link;
    });

    const successMessage = syncPriceResult?.syncedProductCount > 0
      ? `Cập nhật nhóm thành công. Đã tự động thiết lập bộ giá riêng (${syncPriceResult.syncedProductCount} loại thịt) cho ${syncPriceResult.syncedCustomerCount} nhà hàng mới!`
      : 'Cập nhật link thành công.';

    res.status(200).json({
      success: true,
      message: successMessage,
      data: updated,
      syncPriceResult: syncPriceResult || null,
    });
  } catch (err) {
    next(err);
  }
};

// [POST] /api/v1/portal/manage/links/:id/regenerate-token
// Cơ chế bảo mật: Thu hồi link cũ và tạo ngay mã link mới (xoay vòng link)
const regeneratePortalToken = async (req, res, next) => {
  try {
    const userId = req.effectiveUserId;
    const { id } = req.params;

    const existing = await prisma.portalLink.findFirst({
      where: { id, userId }
    });

    if (!existing) {
      throw new NotFoundError('Không tìm thấy link.');
    }

    const newToken = generatePortalToken();

    const updated = await prisma.portalLink.update({
      where: { id },
      data: {
        token: newToken,
        viewCount: 0 // Reset lại lượt xem cho link mới
      }
    });

    res.status(200).json({
      success: true,
      message: 'Đã thu hồi link cũ và sinh link mới thành công. Link cũ trên Zalo đã vô hiệu hóa hoàn toàn.',
      data: {
        id: updated.id,
        newToken: updated.token
      }
    });
  } catch (err) {
    next(err);
  }
};

// [DELETE] /api/v1/portal/manage/links/:id
// Xóa vĩnh viễn một link
const deletePortalLink = async (req, res, next) => {
  try {
    const userId = req.effectiveUserId;
    const { id } = req.params;

    const existing = await prisma.portalLink.findFirst({
      where: { id, userId }
    });

    if (!existing) {
      throw new NotFoundError('Không tìm thấy link.');
    }

    await prisma.portalLink.delete({ where: { id } });

    res.status(200).json({
      success: true,
      message: 'Đã xóa link ghim Zalo thành công.'
    });
  } catch (err) {
    next(err);
  }
};

// [GET] /api/v1/portal/manage/feedbacks
// Lấy danh sách phản hồi / khiếu nại gửi từ các nhóm Zalo về
const getPortalFeedbacks = async (req, res, next) => {
  try {
    const userId = req.effectiveUserId;
    const { status, portalLinkId } = req.query;

    const whereFilter = {
      portalLink: { userId }
    };

    if (status) {
      whereFilter.status = status;
    }

    if (portalLinkId) {
      whereFilter.portalLinkId = portalLinkId;
    }

    const feedbacks = await prisma.portalFeedback.findMany({
      where: whereFilter,
      include: {
        portalLink: { select: { id: true, name: true } },
        customer: { select: { id: true, name: true, phone: true } }
      },
      orderBy: { createdAt: 'desc' }
    });

    res.status(200).json({
      success: true,
      data: feedbacks
    });
  } catch (err) {
    next(err);
  }
};

// [PUT] /api/v1/portal/manage/feedbacks/:id
// Xử lý phản hồi (Đánh dấu đã giải quyết hoặc bác bỏ)
const resolvePortalFeedback = async (req, res, next) => {
  try {
    const userId = req.effectiveUserId;
    const { id } = req.params;
    const { status = 'resolved', adminNote } = req.body;

    const feedback = await prisma.portalFeedback.findFirst({
      where: {
        id,
        portalLink: { userId }
      }
    });

    if (!feedback) {
      throw new NotFoundError('Không tìm thấy phản hồi.');
    }

    const updated = await prisma.portalFeedback.update({
      where: { id },
      data: {
        status,
        adminNote: adminNote?.trim() || null,
        resolvedAt: status === 'resolved' ? new Date() : null
      }
    });

    res.status(200).json({
      success: true,
      message: 'Cập nhật trạng thái phản hồi thành công.',
      data: updated
    });
  } catch (err) {
    next(err);
  }
};

// [POST] /api/v1/portal/manage/links/:id/publish
// Chủ buôn bấm công bố số liệu mới cho 1 link ghim Zalo
const publishPortalData = async (req, res, next) => {
  try {
    const userId = req.effectiveUserId;
    const { id } = req.params;

    const link = await prisma.portalLink.findFirst({
      where: { id, userId, isActive: true }
    });

    if (!link) {
      throw new NotFoundError('Không tìm thấy link nhóm Zalo hoặc link đã bị khóa.');
    }

    const now = new Date();
    const updated = await prisma.portalLink.update({
      where: { id },
      data: { lastPublishedAt: now }
    });

    res.status(200).json({
      success: true,
      message: 'Đã công bố số liệu mới nhất cho khách hàng xem thành công!',
      data: {
        id: updated.id,
        lastPublishedAt: updated.lastPublishedAt
      }
    });
  } catch (err) {
    next(err);
  }
};

// [POST] /api/v1/portal/manage/links/publish-all
// Chủ buôn bấm công bố số liệu mới cho TẤT CẢ các link ghim Zalo
const publishAllPortalData = async (req, res, next) => {
  try {
    const userId = req.effectiveUserId;
    const now = new Date();

    const result = await prisma.portalLink.updateMany({
      where: { userId, isActive: true },
      data: { lastPublishedAt: now }
    });

    res.status(200).json({
      success: true,
      message: `Đã công bố số liệu mới cho toàn bộ ${result.count} nhóm Zalo!`,
      data: {
        count: result.count,
        lastPublishedAt: now
      }
    });
  } catch (err) {
    next(err);
  }
};

/**
 * [POST] /api/v1/portal/sync-invoice/:token/:invoiceId
 * Đồng bộ video hóa đơn TransactionInvoice lên Cloudflare R2 qua portal công khai.
 * Xác thực bằng portal token + session token (không cần Bearer token của chủ buôn).
 */
const syncInvoiceViaPortal = async (req, res, next) => {
  try {
    const { token, invoiceId } = req.params;
    const fs = require('fs');
    const path = require('path');
    const { uploadToCloudStorage } = require('../utils/cloudStorage');

    // Xác thực portal link
    const portalLink = await prisma.portalLink.findUnique({
      where: { token },
    });

    if (!portalLink || !portalLink.isActive) {
      throw new NotFoundError('Đường dẫn không tồn tại hoặc đã bị thu hồi.');
    }

    // Xác thực session PIN nếu link có PIN
    if (portalLink.pin && !verifyPortalSession(req, portalLink)) {
      return res.status(401).json({
        success: false,
        code: 'PIN_REQUIRED',
        message: 'Phiên truy cập đã hết hạn. Vui lòng xác thực mã PIN lại.',
      });
    }

    // Tìm invoice và xác thực nó thuộc về chủ buôn sở hữu portal link
    const invoice = await prisma.transactionInvoice.findFirst({
      where: {
        id: invoiceId,
        userId: portalLink.userId,
      },
    });

    if (!invoice) {
      throw new NotFoundError('Không tìm thấy ảnh hóa đơn hoặc bạn không có quyền truy cập.');
    }

    // Nếu đã có link Cloudflare R2 (HTTP/HTTPS) rồi thì trả về luôn
    if (invoice.imageUrl && (invoice.imageUrl.startsWith('http://') || invoice.imageUrl.startsWith('https://'))) {
      return res.json({
        success: true,
        message: 'Tệp đã được lưu trữ trên đám mây.',
        data: { id: invoice.id, imageUrl: invoice.imageUrl },
      });
    }

    // Nếu vẫn còn link /uploads/ cục bộ — thử upload Cloudflare R2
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
            message: 'Đồng bộ video lên Cloudflare R2 thành công!',
            data: { id: invoice.id, imageUrl: cloudUrl },
          });
        }
      }

      // File hết hạn trên server (bị xóa sau khi server restart)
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

const publishByToken = async (req, res, next) => {
  try {
    const { token } = req.params;
    const portalLink = await prisma.portalLink.findUnique({
      where: { token }
    });

    if (!portalLink || !portalLink.isActive) {
      throw new NotFoundError('Đường dẫn không tồn tại hoặc đã bị thu hồi.');
    }

    const isOwner = checkIsOwner(req, portalLink);
    if (!isOwner) {
      throw new ForbiddenError('Chỉ có chủ buôn mới có quyền bấm công bố số liệu mới.');
    }

    const now = new Date();
    const updated = await prisma.portalLink.update({
      where: { id: portalLink.id },
      data: { lastPublishedAt: now }
    });

    res.status(200).json({
      success: true,
      message: 'Đã công bố số liệu mới nhất cho khách hàng xem thành công!',
      data: {
        id: updated.id,
        lastPublishedAt: updated.lastPublishedAt
      }
    });
  } catch (err) {
    next(err);
  }
};

// ─────────────────────────────────────────────────────────────
// 3. TÍNH NĂNG BÁO HÀNG & CHỐT ĐƠN CHO NHÀ HÀNG (HÔM NAY / HÔM SAU)
// ─────────────────────────────────────────────────────────────

// Helper chuẩn hóa ngày theo giờ Việt Nam (UTC+7)
const getVnDateRange = (dateInput, dateType = 'today') => {
  const now = new Date();
  const vnNow = new Date(now.getTime() + 7 * 60 * 60 * 1000);

  let targetYear = vnNow.getUTCFullYear();
  let targetMonth = vnNow.getUTCMonth();
  let targetDay = vnNow.getUTCDate();

  if (dateInput) {
    let cleanStr = String(dateInput).trim();
    if (cleanStr.includes('/')) {
      const parts = cleanStr.split('/');
      if (parts.length === 3) {
        cleanStr = `${parts[2]}-${parts[1].padStart(2, '0')}-${parts[0].padStart(2, '0')}`;
      }
    }
    const match = cleanStr.match(/^(\d{4})-(\d{2})-(\d{2})/);
    if (match) {
      targetYear = parseInt(match[1], 10);
      targetMonth = parseInt(match[2], 10) - 1;
      targetDay = parseInt(match[3], 10);
    }
  } else if (dateType === 'tomorrow') {
    const tomorrow = new Date(Date.UTC(targetYear, targetMonth, targetDay + 1));
    targetYear = tomorrow.getUTCFullYear();
    targetMonth = tomorrow.getUTCMonth();
    targetDay = tomorrow.getUTCDate();
  }

  // startOfDay và endOfDay theo giờ Việt Nam UTC+7
  const startOfDay = new Date(Date.UTC(targetYear, targetMonth, targetDay, 0, 0, 0, 0) - 7 * 60 * 60 * 1000);
  const endOfDay = new Date(Date.UTC(targetYear, targetMonth, targetDay, 23, 59, 59, 999) - 7 * 60 * 60 * 1000);
  const normalizedDate = new Date(Date.UTC(targetYear, targetMonth, targetDay, 0, 0, 0, 0));
  const yyyy = String(targetYear);
  const mm = String(targetMonth + 1).padStart(2, '0');
  const dd = String(targetDay).padStart(2, '0');
  const dateString = `${yyyy}-${mm}-${dd}`;
  const displayDate = `${dd}/${mm}/${yyyy}`;

  return {
    startOfDay,
    endOfDay,
    normalizedDate,
    dateString,
    displayDate,
  };
};

// [POST] /api/v1/portal/delivery-request/:token
// Khách hàng / Nhà hàng gửi hoặc cập nhật báo hàng từ Portal
const submitDeliveryRequest = async (req, res, next) => {
  try {
    const { token } = req.params;
    const { customerId, customerIds, dateType = 'today', deliveryDate, note } = req.body;

    const portalLink = await prisma.portalLink.findUnique({
      where: { token },
      include: {
        customers: {
          where: {
            customer: {
              isActive: true,
            },
          },
          include: { customer: true }
        }
      }
    });

    if (!portalLink || !portalLink.isActive) {
      throw new NotFoundError('Đường dẫn không tồn tại hoặc đã bị thu hồi.');
    }

    // Xác định danh sách khách hàng báo hàng (hỗ trợ cả mảng customerIds hoặc customerId đơn lẻ)
    let targetCustomerIds = [];
    if (Array.isArray(customerIds) && customerIds.length > 0) {
      targetCustomerIds = Array.from(new Set(customerIds.filter(Boolean)));
    } else if (customerId) {
      targetCustomerIds = [customerId];
    } else if (portalLink.customers && portalLink.customers.length > 0) {
      targetCustomerIds = [portalLink.customers[0].customerId];
    } else {
      throw new BadRequestError('Không tìm thấy thông tin khách hàng liên kết với đường dẫn này.');
    }

    // Lọc các khách hàng hợp lệ thuộc portalLink
    const validPortalCustMap = new Map(portalLink.customers.map(c => [c.customerId, c.customer]));
    const validTargetIds = targetCustomerIds.filter(id => validPortalCustMap.has(id));

    if (validTargetIds.length === 0) {
      throw new BadRequestError('Các khách hàng được chọn không thuộc danh sách quản lý của nhóm này.');
    }

    const { startOfDay, endOfDay, normalizedDate, dateString, displayDate } = getVnDateRange(deliveryDate, dateType);

    const results = [];
    for (const targetCustomerId of validTargetIds) {
      // Tìm đơn báo hàng đã có trong ngày đó
      const existing = await prisma.portalDeliveryRequest.findFirst({
        where: {
          portalLinkId: portalLink.id,
          customerId: targetCustomerId,
          deliveryDate: {
            gte: startOfDay,
            lte: endOfDay
          }
        }
      });

      let itemResult;
      if (existing) {
        itemResult = await prisma.portalDeliveryRequest.update({
          where: { id: existing.id },
          data: {
            dateType: dateType || existing.dateType,
            deliveryDate: normalizedDate,
            note: note !== undefined ? note : existing.note,
            status: 'pending',
            isConfirmed: false,
            confirmedAt: null,
            updatedAt: new Date()
          },
          include: {
            customer: { select: { id: true, name: true, phone: true } }
          }
        });
      } else {
        itemResult = await prisma.portalDeliveryRequest.create({
          data: {
            userId: portalLink.userId,
            portalLinkId: portalLink.id,
            customerId: targetCustomerId,
            deliveryDate: normalizedDate,
            dateType: dateType || 'today',
            note: note || '',
            status: 'pending',
            isConfirmed: false
          },
          include: {
            customer: { select: { id: true, name: true, phone: true } }
          }
        });
      }

      // Gửi thông báo real-time qua Socket nếu có kết nối
      try {
        emitWorkspaceEvent(portalLink.userId, 'PORTAL_DELIVERY_REQUEST', {
          type: 'PORTAL_DELIVERY_REQUEST',
          requestId: itemResult.id,
          customerId: targetCustomerId,
          customerName: itemResult.customer?.name,
          deliveryDate: dateString,
          displayDate
        });
      } catch (_) { }

      results.push(itemResult);
    }

    const firstResult = results[0];
    const successMsg = results.length > 1
      ? `Đã gửi báo lấy hàng cho ${results.length} cơ sở vào ngày ${displayDate} thành công!`
      : `Đã gửi báo lấy hàng cho ngày ${displayDate} thành công!`;

    res.status(200).json({
      success: true,
      message: successMsg,
      data: {
        ...firstResult,
        formattedDeliveryDate: displayDate,
        dateString,
        results
      }
    });
  } catch (err) {
    next(err);
  }
};

// [GET] /api/v1/portal/delivery-request/:token
// Lấy các lượt báo hàng gần đây trên cổng portal
const getPortalDeliveryRequests = async (req, res, next) => {
  try {
    const { token } = req.params;
    const portalLink = await prisma.portalLink.findUnique({
      where: { token },
      select: { id: true, isActive: true }
    });

    if (!portalLink || !portalLink.isActive) {
      throw new NotFoundError('Đường dẫn không tồn tại hoặc đã bị thu hồi.');
    }

    // Lấy các request trong khoảng 7 ngày qua và tương lai
    const now = new Date();
    const pastDate = new Date(now.getTime() - 4 * 24 * 60 * 60 * 1000);
    const futureDate = new Date(now.getTime() + 4 * 24 * 60 * 60 * 1000);

    const requests = await prisma.portalDeliveryRequest.findMany({
      where: {
        portalLinkId: portalLink.id,
        status: { not: 'cancelled' },
        deliveryDate: {
          gte: pastDate,
          lte: futureDate
        }
      },
      include: {
        customer: { select: { id: true, name: true, phone: true } }
      },
      orderBy: { deliveryDate: 'asc' }
    });

    const formatted = requests.map(r => {
      const d = new Date(r.deliveryDate);
      const dd = String(d.getUTCDate()).padStart(2, '0');
      const mm = String(d.getUTCMonth() + 1).padStart(2, '0');
      const yyyy = d.getUTCFullYear();
      return {
        ...r,
        formattedDeliveryDate: `${dd}/${mm}/${yyyy}`,
        dateString: `${yyyy}-${mm}-${dd}`
      };
    });

    res.status(200).json({
      success: true,
      data: formatted
    });
  } catch (err) {
    next(err);
  }
};

// [DELETE] /api/v1/portal/delivery-request/:token/:id
// Khách hủy báo hàng
const cancelDeliveryRequest = async (req, res, next) => {
  try {
    const { token, id } = req.params;
    const portalLink = await prisma.portalLink.findUnique({
      where: { token },
      select: { id: true, isActive: true }
    });

    if (!portalLink || !portalLink.isActive) {
      throw new NotFoundError('Đường dẫn không tồn tại hoặc đã bị thu hồi.');
    }

    const request = await prisma.portalDeliveryRequest.findFirst({
      where: {
        id,
        portalLinkId: portalLink.id
      }
    });

    if (!request) {
      throw new NotFoundError('Không tìm thấy yêu cầu báo hàng.');
    }

    await prisma.portalDeliveryRequest.update({
      where: { id: request.id },
      data: {
        status: 'cancelled',
        updatedAt: new Date()
      }
    });

    res.status(200).json({
      success: true,
      message: 'Đã hủy báo hàng thành công!'
    });
  } catch (err) {
    next(err);
  }
};

// [GET] /api/v1/portal/manage/delivery-requests
// Chủ buôn lấy danh sách nhà hàng báo hàng theo ngày và đối soát công nợ
const getAdminDeliveryRequests = async (req, res, next) => {
  try {
    const userId = req.effectiveUserId;
    const { date, dateType = 'today' } = req.query;

    const { startOfDay, endOfDay, normalizedDate, dateString, displayDate } = getVnDateRange(date, dateType);

    // Lấy tất cả request báo hàng trong ngày của chủ buôn
    const requests = await prisma.portalDeliveryRequest.findMany({
      where: {
        userId,
        deliveryDate: {
          gte: startOfDay,
          lte: endOfDay
        },
        status: { not: 'cancelled' }
      },
      include: {
        customer: { select: { id: true, name: true, phone: true, address: true } },
        portalLink: { select: { id: true, name: true, token: true } }
      },
      orderBy: { createdAt: 'desc' }
    });

    // Lấy thông tin công nợ phát sinh trong ngày này cho các khách hàng trên
    const customerIds = requests.map(r => r.customerId);
    let transactionsMap = {};

    if (customerIds.length > 0) {
      const transactions = await prisma.transaction.findMany({
        where: {
          userId,
          customerId: { in: customerIds },
          date: {
            gte: startOfDay,
            lte: endOfDay
          }
        },
        select: {
          id: true,
          customerId: true,
          totalAmount: true
        }
      });

      transactions.forEach(tx => {
        if (!transactionsMap[tx.customerId]) {
          transactionsMap[tx.customerId] = {
            count: 0,
            totalAmount: 0
          };
        }
        transactionsMap[tx.customerId].count += 1;
        transactionsMap[tx.customerId].totalAmount += Number(tx.totalAmount || 0);
      });
    }

    const items = requests.map(r => {
      const txInfo = transactionsMap[r.customerId];
      const hasDebt = Boolean(txInfo && txInfo.count > 0);
      return {
        ...r,
        formattedDeliveryDate: displayDate,
        dateString,
        hasDebt,
        debtCount: txInfo ? txInfo.count : 0,
        debtAmount: txInfo ? txInfo.totalAmount : 0
      };
    });

    const totalRequests = items.length;
    const confirmedCount = items.filter(i => i.isConfirmed).length;
    const billedCount = items.filter(i => i.hasDebt).length;
    const unbilledCount = totalRequests - billedCount;
    const unbilledCustomers = items.filter(i => !i.hasDebt).map(i => ({
      requestId: i.id,
      customerId: i.customerId,
      name: i.customer?.name,
      phone: i.customer?.phone,
      note: i.note,
      isConfirmed: i.isConfirmed
    }));

    res.status(200).json({
      success: true,
      data: {
        date: dateString,
        formattedDate: displayDate,
        summary: {
          totalRequests,
          confirmedCount,
          billedCount,
          unbilledCount
        },
        requests: items,
        unbilledCustomers
      }
    });
  } catch (err) {
    next(err);
  }
};

// [PUT] /api/v1/portal/manage/delivery-requests/:id/confirm
// Chủ buôn chốt / hủy chốt có hàng cho nhà hàng
const confirmDeliveryRequest = async (req, res, next) => {
  try {
    const userId = req.effectiveUserId;
    const { id } = req.params;
    const { isConfirmed = true } = req.body;

    const request = await prisma.portalDeliveryRequest.findFirst({
      where: { id, userId }
    });

    if (!request) {
      throw new NotFoundError('Không tìm thấy yêu cầu báo hàng.');
    }

    const updated = await prisma.portalDeliveryRequest.update({
      where: { id },
      data: {
        isConfirmed: Boolean(isConfirmed),
        status: isConfirmed ? 'confirmed' : 'pending',
        confirmedAt: isConfirmed ? new Date() : null,
        updatedAt: new Date()
      },
      include: {
        customer: { select: { id: true, name: true } }
      }
    });

    res.status(200).json({
      success: true,
      message: isConfirmed ? 'Đã chốt có hàng cho nhà hàng thành công!' : 'Đã hủy chốt hàng.',
      data: updated
    });
  } catch (err) {
    next(err);
  }
};

// [PUT] /api/v1/portal/manage/delivery-requests/bulk-confirm
// Chủ buôn chốt hàng loạt
const bulkConfirmDeliveryRequests = async (req, res, next) => {
  try {
    const userId = req.effectiveUserId;
    const { ids, date, dateType = 'today', isConfirmed = true } = req.body;

    let whereClause = { userId, status: { not: 'cancelled' } };

    if (Array.isArray(ids) && ids.length > 0) {
      whereClause.id = { in: ids };
    } else {
      const { startOfDay, endOfDay } = getVnDateRange(date, dateType);
      whereClause.deliveryDate = {
        gte: startOfDay,
        lte: endOfDay
      };
    }

    const result = await prisma.portalDeliveryRequest.updateMany({
      where: whereClause,
      data: {
        isConfirmed: Boolean(isConfirmed),
        status: isConfirmed ? 'confirmed' : 'pending',
        confirmedAt: isConfirmed ? new Date() : null,
        updatedAt: new Date()
      }
    });

    res.status(200).json({
      success: true,
      message: `Đã ${isConfirmed ? 'chốt' : 'hủy chốt'} ${result.count} nhà hàng có hàng!`,
      data: { count: result.count }
    });
  } catch (err) {
    next(err);
  }
};

// [GET] /api/v1/portal/manage/delivery-requests/unbilled
// Kiểm tra danh sách các khách hàng đã báo hàng nhưng CHƯA CÓ CÔNG NỢ trong ngày
const checkUnbilledDeliveryRequests = async (req, res, next) => {
  try {
    const userId = req.effectiveUserId;
    const { date, dateType = 'today' } = req.query;

    const { startOfDay, endOfDay, dateString, displayDate } = getVnDateRange(date, dateType);

    const requests = await prisma.portalDeliveryRequest.findMany({
      where: {
        userId,
        deliveryDate: {
          gte: startOfDay,
          lte: endOfDay
        },
        status: { not: 'cancelled' }
      },
      include: {
        customer: { select: { id: true, name: true, phone: true } },
        portalLink: { select: { id: true, name: true } }
      }
    });

    if (requests.length === 0) {
      return res.status(200).json({
        success: true,
        data: {
          date: dateString,
          formattedDate: displayDate,
          totalRequests: 0,
          billedCount: 0,
          unbilledCount: 0,
          unbilledCustomers: []
        }
      });
    }

    const customerIds = requests.map(r => r.customerId);
    const existingTransactions = await prisma.transaction.findMany({
      where: {
        userId,
        customerId: { in: customerIds },
        date: {
          gte: startOfDay,
          lte: endOfDay
        }
      },
      select: { customerId: true }
    });

    const billedCustomerSet = new Set(existingTransactions.map(t => t.customerId));

    const unbilledCustomers = requests
      .filter(r => !billedCustomerSet.has(r.customerId))
      .map(r => ({
        requestId: r.id,
        customerId: r.customerId,
        customerName: r.customer?.name || 'Khách hàng',
        phone: r.customer?.phone,
        portalName: r.portalLink?.name,
        note: r.note,
        isConfirmed: r.isConfirmed
      }));

    res.status(200).json({
      success: true,
      data: {
        date: dateString,
        formattedDate: displayDate,
        totalRequests: requests.length,
        billedCount: requests.length - unbilledCustomers.length,
        unbilledCount: unbilledCustomers.length,
        unbilledCustomers
      }
    });
  } catch (err) {
    next(err);
  }
};

// [DELETE] /api/v1/portal/manage/delivery-requests/:id
// Chủ buôn xóa lượt báo hàng
const deleteAdminDeliveryRequest = async (req, res, next) => {
  try {
    const userId = req.effectiveUserId;
    const { id } = req.params;

    const request = await prisma.portalDeliveryRequest.findFirst({
      where: { id, userId }
    });

    if (!request) {
      throw new NotFoundError('Không tìm thấy yêu cầu báo hàng.');
    }

    await prisma.portalDeliveryRequest.delete({
      where: { id }
    });

    res.status(200).json({
      success: true,
      message: 'Đã xóa lượt báo hàng thành công!'
    });
  } catch (err) {
    next(err);
  }
};

// Helper lấy số ngày trong tháng
const getDaysInMonthForSalary = (year, month) => {
  return new Date(year, month, 0).getDate();
};

// Helper parse monthKey "MM/YYYY"
const parseMonthKeyForSalary = (monthKey) => {
  if (!monthKey || typeof monthKey !== 'string') return null;
  const parts = monthKey.split('/');
  if (parts.length !== 2) return null;
  const month = parseInt(parts[0], 10);
  const year = parseInt(parts[1], 10);
  if (isNaN(month) || isNaN(year) || month < 1 || month > 12) return null;
  return { month, year };
};

// [GET] /api/v1/portal/employee-salary/info/:token
// Lấy thông tin cơ bản để xác thực PIN tra cứu lương nhân viên
const getEmployeeSalaryPortalInfo = async (req, res, next) => {
  try {
    const { token } = req.params;
    let decoded;
    try {
      decoded = jwt.verify(token, PORTAL_SESSION_SECRET);
    } catch (e) {
      throw new NotFoundError('Đường dẫn tra cứu không hợp lệ hoặc đã hết hạn.');
    }

    if (decoded.type !== 'EMPLOYEE_SALARY' || !decoded.employeeId) {
      throw new BadRequestError('Loại đường dẫn tra cứu không hợp lệ.');
    }

    const employee = await prisma.employee.findUnique({
      where: { id: decoded.employeeId },
      include: {
        user: { select: { id: true, name: true, phone: true } },
      },
    });

    if (!employee || !employee.isActive) {
      throw new NotFoundError('Nhân viên không tồn tại hoặc đã ngừng hoạt động.');
    }

    const cleanPhone = (employee.phone || '').replace(/[^0-9]/g, '');
    const hasPin = cleanPhone.length >= 4;

    res.status(200).json({
      success: true,
      data: {
        employeeName: employee.name,
        role: employee.role || 'Nhân viên',
        merchantName: employee.user?.name || 'Cửa hàng',
        hasPin,
        pinHint: hasPin ? `Nhập 4 số cuối số điện thoại (...${cleanPhone.slice(-4)})` : null,
      },
    });
  } catch (err) {
    next(err);
  }
};

// [GET] /api/v1/portal/employee-salary/data/:token
// Lấy chi tiết lương, các đợt tạm ứng, chấm công và ngày nghỉ theo tháng
const getEmployeeSalaryPortalData = async (req, res, next) => {
  try {
    const { token } = req.params;
    const { monthKey, pin } = req.query;
    const headerPin = req.headers['x-portal-pin'];
    const clientPin = (headerPin || pin || '').toString().trim();

    let decoded;
    try {
      decoded = jwt.verify(token, PORTAL_SESSION_SECRET);
    } catch (e) {
      throw new NotFoundError('Đường dẫn tra cứu không hợp lệ hoặc đã hết hạn.');
    }

    if (decoded.type !== 'EMPLOYEE_SALARY' || !decoded.employeeId) {
      throw new BadRequestError('Loại đường dẫn tra cứu không hợp lệ.');
    }

    const employee = await prisma.employee.findUnique({
      where: { id: decoded.employeeId },
      include: {
        user: { select: { id: true, name: true, phone: true } },
      },
    });

    if (!employee || !employee.isActive) {
      throw new NotFoundError('Nhân viên không tồn tại hoặc đã ngừng hoạt động.');
    }

    const { ownerCode, employees: allActiveEmps } = await ensureSalaryPortalCodes(employee.userId);
    const matchedEmpInStore = allActiveEmps.find((e) => e.id === employee.id);
    const empAccessCode = matchedEmpInStore?.accessCode || employee.accessCode;
    const cleanPhone = (employee.phone || '').replace(/[^0-9]/g, '');
    const phoneLast4 = cleanPhone.length >= 4 ? cleanPhone.slice(-4) : null;

    const isValidPin =
      (empAccessCode && clientPin === empAccessCode) ||
      (phoneLast4 && clientPin === phoneLast4) ||
      (ownerCode && clientPin === ownerCode);

    if ((empAccessCode || phoneLast4) && !isValidPin) {
      throw new ForbiddenError('Mã xác thực không chính xác. Vui lòng kiểm tra lại mã được cấp.');
    }

    // Xác định tháng xem
    let targetMonthKey = monthKey;
    if (!targetMonthKey) {
      const now = new Date();
      targetMonthKey = `${(now.getMonth() + 1).toString().padStart(2, '0')}/${now.getFullYear()}`;
    }

    const parsed = parseMonthKeyForSalary(targetMonthKey);
    if (!parsed) {
      throw new BadRequestError('Định dạng tháng không hợp lệ (MM/YYYY).');
    }

    const { month, year } = parsed;
    const totalDaysInMonth = getDaysInMonthForSalary(year, month);
    const startOfMonth = new Date(year, month - 1, 1);
    const endOfMonth = new Date(year, month, 0, 23, 59, 59, 999);

    // 1. Chấm công trong tháng
    const attendances = await prisma.attendance.findMany({
      where: {
        employeeId: employee.id,
        date: { gte: startOfMonth, lte: endOfMonth },
      },
      orderBy: { date: 'asc' },
    });

    const { eligibleDays, joinedMidMonth, startDayInMonth } = getEligibleDaysForEmployee(
      employee.startDate,
      year,
      month,
      totalDaysInMonth
    );

    let workingDays = eligibleDays;
    let fullDaysCount = 0;
    let halfDaysCount = 0;
    let absentDaysCount = 0;

    attendances.forEach((att) => {
      const attD = new Date(att.date);
      if (attD.getDate() >= startDayInMonth) {
        if (att.status === 'ABSENT') {
          workingDays -= 1.0;
          absentDaysCount += 1;
        } else if (att.status === 'PRESENT' && att.shift === 'HALF') {
          workingDays -= 0.5;
          halfDaysCount += 1;
        } else if (att.status === 'PRESENT') {
          fullDaysCount += 1;
        }
      }
    });

    workingDays = Math.max(0, workingDays);

    // 2. Tạm ứng trong tháng
    const advances = await prisma.salaryAdvance.findMany({
      where: {
        employeeId: employee.id,
        date: { gte: startOfMonth, lte: endOfMonth },
      },
      orderBy: { date: 'asc' },
    });
    const totalAdvances = advances.reduce((sum, adv) => sum + parseFloat(adv.amount), 0);

    // 3. Chốt thanh toán lương (nếu chủ đã chốt)
    const payment = await prisma.salaryPayment.findFirst({
      where: {
        employeeId: employee.id,
        monthKey: targetMonthKey,
      },
    });

    const baseSalary = parseFloat(employee.baseSalary);
    const dailySalary = Math.round(baseSalary / totalDaysInMonth);
    let calculatedSalary = 0;
    if (eligibleDays > 0) {
      if (joinedMidMonth) {
        calculatedSalary = Math.round(dailySalary * workingDays);
      } else {
        const leaveDays = absentDaysCount + halfDaysCount * 0.5;
        calculatedSalary = Math.max(0, baseSalary - Math.round(leaveDays * dailySalary));
      }
    }
    const bonus = payment ? parseFloat(payment.bonus) : 0;
    const deductions = payment ? parseFloat(payment.deductions) : 0;
    const finalAmount = payment
      ? parseFloat(payment.finalAmount)
      : Math.max(0, calculatedSalary - totalAdvances);

    // Danh sách ngày nghỉ / nửa buổi đối soát
    const leaves = attendances
      .filter((att) => {
        const attD = new Date(att.date);
        return attD.getDate() >= startDayInMonth && (att.status === 'ABSENT' || (att.status === 'PRESENT' && att.shift === 'HALF'));
      })
      .map((att) => ({
        id: att.id,
        date: att.date.toISOString().split('T')[0],
        status: att.status,
        shift: att.shift,
        note: att.note || '',
      }));

    res.status(200).json({
      success: true,
      data: {
        employee: {
          id: employee.id,
          name: employee.name,
          role: employee.role || 'Nhân viên',
          phone: employee.phone,
        },
        merchant: {
          name: employee.user?.name || 'Cửa hàng',
          phone: employee.user?.phone,
        },
        monthKey: targetMonthKey,
        totalDaysInMonth,
        workingDays,
        stats: {
          fullDaysCount,
          halfDaysCount,
          absentDaysCount,
        },
        salary: {
          baseSalary,
          dailySalary,
          calculatedSalary,
          totalAdvances,
          bonus,
          deductions,
          finalAmount,
          isPaid: !!payment,
          paidAt: payment ? payment.paidAt : null,
          paymentNote: payment ? payment.note : null,
        },
        advances: advances.map((adv) => ({
          id: adv.id,
          amount: parseFloat(adv.amount),
          date: adv.date.toISOString().split('T')[0],
          note: adv.note || '',
        })),
        leaves,
        attendances: attendances.map((att) => ({
          id: att.id,
          date: att.date.toISOString().split('T')[0],
          status: att.status,
          shift: att.shift,
          note: att.note || '',
        })),
      },
    });
  } catch (err) {
    next(err);
  }
};

// Helper tính toán dữ liệu bảng lương chi tiết cho 1 nhân viên trên Portal
const buildEmployeePortalSalaryDetail = async ({
  employee,
  year,
  month,
  totalDaysInMonth,
  targetMonthKey,
  attendances = [],
  advances = [],
  payments = [],
}) => {
  const { eligibleDays, joinedMidMonth, startDayInMonth, isBeforeJoined } = getEligibleDaysForEmployee(
    employee.startDate,
    year,
    month,
    totalDaysInMonth
  );

  const startDayText =
    joinedMidMonth && startDayInMonth > 1
      ? `(từ ${startDayInMonth.toString().padStart(2, '0')}/${month.toString().padStart(2, '0')})`
      : '';

  let leaveDays = 0;
  let absentDaysCount = 0;
  let halfDaysCount = 0;
  let fullDaysCount = 0;

  attendances.forEach((att) => {
    const attD = new Date(att.date);
    if (attD.getDate() >= startDayInMonth) {
      if (att.status === 'ABSENT') {
        leaveDays += att.shift === 'HALF' ? 0.5 : 1.0;
        absentDaysCount += 1;
      } else if (att.status === 'PRESENT' && att.shift === 'HALF') {
        leaveDays += 0.5;
        halfDaysCount += 1;
      } else if (att.status === 'PRESENT') {
        fullDaysCount += 1;
      }
    }
  });

  const workingDays = Math.max(0, eligibleDays - leaveDays);
  const baseSalary = parseFloat(employee.baseSalary) || 0;
  const dailySalary = Math.round(baseSalary / totalDaysInMonth);
  const leaveDeduction = Math.round(leaveDays * dailySalary);

  let calculatedSalary = 0;
  if (eligibleDays > 0) {
    if (joinedMidMonth) {
      calculatedSalary = Math.max(0, Math.round((baseSalary / totalDaysInMonth) * workingDays));
    } else {
      calculatedSalary = Math.max(0, baseSalary - leaveDeduction);
    }
  }

  const totalAdvances = advances.reduce((sum, adv) => sum + parseFloat(adv.amount || 0), 0);
  const paidPayments = (payments || []).filter((p) => p.status === 'PAID');
  const totalPaidSalary = paidPayments.reduce((sum, p) => sum + parseFloat(p.finalAmount || 0), 0);

  const carryOver = await calculateCarryOver(employee.id, baseSalary, targetMonthKey, employee.startDate);
  const monthNetSalary = Math.max(0, calculatedSalary - totalAdvances + carryOver);
  const remainingSalary = Math.max(0, monthNetSalary - totalPaidSalary);

  const isPaid = totalPaidSalary > 0 && remainingSalary <= 0;
  const isPartiallyPaid = totalPaidSalary > 0 && remainingSalary > 0;
  const finalAmount = isPartiallyPaid ? remainingSalary : monthNetSalary;
  const latestPayment = paidPayments.length > 0 ? paidPayments[0] : null;

  const leaves = attendances
    .filter((att) => {
      const attD = new Date(att.date);
      return (
        attD.getDate() >= startDayInMonth &&
        (att.status === 'ABSENT' || (att.status === 'PRESENT' && att.shift === 'HALF'))
      );
    })
    .map((att) => ({
      id: att.id,
      date: att.date instanceof Date ? att.date.toISOString().split('T')[0] : att.date,
      status: att.status,
      shift: att.shift,
      note: att.note || '',
    }));

  const formattedAdvances = advances.map((adv) => ({
    id: adv.id,
    date: adv.date instanceof Date ? adv.date.toISOString().split('T')[0] : adv.date,
    amount: parseFloat(adv.amount || 0),
    note: adv.note || '',
  }));

  return {
    employee: {
      id: employee.id,
      name: employee.name,
      phone: employee.phone,
      role: employee.role || 'Nhân viên',
      accessCode: employee.accessCode || null,
      startDate: employee.startDate || null,
    },
    monthKey: targetMonthKey,
    totalDaysInMonth,
    eligibleDays,
    workingDays,
    joinedMidMonth,
    startDayInMonth,
    startDayText,
    isBeforeJoined,
    stats: {
      leaveDays,
      leaveDeduction,
      totalAdvances,
      totalPaidSalary,
      absentDaysCount,
      halfDaysCount,
      fullDaysCount,
    },
    salary: {
      baseSalary,
      dailySalary,
      calculatedSalary,
      totalAdvances,
      totalPaidSalary,
      monthNetSalary,
      remainingSalary,
      finalAmount,
      carryOver,
      isPaid,
      isPartiallyPaid,
    },
    payment: {
      isPaid,
      isPartiallyPaid,
      totalPaidSalary,
      paidAt: latestPayment ? latestPayment.paidAt : null,
      finalAmount: isPaid ? totalPaidSalary : finalAmount,
      note: latestPayment ? latestPayment.note : null,
    },
    advances: formattedAdvances,
    leaves,
  };
};

// [GET] /api/v1/portal/staff/info/:token
// Lấy thông tin cổng nhân sự chung hoặc riêng (yêu cầu mã xác thực cá nhân hoặc mã chủ cơ sở)
const getStaffPortalInfo = async (req, res, next) => {
  try {
    const { token } = req.params;
    let decoded;
    try {
      decoded = jwt.verify(token, PORTAL_SESSION_SECRET);
    } catch (e) {
      throw new NotFoundError('Đường dẫn tra cứu không hợp lệ hoặc đã hết hạn.');
    }

    if (decoded.type === 'STAFF_PORTAL') {
      const { user, employees } = await ensureSalaryPortalCodes(decoded.userId);

      if (!user) {
        throw new NotFoundError('Không tìm thấy thông tin cửa hàng.');
      }

      return res.status(200).json({
        success: true,
        data: {
          isGeneral: true,
          merchantName: user.name || 'Cửa hàng',
          requireAccessCode: true,
          rulesDisabled: true,
          employees: employees.map((e) => ({
            id: e.id,
            name: e.name,
            role: e.role || 'Nhân viên',
            hasPin: true,
          })),
        },
      });
    } else if (decoded.type === 'EMPLOYEE_SALARY') {
      const employee = await prisma.employee.findUnique({
        where: { id: decoded.employeeId },
        include: { user: { select: { id: true, name: true, phone: true } } },
      });

      if (!employee || !employee.isActive) {
        throw new NotFoundError('Nhân viên không tồn tại hoặc đã ngừng hoạt động.');
      }

      await ensureSalaryPortalCodes(employee.userId);
      const cleanPhone = (employee.phone || '').replace(/[^0-9]/g, '');

      return res.status(200).json({
        success: true,
        data: {
          isGeneral: false,
          employeeId: employee.id,
          employeeName: employee.name,
          role: employee.role || 'Nhân viên',
          merchantName: employee.user?.name || 'Cửa hàng',
          hasPin: true,
          requireAccessCode: true,
          rulesDisabled: true,
          pinHint: cleanPhone.length >= 4
            ? `Nhập mã xác thực hoặc 4 số cuối SĐT (...${cleanPhone.slice(-4)})`
            : 'Nhập mã xác thực cá nhân do cửa hàng cấp',
        },
      });
    }

    throw new BadRequestError('Loại đường dẫn tra cứu không hợp lệ.');
  } catch (err) {
    next(err);
  }
};

// [GET] /api/v1/portal/staff/salary/:token
// Tra cứu bảng lương bằng mã xác thực:
// - Nhập mã của nhân viên -> Trả về thông tin lương của riêng nhân viên đó (isOwnerView: false)
// - Nhập mã của người chủ -> Trả về toàn bộ thông tin & trạng thái lương của tất cả nhân viên (isOwnerView: true)
const getStaffPortalSalaryData = async (req, res, next) => {
  try {
    const { token } = req.params;
    const { employeeId, monthKey, pin, code } = req.query;
    const headerPin = req.headers['x-portal-pin'];
    const clientPin = (headerPin || code || pin || '').toString().trim();

    let decoded;
    try {
      decoded = jwt.verify(token, PORTAL_SESSION_SECRET);
    } catch (e) {
      throw new NotFoundError('Đường dẫn tra cứu không hợp lệ hoặc đã hết hạn.');
    }

    let ownerUserId = null;
    if (decoded.type === 'STAFF_PORTAL') {
      ownerUserId = decoded.userId;
    } else if (decoded.type === 'EMPLOYEE_SALARY') {
      const tokenEmp = await prisma.employee.findUnique({
        where: { id: decoded.employeeId },
        select: { id: true, userId: true },
      });
      if (!tokenEmp) {
        throw new NotFoundError('Nhân viên không tồn tại hoặc đã ngừng hoạt động.');
      }
      ownerUserId = tokenEmp.userId;
    } else {
      throw new BadRequestError('Loại đường dẫn tra cứu không hợp lệ.');
    }

    if (!clientPin) {
      throw new ForbiddenError('Vui lòng nhập mã xác thực để kiểm tra thông tin lương.');
    }

    // Đảm bảo mã xác thực của Chủ cơ sở và toàn bộ Nhân viên đã được khởi tạo
    const { user, ownerCode, employees: activeEmployees } = await ensureSalaryPortalCodes(ownerUserId);
    if (!user) {
      throw new NotFoundError('Không tìm thấy thông tin cửa hàng.');
    }

    // Xác định tháng xem
    let targetMonthKey = monthKey;
    if (!targetMonthKey) {
      const now = new Date();
      targetMonthKey = `${(now.getMonth() + 1).toString().padStart(2, '0')}/${now.getFullYear()}`;
    }

    const parsed = parseMonthKeyForSalary(targetMonthKey);
    if (!parsed) {
      throw new BadRequestError('Định dạng tháng không hợp lệ (MM/YYYY).');
    }

    const { month, year } = parsed;
    const totalDaysInMonth = getDaysInMonthForSalary(year, month);
    const startOfMonth = new Date(year, month - 1, 1);
    const endOfMonth = new Date(year, month, 0, 23, 59, 59, 999);

    // ─── TRƯỜNG HỢP 1: MÃ XÁC THỰC DÀNH CHO NGƯỜI CHỦ (OWNER CODE) ───
    if (ownerCode && clientPin === ownerCode) {
      const empIds = activeEmployees.map((e) => e.id);

      const [allAttendances, allAdvances, allPayments] = await Promise.all([
        prisma.attendance.findMany({
          where: {
            employeeId: { in: empIds },
            date: { gte: startOfMonth, lte: endOfMonth },
          },
          orderBy: { date: 'asc' },
        }),
        prisma.salaryAdvance.findMany({
          where: {
            employeeId: { in: empIds },
            date: { gte: startOfMonth, lte: endOfMonth },
          },
          orderBy: { date: 'asc' },
        }),
        prisma.salaryPayment.findMany({
          where: {
            employeeId: { in: empIds },
            monthKey: targetMonthKey,
          },
          orderBy: { paidAt: 'desc' },
        }),
      ]);

      const employeesSalary = await Promise.all(
        activeEmployees.map((emp) => {
          const empAtts = allAttendances.filter((a) => a.employeeId === emp.id);
          const empAdvs = allAdvances.filter((a) => a.employeeId === emp.id);
          const empPays = allPayments.filter((p) => p.employeeId === emp.id);

          return buildEmployeePortalSalaryDetail({
            employee: emp,
            year,
            month,
            totalDaysInMonth,
            targetMonthKey,
            attendances: empAtts,
            advances: empAdvs,
            payments: empPays,
          });
        })
      );

      const summary = employeesSalary.reduce(
        (acc, item) => {
          acc.totalEmployees += 1;
          acc.totalBaseSalary += Number(item.salary.baseSalary) || 0;
          acc.totalWorkingDays += Number(item.workingDays) || 0;
          acc.totalCalculatedSalary += Number(item.salary.calculatedSalary) || 0;
          acc.totalAdvances += Number(item.salary.totalAdvances) || 0;
          acc.totalPaidSalary += Number(item.salary.totalPaidSalary) || 0;
          acc.totalNetSalary += Number(item.salary.monthNetSalary) || 0;
          acc.totalRemainingSalary += Number(item.salary.remainingSalary) || 0;

          if (item.payment.isPaid) {
            acc.paidCount += 1;
          } else if (item.payment.isPartiallyPaid) {
            acc.partialCount += 1;
          } else {
            acc.unpaidCount += 1;
          }
          return acc;
        },
        {
          totalEmployees: 0,
          totalBaseSalary: 0,
          totalWorkingDays: 0,
          totalCalculatedSalary: 0,
          totalAdvances: 0,
          totalPaidSalary: 0,
          totalNetSalary: 0,
          totalRemainingSalary: 0,
          paidCount: 0,
          partialCount: 0,
          unpaidCount: 0,
        }
      );

      return res.status(200).json({
        success: true,
        data: {
          isOwnerView: true,
          merchantName: user.name || 'Cửa hàng',
          ownerCode,
          monthKey: targetMonthKey,
          totalDaysInMonth,
          summary,
          employeesSalary,
        },
      });
    }

    // ─── TRƯỜNG HỢP 2: MÃ XÁC THỰC CỦA TỪNG NHÂN VIÊN ───
    // 1. Ưu tiên khớp trực tiếp theo accessCode riêng của nhân viên
    let matchedEmployee = activeEmployees.find((e) => e.accessCode && e.accessCode === clientPin);

    // 2. Hỗ trợ tương thích ngược: Nếu truyền employeeId (hoặc link riêng EMPLOYEE_SALARY) và nhập 4 số cuối SĐT
    if (!matchedEmployee) {
      const fallbackEmpId = employeeId || (decoded.type === 'EMPLOYEE_SALARY' ? decoded.employeeId : null);
      if (fallbackEmpId) {
        const candidate = activeEmployees.find((e) => e.id === fallbackEmpId);
        if (candidate) {
          const cleanPhone = (candidate.phone || '').replace(/[^0-9]/g, '');
          const phoneLast4 = cleanPhone.length >= 4 ? cleanPhone.slice(-4) : null;
          if ((candidate.accessCode && clientPin === candidate.accessCode) || (phoneLast4 && clientPin === phoneLast4)) {
            matchedEmployee = candidate;
          }
        }
      }
    }

    // 3. Nếu không truyền employeeId nhưng nhân viên nhập 4 số cuối SĐT duy nhất trong cửa hàng
    if (!matchedEmployee) {
      const phoneMatches = activeEmployees.filter((e) => {
        const cleanPhone = (e.phone || '').replace(/[^0-9]/g, '');
        return cleanPhone.length >= 4 && cleanPhone.slice(-4) === clientPin;
      });
      if (phoneMatches.length === 1) {
        matchedEmployee = phoneMatches[0];
      }
    }

    if (!matchedEmployee) {
      throw new ForbiddenError('Mã xác thực không chính xác. Vui lòng kiểm tra lại mã được cấp.');
    }

    const [attendances, advances, payments] = await Promise.all([
      prisma.attendance.findMany({
        where: {
          employeeId: matchedEmployee.id,
          date: { gte: startOfMonth, lte: endOfMonth },
        },
        orderBy: { date: 'asc' },
      }),
      prisma.salaryAdvance.findMany({
        where: {
          employeeId: matchedEmployee.id,
          date: { gte: startOfMonth, lte: endOfMonth },
        },
        orderBy: { date: 'asc' },
      }),
      prisma.salaryPayment.findMany({
        where: {
          employeeId: matchedEmployee.id,
          monthKey: targetMonthKey,
        },
        orderBy: { paidAt: 'desc' },
      }),
    ]);

    const detail = await buildEmployeePortalSalaryDetail({
      employee: matchedEmployee,
      year,
      month,
      totalDaysInMonth,
      targetMonthKey,
      attendances,
      advances,
      payments,
    });

    return res.status(200).json({
      success: true,
      data: {
        isOwnerView: false,
        merchantName: user.name || 'Cửa hàng',
        ...detail,
      },
    });
  } catch (err) {
    next(err);
  }
};

// ─────────────────────────────────────────────────────────────
// CÁC API THAO TÁC CÔNG NỢ TRỰC TIẾP TỪ ZALO PORTAL (CẦN MÃ PIN BẢO MẬT)
// ─────────────────────────────────────────────────────────────

// Helper tạo chữ ký rút gọn từ mã PIN hiện tại của chủ buôn (đổi PIN -> toàn bộ phiên cũ tự động vô hiệu hóa ngay)
const getPinSignature = (pinHash) => {
  if (!pinHash) return '';
  return crypto.createHash('sha256').update(String(pinHash)).digest('hex').slice(0, 12);
};

// Helper ký action token dùng chung cho tất cả Portal của cùng 1 Chủ buôn (hạn 30 ngày)
const signDebtActionToken = (portalLinkId, userId, pinHash = '') => {
  return jwt.sign(
    {
      portalLinkId,
      userId,
      pinSig: getPinSignature(pinHash),
      type: 'PORTAL_DEBT_ACTION',
    },
    PORTAL_SESSION_SECRET,
    { expiresIn: '30d' }
  );
};

// Helper xác thực session thao tác công nợ của chủ buôn (dùng chung cho mọi Portal thuộc đúng userId chủ buôn & khớp chữ ký PIN hiện tại)
const verifyDebtActionSession = async (req, portalLink) => {
  const headers = req.headers || {};
  const query = req.query || {};

  let actionToken = headers['x-portal-action-token'] || query.actionToken;
  if (!actionToken && headers['authorization'] && headers['authorization'].startsWith('Bearer ')) {
    actionToken = headers['authorization'].split(' ')[1];
  }

  if (!actionToken) {
    throw new UnauthorizedError('Yêu cầu mã xác thực thao tác công nợ. Vui lòng nhập mã PIN.');
  }

  let decoded;
  try {
    decoded = jwt.verify(actionToken, PORTAL_SESSION_SECRET);
  } catch (err) {
    throw new ForbiddenError('Phiên thao tác công nợ không hợp lệ hoặc đã hết hạn. Vui lòng nhập lại mã PIN.');
  }

  // Bắt buộc đúng loại token và đúng Chủ buôn (userId) sở hữu Portal này
  if (decoded.type !== 'PORTAL_DEBT_ACTION' || !decoded.userId || decoded.userId !== portalLink.userId) {
    throw new ForbiddenError('Phiên thao tác công nợ không hợp lệ hoặc không thuộc quyền quản lý của bạn.');
  }

  // Nếu token có chữ ký PIN -> kiểm tra khớp mã PIN hiện tại của chủ buôn (đổi PIN sẽ tự khóa mọi phiên cũ)
  if (decoded.pinSig) {
    let currentPinHash = portalLink.user?.pin;
    if (currentPinHash === undefined) {
      const owner = await prisma.user.findUnique({
        where: { id: portalLink.userId },
        select: { pin: true },
      });
      currentPinHash = owner?.pin || '';
    }
    if (getPinSignature(currentPinHash) !== decoded.pinSig) {
      throw new ForbiddenError('Mã PIN bảo mật đã được thay đổi. Vui lòng nhập mã PIN mới.');
    }
  }

  return decoded;
};

// [POST] /api/v1/portal/debt-action/verify-pin/:token
// Xác thực mã PIN để mở khóa thao tác chỉnh sửa / thu công nợ trên Portal
const verifyPortalDebtActionPin = async (req, res, next) => {
  try {
    const { token } = req.params;
    const { pin } = req.body;

    if (!pin) {
      throw new BadRequestError('Vui lòng nhập mã PIN bảo mật.');
    }

    const portalLink = await prisma.portalLink.findUnique({
      where: { token },
      include: {
        user: {
          select: { id: true, name: true, pin: true }
        }
      }
    });

    if (!portalLink || !portalLink.isActive) {
      throw new NotFoundError('Đường dẫn không tồn tại hoặc đã bị khóa.');
    }

    let isPinMatch = false;

    // 1. Mã PIN xác thực quyền chủ buôn riêng cho phần này: 031070
    if (String(pin).trim() === '031070') {
      isPinMatch = true;
    }

    // 2. So khớp mã PIN với mã PIN của tài khoản chủ buôn (được băm bcrypt)
    if (!isPinMatch && portalLink.user?.pin) {
      try {
        isPinMatch = await bcrypt.compare(String(pin).trim(), portalLink.user.pin);
      } catch (e) {
        isPinMatch = false;
      }
    }

    // 3. Fallback: Nếu chủ buôn có cài mã PIN riêng cho link này (4 số)
    if (!isPinMatch && portalLink.pin) {
      isPinMatch = String(portalLink.pin).trim() === String(pin).trim();
    }

    if (!isPinMatch) {
      throw new BadRequestError('Mã PIN bảo mật không chính xác. Vui lòng thử lại.');
    }

    const actionToken = signDebtActionToken(portalLink.id, portalLink.userId, portalLink.user?.pin || '');

    res.json({
      success: true,
      message: 'Xác thực mã PIN thành công. Đã mở khóa quyền thao tác công nợ.',
      actionToken,
    });
  } catch (err) {
    next(err);
  }
};

// Helper chuẩn hóa ngày giờ sang các thành phần ngày/tháng/năm theo múi giờ Việt Nam (UTC+7)
const getVNDateParts = (dateInput) => {
  if (!dateInput) return null;
  const d = new Date(dateInput);
  if (isNaN(d.getTime())) return null;
  const vnTime = new Date(d.getTime() + 7 * 60 * 60 * 1000);
  const year = vnTime.getUTCFullYear();
  const month = String(vnTime.getUTCMonth() + 1).padStart(2, '0');
  const day = String(vnTime.getUTCDate()).padStart(2, '0');
  const weekdayIndex = vnTime.getUTCDay();
  const weekdays = ['Chủ nhật', 'Thứ 2', 'Thứ 3', 'Thứ 4', 'Thứ 5', 'Thứ 6', 'Thứ 7'];
  return {
    day,
    month,
    year,
    dateKey: `${day}/${month}/${year}`,
    dateStr: `${year}-${month}-${day}`,
    monthKey: `${month}/${year}`,
    weekday: weekdays[weekdayIndex],
    time: d.getTime(),
  };
};

// Helper tính toán các ngày còn nợ của một khách hàng phục vụ trả nợ theo ngày
const computeUnpaidDaysForCustomer = (transactions, payments) => {
  const dayMap = {};

  // 1. Gom nhóm transactions theo ngày DD/MM/YYYY chuẩn giờ Việt Nam (UTC+7)
  transactions.forEach((tx) => {
    const vnParts = getVNDateParts(tx.date);
    if (!vnParts) return;
    const { dateKey, dateStr, weekday } = vnParts;

    if (!dayMap[dateKey]) {
      dayMap[dateKey] = {
        dateKey,
        dateStr,
        dateObj: new Date(tx.date),
        vnParts,
        weekday,
        totalDebt: 0,
        paidAmount: 0,
        remainingDebt: 0,
        itemsList: [],
      };
    }

    const txAmt = parseFloat(tx.totalAmount) || 0;
    dayMap[dateKey].totalDebt += txAmt;

    if (tx.items && tx.items.length > 0) {
      tx.items.forEach((it) => {
        const pName = it.product?.name || it.productName || 'Thịt';
        const q = parseFloat(it.quantity) || 0;
        const u = it.product?.unit || 'kg';
        dayMap[dateKey].itemsList.push(`${pName} (${q}${u})`);
      });
    }
  });

  const sortedDays = Object.values(dayMap).sort((a, b) => a.dateObj.getTime() - b.dateObj.getTime());

  // Chuẩn bị danh sách thanh toán
  const cashPayments = payments.map((p) => ({
    id: p.id,
    amount: parseFloat(p.amount) || 0,
    remaining: parseFloat(p.amount) || 0,
    paidAt: new Date(p.paidAt),
    vnParts: getVNDateParts(p.paidAt),
    note: p.note || '',
  })).sort((a, b) => a.paidAt.getTime() - b.paidAt.getTime());

  // Helper trừ tiền thanh toán vào ngày
  const applyPayment = (pm, day) => {
    if (pm.remaining <= 0 || day.paidAmount >= day.totalDebt) return;
    const toPay = day.totalDebt - day.paidAmount;
    const used = Math.min(pm.remaining, toPay);
    day.paidAmount += used;
    pm.remaining -= used;
  };

  // Bước 0: Phân bổ các khoản Trả hàng (Return Goods) trực tiếp vào đơn nợ của chính ngày phát sinh trả hàng
  // (Đồng bộ chuẩn 100% với logic allocateDebtFIFO của hệ thống, tránh trường hợp trả hàng bị trôi về ngày cũ nhất)
  cashPayments.forEach((pm) => {
    if (pm.remaining <= 0) return;
    const trimNote = (pm.note || '').trim();
    const isReturn =
      (trimNote.includes('[Trả lại hàng]') || trimNote.includes('[NHẬP]') || trimNote.includes('[TRẢ]')) ||
      trimNote.includes('[Trả hàng nhanh]') ||
      trimNote.includes('[Trả hàng]') ||
      trimNote.includes('Trả lại hàng') ||
      trimNote.includes('Trả hàng') ||
      trimNote.includes('Trả lại') ||
      trimNote.includes('[Nhập hàng]');

    if (isReturn && pm.vnParts) {
      const targetDay = dayMap[pm.vnParts.dateKey];
      if (targetDay) {
        applyPayment(pm, targetDay);
      }
    }
  });

  // Bước A: Thanh toán theo ngày cụ thể: "Thanh toán nợ ngày DD/MM/YYYY"
  cashPayments.forEach((pm) => {
    if (pm.remaining <= 0) return;
    const trimNote = (pm.note || '').trim();
    const dateMatch = trimNote.match(/^Thanh toán (?:nợ\s+)?ngày (\d{1,2})\/(\d{1,2})\/(\d{4})/i);
    if (dateMatch) {
      const dKey = `${String(dateMatch[1]).padStart(2, '0')}/${String(dateMatch[2]).padStart(2, '0')}/${dateMatch[3]}`;
      const targetDay = dayMap[dKey];
      if (targetDay) {
        applyPayment(pm, targetDay);
      }
    }
  });

  // Bước B: Thanh toán theo tháng cụ thể: "Thanh toán nợ Tháng MM/YYYY"
  cashPayments.forEach((pm) => {
    if (pm.remaining <= 0) return;
    const trimNote = (pm.note || '').trim();
    const monthMatch = trimNote.match(/^Thanh toán (?:nợ|hóa đơn)?\s*[Tt]háng (\d{1,2})\/(\d{4})/i);
    if (monthMatch) {
      const targetMKey = `${String(monthMatch[1]).padStart(2, '0')}/${monthMatch[2]}`;
      const monthDays = sortedDays.filter((d) => d.vnParts && d.vnParts.monthKey === targetMKey);
      for (const day of monthDays) {
        if (pm.remaining <= 0) break;
        applyPayment(pm, day);
      }
    }
  });

  // Bước C: Phân bổ chung FIFO cho các khoản thanh toán còn lại
  sortedDays.forEach((day) => {
    while (day.paidAmount < day.totalDebt) {
      const pm = cashPayments.find((p) => p.remaining > 0);
      if (!pm) break;
      applyPayment(pm, day);
    }
  });

  // Lọc ra các ngày còn nợ (> 0) và sắp xếp ngày mới nhất lên đầu
  const unpaidDays = sortedDays
    .map((day) => {
      const remainingDebt = Math.max(0, Math.round(day.totalDebt - day.paidAmount));
      return {
        dateKey: day.dateKey,
        dateStr: day.dateStr,
        weekday: day.weekday,
        totalDebt: Math.round(day.totalDebt),
        paidAmount: Math.round(day.paidAmount),
        remainingDebt,
        itemsSummary: day.itemsList.slice(0, 3).join(', ') + (day.itemsList.length > 3 ? '...' : ''),
      };
    })
    .filter((day) => day.remainingDebt > 0)
    .sort((a, b) => b.dateStr.localeCompare(a.dateStr));

  return unpaidDays;
};

// [GET] /api/v1/portal/debt-action/bootstrap/:token
// Lấy danh mục hàng hóa, danh sách khách hàng và đơn giá riêng phục vụ ghi nợ / thu nợ trên portal
const getPortalDebtActionBootstrap = async (req, res, next) => {
  try {
    const { token } = req.params;
    const portalLink = await prisma.portalLink.findUnique({
      where: { token },
      include: {
        customers: {
          where: {
            customer: {
              isActive: true,
            },
          },
          include: {
            customer: true
          }
        }
      }
    });

    if (!portalLink || !portalLink.isActive) {
      throw new NotFoundError('Đường dẫn không tồn tại hoặc đã bị khóa.');
    }

    await verifyDebtActionSession(req, portalLink);

    const customerIds = portalLink.customers.map(c => c.customerId);
    const userId = portalLink.userId;

    const [products, customPrices, recentTransactions, recentPayments, suppliers] = await Promise.all([
      prisma.product.findMany({
        where: { userId, isActive: true, type: { not: 'supplier' } },
        select: { id: true, name: true, defaultPrice: true, costPrice: true, unit: true },
        orderBy: { name: 'asc' }
      }),
      prisma.customerProductPrice.findMany({
        where: { customerId: { in: customerIds } },
        include: {
          product: { select: { id: true, name: true, unit: true } }
        }
      }),
      prisma.transaction.findMany({
        where: { customerId: { in: customerIds } },
        include: {
          customer: { select: { id: true, name: true } },
          items: {
            include: {
              product: { select: { id: true, name: true, unit: true } }
            }
          }
        },
        orderBy: { date: 'desc' }
      }),
      prisma.payment.findMany({
        where: { customerId: { in: customerIds } },
        include: {
          customer: { select: { id: true, name: true } }
        },
        orderBy: { paidAt: 'desc' }
      }),
      prisma.supplier.findMany({
        where: { userId, isActive: true },
        select: { id: true, name: true, phone: true },
        orderBy: { name: 'asc' }
      })
    ]);

    // Tính công nợ hiện tại và các ngày nợ còn lại của từng khách
    const customersWithDebt = await Promise.all(portalLink.customers.map(async (pc) => {
      const c = pc.customer;
      const [purchases, payments] = await Promise.all([
        prisma.transaction.aggregate({
          where: { customerId: c.id },
          _sum: { totalAmount: true }
        }),
        prisma.payment.aggregate({
          where: { customerId: c.id },
          _sum: { amount: true }
        })
      ]);
      const totalPurchase = Math.round(Number(purchases._sum.totalAmount || 0));
      const totalPaid = Math.round(Number(payments._sum.amount || 0));
      let debt = Math.round(totalPurchase - totalPaid + Number(c.manualDebt || 0));
      if (Math.abs(debt) < 1) debt = 0;

      // Tính danh sách các ngày còn nợ theo chuẩn FIFO & specific matching (lấy toàn bộ lịch sử để FIFO không bị nuốt nợ các ngày mới)
      const custTransactions = recentTransactions.filter((tx) => tx.customerId === c.id);
      const custPayments = recentPayments.filter((p) => p.customerId === c.id);
      const unpaidDays = computeUnpaidDaysForCustomer(custTransactions, custPayments);

      return {
        id: c.id,
        name: c.name,
        phone: c.phone,
        address: c.address,
        debt,
        unpaidDays,
      };
    }));

    res.json({
      success: true,
      data: {
        customers: customersWithDebt,
        products,
        customPrices,
        recentTransactions: recentTransactions.slice(0, 100),
        recentPayments: recentPayments.slice(0, 100),
        suppliers
      }
    });
  } catch (err) {
    next(err);
  }
};

// [POST] /api/v1/portal/debt-action/collect-debt/:token
// Thu tiền công nợ khách hàng trực tiếp từ Portal (hỗ trợ cả thu theo số tiền hoặc theo nhiều ngày, cấn trừ NCC nếu chọn)
const submitPortalCollectDebt = async (req, res, next) => {
  try {
    const { token } = req.params;
    const { customerId, amount, paidAt, note, payments, supplierId } = req.body;

    const portalLink = await prisma.portalLink.findUnique({
      where: { token },
      include: {
        customers: true,
        user: { select: { id: true, name: true } }
      }
    });

    if (!portalLink || !portalLink.isActive) {
      throw new NotFoundError('Đường dẫn không tồn tại hoặc đã bị khóa.');
    }

    await verifyDebtActionSession(req, portalLink);

    if (!customerId) {
      throw new BadRequestError('Vui lòng chọn khách hàng.');
    }

    const allowedIds = portalLink.customers.map(c => c.customerId);
    if (!allowedIds.includes(customerId)) {
      throw new ForbiddenError('Khách hàng này không thuộc phạm vi của nhóm Zalo Portal.');
    }

    const customer = await prisma.customer.findUnique({
      where: { id: customerId }
    });
    if (!customer) throw new NotFoundError('Không tìm thấy khách hàng.');

    // Kiểm tra nhà cung cấp nếu có yêu cầu cấn trừ nợ 2 đầu
    let supplier = null;
    if (supplierId) {
      supplier = await prisma.supplier.findFirst({
        where: { id: supplierId, userId: portalLink.userId, isActive: true },
      });
      if (!supplier) {
        throw new NotFoundError('Nhà cung cấp được chọn không tồn tại hoặc đã bị khóa.');
      }
    }

    // ─── TRƯỜNG HỢP 1: THU NỢ THEO NHIỀU NGÀY (BATCH/BY_DAY) ───
    if (Array.isArray(payments) && payments.length > 0) {
      const createdPayments = [];
      let totalCollected = 0;
      let supplierPayment = null;

      // Tính tổng số tiền hợp lệ
      for (const item of payments) {
        const itemAmt = parseFloat(item.amount);
        if (!isNaN(itemAmt) && itemAmt > 0) {
          totalCollected += itemAmt;
        }
      }

      if (totalCollected <= 0) {
        throw new BadRequestError('Tổng số tiền thanh toán các ngày phải lớn hơn 0.');
      }

      if (supplier) {
        // Thực hiện cấn trừ nợ 2 đầu nguyên tử trong transaction
        const pairId = crypto.randomUUID();
        await prisma.$transaction(async (tx) => {
          const supNotePrefix = `[Khách ${customer.name} chuyển (${payments.length} ngày)]`;
          const initialSupNote = note ? `${supNotePrefix} ${note.trim()}` : supNotePrefix;

          supplierPayment = await tx.supplierPayment.create({
            data: {
              supplierId: supplier.id,
              createdBy: portalLink.userId,
              amount: totalCollected,
              paidAt: new Date(),
              note: `${initialSupNote} [offsetPairId:${pairId}]`,
              mediaUrls: null,
            },
            include: {
              supplier: { select: { name: true, phone: true } },
            },
          });

          for (const item of payments) {
            const itemAmt = parseFloat(item.amount);
            if (isNaN(itemAmt) || itemAmt <= 0) continue;
            const itemPaidAt = item.paidAt ? new Date(item.paidAt) : new Date();
            const baseItemNote = item.note ? item.note.trim() : '';
            const itemNotePrefix = `[Chuyển thẳng NCC: ${supplier.name}]`;
            const initialItemNote = baseItemNote ? `${itemNotePrefix} ${baseItemNote}` : itemNotePrefix;

            const pRecord = await tx.payment.create({
              data: {
                customerId,
                createdBy: portalLink.userId,
                amount: itemAmt,
                paidAt: itemPaidAt,
                note: `${initialItemNote} [offsetSupplierPaymentId:${supplierPayment.id}] [offsetPairId:${pairId}]`,
              },
            });
            createdPayments.push(pRecord);
          }
        });
      } else {
        for (const item of payments) {
          const itemAmt = parseFloat(item.amount);
          if (isNaN(itemAmt) || itemAmt <= 0) continue;
          const itemPaidAt = item.paidAt ? new Date(item.paidAt) : new Date();
          const pRecord = await prisma.payment.create({
            data: {
              customerId,
              createdBy: portalLink.userId,
              amount: itemAmt,
              paidAt: itemPaidAt,
              note: item.note ? item.note.trim() : null,
            },
          });
          createdPayments.push(pRecord);
        }
      }

      await prisma.portalLink.update({
        where: { id: portalLink.id },
        data: { lastPublishedAt: new Date() }
      });

      const formattedTotal = new Intl.NumberFormat('vi-VN').format(totalCollected);
      logActivity(
        portalLink.userId,
        'PORTAL_COLLECT_DEBT',
        supplier
          ? `Thu nợ qua Zalo Portal cấn trừ NCC ${supplier.name} (${createdPayments.length} ngày): ${customer.name} trả ${formattedTotal}đ`
          : `Thu nợ qua Zalo Portal (${createdPayments.length} ngày): ${customer.name} trả tổng ${formattedTotal}đ`
      );

      if (supplier && supplierPayment) {
        logActivity(
          portalLink.userId,
          'PORTAL_CREATE_SUPPLIER_PAYMENT',
          `Ghi nhận thanh toán NCC ${supplier.name} qua Zalo Portal từ tiền khách ${customer.name} trả: ${formattedTotal}đ`
        );
        emitWorkspaceEvent(portalLink.userId, 'SUPPLIER_PAYMENT_CREATED', {
          supplierId: supplier.id,
          supplierPaymentId: supplierPayment.id,
        });
      }

      emitWorkspaceEvent(portalLink.userId, 'CUSTOMER_UPDATED', {
        action: 'PORTAL_COLLECT_DEBT',
        userId: portalLink.userId,
        customerId,
        totalCollected,
      });

      return res.json({
        success: true,
        message: supplier
          ? `Thu nợ và cấn trừ thanh toán NCC ${supplier.name} thành công (${createdPayments.length} ngày).`
          : `Thu tiền công nợ thành công cho ${createdPayments.length} ngày.`,
        data: createdPayments,
        offsetSupplierPayment: supplierPayment,
      });
    }

    // ─── TRƯỜNG HỢP 2: THU NỢ THEO SỐ TIỀN ĐƠN LẺ ───
    if (amount === undefined) {
      throw new BadRequestError('Vui lòng nhập số tiền thanh toán.');
    }

    const payAmount = parseFloat(amount);
    if (isNaN(payAmount) || payAmount <= 0) {
      throw new BadRequestError('Số tiền thanh toán phải lớn hơn 0.');
    }

    const paymentPaidAt = paidAt ? new Date(paidAt) : new Date();
    let payment;
    let supplierPayment = null;

    if (supplier) {
      const pairId = crypto.randomUUID();
      await prisma.$transaction(async (tx) => {
        const baseNote = note ? note.trim() : '';
        const paymentNotePrefix = `[Chuyển thẳng NCC: ${supplier.name}]`;
        const initialPaymentNote = baseNote ? `${paymentNotePrefix} ${baseNote}` : paymentNotePrefix;

        // 1. Tạo lượt thu tiền nợ từ khách hàng
        payment = await tx.payment.create({
          data: {
            customerId,
            createdBy: portalLink.userId,
            amount: payAmount,
            paidAt: paymentPaidAt,
            note: `${initialPaymentNote} [offsetPairId:${pairId}]`,
          },
          include: {
            customer: { select: { name: true, phone: true } },
          },
        });

        // 2. Tạo lượt thanh toán cho nhà cung cấp
        const supNotePrefix = `[Khách ${customer.name} chuyển]`;
        const initialSupNote = baseNote ? `${supNotePrefix} ${baseNote}` : supNotePrefix;
        supplierPayment = await tx.supplierPayment.create({
          data: {
            supplierId: supplier.id,
            createdBy: portalLink.userId,
            amount: payAmount,
            paidAt: paymentPaidAt,
            note: `${initialSupNote} [offsetPaymentId:${payment.id}] [offsetPairId:${pairId}]`,
            mediaUrls: null,
          },
          include: {
            supplier: { select: { name: true, phone: true } },
          },
        });

        // 3. Cập nhật Payment khách hàng gắn offsetSupplierPaymentId
        payment = await tx.payment.update({
          where: { id: payment.id },
          data: {
            note: `${initialPaymentNote} [offsetSupplierPaymentId:${supplierPayment.id}] [offsetPairId:${pairId}]`,
          },
          include: {
            customer: { select: { name: true, phone: true } },
          },
        });
      });
    } else {
      payment = await prisma.payment.create({
        data: {
          customerId,
          createdBy: portalLink.userId,
          amount: payAmount,
          paidAt: paymentPaidAt,
          note: note ? note.trim() : null,
        },
        include: {
          customer: { select: { name: true, phone: true } },
        },
      });
    }

    // Cập nhật lastPublishedAt để portal phản ánh số liệu mới ngay lập tức
    await prisma.portalLink.update({
      where: { id: portalLink.id },
      data: { lastPublishedAt: new Date() }
    });

    const formattedPay = new Intl.NumberFormat('vi-VN').format(payAmount);
    logActivity(
      portalLink.userId,
      'PORTAL_COLLECT_DEBT',
      supplier
        ? `Thu nợ qua Zalo Portal cấn trừ NCC ${supplier.name}: ${customer.name} trả ${formattedPay}đ`
        : `Thu nợ qua Zalo Portal: ${customer.name} trả ${formattedPay}đ`
    );

    if (supplier && supplierPayment) {
      logActivity(
        portalLink.userId,
        'PORTAL_CREATE_SUPPLIER_PAYMENT',
        `Ghi nhận thanh toán NCC ${supplier.name} qua Zalo Portal từ tiền khách ${customer.name} trả: ${formattedPay}đ`
      );
      emitWorkspaceEvent(portalLink.userId, 'SUPPLIER_PAYMENT_CREATED', {
        supplierId: supplier.id,
        supplierPaymentId: supplierPayment.id,
      });
    }

    emitWorkspaceEvent(portalLink.userId, 'CUSTOMER_UPDATED', {
      action: 'PORTAL_COLLECT_DEBT',
      userId: portalLink.userId,
      customerId,
      paymentId: payment.id,
      amount: payAmount,
    });

    res.json({
      success: true,
      message: supplier
        ? `Thu tiền nợ và cấn trừ thanh toán NCC ${supplier.name} thành công.`
        : 'Thu tiền công nợ thành công.',
      data: payment,
      offsetSupplierPayment: supplierPayment,
    });
  } catch (err) {
    next(err);
  }
};

// [POST] /api/v1/portal/debt-action/create-debt/:token
// Ghi nợ đơn hàng mới trực tiếp từ Portal
const submitPortalCreateDebt = async (req, res, next) => {
  try {
    const { token } = req.params;
    const { customerId, date, note, items, invoiceImage } = req.body;

    const portalLink = await prisma.portalLink.findUnique({
      where: { token },
      include: {
        customers: true,
        user: { select: { id: true, name: true } }
      }
    });

    if (!portalLink || !portalLink.isActive) {
      throw new NotFoundError('Đường dẫn không tồn tại hoặc đã bị khóa.');
    }

    await verifyDebtActionSession(req, portalLink);

    if (!customerId) {
      throw new BadRequestError('Vui lòng chọn khách hàng.');
    }

    const allowedIds = portalLink.customers.map(c => c.customerId);
    if (!allowedIds.includes(customerId)) {
      throw new ForbiddenError('Khách hàng này không thuộc phạm vi của nhóm Zalo Portal.');
    }

    if (!items || !Array.isArray(items) || items.length === 0) {
      throw new BadRequestError('Đơn nợ phải có ít nhất một mặt hàng.');
    }

    const customer = await prisma.customer.findUnique({
      where: { id: customerId }
    });
    if (!customer) throw new NotFoundError('Không tìm thấy khách hàng.');

    const userId = portalLink.userId;
    const allUserProducts = await prisma.product.findMany({
      where: { userId, isActive: true }
    });
    const productMap = new Map(allUserProducts.map(p => [p.id, p]));

    let calculatedTotal = 0;
    const formattedItems = [];

    for (const item of items) {
      const { productId, productName, quantity: reqQuantity, price: reqPrice, costPrice: reqCostPrice } = item;
      if (reqQuantity === undefined || reqPrice === undefined) {
        throw new BadRequestError('Mỗi dòng mặt hàng phải chứa thông tin số lượng và giá bán.');
      }

      let finalProductId = productId;
      if (productName && productName.trim()) {
        const trimmedName = productName.trim();
        const norm = trimmedName.toLowerCase().replace(/\s+/g, '');
        let matched = allUserProducts.find(p => p.name.toLowerCase().replace(/\s+/g, '') === norm);
        if (!matched) {
          matched = await prisma.product.create({
            data: {
              userId,
              createdBy: userId,
              name: trimmedName,
              defaultPrice: parseFloat(reqPrice) || 0,
              costPrice: reqCostPrice !== undefined ? parseFloat(reqCostPrice) : 0,
              unit: 'kg'
            }
          });
          allUserProducts.push(matched);
          productMap.set(matched.id, matched);
        }
        finalProductId = matched.id;
      }

      if (!finalProductId) {
        throw new BadRequestError('Không thể xác định sản phẩm cho dòng mặt hàng này.');
      }

      const product = productMap.get(finalProductId);
      if (!product) throw new NotFoundError('Sản phẩm thịt không tồn tại.');

      const qty = parseFloat(reqQuantity);
      const prc = parseFloat(reqPrice);
      const cp = reqCostPrice !== undefined ? parseFloat(reqCostPrice) : (parseFloat(product.costPrice) || 0);

      const subtotal = Math.round(qty * prc);
      const itemCost = Math.round(qty * cp);
      const itemProfit = subtotal - itemCost;
      calculatedTotal += subtotal;

      formattedItems.push({
        productId: finalProductId,
        quantity: qty,
        price: prc,
        costPrice: cp,
        amount: subtotal,
        profit: itemProfit,
      });
    }

    const txDate = date ? new Date(date) : new Date();

    const transaction = await prisma.transaction.create({
      data: {
        userId,
        customerId,
        createdBy: userId,
        date: txDate,
        totalAmount: calculatedTotal,
        note: note ? note.trim() : null,
        items: {
          create: formattedItems
        }
      },
      include: {
        customer: { select: { id: true, name: true } },
        items: {
          include: {
            product: { select: { id: true, name: true, unit: true } }
          }
        }
      }
    });

    await prisma.portalLink.update({
      where: { id: portalLink.id },
      data: { lastPublishedAt: new Date() }
    });

    logActivity(
      portalLink.userId,
      'PORTAL_CREATE_DEBT',
      `Ghi nợ qua Zalo Portal: ${customer.name} - Tổng tiền: ${new Intl.NumberFormat('vi-VN').format(calculatedTotal)}đ`
    );

    emitWorkspaceEvent(portalLink.userId, 'CUSTOMER_UPDATED', {
      action: 'PORTAL_CREATE_DEBT',
      userId: portalLink.userId,
      customerId,
      transactionId: transaction.id,
      amount: calculatedTotal
    });

    let invoiceRecord = null;
    if (invoiceImage && typeof invoiceImage === 'string' && invoiceImage.trim()) {
      try {
        const savedImageUrl = await processPortalMediaUpload(invoiceImage);
        if (savedImageUrl) {
          invoiceRecord = await prisma.transactionInvoice.create({
            data: {
              userId,
              customerId,
              transactionId: transaction.id,
              date: txDate,
              imageUrl: savedImageUrl,
              note: note ? `Hóa đơn: ${note}` : 'Ảnh hóa đơn Zalo Portal',
            },
          });
        }
      } catch (imgErr) {
        console.warn('[PORTAL_CREATE_DEBT] Lỗi lưu ảnh hóa đơn:', imgErr.message);
      }
    }

    // Theo dõi ngầm ngày cuối tháng: Nếu vừa nhập công nợ ngày cuối cùng trong tháng -> tự động quét đồng bộ giá cả tháng cho nhà hàng này
    let monthlyPriceAudit = null;
    try {
      monthlyPriceAudit = await auditCustomerMonthlyPrices(customerId, txDate);
    } catch (auditErr) {
      console.warn('[PORTAL_CREATE_DEBT] Bỏ qua quét đồng bộ giá cuối tháng:', auditErr?.message);
    }

    res.json({
      success: true,
      message: 'Ghi nợ đơn hàng thành công.',
      data: {
        ...transaction,
        invoice: invoiceRecord,
      },
      monthlyPriceAudit,
    });
  } catch (err) {
    next(err);
  }
};

// [PUT] /api/v1/portal/debt-action/update-debt/:token/:transactionId
// Cập nhật đơn nợ trực tiếp từ Portal
const submitPortalUpdateDebt = async (req, res, next) => {
  try {
    const { token, transactionId } = req.params;
    const { date, note, items } = req.body;

    const portalLink = await prisma.portalLink.findUnique({
      where: { token },
      include: {
        customers: true,
        user: { select: { id: true, name: true } }
      }
    });

    if (!portalLink || !portalLink.isActive) {
      throw new NotFoundError('Đường dẫn không tồn tại hoặc đã bị khóa.');
    }

    await verifyDebtActionSession(req, portalLink);

    const allowedIds = portalLink.customers.map(c => c.customerId);
    const existingTx = await prisma.transaction.findFirst({
      where: {
        id: transactionId,
        customerId: { in: allowedIds },
        userId: portalLink.userId
      },
      include: {
        customer: true,
        items: true
      }
    });

    if (!existingTx) {
      throw new NotFoundError('Không tìm thấy đơn nợ hoặc đơn nợ không thuộc quyền quản lý của link này.');
    }

    if (!items || !Array.isArray(items) || items.length === 0) {
      throw new BadRequestError('Đơn nợ phải có ít nhất một mặt hàng.');
    }

    const userId = portalLink.userId;
    const allUserProducts = await prisma.product.findMany({
      where: { userId, isActive: true }
    });
    const productMap = new Map(allUserProducts.map(p => [p.id, p]));

    let calculatedTotal = 0;
    const formattedItems = [];

    for (const item of items) {
      const { productId, productName, quantity: reqQuantity, price: reqPrice, costPrice: reqCostPrice } = item;
      if (reqQuantity === undefined || reqPrice === undefined) {
        throw new BadRequestError('Mỗi dòng mặt hàng phải chứa thông tin số lượng và giá bán.');
      }

      let finalProductId = productId;
      if (productName && productName.trim()) {
        const trimmedName = productName.trim();
        const norm = trimmedName.toLowerCase().replace(/\s+/g, '');
        let matched = allUserProducts.find(p => p.name.toLowerCase().replace(/\s+/g, '') === norm);
        if (!matched) {
          matched = await prisma.product.create({
            data: {
              userId,
              createdBy: userId,
              name: trimmedName,
              defaultPrice: parseFloat(reqPrice) || 0,
              costPrice: reqCostPrice !== undefined ? parseFloat(reqCostPrice) : 0,
              unit: 'kg'
            }
          });
          allUserProducts.push(matched);
          productMap.set(matched.id, matched);
        }
        finalProductId = matched.id;
      }

      if (!finalProductId) {
        throw new BadRequestError('Không thể xác định sản phẩm cho dòng mặt hàng này.');
      }

      const product = productMap.get(finalProductId);
      if (!product) throw new NotFoundError('Sản phẩm thịt không tồn tại.');

      const qty = parseFloat(reqQuantity);
      const prc = parseFloat(reqPrice);
      const cp = reqCostPrice !== undefined ? parseFloat(reqCostPrice) : (parseFloat(product.costPrice) || 0);

      const subtotal = Math.round(qty * prc);
      const itemCost = Math.round(qty * cp);
      const itemProfit = subtotal - itemCost;
      calculatedTotal += subtotal;

      formattedItems.push({
        productId: finalProductId,
        quantity: qty,
        price: prc,
        costPrice: cp,
        amount: subtotal,
        profit: itemProfit,
      });
    }

    // Xóa items cũ và tạo items mới trong transaction
    await prisma.$transaction([
      prisma.transactionItem.deleteMany({
        where: { transactionId }
      }),
      prisma.transaction.update({
        where: { id: transactionId },
        data: {
          date: date ? new Date(date) : existingTx.date,
          totalAmount: calculatedTotal,
          note: note !== undefined ? (note ? note.trim() : null) : existingTx.note,
          items: {
            create: formattedItems
          }
        }
      })
    ]);

    const updatedTx = await prisma.transaction.findUnique({
      where: { id: transactionId },
      include: {
        customer: { select: { id: true, name: true } },
        items: {
          include: {
            product: { select: { id: true, name: true, unit: true } }
          }
        }
      }
    });

    await prisma.portalLink.update({
      where: { id: portalLink.id },
      data: { lastPublishedAt: new Date() }
    });

    logActivity(
      portalLink.userId,
      'PORTAL_UPDATE_DEBT',
      `Sửa đơn nợ qua Zalo Portal: ${existingTx.customer.name} - Tổng tiền: ${new Intl.NumberFormat('vi-VN').format(calculatedTotal)}đ`
    );

    emitWorkspaceEvent(portalLink.userId, 'CUSTOMER_UPDATED', {
      action: 'PORTAL_UPDATE_DEBT',
      userId: portalLink.userId,
      customerId: existingTx.customerId,
      transactionId
    });

    // Theo dõi ngầm ngày cuối tháng: Nếu vừa cập nhật đơn nợ ngày cuối cùng trong tháng -> tự động quét đồng bộ giá cả tháng cho nhà hàng này
    let monthlyPriceAudit = null;
    try {
      monthlyPriceAudit = await auditCustomerMonthlyPrices(existingTx.customerId, updatedTx?.date || existingTx.date);
    } catch (auditErr) {
      console.warn('[PORTAL_UPDATE_DEBT] Bỏ qua quét đồng bộ giá cuối tháng:', auditErr?.message);
    }

    res.json({
      success: true,
      message: 'Cập nhật đơn nợ thành công.',
      data: updatedTx,
      monthlyPriceAudit,
    });
  } catch (err) {
    next(err);
  }
};

// [DELETE] /api/v1/portal/debt-action/delete-debt/:token/:transactionId
// Xóa đơn nợ trực tiếp từ Portal
const submitPortalDeleteDebt = async (req, res, next) => {
  try {
    const { token, transactionId } = req.params;
    const portalLink = await prisma.portalLink.findUnique({
      where: { token },
      include: { customers: true }
    });
    if (!portalLink || !portalLink.isActive) throw new NotFoundError('Đường dẫn không tồn tại.');
    await verifyDebtActionSession(req, portalLink);

    const allowedIds = portalLink.customers.map(c => c.customerId);
    const tx = await prisma.transaction.findFirst({
      where: { id: transactionId, customerId: { in: allowedIds }, userId: portalLink.userId },
      include: { customer: true }
    });
    if (!tx) throw new NotFoundError('Không tìm thấy đơn nợ.');

    await prisma.transactionItem.deleteMany({ where: { transactionId } });
    await prisma.transaction.delete({ where: { id: transactionId } });

    await prisma.portalLink.update({
      where: { id: portalLink.id },
      data: { lastPublishedAt: new Date() }
    });

    logActivity(portalLink.userId, 'PORTAL_DELETE_DEBT', `Xóa đơn nợ qua Zalo Portal: ${tx.customer.name}`);
    emitWorkspaceEvent(portalLink.userId, 'CUSTOMER_UPDATED', {
      action: 'PORTAL_DELETE_DEBT',
      userId: portalLink.userId,
      customerId: tx.customerId,
      transactionId
    });

    res.json({ success: true, message: 'Đã xóa đơn nợ thành công.' });
  } catch (err) {
    next(err);
  }
};

// [DELETE] /api/v1/portal/debt-action/delete-payment/:token/:paymentId
// Xóa khoản thanh toán trực tiếp từ Portal (tự động xóa khoản cấn trừ NCC liên kết nếu có)
const submitPortalDeletePayment = async (req, res, next) => {
  try {
    const { token, paymentId } = req.params;
    const portalLink = await prisma.portalLink.findUnique({
      where: { token },
      include: { customers: true }
    });
    if (!portalLink || !portalLink.isActive) throw new NotFoundError('Đường dẫn không tồn tại.');
    await verifyDebtActionSession(req, portalLink);

    const allowedIds = portalLink.customers.map(c => c.customerId);
    const payment = await prisma.payment.findFirst({
      where: { id: paymentId, customerId: { in: allowedIds } },
      include: { customer: true }
    });
    if (!payment) throw new NotFoundError('Không tìm thấy khoản thanh toán.');

    // Tự động kiểm tra và xóa khoản cấn trừ công nợ NCC nếu có liên kết
    if (payment.note) {
      const matchSup = payment.note.match(/\[offsetSupplierPaymentId:([a-f0-9\-]+)\]/i);
      if (matchSup && matchSup[1]) {
        const linkedSupplierPaymentId = matchSup[1];
        try {
          const linkedSup = await prisma.supplierPayment.findUnique({
            where: { id: linkedSupplierPaymentId },
            include: { supplier: true }
          });
          if (linkedSup) {
            await prisma.supplierPayment.delete({
              where: { id: linkedSupplierPaymentId }
            });
            logActivity(
              portalLink.userId,
              'PORTAL_DELETE_SUPPLIER_PAYMENT',
              `Tự động xóa khoản cấn trừ nợ NCC ${linkedSup.supplier?.name || ''} do xóa lượt thu tiền khách qua Portal: -${Number(linkedSup.amount).toLocaleString('vi-VN')}đ`
            );
            emitWorkspaceEvent(portalLink.userId, 'SUPPLIER_PAYMENT_DELETED', {
              supplierId: linkedSup.supplierId,
              supplierPaymentId: linkedSupplierPaymentId,
            });
          }
        } catch (supDelErr) {
          console.warn('[PORTAL_DELETE_PAYMENT_SYNC_SUPPLIER_ERR]', supDelErr.message);
        }
      }
    }

    await prisma.payment.delete({ where: { id: paymentId } });

    await prisma.portalLink.update({
      where: { id: portalLink.id },
      data: { lastPublishedAt: new Date() }
    });

    logActivity(portalLink.userId, 'PORTAL_DELETE_PAYMENT', `Xóa khoản thanh toán qua Zalo Portal: ${payment.customer.name}`);
    emitWorkspaceEvent(portalLink.userId, 'CUSTOMER_UPDATED', {
      action: 'PORTAL_DELETE_PAYMENT',
      userId: portalLink.userId,
      customerId: payment.customerId,
      paymentId
    });

    res.json({ success: true, message: 'Đã xóa khoản thanh toán thành công.' });
  } catch (err) {
    next(err);
  }
};


// [POST] /api/v1/portal/manage/create-zalo-daily-group
// Tạo nhóm Zalo báo hàng cuốn chiếu siêu tốc (tự động tạo Customer type 'zalo_daily' + PortalLink)
const createZaloDailyGroup = async (req, res, next) => {
  try {
    const userId = req.effectiveUserId;
    const { groupName, phone, note, pin } = req.body;

    if (!groupName || !groupName.trim()) {
      throw new BadRequestError('Vui lòng nhập tên nhóm Zalo (ví dụ: Phở Cống, Bún bò Bà Triệu).');
    }

    const cleanName = groupName.trim();
    const token = generatePortalToken();

    const result = await prisma.$transaction(async (tx) => {
      const customer = await tx.customer.create({
        data: {
          userId,
          name: cleanName.startsWith('[Zalo]') ? cleanName : `[Zalo] ${cleanName}`,
          phone: phone ? phone.trim() : null,
          note: note ? note.trim() : 'Nhóm Zalo báo hàng cuốn chiếu theo ngày',
          type: 'zalo_daily',
          isActive: true,
        },
      });

      const portalLink = await tx.portalLink.create({
        data: {
          userId,
          name: cleanName,
          token,
          type: 'customer',
          pin: pin ? String(pin).trim() : null,
          note: 'Nhóm Zalo báo hàng cuốn chiếu',
          isActive: true,
          customers: {
            create: [
              {
                customerId: customer.id,
              },
            ],
          },
        },
        include: {
          customers: {
            include: { customer: true },
          },
        },
      });

      return { customer, portalLink };
    });

    logActivity(
      userId,
      'CREATE_ZALO_DAILY_GROUP',
      `Tạo nhóm Zalo báo hàng cuốn chiếu: ${cleanName} (Token: ${result.portalLink.token})`
    );

    res.json({
      success: true,
      message: `Đã tạo nhóm Zalo "${cleanName}" và đường link thành công!`,
      data: {
        customer: result.customer,
        portalLink: result.portalLink,
        portalUrl: `/portal/${result.portalLink.token}`,
      },
    });
  } catch (err) {
    next(err);
  }
};

// [GET] /api/v1/portal/manage/zalo-daily-dashboard
// Lấy bảng theo dõi kiểm soát dòng tiền các nhóm Zalo báo hàng trong ngày
const getZaloDailyDashboard = async (req, res, next) => {
  try {
    const userId = req.effectiveUserId;
    const targetDateStr = req.query.date || new Date().toISOString().slice(0, 10);
    const startOfDay = new Date(`${targetDateStr}T00:00:00.000Z`);
    const endOfDay = new Date(`${targetDateStr}T23:59:59.999Z`);

    const zaloCustomers = await prisma.customer.findMany({
      where: {
        userId,
        isActive: true,
        type: 'zalo_daily',
      },
      include: {
          portalLinkCustomers: {
            include: {
              portalLink: true,
            },
          },
        },
        orderBy: { name: 'asc' },
      });

    if (zaloCustomers.length === 0) {
      return res.json({
        success: true,
        data: {
          targetDate: targetDateStr,
          summary: {
            totalGroups: 0,
            todayOrderSum: 0,
            todayPaidSum: 0,
            todayUnpaidSum: 0,
            previousDebtSum: 0,
          },
          groups: [],
        },
      });
    }

    const customerIds = zaloCustomers.map((c) => c.id);

    const [allTransactions, allPayments] = await Promise.all([
      prisma.transaction.findMany({
        where: { customerId: { in: customerIds } },
        include: {
          items: true,
        },
        orderBy: { date: 'desc' },
      }),
      prisma.payment.findMany({
        where: { customerId: { in: customerIds } },
        orderBy: { paidAt: 'desc' },
      }),
    ]);

    let todayOrderSum = 0;
    let todayPaidSum = 0;
    let todayUnpaidSum = 0;
    let previousDebtSum = 0;

    const groups = zaloCustomers.map((c) => {
      const custTxs = allTransactions.filter((tx) => tx.customerId === c.id);
      const custPayments = allPayments.filter((pm) => pm.customerId === c.id);

      const todayTxs = custTxs.filter((tx) => {
        const txDate = new Date(tx.date);
        return txDate >= startOfDay && txDate <= endOfDay;
      });
      const todayOrderAmount = todayTxs.reduce((sum, tx) => sum + Number(tx.totalAmount || 0), 0);

      const todayPms = custPayments.filter((pm) => {
        const pmDate = new Date(pm.paidAt);
        return pmDate >= startOfDay && pmDate <= endOfDay;
      });
      const todayPaidAmount = todayPms.reduce((sum, pm) => sum + Number(pm.amount || 0), 0);

      const pastTxs = custTxs.filter((tx) => new Date(tx.date) < startOfDay);
      const pastPms = custPayments.filter((pm) => new Date(pm.paidAt) < startOfDay);
      const pastOrderAmount = pastTxs.reduce((sum, tx) => sum + Number(tx.totalAmount || 0), 0);
      const pastPaidAmount = pastPms.reduce((sum, pm) => sum + Number(pm.amount || 0), 0);
      const previousDebt = Math.max(0, pastOrderAmount - pastPaidAmount);

      let status = 'NO_ORDER';
      let remainingToday = 0;
      if (todayOrderAmount > 0) {
        if (todayPaidAmount >= todayOrderAmount) {
          status = 'PAID';
        } else if (todayPaidAmount > 0) {
          status = 'PARTIAL';
          remainingToday = todayOrderAmount - todayPaidAmount;
        } else {
          status = 'UNPAID';
          remainingToday = todayOrderAmount;
        }
      }

      todayOrderSum += todayOrderAmount;
      todayPaidSum += todayPaidAmount;
      todayUnpaidSum += remainingToday;
      previousDebtSum += previousDebt;

      const primaryPortalLink = c.portalLinkCustomers?.[0]?.portalLink || null;

      return {
        customerId: c.id,
        groupName: c.name.replace(/^\[Zalo\]\s*/i, ''),
        fullName: c.name,
        phone: c.phone,
        note: c.note,
        portalLinkId: primaryPortalLink?.id || null,
        portalToken: primaryPortalLink?.token || null,
        portalUrl: primaryPortalLink ? `/portal/${primaryPortalLink.token}` : null,
        todayOrderAmount,
        todayPaidAmount,
        remainingToday,
        status,
        previousDebt,
        hasPendingDebt: remainingToday > 0 || previousDebt > 0,
        todayItemsCount: todayTxs.reduce((sum, tx) => sum + (tx.items?.length || 0), 0),
      };
    });

    res.json({
      success: true,
      data: {
        targetDate: targetDateStr,
        summary: {
          totalGroups: zaloCustomers.length,
          todayOrderSum,
          todayPaidSum,
          todayUnpaidSum,
          previousDebtSum,
        },
        groups,
      },
    });
  } catch (err) {
    next(err);
  }
};

// [POST] /api/v1/portal/manage/zalo-daily-quick-pay
// Chốt tiền nhanh 1 chạm cho nhóm Zalo (ghi nhận thanh toán và đưa dòng tiền vào hệ thống)
const submitZaloDailyQuickPay = async (req, res, next) => {
  try {
    const userId = req.effectiveUserId;
    const { customerId, amount, paidAt, note, supplierId } = req.body;

    if (!customerId) {
      throw new BadRequestError('Vui lòng chọn nhóm Zalo cần thanh toán.');
    }

    const customer = await prisma.customer.findFirst({
      where: { id: customerId, userId, isActive: true },
    });
    if (!customer) {
      throw new NotFoundError('Nhóm Zalo không tồn tại hoặc đã bị khóa.');
    }

    const payAmount = parseFloat(amount);
    if (isNaN(payAmount) || payAmount <= 0) {
      throw new BadRequestError('Số tiền thanh toán phải lớn hơn 0.');
    }

    let supplier = null;
    if (supplierId) {
      supplier = await prisma.supplier.findFirst({
        where: { id: supplierId, userId, isActive: true },
      });
      if (!supplier) {
        throw new NotFoundError('Nhà cung cấp được chọn không tồn tại.');
      }
    }

    const paymentPaidAt = paidAt ? new Date(paidAt) : new Date();
    let payment;
    let supplierPayment = null;

    if (supplier) {
      const pairId = crypto.randomUUID();
      await prisma.$transaction(async (tx) => {
        const baseNote = note ? note.trim() : '';
        const paymentNotePrefix = `[Chuyển thẳng NCC: ${supplier.name}]`;
        const initialPaymentNote = baseNote ? `${paymentNotePrefix} ${baseNote}` : paymentNotePrefix;

        payment = await tx.payment.create({
          data: {
            customerId,
            createdBy: req.user.id,
            amount: payAmount,
            paidAt: paymentPaidAt,
            note: `${initialPaymentNote} [offsetPairId:${pairId}]`,
          },
          include: {
            customer: { select: { name: true, phone: true } },
          },
        });

        const supNotePrefix = `[Nhóm ${customer.name} chuyển]`;
        const initialSupNote = baseNote ? `${supNotePrefix} ${baseNote}` : supNotePrefix;
        supplierPayment = await tx.supplierPayment.create({
          data: {
            supplierId: supplier.id,
            createdBy: req.user.id,
            amount: payAmount,
            paidAt: paymentPaidAt,
            note: `${initialSupNote} [offsetPaymentId:${payment.id}] [offsetPairId:${pairId}]`,
            mediaUrls: null,
          },
          include: {
            supplier: { select: { name: true, phone: true } },
          },
        });

        payment = await tx.payment.update({
          where: { id: payment.id },
          data: {
            note: `${initialPaymentNote} [offsetSupplierPaymentId:${supplierPayment.id}] [offsetPairId:${pairId}]`,
          },
          include: {
            customer: { select: { name: true, phone: true } },
          },
        });
      });
    } else {
      payment = await prisma.payment.create({
        data: {
          customerId,
          createdBy: req.user.id,
          amount: payAmount,
          paidAt: paymentPaidAt,
          note: note ? note.trim() : 'Nhận chuyển khoản nhóm Zalo trong ngày',
        },
        include: {
          customer: { select: { name: true, phone: true } },
        },
      });
    }

    const links = await prisma.portalLinkCustomer.findMany({
      where: { customerId },
      select: { portalLinkId: true },
    });
    if (links.length > 0) {
      await prisma.portalLink.updateMany({
        where: { id: { in: links.map((l) => l.portalLinkId) } },
        data: { lastPublishedAt: new Date() },
      });
    }

    const formattedPay = new Intl.NumberFormat('vi-VN').format(payAmount);
    logActivity(
      userId,
      'ZALO_DAILY_QUICK_PAY',
      `Xác nhận nhận tiền nhóm Zalo: ${customer.name} - Số tiền: ${formattedPay}đ`
    );

    if (supplier && supplierPayment) {
      logActivity(
        userId,
        'ZALO_DAILY_CREATE_SUPPLIER_PAYMENT',
        `Cấn trừ thanh toán NCC ${supplier.name} từ tiền nhóm Zalo ${customer.name}: ${formattedPay}đ`
      );
      emitWorkspaceEvent(userId, 'SUPPLIER_PAYMENT_CREATED', {
        supplierId: supplier.id,
        supplierPaymentId: supplierPayment.id,
      });
    }

    emitWorkspaceEvent(userId, 'CUSTOMER_UPDATED', {
      action: 'ZALO_DAILY_QUICK_PAY',
      userId,
      customerId,
      paymentId: payment.id,
      amount: payAmount,
    });

    res.json({
      success: true,
      message: supplier
        ? `Đã nhận ${formattedPay}đ và cấn trừ thanh toán NCC ${supplier.name} thành công!`
        : `Đã xác nhận nhận ${formattedPay}đ thành công!`,
      data: payment,
      offsetSupplierPayment: supplierPayment,
    });
  } catch (err) {
    next(err);
  }
};

module.exports = {
  // Public
  getPublicPortalInfo,
  verifyPortalPin,
  getPublicPortalData,
  getBranchesDebtByMonth,
  submitPortalFeedback,
  publishByToken,
  syncInvoiceViaPortal,
  submitDeliveryRequest,
  getPortalDeliveryRequests,
  cancelDeliveryRequest,
  getEmployeeSalaryPortalInfo,
  getEmployeeSalaryPortalData,
  getStaffPortalInfo,
  getStaffPortalSalaryData,
  // Thao tác công nợ trực tiếp từ Zalo Portal
  verifyPortalDebtActionPin,
  getPortalDebtActionBootstrap,
  submitPortalCollectDebt,
  submitPortalCreateDebt,
  submitPortalUpdateDebt,
  submitPortalDeleteDebt,
  submitPortalDeletePayment,
  // Private Manage
  getPortalLinks,
  createPortalLink,
  updatePortalLink,
  regeneratePortalToken,
  deletePortalLink,
  getPortalFeedbacks,
  resolvePortalFeedback,
  publishPortalData,
  publishAllPortalData,
  getAdminDeliveryRequests,
  confirmDeliveryRequest,
  // Zalo Daily Tracking
  createZaloDailyGroup,
  getZaloDailyDashboard,
  submitZaloDailyQuickPay,
  bulkConfirmDeliveryRequests,
  checkUnbilledDeliveryRequests,
  deleteAdminDeliveryRequest
};
