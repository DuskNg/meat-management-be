// meat-management-be/src/controllers/staffSubmission.js
const fs = require('fs');
const path = require('path');
const crypto = require('crypto');
const prisma = require('../utils/db');
const { BadRequestError, NotFoundError, ForbiddenError } = require('../utils/errors');
const {
  uploadToCloudStorage,
  isR2Configured,
  ensureR2BucketCors,
  createR2PresignedUploadUrl,
} = require('../utils/cloudStorage');
const { emitWorkspaceEvent } = require('../utils/socket');
const {
  parseStaffSubmission,
  markSubmissionQueued,
  unmarkSubmissionQueued,
  learnCustomerAiAlias,
  matchCustomerFromAiAliases,
  learnProductAiAlias,
  learnProductAiAliasesBatch,
  matchProductFromAiAliases,
  isPoisonedCustomerAlias,
  isPoisonedProductAlias,
} = require('../services/aiInvoiceParser');
const { isFlexBackgroundEnabled } = require('../utils/aiInvoicePromptHelper');
const {
  normalizePreParsedInvoicePayload,
  buildAiParseContextPayload,
} = require('../utils/preParsedSubmissionHelper');
const { logActivity } = require('../utils/activityLogger');
const { autoDeductPreviousOrderIfEnabled } = require('../services/autoDeductOrderService');

// Đảm bảo thư mục lưu trữ ảnh/video nhân viên nộp luôn sẵn sàng
const uploadsStaffDir = path.join(__dirname, '../../uploads/staff_submissions');
if (!fs.existsSync(uploadsStaffDir)) {
  fs.mkdirSync(uploadsStaffDir, { recursive: true });
}

// Helper chuẩn hóa ngày DD/MM/YYYY hoặc YYYY-MM-DD sang khoảng ngày Việt Nam (UTC+7)
const parseDayRangeVN = (dateStr) => {
  let dateYMD = '';
  if (!dateStr) {
    const now = new Date();
    dateYMD = new Intl.DateTimeFormat('en-CA', { timeZone: 'Asia/Ho_Chi_Minh' }).format(now);
  } else if (typeof dateStr === 'string' && dateStr.includes('/')) {
    const [d, m, y] = dateStr.split('/').map(Number);
    const pad = (n) => String(n).padStart(2, '0');
    dateYMD = `${y}-${pad(m)}-${pad(d)}`;
  } else {
    dateYMD = String(dateStr).split('T')[0];
  }
  const startOfDay = new Date(`${dateYMD}T00:00:00+07:00`);
  const endOfDay = new Date(`${dateYMD}T23:59:59.999+07:00`);
  return { startOfDay, endOfDay, dateYMD };
};

// Helper sinh chuỗi token ngẫu nhiên
const generateToken = () => {
  return crypto.randomBytes(12).toString('base64url');
};

// ══════════════════════════════════════════════════════════════════════════════
// 1. CÁC API PUBLIC DÀNH CHO NHÂN VIÊN GỬI QUA LINK ZALO (KHÔNG CẦN LOGIN APP)
// ══════════════════════════════════════════════════════════════════════════════

/**
 * Lấy thông tin cơ bản của link gửi hóa đơn nhân viên
 */
const getPublicLinkInfo = async (req, res, next) => {
  try {
    const { token } = req.params;
    if (!token) throw new BadRequestError('Thiếu mã token truy cập.');

    const link = await prisma.staffSubmissionLink.findUnique({
      where: { token },
      include: {
        user: {
          select: {
            id: true,
            name: true,
            phone: true,
          },
        },
      },
    });

    if (!link || !link.isActive) {
      throw new NotFoundError('Đường dẫn gửi hóa đơn không tồn tại hoặc đã bị khóa.');
    }

    res.json({
      success: true,
      data: {
        id: link.id,
        name: link.name,
        hasPin: !!link.pin,
        ownerName: link.user?.name || 'Chủ buôn',
        token: link.token,
      },
    });
  } catch (error) {
    next(error);
  }
};

/**
 * Xác thực mã PIN để mở link gửi hóa đơn
 */
const verifyLinkPin = async (req, res, next) => {
  try {
    const { token } = req.params;
    const { pin } = req.body;

    if (!token) throw new BadRequestError('Thiếu mã token truy cập.');
    if (!pin) throw new BadRequestError('Vui lòng nhập mã PIN bảo mật.');

    const link = await prisma.staffSubmissionLink.findUnique({
      where: { token },
    });

    if (!link || !link.isActive) {
      throw new NotFoundError('Đường dẫn gửi hóa đơn không tồn tại hoặc đã bị khóa.');
    }

    if (!link.pin) {
      return res.json({ success: true, message: 'Đường dẫn không yêu cầu mã PIN.' });
    }

    if (link.pin !== pin.trim()) {
      throw new ForbiddenError('Mã PIN không chính xác. Vui lòng kiểm tra lại với chủ buôn.');
    }

    res.json({
      success: true,
      message: 'Xác thực mã PIN thành công.',
    });
  } catch (error) {
    next(error);
  }
};

/**
 * Nhân viên gửi hàng loạt ảnh hóa đơn / video (Tối ưu siêu tốc: lưu trữ cục bộ tức thì -> phản hồi nhân viên ngay -> upload Cloudflare R2 & AI chạy ngầm)
 */
// Hàng đợi điều phối phân tích AI ngầm:
// - Mặc định 4 luồng chờ kết quả song song (để gói Flex không bị dồn ứ buổi sáng),
//   trong khi khâu tải/nén Buffer media bên trong aiInvoiceParser vẫn khóa cứng tối đa 2 luồng để chống tràn RAM 384MB trên Render
const aiParseQueue = [];
let activeAiParseCount = 0;
const parsedMaxConcurrentAiParse = Number(process.env.MAX_CONCURRENT_AI_PARSE);
const MAX_CONCURRENT_AI_PARSE = Number.isFinite(parsedMaxConcurrentAiParse) && parsedMaxConcurrentAiParse >= 1
  ? Math.floor(parsedMaxConcurrentAiParse)
  : 4;

const processAiParseQueue = () => {
  while (activeAiParseCount < MAX_CONCURRENT_AI_PARSE && aiParseQueue.length > 0) {
    const nextSubmissionId = aiParseQueue.shift();
    if (!nextSubmissionId) continue;
    activeAiParseCount += 1;

    // Luồng tự động chạy ngầm khi nhân viên mới gửi -> ưu tiên gói Flex (-50% cước), tự lùi về Standard nếu Google bận
    const useFlex = isFlexBackgroundEnabled();
    parseStaffSubmission(nextSubmissionId, {
      serviceTier: useFlex ? 'flex' : 'standard',
      allowFlexFallbackToStandard: true,
    })
      .catch((err) => {
        console.error(`[BACKGROUND_AI_ERROR] Lỗi phân tích submission ${nextSubmissionId}:`, err.message || err);
      })
      .finally(() => {
        unmarkSubmissionQueued(nextSubmissionId);
        activeAiParseCount = Math.max(0, activeAiParseCount - 1);
        processAiParseQueue();
      });
  }
};

const enqueueAiParse = (submissionId) => {
  if (!submissionId) return;
  if (!aiParseQueue.includes(submissionId)) {
    markSubmissionQueued(submissionId);
    aiParseQueue.push(submissionId);
  }
  processAiParseQueue();
};

/**
 * Cấp phát hàng loạt Presigned URL của Cloudflare R2 cho nhân viên tải ảnh/video nhị phân trực tiếp
 * Giúp triệt tiêu hoàn toàn Base64 qua máy chủ Render (tránh 502 Bad Gateway / tràn RAM OOM)
 */
const presignPublicUploads = async (req, res, next) => {
  try {
    const { token } = req.params;
    const { files } = req.body || {};

    if (!token) throw new BadRequestError('Thiếu mã token truy cập.');
    if (!Array.isArray(files) || files.length === 0) {
      throw new BadRequestError('Vui lòng gửi danh sách tệp cần cấp quyền tải lên.');
    }
    if (files.length > 100) {
      throw new BadRequestError('Mỗi lượt cấp quyền tối đa 100 tệp.');
    }

    const link = await prisma.staffSubmissionLink.findUnique({
      where: { token },
      select: { id: true, userId: true, isActive: true },
    });

    if (!link || !link.isActive) {
      throw new NotFoundError('Đường dẫn gửi hóa đơn không tồn tại hoặc đã bị khóa.');
    }

    // Nếu máy chủ chưa cấu hình R2, trả cờ directUploadEnabled = false để FE tự động fallback luồng cũ
    if (!isR2Configured()) {
      return res.json({
        success: true,
        directUploadEnabled: false,
        data: [],
      });
    }

    // Đảm bảo CORS bucket R2 đã mở cho trình duyệt PUT trực tiếp (chỉ chạy 1 lần duy nhất mỗi tiến trình)
    await ensureR2BucketCors();

    const folder = `meat_manager/${link.userId}/staff_submissions`;
    const presignedItems = await Promise.all(
      files.map(async (item, index) => {
        const signed = await createR2PresignedUploadUrl({
          folder,
          fileType: item?.fileType,
          contentType: item?.contentType,
          fileName: item?.fileName,
          expiresIn: 900,
        });
        return {
          clientId: item?.clientId || String(index),
          ...signed,
        };
      })
    );

    return res.json({
      success: true,
      directUploadEnabled: true,
      data: presignedItems,
    });
  } catch (error) {
    next(error);
  }
};

const submitBatchFromStaff = async (req, res, next) => {
  try {
    const { token } = req.params;
    const { files, senderName, note, date } = req.body;

    if (!token) throw new BadRequestError('Thiếu mã token truy cập.');
    if (!files || !Array.isArray(files) || files.length === 0) {
      throw new BadRequestError('Vui lòng chọn ít nhất một hình ảnh hoặc video.');
    }

    const link = await prisma.staffSubmissionLink.findUnique({
      where: { token },
      include: { user: true },
    });

    if (!link || !link.isActive) {
      throw new NotFoundError('Đường dẫn gửi hóa đơn không tồn tại hoặc đã bị khóa.');
    }

    const userId = link.userId;
    // Lưu đúng ngày mà người gửi đã chọn theo chuẩn múi giờ Việt Nam (UTC+7)
    const { dateYMD } = parseDayRangeVN(date);
    const now = new Date();
    const hh = String(now.getHours()).padStart(2, '0');
    const mm = String(now.getMinutes()).padStart(2, '0');
    const ss = String(now.getSeconds()).padStart(2, '0');
    const submissionDate = new Date(`${dateYMD}T${hh}:${mm}:${ss}+07:00`);

    const createdSubmissions = [];
    const newlyCreatedSubmissions = [];
    const seenUrlsInBatch = new Set();

    // Xử lý tuần tự từng tệp trong batch để kiểm soát chặt chẽ bộ nhớ RAM (tránh giải mã hàng chục Buffer cùng lúc gây OOM)
    for (const fileItem of files) {
      const fileData = fileItem.fileUrl || fileItem.fileData || fileItem.uri || fileItem.url;
      if (!fileData) continue;

      let isVideo =
        fileItem.fileType === 'VIDEO' ||
        (fileItem.type && (fileItem.type.startsWith('video') || fileItem.type.includes('quicktime'))) ||
        (fileItem.fileName && /\.(mp4|mov|qt|avi|webm|m4v|3gp|mkv)$/i.test(fileItem.fileName));

      // Nhánh siêu tốc: Tệp đã được trình duyệt tải trực tiếp lên Cloudflare R2 qua Presigned URL
      // Không cần giải mã Base64, không ghi ổ đĩa tạm, không upload lại -> 0% RAM & phản hồi tức thì
      if (typeof fileData === 'string' && /^https?:\/\//i.test(fileData)) {
        const normalizedUrl = fileData.trim();
        if (seenUrlsInBatch.has(normalizedUrl)) continue;
        seenUrlsInBatch.add(normalizedUrl);

        // Chống tạo bản ghi trùng lặp tuyệt đối (Idempotency) khi trình duyệt retry sau timeout/rớt mạng
        const existingSubmission = await prisma.staffSubmission.findFirst({
          where: {
            linkId: link.id,
            fileUrl: normalizedUrl,
          },
        });
        if (existingSubmission) {
          createdSubmissions.push(existingSubmission);
          continue;
        }

        const fileType = isVideo ? 'VIDEO' : 'IMAGE';
        const submission = await prisma.staffSubmission.create({
          data: {
            userId,
            linkId: link.id,
            senderName: senderName || fileItem.senderName || null,
            note: note || fileItem.note || null,
            fileUrl: normalizedUrl,
            fileType,
            date: submissionDate,
            status: 'PENDING',
          },
        });
        createdSubmissions.push(submission);
        newlyCreatedSubmissions.push(submission);
        continue;
      }

      let isPng = false;
      let cleanBase64 = null;

      // Xử lý Base64 siêu tốc bằng indexOf & substring (0ms, tuyệt đối không dùng Regex tránh ReDoS)
      if (typeof fileData === 'string' && fileData.startsWith('data:')) {
        const commaIdx = fileData.indexOf(',');
        if (commaIdx !== -1) {
          const header = fileData.substring(0, commaIdx).toLowerCase();
          cleanBase64 = fileData.substring(commaIdx + 1);
          isPng = header.includes('png');
          if (header.includes('video') || header.includes('quicktime') || header.includes('mp4') || header.includes('mov')) {
            isVideo = true;
          }

          // Kiểm tra Magic Bytes nhị phân phòng vệ từ Base64 (Đặc biệt cho video iPhone 11 Pro Max khi client gửi sai MIME)
          if (cleanBase64.length >= 24) {
            try {
              const sampleBuf = Buffer.from(cleanBase64.substring(0, 64), 'base64');
              if (sampleBuf.length >= 8) {
                const tag = sampleBuf.subarray(4, 8).toString('ascii');
                // Định dạng ISO Base Media (QuickTime MOV của iPhone, MP4, M4V, 3GP)
                if (tag === 'ftyp' || tag === 'moov' || tag === 'mdat' || tag === 'wide') {
                  let isHeic = false;
                  if (sampleBuf.length >= 12) {
                    const brand = sampleBuf.subarray(8, 12).toString('ascii').toLowerCase();
                    if (['heic', 'heix', 'heim', 'heis', 'mif1', 'msf1'].includes(brand)) {
                      isHeic = true;
                    }
                  }
                  if (!isHeic) {
                    isVideo = true;
                  }
                } else if (sampleBuf[0] === 0x1a && sampleBuf[1] === 0x45 && sampleBuf[2] === 0xdf && sampleBuf[3] === 0xa3) {
                  isVideo = true; // WebM / MKV
                } else if (
                  sampleBuf.length >= 12 &&
                  sampleBuf.subarray(0, 4).toString('ascii') === 'RIFF' &&
                  sampleBuf.subarray(8, 12).toString('ascii') === 'AVI '
                ) {
                  isVideo = true; // AVI
                }
              }
            } catch (bufErr) {
              console.warn('[MAGIC_BYTES_WARN] Lỗi đọc magic bytes base64:', bufErr.message);
            }
          }
        }
      }

      const fileType = isVideo ? 'VIDEO' : 'IMAGE';
      const ext = isVideo ? 'mp4' : (isPng ? 'png' : 'jpg');
      const fileName = `sub_${Date.now()}_${crypto.randomBytes(4).toString('hex')}.${ext}`;
      const filePath = path.join(uploadsStaffDir, fileName);

      let finalFileUrl = fileData;
      let savedFilePath = null;

      if (cleanBase64) {
        try {
          // Ghi file tạm ra đĩa để hỗ trợ trình nén ảnh/video (Sharp/FFmpeg)
          await fs.promises.writeFile(filePath, Buffer.from(cleanBase64, 'base64'));
          savedFilePath = filePath;
          finalFileUrl = `/uploads/staff_submissions/${fileName}`;
          // Giải phóng chuỗi base64 ngay lập tức để tiết kiệm RAM
          cleanBase64 = null;
        } catch (saveErr) {
          console.error('[LOCAL_SAVE_ERR] Lỗi lưu tệp cục bộ:', saveErr);
        }
      }

      // BƯỚC QUAN TRỌNG NHẤT: Tải thẳng lên Cloudflare R2 TRƯỚC KHI lưu DB và phản hồi client
      // Đảm bảo 100% tệp đã nằm vĩnh viễn trên đám mây, không bao giờ bị mất khi server Render restart!
      const uploadSource = (savedFilePath && fs.existsSync(savedFilePath)) ? savedFilePath : fileData;
      if (uploadSource && (typeof uploadSource !== 'string' || !uploadSource.startsWith('http'))) {
        try {
          const uploadRes = await uploadToCloudStorage(uploadSource, {
            filePath: savedFilePath,
            folder: `meat_manager/${userId}/staff_submissions`,
            resource_type: isVideo ? 'video' : 'image',
          });
          if (uploadRes && (uploadRes.secure_url || uploadRes.url)) {
            finalFileUrl = uploadRes.secure_url || uploadRes.url;
            // Đã lên đám mây an toàn -> xóa ngay file tạm trên ổ đĩa máy chủ để chống đầy bộ nhớ
            if (savedFilePath && fs.existsSync(savedFilePath)) {
              await fs.promises.unlink(savedFilePath).catch(() => { });
              savedFilePath = null;
            }
          }
        } catch (cloudErr) {
          console.warn('[UPLOAD_CLOUD_WARN] Lỗi tải lên đám mây trực tiếp, tạm giữ file cục bộ để Scheduler đồng bộ lại:', cloudErr.message);
        }
      }

      const submission = await prisma.staffSubmission.create({
        data: {
          userId,
          linkId: link.id,
          senderName: senderName || fileItem.senderName || null,
          note: note || fileItem.note || null,
          fileUrl: finalFileUrl,
          fileType,
          date: submissionDate,
          status: 'PENDING',
        },
      });

      createdSubmissions.push(submission);
      newlyCreatedSubmissions.push(submission);
    }

    // Phát socket thông báo cho chủ buôn chỉ khi có hóa đơn thực sự mới (tránh bắn lặp khi retry)
    if (newlyCreatedSubmissions.length > 0) {
      emitWorkspaceEvent(userId, 'NEW_STAFF_SUBMISSIONS', {
        count: newlyCreatedSubmissions.length,
        senderName,
        date: submissionDate,
      });
    }

    // Trả về kết quả thành công khi ảnh/video đã nằm an toàn trên Cloudflare R2
    res.json({
      success: true,
      message: `Đã lưu trữ an toàn ${createdSubmissions.length} tệp hóa đơn/video lên đám mây. Hệ thống AI đang tự động phân tích.`,
      data: createdSubmissions,
    });

    // Đưa vào hàng đợi phân tích AI chỉ cho các bản ghi mới tạo (tránh gọi AI lặp tốn phí khi retry)
    if (newlyCreatedSubmissions.length > 0) {
      res.on('finish', () => {
        for (const sub of newlyCreatedSubmissions) {
          enqueueAiParse(sub.id);
        }
      });
    }
  } catch (error) {
    next(error);
  }
};

/**
 * Lấy lịch sử các tệp nhân viên đã nộp trong ngày qua link
 */
const getPublicSubmissionHistory = async (req, res, next) => {
  try {
    const { token } = req.params;
    const { date } = req.query;

    const link = await prisma.staffSubmissionLink.findUnique({
      where: { token },
    });

    if (!link || !link.isActive) {
      throw new NotFoundError('Đường dẫn gửi hóa đơn không tồn tại hoặc đã bị khóa.');
    }

    // Header chống cache trình duyệt tuyệt đối cho danh sách ảnh công nợ
    res.set({
      'Cache-Control': 'no-store, no-cache, must-revalidate, proxy-revalidate',
      'Pragma': 'no-cache',
      'Expires': '0',
    });

    // Mặc định lấy theo ngày được truyền vào chuẩn múi giờ Việt Nam (UTC+7)
    const { startOfDay, endOfDay } = parseDayRangeVN(date);

    const submissions = await prisma.staffSubmission.findMany({
      where: {
        linkId: link.id,
        date: {
          gte: startOfDay,
          lte: endOfDay,
        },
      },
      select: {
        id: true,
        senderName: true,
        fileUrl: true,
        fileType: true,
        status: true,
        date: true,
        createdAt: true,
      },
      orderBy: { createdAt: 'desc' },
    });

    res.json({
      success: true,
      data: submissions,
    });
  } catch (error) {
    next(error);
  }
};

// ══════════════════════════════════════════════════════════════════════════════
// 2. CÁC API DÀNH CHO CHỦ BUÔN (ĐỐI SOÁT & PHÊ DUYỆT TRÊN APP)
// ══════════════════════════════════════════════════════════════════════════════

/**
 * Lấy danh sách hóa đơn nhân viên nộp chờ chủ buôn duyệt
 */
const getStaffSubmissions = async (req, res, next) => {
  try {
    const userId = req.workspaceOwnerId || req.user.id;
    const { status, date, fromDate, toDate } = req.query;

    const where = { userId };

    if (status === 'UNPROCESSED') {
      // Loại trừ đơn đã duyệt, đã hủy và đơn trùng tự lọc (không tính vào danh sách chờ duyệt)
      where.status = { notIn: ['APPROVED', 'REJECTED', 'DUPLICATE_SKIPPED'] };
    } else if (status && status !== 'ALL') {
      where.status = status;
    } else {
      where.status = { not: 'REJECTED' };
    }

    if (date) {
      // Chuẩn hóa ngày lọc theo chuẩn múi giờ Việt Nam (UTC+7), đơn ngày nào chỉ hiển thị chính xác ngày đó
      const { startOfDay, endOfDay } = parseDayRangeVN(date);
      where.date = {
        gte: startOfDay,
        lte: endOfDay,
      };
    } else if (fromDate && toDate) {
      where.date = {
        gte: new Date(fromDate),
        lte: new Date(toDate),
      };
    }

    // Chống tràn RAM: nếu không truyền ngày/khoảng ngày (và không yêu cầu all=true), chỉ lấy tối đa 300 phiếu gần nhất
    const hasDateFilter = Boolean(date || (fromDate && toDate));
    const parsedLimit = parseInt(req.query.limit, 10);
    const takeLimit = Number.isFinite(parsedLimit) && parsedLimit > 0
      ? Math.min(parsedLimit, 1000)
      : (!hasDateFilter && req.query.all !== 'true' ? 300 : undefined);

    const submissions = await prisma.staffSubmission.findMany({
      where,
      ...(takeLimit ? { take: takeLimit } : {}),
      include: {
        link: { select: { id: true, name: true } },
        matchedCustomer: { select: { id: true, name: true, phone: true, requireSignature: true } },
        items: {
          orderBy: { createdAt: 'asc' },
        },
      },
      orderBy: [{ date: 'desc' }, { createdAt: 'desc' }],
    });

    // Giảm 60-70% RAM và dung lượng JSON: bỏ chuỗi rawAiResponse khổng lồ ở các đơn đã duyệt/đã hủy (chỉ giữ cho đơn đang chờ duyệt)
    for (const s of submissions) {
      if (s.status === 'APPROVED' || s.status === 'REJECTED') {
        s.rawAiResponse = null;
      }
    }

    // Đính kèm thông tin giao dịch thực tế nếu đơn đã được duyệt (APPROVED)
    const approvedTxIds = submissions
      .filter((s) => s.status === 'APPROVED' && s.transactionId)
      .map((s) => s.transactionId);

    let supplierMap = {};
    let transactionMap = {};
    let paymentMap = {};
    if (approvedTxIds.length > 0) {
      const [supTxs, custTxs, payments] = await Promise.all([
        prisma.supplierTransaction.findMany({
          where: { id: { in: approvedTxIds } },
          include: { supplier: { select: { id: true, name: true, phone: true } } },
        }),
        prisma.transaction.findMany({
          where: { id: { in: approvedTxIds } },
          include: {
            customer: { select: { id: true, name: true, phone: true } },
            items: {
              include: {
                product: { select: { id: true, name: true, unit: true, defaultPrice: true } },
              },
              orderBy: { id: 'asc' },
            },
          },
        }),
        prisma.payment.findMany({
          where: { id: { in: approvedTxIds } },
          include: {
            customer: { select: { id: true, name: true, phone: true } },
          },
        }),
      ]);

      supTxs.forEach((st) => {
        if (st.supplier) supplierMap[st.id] = st.supplier;
      });
      custTxs.forEach((tx) => {
        transactionMap[tx.id] = tx;
      });
      payments.forEach((pm) => {
        paymentMap[pm.id] = pm;
      });
    }

    // Tải từ điển AI tự học (CustomerAiAlias & ProductAiAlias) để tự động khớp ngay cho các đơn chưa duyệt
    const [aiAliases, activeCustomers, productAiAliases, activeProducts] = await Promise.all([
      prisma.customerAiAlias.findMany({
        where: { userId },
        orderBy: [{ usageCount: 'desc' }, { updatedAt: 'desc' }],
      }).catch(() => []),
      prisma.customer.findMany({
        where: { userId, isActive: true },
        select: { id: true, name: true, phone: true },
      }).catch(() => []),
      prisma.productAiAlias.findMany({
        where: { userId },
        orderBy: [{ usageCount: 'desc' }, { updatedAt: 'desc' }],
      }).catch(() => []),
      prisma.product.findMany({
        where: { userId, isActive: true },
        select: { id: true, name: true, defaultPrice: true, unit: true },
      }).catch(() => []),
    ]);

    const dataWithSupplier = submissions.map((sub) => {
      const matchedSupplier = (sub.transactionId && supplierMap[sub.transactionId]?.supplier) || null;
      let matchedCustomer = sub.matchedCustomer;
      let matchedCustomerId = sub.matchedCustomerId;
      let matchedByAiAlias = false;
      let finalNote = sub.note;
      let finalDate = sub.date;
      let currentItems = sub.items || [];

      // NẾU ĐƠN ĐÃ DUYỆT (APPROVED): Ưu tiên 100% dữ liệu thực tế từ Transaction/Payment đã lưu mới nhất
      if (sub.status === 'APPROVED' && sub.transactionId) {
        const linkedTx = transactionMap[sub.transactionId];
        const linkedPayment = paymentMap[sub.transactionId];

        if (linkedTx) {
          if (linkedTx.customer) {
            matchedCustomer = linkedTx.customer;
            matchedCustomerId = linkedTx.customerId;
          }
          if (linkedTx.note !== null && linkedTx.note !== undefined) {
            finalNote = linkedTx.note;
          }
          if (linkedTx.date) {
            finalDate = linkedTx.date;
          }
          if (linkedTx.items && linkedTx.items.length > 0) {
            currentItems = linkedTx.items.map((ti) => ({
              id: ti.id,
              submissionId: sub.id,
              matchedProductId: ti.productId,
              rawName: ti.product?.name || 'Thịt',
              quantity: ti.quantity != null ? String(ti.quantity) : null,
              price: ti.price != null ? String(ti.price) : null,
              amount: ti.amount != null ? String(ti.amount) : null,
              createdAt: ti.createdAt,
              updatedAt: ti.updatedAt,
            }));
          }
        } else if (linkedPayment) {
          if (linkedPayment.customer) {
            matchedCustomer = linkedPayment.customer;
            matchedCustomerId = linkedPayment.customerId;
          }
          if (linkedPayment.note) {
            finalNote = linkedPayment.note;
          }
          if (linkedPayment.paidAt) {
            finalDate = linkedPayment.paidAt;
          }
        }
      }

      if (sub.rawAiResponse && sub.rawAiResponse.includes('"matched_by_ai_alias":true')) {
        matchedByAiAlias = true;
      }

      if (sub.status !== 'APPROVED' && !matchedSupplier && sub.detectedCustomerName && aiAliases.length > 0) {
        const learned = matchCustomerFromAiAliases(sub.detectedCustomerName, aiAliases, activeCustomers);
        if (learned && learned.customer) {
          matchedCustomer = learned.customer;
          matchedCustomerId = learned.customer.id;
          matchedByAiAlias = true;
        }
      }

      // Đính kèm aiRawName gốc và tự động khớp món thịt từ Từ điển AI tự học (ProductAiAlias) cho các đơn chưa duyệt
      let parsedAiItems = [];
      if (sub.rawAiResponse) {
        try {
          const parsedAi = JSON.parse(sub.rawAiResponse);
          if (Array.isArray(parsedAi?.items)) parsedAiItems = parsedAi.items;
        } catch { }
      }

      const enrichedItems = currentItems.map((it, idx) => {
        const aiRawName = parsedAiItems[idx]?.name || it.rawName || '';
        if (sub.status !== 'APPROVED' && productAiAliases.length > 0) {
          const learnedProd =
            matchProductFromAiAliases(aiRawName, productAiAliases, activeProducts) ||
            matchProductFromAiAliases(it.rawName, productAiAliases, activeProducts);
          if (learnedProd && learnedProd.product) {
            return {
              ...it,
              aiRawName,
              matchedProductId: learnedProd.product.id,
              rawName: learnedProd.product.name,
              matchedByProductAiAlias: true,
            };
          }
        }
        return {
          ...it,
          aiRawName,
        };
      });

      return {
        ...sub,
        note: finalNote,
        date: finalDate,
        items: enrichedItems,
        matchedCustomerId,
        matchedCustomer,
        matchedByAiAlias,
        matchedSupplier,
        targetType: matchedSupplier ? 'supplier' : 'customer',
      };
    });

    res.json({
      success: true,
      data: dataWithSupplier,
    });
  } catch (error) {
    next(error);
  }
};

/**
 * Lấy chi tiết 1 lượt gửi hóa đơn
 */
const getStaffSubmissionDetail = async (req, res, next) => {
  try {
    const userId = req.workspaceOwnerId || req.user.id;
    const { id } = req.params;

    const submission = await prisma.staffSubmission.findFirst({
      where: { id, userId },
      include: {
        link: true,
        matchedCustomer: true,
        items: {
          orderBy: { createdAt: 'asc' },
        },
      },
    });

    if (!submission) {
      throw new NotFoundError('Không tìm thấy bản ghi hóa đơn.');
    }

    res.json({
      success: true,
      data: submission,
    });
  } catch (error) {
    next(error);
  }
};

/**
 * Chủ buôn cập nhật / chỉnh sửa lại các thông tin AI phân tích sai trước khi duyệt
 */
const updateStaffSubmission = async (req, res, next) => {
  try {
    const userId = req.workspaceOwnerId || req.user.id;
    const { id } = req.params;
    const { matchedCustomerId, detectedCustomerName, date, note, items } = req.body;

    const submission = await prisma.staffSubmission.findFirst({
      where: { id, userId },
      include: {
        items: {
          orderBy: { createdAt: 'asc' },
        },
      },
    });

    if (!submission) {
      throw new NotFoundError('Không tìm thấy bản ghi hóa đơn.');
    }

    // Cập nhật thông tin chung
    const updateData = {};
    if (matchedCustomerId !== undefined) updateData.matchedCustomerId = matchedCustomerId;
    if (detectedCustomerName !== undefined) updateData.detectedCustomerName = detectedCustomerName;
    if (date) updateData.date = new Date(date);
    if (note !== undefined) updateData.note = note;

    await prisma.staffSubmission.update({
      where: { id },
      data: updateData,
    });

    // Tự động lưu vào Từ điển AI tự học (CustomerAiAlias) nếu chủ buôn chọn khách hàng cho đơn có tên AI đọc được
    const rawNameForLearn = detectedCustomerName !== undefined ? detectedCustomerName : submission.detectedCustomerName;
    if (matchedCustomerId && rawNameForLearn) {
      await learnCustomerAiAlias(userId, rawNameForLearn, matchedCustomerId, id);
    }

    // Cập nhật lại danh sách món thịt nếu có truyền vào
    if (items && Array.isArray(items)) {
      let parsedAiItemsForLearn = [];
      if (submission.rawAiResponse) {
        try {
          const parsedAi = JSON.parse(submission.rawAiResponse);
          if (Array.isArray(parsedAi?.items)) parsedAiItemsForLearn = parsedAi.items;
        } catch { }
      }
      const origItemsForLearn = submission.items || [];
      const aliasEntries = [];
      for (let idx = 0; idx < items.length; idx++) {
        const it = items[idx];
        const targetProdId = it.matchedProductId || it.productId;
        if (!targetProdId) continue;
        const origDbItem =
          (it.id && origItemsForLearn.find((si) => si.id === it.id)) ||
          (origItemsForLearn.length === items.length ? origItemsForLearn[idx] : null);
        const aiJsonRawName = parsedAiItemsForLearn.length === items.length ? parsedAiItemsForLearn[idx]?.name : null;
        const rawCandidates = [...new Set([it.aiRawName, aiJsonRawName, origDbItem?.rawName].filter(Boolean))];
        for (const rawCand of rawCandidates) {
          aliasEntries.push({ rawName: rawCand, productId: targetProdId });
        }
      }
      if (aliasEntries.length > 0) {
        await learnProductAiAliasesBatch(userId, aliasEntries, id);
      }

      await prisma.staffSubmissionItem.deleteMany({
        where: { submissionId: id },
      });

      const itemsToCreate = items.map((it, idx) => {
        const qty = it.quantity != null ? parseFloat(it.quantity) : null;
        const price = it.price != null ? parseFloat(it.price) : null;
        const amount = it.amount != null ? parseFloat(it.amount) : (qty && price ? Math.round(qty * price) : null);

        const baseItemTime = Date.now();
        return {
          submissionId: id,
          rawName: it.rawName || it.name || 'Thịt lẻ',
          matchedProductId: it.matchedProductId || null,
          quantity: qty,
          price,
          amount,
          createdAt: new Date(baseItemTime + idx * 50),
          updatedAt: new Date(baseItemTime + idx * 50),
        };
      });

      if (itemsToCreate.length > 0) {
        await prisma.staffSubmissionItem.createMany({
          data: itemsToCreate,
        });
      }
    }

    const updated = await prisma.staffSubmission.findUnique({
      where: { id },
      include: {
        items: {
          orderBy: { createdAt: 'asc' },
        },
        matchedCustomer: true,
      },
    });

    res.json({
      success: true,
      message: 'Cập nhật thông tin hóa đơn thành công.',
      data: updated,
    });
  } catch (error) {
    next(error);
  }
};

/**
 * Chủ buôn phê duyệt hóa đơn: Tạo đơn nợ Transaction + TransactionInvoice
 */
const approveStaffSubmission = async (req, res, next) => {
  try {
    const userId = req.workspaceOwnerId || req.user.id;
    const currentUserId = req.user.id;
    const { id } = req.params;
    const { customerId, date, note, items, priceChangeReason, updateCustomPrice } = req.body;

    const submission = await prisma.staffSubmission.findFirst({
      where: { id, userId },
      include: {
        items: {
          orderBy: { createdAt: 'asc' },
        },
      },
    });

    if (!submission) {
      throw new NotFoundError('Không tìm thấy bản ghi hóa đơn.');
    }

    const isSupplierTarget = req.body.targetType === 'supplier' || Boolean(req.body.supplierId);
    let supplier = null;
    let finalSupplierId = null;

    if (isSupplierTarget) {
      finalSupplierId = req.body.supplierId;
      if (!finalSupplierId) {
        throw new BadRequestError('Vui lòng chọn nhà cung cấp.');
      }
      supplier = await prisma.supplier.findFirst({
        where: { id: finalSupplierId, userId, isActive: true },
      });
      if (!supplier) {
        throw new NotFoundError('Không tìm thấy nhà cung cấp đã chọn.');
      }
    }

    const finalCustomerId = !isSupplierTarget ? (customerId || submission.matchedCustomerId) : null;
    if (!isSupplierTarget) {
      if (!finalCustomerId) {
        throw new BadRequestError('Vui lòng chọn khách hàng để lên đơn nợ.');
      }
      const existingCustomer = await prisma.customer.findFirst({
        where: { id: finalCustomerId, userId, isActive: true },
      });
      if (!existingCustomer) {
        throw new BadRequestError('Khách hàng không tồn tại trong danh sách hệ thống. Vui lòng chọn khách hàng hợp lệ.');
      }
    }

    // Danh sách mặt hàng áp dụng
    const finalItems = items && Array.isArray(items) && items.length > 0 ? items : submission.items;
    if (!finalItems || finalItems.length === 0) {
      throw new BadRequestError('Hóa đơn không có mặt hàng thịt nào.');
    }

    const finalDate = date ? new Date(date) : submission.date;
    const finalNote = (note !== undefined ? String(note) : (submission.note || ''))
      .replace(/[-–—:\s]*\[[^\]]*(?:dọn dẹp|cloudinary|không xem được|ảnh\/video đã tự động)[^\]]*\]/gi, '')
      .trim();

    // ─── SYNC CLOUDFLARE R2 TRƯỚC KHI APPROVE ───────────────────────────────────
    // Nếu fileUrl vẫn còn là link /uploads/ cục bộ (Cloudflare R2 chưa kịp upload xong
    // trong background), chủ động upload ngay tại đây trước khi tạo TransactionInvoice.
    // Điều này ngăn race condition: approve xảy ra SAU khi background job chạy →
    // TransactionInvoice lưu local URL → portal phát video bị lỗi ERR_FORMAT_NOT_SUPPORTED.
    const originalLocalUrl = submission.fileUrl;
    let approvedFileUrl = submission.fileUrl;
    if (approvedFileUrl && approvedFileUrl.startsWith('/uploads/')) {
      try {
        const relativePath = approvedFileUrl.replace(/^\//, '');
        const diskPath = path.join(__dirname, '../../', relativePath);
        if (fs.existsSync(diskPath)) {
          const isVideoFile = submission.fileType === 'VIDEO' || /\.(mp4|mov|webm|m4v|avi|mkv)$/i.test(diskPath);
          const uploadRes = await uploadToCloudStorage(diskPath, {
            filePath: diskPath,
            folder: `meat_manager/${userId}/staff_submissions`,
            resource_type: isVideoFile ? 'video' : 'image',
          });
          if (uploadRes && uploadRes.secure_url) {
            approvedFileUrl = uploadRes.secure_url;
            submission.fileUrl = approvedFileUrl; // Cập nhật biến trong bộ nhớ để các khối bên dưới sử dụng
            // Cập nhật lại staffSubmission với Cloudflare R2 URL vừa upload
            await prisma.staffSubmission.update({
              where: { id: submission.id },
              data: { fileUrl: approvedFileUrl },
            });
            console.log(`[APPROVE_SYNC] Upload Cloudflare R2 thành công trước khi approve: ${approvedFileUrl}`);
          }
        }
      } catch (syncErr) {
        // Không được để lỗi sync chặn quá trình approve đơn
        // Tiếp tục với local URL và phần reactive fix (InvoiceImageViewerModal) sẽ xử lý sau
        console.warn('[APPROVE_SYNC] Không thể upload Cloudflare R2 trước khi approve, dùng local URL tạm:', syncErr.message);
      }
    }
    // ─────────────────────────────────────────────────────────────────────────

    // Tính tổng tiền đơn hàng
    let totalAmount = 0;
    let totalCost = 0;
    let totalProfit = 0;
    const transactionItemsData = [];

    for (const it of finalItems) {
      const qty = parseFloat(it.quantity) || 0;
      const price = parseFloat(it.price) || 0;
      const amount = parseFloat(it.amount) || Math.round(qty * price);
      totalAmount += amount;

      let productId = it.matchedProductId;
      let product = null;
      if (productId) {
        product = await prisma.product.findUnique({ where: { id: productId } });
      }
      if (!product && it.rawName) {
        product = await prisma.product.findFirst({
          where: { userId, isActive: true, name: { equals: it.rawName, mode: 'insensitive' } },
        }) || await prisma.product.findFirst({
          where: { userId, isActive: true, name: { contains: it.rawName, mode: 'insensitive' } },
        });
      }
      if (!product) {
        product = await prisma.product.findFirst({
          where: { userId, isActive: true },
        });
      }
      if (product) {
        productId = product.id;
      }

      if (productId) {
        const costPrice = product ? (parseFloat(product.costPrice) || 0) : 0;
        const itemCost = Math.round(qty * costPrice);
        const profit = amount - itemCost;
        totalCost += itemCost;
        totalProfit += profit;

        transactionItemsData.push({
          productId,
          quantity: qty > 0 ? qty : 1,
          price,
          costPrice,
          amount,
          profit,
        });
      }
    }

    // Kiểm tra đơn có phải là đơn trả hàng hay không
    // ĐẶC BIỆT: Đối với khách hàng, các đơn có ghi chú "nhập hàng" bản chất 100% là khách trả hàng (trừ nợ)
    const isReturnOrder = Boolean(
      req.body.isReturn ||
      (finalNote && (
        finalNote.includes('[Trả lại hàng]') ||
        finalNote.includes('[Trả hàng]') ||
        finalNote.includes('[NHẬP]') ||
        finalNote.includes('[TRẢ]') ||
        /(trả hàng|gửi về|trả về|trả lại)/i.test(finalNote) ||
        (!isSupplierTarget && /(?:nhập hàng|nhap hang|nhập thịt|nhap thit)/i.test(finalNote))
      ))
    );

    // Thực hiện transaction: Nếu đơn NCC -> Tạo/Cập nhật SupplierTransaction; Nếu đơn trả hàng -> Tạo/Cập nhật Payment; Nếu đơn bán -> Tạo/Cập nhật Transaction
    const result = await prisma.$transaction(async (tx) => {
      let payment = null;
      let trans = null;
      let newTxId = null;
      let returnNote = '';

      if (isSupplierTarget) {
        // ─── XỬ LÝ DUYỆT ĐƠN NHẬP HÀNG NHÀ CUNG CẤP ───
        let supTx = null;
        const itemsPayload = finalItems.map((it) => {
          const resolvedName = (it.productName || it.rawName || it.name || 'Thịt').trim() || 'Thịt';
          return {
            productId: it.productId || null,
            productName: resolvedName,
            rawName: resolvedName,
            unit: it.unit || 'kg',
            quantity: it.quantity != null && it.quantity !== '' ? parseFloat(it.quantity) : null,
            price: it.price != null && it.price !== '' ? parseFloat(it.price) : null,
            amount: it.amount != null && it.amount !== '' ? parseFloat(it.amount) : Math.round((parseFloat(it.quantity) || 0) * (parseFloat(it.price) || 0)),
          };
        });
        const itemsStr = JSON.stringify(itemsPayload);
        const mediaUrls = approvedFileUrl ? [approvedFileUrl] : (submission.fileUrl ? [submission.fileUrl] : []);
        const mediaUrlsStr = JSON.stringify(mediaUrls);

        if (submission.transactionId) {
          const existingSupTx = await tx.supplierTransaction.findUnique({
            where: { id: submission.transactionId },
          });
          if (existingSupTx) {
            supTx = await tx.supplierTransaction.update({
              where: { id: submission.transactionId },
              data: {
                supplierId: finalSupplierId,
                totalAmount,
                note: finalNote || 'Nhập hàng',
                date: finalDate,
                items: itemsStr,
                mediaUrls: mediaUrlsStr,
              },
            });
            newTxId = supTx.id;
          } else {
            // Trước đó là đơn khách hàng, dọn dẹp Transaction/Payment cũ
            const oldCustTx = await tx.transaction.findUnique({ where: { id: submission.transactionId } });
            if (oldCustTx) {
              await tx.transactionItem.deleteMany({ where: { transactionId: submission.transactionId } });
              await tx.transactionInvoice.updateMany({ where: { transactionId: submission.transactionId }, data: { transactionId: null } });
              await tx.transaction.delete({ where: { id: submission.transactionId } });
            } else {
              const oldPayment = await tx.payment.findUnique({ where: { id: submission.transactionId } });
              if (oldPayment) {
                await tx.payment.delete({ where: { id: submission.transactionId } });
              }
            }
          }
        }

        if (!supTx) {
          supTx = await tx.supplierTransaction.create({
            data: {
              supplierId: finalSupplierId,
              createdBy: currentUserId,
              totalAmount,
              note: finalNote || 'Nhập hàng',
              date: finalDate,
              items: itemsStr,
              mediaUrls: mediaUrlsStr,
            },
          });
          newTxId = supTx.id;
        }

        // Tự động đồng bộ đơn giá nhập mới vào Bảng giá riêng (SupplierProductPrice) của NCC (tương tự khách hàng)
        if (updateCustomPrice !== false && Array.isArray(itemsPayload) && itemsPayload.length > 0) {
          const isQuickItemName = (name) => {
            const n = (name || '').trim().toLowerCase();
            return n === 'tiền hàng' || n.startsWith('tiền') || n === 'trả hàng nhanh' || n === 'ghi nợ nhanh';
          };
          const uniqueSupPrices = new Map();
          for (const it of itemsPayload) {
            const pId = it?.productId ? String(it.productId).trim() : '';
            const numPrice = Number(it?.price);
            if (!pId || !Number.isFinite(numPrice) || numPrice <= 0) continue;
            if (isQuickItemName(it.productName || it.rawName)) continue;
            uniqueSupPrices.set(pId, numPrice);
          }
          if (uniqueSupPrices.size > 0) {
            const existingProds = await tx.product.findMany({
              where: { id: { in: Array.from(uniqueSupPrices.keys()) } },
              select: { id: true },
            });
            const validIds = new Set(existingProds.map((p) => p.id));
            for (const [productId, price] of uniqueSupPrices.entries()) {
              if (!validIds.has(productId)) continue;
              await tx.supplierProductPrice.upsert({
                where: {
                  supplierId_productId: {
                    supplierId: finalSupplierId,
                    productId,
                  },
                },
                update: { price },
                create: {
                  supplierId: finalSupplierId,
                  productId,
                  price,
                },
              });
            }
          }
        }

        // Cập nhật StaffSubmission
        await tx.staffSubmission.update({
          where: { id },
          data: {
            status: 'APPROVED',
            date: finalDate,
            note: finalNote,
            transactionId: newTxId,
            approvedAt: new Date(),
          },
        });

        // Lưu danh sách món thịt vào StaffSubmissionItem
        await tx.staffSubmissionItem.deleteMany({
          where: { submissionId: id },
        });
        const baseItemTime = Date.now();
        const itemsToCreate = finalItems.map((it, idx) => {
          const qty = it.quantity != null && it.quantity !== '' ? parseFloat(it.quantity) : null;
          const price = it.price != null && it.price !== '' ? parseFloat(it.price) : null;
          const amount = it.amount != null && it.amount !== '' ? parseFloat(it.amount) : (qty && price ? Math.round(qty * price) : null);
          return {
            submissionId: id,
            rawName: it.rawName || it.name || 'Thịt nhập',
            matchedProductId: it.matchedProductId || null,
            quantity: qty,
            price,
            amount,
            createdAt: new Date(baseItemTime + idx * 50),
            updatedAt: new Date(baseItemTime + idx * 50),
          };
        });
        if (itemsToCreate.length > 0) {
          await tx.staffSubmissionItem.createMany({ data: itemsToCreate });
        }

        const formatCurrency = (val) => new Intl.NumberFormat('vi-VN').format(val) + ' đ';
        void logActivity(
          userId,
          'CREATE_SUPPLIER_TRANSACTION',
          `[Nhân viên gửi] Nhập hàng từ nhà cung cấp ${supplier.name}: +${formatCurrency(totalAmount)} (${itemsPayload.length} món thịt) (Nợ phát sinh)`
        );

        return {
          submissionId: id,
          supplierTransactionId: newTxId,
          totalAmount,
          supplierName: supplier.name,
          targetType: 'supplier',
        };
      }

      if (isReturnOrder) {
        // Kiểm tra đơn có phải là loại "Nhập hàng" hay không
        const isImportOrder = Boolean(
          req.body.isImport ||
          req.body.orderType === 'nhap_hang' ||
          req.body.type === 'nhap_hang' ||
          (finalNote && /\b(nhập hàng|nhập thịt|nhập tái|nhập gầu|nhập kho|mua thịt|mua hàng|nhap hang|nhap thit)\b/i.test(finalNote)) ||
          (submission.note && /\b(nhập hàng|nhập thịt|nhap hang)\b/i.test(submission.note))
        );

        // Kiểm tra xem đơn trả hàng này là dạng chi tiết hay trả nhanh
        const isQuickOrder = req.body.orderMode === 'quick' || (
          finalItems.length === 1 &&
          (!finalItems[0].rawName || finalItems[0].rawName === 'Tiền hàng' || finalItems[0].rawName === 'Trả hàng nhanh' || (!finalItems[0].quantity || parseFloat(finalItems[0].quantity) <= 0))
        );

        let cleanExtraNote = (finalNote || '')
          .replace(/\[Trả lại hàng\]|\[Trả hàng nhanh\]|\[Trả hàng\]|\[Nhập hàng\]|\[NHẬP\]|\[TRẢ\]/gi, '')
          .replace(/^Trả hàng nhanh\s*[:-]?\s*/gi, '')
          .replace(/(?:^|[-–—:\s]+)(?:NHẬP HÀNG|NHAP HANG)\s*$/gi, '')
          .trim();

        // Cắt bỏ phần danh sách món cũ nếu note cũ có ngoặc tròn
        if (cleanExtraNote.includes('(') && cleanExtraNote.includes(')')) {
          const lastParen = cleanExtraNote.lastIndexOf(')');
          cleanExtraNote = cleanExtraNote.substring(lastParen + 1).replace(/^[-–—:\s]+/, '').trim();
        }
        cleanExtraNote = cleanExtraNote.replace(/^(?:NHẬP HÀNG|NHAP HANG)\s*[-–—:\s]*/gi, '').trim();

        const noteTag = isImportOrder ? '[NHẬP]' : '[TRẢ]';

        if (isQuickOrder) {
          returnNote = cleanExtraNote ? `${noteTag} Trả hàng nhanh - ${cleanExtraNote}` : `${noteTag} Trả hàng nhanh`;
        } else {
          // Chuẩn bị danh sách thịt chi tiết chuẩn format gọn: "3kg Diềm bò x 210"
          const itemsDesc = finalItems
            .map((it) => {
              const qtyNum = it.quantity != null && it.quantity !== '' ? parseFloat(it.quantity) : 0;
              const q = qtyNum > 0 ? `${it.quantity}kg ` : '';
              const n = it.rawName || 'Thịt';
              const amtNum = it.amount != null && it.amount !== '' ? Math.round(it.amount) : Math.round(qtyNum * (parseFloat(it.price) || 0));
              let unitPrice = it.price != null && it.price !== '' ? Math.round(parseFloat(it.price)) : 0;
              if (unitPrice <= 0 && qtyNum > 0 && amtNum > 0) {
                unitPrice = Math.round(amtNum / qtyNum);
              }
              let pricePart = '';
              if (unitPrice > 0) {
                const shortPrice = unitPrice >= 1000 && unitPrice % 1000 === 0
                  ? String(unitPrice / 1000)
                  : new Intl.NumberFormat('vi-VN').format(unitPrice);
                pricePart = ` x ${shortPrice}`;
              } else if (amtNum > 0) {
                pricePart = ` (${new Intl.NumberFormat('vi-VN').format(amtNum)})`;
              }
              return `${q}${n}${pricePart}`.trim();
            })
            .filter(Boolean)
            .join(', ');

          returnNote = cleanExtraNote ? `${noteTag} ${itemsDesc} - ${cleanExtraNote}` : `${noteTag} ${itemsDesc}`;
        }

        // 1. Kiểm tra xem submission này trước đó đã có Transaction hay Payment chưa để cập nhật hoặc tạo mới
        if (submission.transactionId) {
          const existingTrans = await tx.transaction.findUnique({ where: { id: submission.transactionId } });
          if (existingTrans) {
            // Trước đó là đơn bán nợ, nay đổi sang đơn trả hàng: Xóa Transaction cũ
            await tx.transactionItem.deleteMany({ where: { transactionId: submission.transactionId } });
            await tx.transactionInvoice.updateMany({
              where: { transactionId: submission.transactionId },
              data: { transactionId: null },
            });
            await tx.transaction.delete({ where: { id: submission.transactionId } });
          } else {
            const existingPayment = await tx.payment.findUnique({ where: { id: submission.transactionId } });
            if (existingPayment) {
              // Cập nhật bản ghi Payment đã có
              payment = await tx.payment.update({
                where: { id: submission.transactionId },
                data: {
                  customerId: finalCustomerId,
                  createdBy: currentUserId,
                  amount: totalAmount,
                  paidAt: finalDate,
                  note: returnNote,
                  type: 'customer',
                },
              });
              newTxId = payment.id;
            }
          }
        }

        // Nếu chưa có Payment thì kiểm tra payment cũ để tránh trùng lặp số tiền trả hàng
        if (!payment) {
          let oldPayment = null;
          if (submission.transactionId) {
            oldPayment = await tx.payment.findUnique({ where: { id: submission.transactionId } });
          }

          if (!oldPayment) {
            // Kiểm tra xem trong cùng ngày đã có lượt trả hàng nào cùng khách hàng và cùng số tiền chưa
            const finalD = new Date(finalDate);
            const startDay = new Date(finalD);
            startDay.setHours(0, 0, 0, 0);
            const endDay = new Date(finalD);
            endDay.setHours(23, 59, 59, 999);

            oldPayment = await tx.payment.findFirst({
              where: {
                customerId: finalCustomerId,
                type: 'customer',
                amount: totalAmount,
                paidAt: { gte: startDay, lte: endDay },
                note: { contains: 'Trả' },
              },
              orderBy: { createdAt: 'desc' },
            });
          }

          if (oldPayment) {
            payment = await tx.payment.update({
              where: { id: oldPayment.id },
              data: {
                customerId: finalCustomerId,
                createdBy: currentUserId,
                amount: totalAmount,
                paidAt: finalDate,
                note: returnNote,
                type: 'customer',
              },
            });
            newTxId = payment.id;
          } else {
            payment = await tx.payment.create({
              data: {
                customerId: finalCustomerId,
                createdBy: currentUserId,
                amount: totalAmount,
                paidAt: finalDate,
                note: returnNote,
                type: 'customer',
              },
            });
            newTxId = payment.id;
          }
        }

        // 2. Tạo/Cập nhật ảnh hóa đơn đính kèm nếu có
        if (submission.fileUrl) {
          const searchInvConditions = [{ imageUrl: submission.fileUrl }];
          if (originalLocalUrl && originalLocalUrl !== submission.fileUrl) {
            searchInvConditions.push({ imageUrl: originalLocalUrl });
          }
          const existingInv = await tx.transactionInvoice.findFirst({
            where: {
              userId,
              OR: searchInvConditions,
            },
          });
          const returnInvNote = `[paymentId:${payment.id}] ` + (submission.senderName ? `Trả hàng - NV: ${submission.senderName}` : 'Đơn trả hàng nhân viên gửi');
          if (existingInv) {
            await tx.transactionInvoice.update({
              where: { id: existingInv.id },
              data: {
                customerId: finalCustomerId,
                transactionId: null,
                date: finalDate,
                imageUrl: submission.fileUrl,
                note: returnInvNote,
                hasSignature: submission.hasSignature ?? null,
              },
            });
          } else {
            await tx.transactionInvoice.create({
              data: {
                userId,
                customerId: finalCustomerId,
                transactionId: null,
                date: finalDate,
                imageUrl: submission.fileUrl,
                note: returnInvNote,
                hasSignature: submission.hasSignature ?? null,
              },
            });
          }
        }
      } else {
        // Đơn bán hàng bình thường: Tạo / Cập nhật đơn nợ Transaction
        if (submission.transactionId) {
          const existingPayment = await tx.payment.findUnique({ where: { id: submission.transactionId } });
          if (existingPayment) {
            // Trước đó là đơn trả hàng, nay đổi sang đơn bán: Xóa Payment cũ
            await tx.payment.delete({ where: { id: submission.transactionId } });
          } else {
            const existingTrans = await tx.transaction.findUnique({ where: { id: submission.transactionId } });
            if (existingTrans) {
              // Cập nhật Transaction cũ
              await tx.transactionItem.deleteMany({ where: { transactionId: submission.transactionId } });
              trans = await tx.transaction.update({
                where: { id: submission.transactionId },
                data: {
                  customerId: finalCustomerId,
                  createdBy: currentUserId,
                  date: finalDate,
                  note: finalNote,
                  totalAmount,
                  totalCost,
                  totalProfit,
                  items: {
                    create: transactionItemsData,
                  },
                },
              });
              newTxId = trans.id;
            }
          }
        }

        // Nếu chưa có Transaction thì tạo mới
        if (!trans) {
          trans = await tx.transaction.create({
            data: {
              userId,
              customerId: finalCustomerId,
              createdBy: currentUserId,
              date: finalDate,
              note: finalNote,
              totalAmount,
              totalCost,
              totalProfit,
              items: {
                create: transactionItemsData,
              },
            },
          });
          newTxId = trans.id;

          // Tự động tạo phiếu trừ đúng tiền của 1 đơn gần nhất thuộc ngày trước (nếu khách bật tùy chọn gộp đơn cũ)
          await autoDeductPreviousOrderIfEnabled(tx, {
            userId,
            createdBy: currentUserId,
            customerId: finalCustomerId,
            newTransactionId: trans.id,
            newTransactionDate: trans.date,
          });
        }

        // Tạo/Cập nhật ảnh/video hóa đơn TransactionInvoice đính kèm trực tiếp vào đơn nợ này
        if (submission.fileUrl) {
          const searchInvConditions = [
            { imageUrl: submission.fileUrl },
            { transactionId: trans.id },
          ];
          if (originalLocalUrl && originalLocalUrl !== submission.fileUrl) {
            searchInvConditions.push({ imageUrl: originalLocalUrl });
          }
          const existingInv = await tx.transactionInvoice.findFirst({
            where: {
              userId,
              OR: searchInvConditions,
            },
          });
          // Đồng bộ cờ hasSignature theo xác nhận thủ công của chủ buôn trong ghi chú ([Đã ký nhận] / [Chưa ký nhận])
          const effectiveHasSignature = /\[Đã ký nhận\]/i.test(finalNote || '')
            ? true
            : /\[Chưa ký nhận\]/i.test(finalNote || '')
              ? false
              : (submission.hasSignature ?? null);

          if (existingInv) {
            await tx.transactionInvoice.update({
              where: { id: existingInv.id },
              data: {
                customerId: finalCustomerId,
                transactionId: trans.id,
                imageUrl: submission.fileUrl,
                date: finalDate,
                note: submission.senderName ? `Nhân viên gửi: ${submission.senderName}` : 'Hóa đơn nhân viên',
                hasSignature: effectiveHasSignature,
              },
            });
          } else {
            await tx.transactionInvoice.create({
              data: {
                userId,
                customerId: finalCustomerId,
                transactionId: trans.id,
                date: finalDate,
                imageUrl: submission.fileUrl,
                note: submission.senderName ? `Nhân viên gửi: ${submission.senderName}` : 'Hóa đơn nhân viên',
                hasSignature: effectiveHasSignature,
              },
            });
          }
        }
      }

      // 3. Cập nhật StaffSubmission với đầy đủ thông tin số cân, ghi chú, khách hàng, ngày tháng
      const finalSubHasSignature = /\[Đã ký nhận\]/i.test(finalNote || '')
        ? true
        : /\[Chưa ký nhận\]/i.test(finalNote || '')
          ? false
          : (submission.hasSignature ?? null);
      const updatedSub = await tx.staffSubmission.update({
        where: { id },
        data: {
          status: 'APPROVED',
          matchedCustomerId: finalCustomerId,
          date: finalDate,
          note: isReturnOrder ? (finalNote || 'Trả hàng') : finalNote,
          transactionId: newTxId,
          hasSignature: finalSubHasSignature,
          approvedAt: new Date(),
        },
      });

      // 4. Lưu đồng bộ danh sách món thịt chi tiết (StaffSubmissionItem) vào CSDL
      await tx.staffSubmissionItem.deleteMany({
        where: { submissionId: id },
      });

      const baseItemTime = Date.now();
      const itemsToCreate = finalItems.map((it, idx) => {
        const qty = it.quantity != null && it.quantity !== '' ? parseFloat(it.quantity) : null;
        const price = it.price != null && it.price !== '' ? parseFloat(it.price) : null;
        const amount = it.amount != null && it.amount !== '' ? parseFloat(it.amount) : (qty && price ? Math.round(qty * price) : null);

        return {
          submissionId: id,
          rawName: it.rawName || it.name || (isReturnOrder ? 'Thịt trả lại' : 'Thịt'),
          matchedProductId: it.matchedProductId || null,
          quantity: qty,
          price,
          amount,
          createdAt: new Date(baseItemTime + idx * 50),
          updatedAt: new Date(baseItemTime + idx * 50),
        };
      });

      if (itemsToCreate.length > 0) {
        await tx.staffSubmissionItem.createMany({
          data: itemsToCreate,
        });
      }

      // 5. Tự động đồng bộ và cập nhật đơn giá bán/trả vào Bảng giá riêng (CustomerProductPrice) của khách hàng (nếu updateCustomPrice !== false)
      if (updateCustomPrice !== false) {
        for (const it of finalItems) {
          let pId = it.matchedProductId || it.productId;
          const itemPrice = parseFloat(it.price) || 0;
          if (itemPrice > 0 && finalCustomerId) {
            if (!pId && it.rawName) {
              const foundP = await tx.product.findFirst({
                where: { userId, isActive: true, name: { equals: it.rawName, mode: 'insensitive' } },
              });
              if (foundP) pId = foundP.id;
            }
            if (pId) {
              const prod = await tx.product.findUnique({ where: { id: pId } });
              if (prod && prod.name !== 'Tiền hàng' && !prod.name.toLowerCase().startsWith('tiền')) {
                await tx.customerProductPrice.upsert({
                  where: {
                    customerId_productId: {
                      customerId: finalCustomerId,
                      productId: pId,
                    },
                  },
                  update: {
                    price: itemPrice,
                    ...(priceChangeReason !== undefined ? { changeReason: priceChangeReason?.trim() || null } : {}),
                  },
                  create: {
                    customerId: finalCustomerId,
                    productId: pId,
                    price: itemPrice,
                    changeReason: priceChangeReason?.trim() || null,
                  },
                });
              }
            }
          }
        }
      }

      // Lấy bản ghi đầy đủ nhất trả về cho client
      const fullSub = await tx.staffSubmission.findUnique({
        where: { id },
        include: {
          items: {
            orderBy: { createdAt: 'asc' },
          },
          matchedCustomer: {
            select: { id: true, name: true, phone: true },
          },
        },
      });

      let fullTrans = null;
      if (trans) {
        fullTrans = await tx.transaction.findUnique({
          where: { id: trans.id },
          include: {
            invoices: true,
            items: {
              include: {
                product: {
                  select: { name: true, unit: true, defaultPrice: true, costPrice: true },
                },
              },
            },
            customer: { select: { id: true, name: true, phone: true } },
          },
        });
      }

      return {
        payment,
        transaction: fullTrans || trans,
        submission: fullSub,
        isReturn: isReturnOrder,
      };
    }, { timeout: 20000 });

    // Tự động dạy AI nhớ cặp từ khóa chữ viết tay khách hàng (detectedCustomerName => finalCustomerId) vĩnh viễn cho các lần sau
    if (!isSupplierTarget && finalCustomerId && submission.detectedCustomerName) {
      const learnedInfo = await learnCustomerAiAlias(userId, submission.detectedCustomerName, finalCustomerId, id);
      if (learnedInfo && learnedInfo.alias) {
        result.learnedAlias = {
          rawAlias: learnedInfo.alias?.rawAlias || '',
          customerId: learnedInfo.customer.id,
          customerName: learnedInfo.customer.name,
          autoUpdatedIds: learnedInfo.autoUpdatedIds || [],
        };
      }
    }

    // Tự động dạy AI nhớ cặp từ khóa chữ viết tay món thịt (aiRawName => matchedProductId) vĩnh viễn cho các lần sau
    if (Array.isArray(finalItems) && finalItems.length > 0) {
      let parsedAiItems = [];
      if (submission.rawAiResponse) {
        try {
          const parsedAi = JSON.parse(submission.rawAiResponse);
          if (Array.isArray(parsedAi?.items)) parsedAiItems = parsedAi.items;
        } catch { }
      }
      const origItems = submission.items || [];
      const learnedProducts = [];
      const allAutoUpdatedSubIds = new Set();

      const approveAliasEntries = [];
      for (let idx = 0; idx < finalItems.length; idx++) {
        const it = finalItems[idx];
        const targetProdId = it.matchedProductId || it.productId;
        if (!targetProdId) continue;

        const origDbItem =
          (it.id && origItems.find((si) => si.id === it.id)) ||
          (origItems.length === finalItems.length ? origItems[idx] : null);
        const aiJsonRawName = parsedAiItems.length === finalItems.length ? parsedAiItems[idx]?.name : null;
        const rawCandidates = [...new Set([it.aiRawName, aiJsonRawName, origDbItem?.rawName].filter(Boolean))];
        for (const rawCand of rawCandidates) {
          approveAliasEntries.push({ rawName: rawCand, productId: targetProdId });
        }
      }
      if (approveAliasEntries.length > 0) {
        const batchResults = await learnProductAiAliasesBatch(userId, approveAliasEntries, id);
        for (const learnedProdInfo of batchResults) {
          if (learnedProdInfo && learnedProdInfo.alias) {
            learnedProducts.push({
              rawAlias: learnedProdInfo.alias?.rawAlias || '',
              productId: learnedProdInfo.product.id,
              productName: learnedProdInfo.product.name,
              autoUpdatedSubmissionIds: learnedProdInfo.autoUpdatedSubmissionIds || [],
            });
            (learnedProdInfo.autoUpdatedSubmissionIds || []).forEach((sId) => allAutoUpdatedSubIds.add(sId));
          }
        }
      }

      if (learnedProducts.length > 0) {
        result.learnedProductAliases = {
          items: learnedProducts,
          autoUpdatedSubmissionIds: [...allAutoUpdatedSubIds],
        };
      }
    }

    const custName = result.submission?.matchedCustomer?.name || 'Khách';
    const senderInfo = submission.senderName ? ` do ${submission.senderName} nộp` : '';

    if (result.isReturn) {
      void logActivity(
        userId,
        'APPROVE_STAFF_SUBMISSION_RETURN',
        `Duyệt hóa đơn trả hàng${senderInfo} cho khách ${custName}: Số tiền ${parseFloat(result.payment?.amount || 0).toLocaleString('vi-VN')}đ`
      );

      emitWorkspaceEvent(userId, 'PAYMENT_CREATED', result.payment);
      emitWorkspaceEvent(userId, 'STAFF_SUBMISSION_APPROVED', { id });

      return res.json({
        success: true,
        message: 'Đã phê duyệt và trừ nợ trả hàng cho khách thành công!',
        data: result,
      });
    }

    void logActivity(
      userId,
      'APPROVE_STAFF_SUBMISSION',
      `Duyệt hóa đơn nộp${senderInfo} lên đơn nợ cho khách ${custName}: Tổng tiền ${parseFloat(result.transaction?.totalAmount || 0).toLocaleString('vi-VN')}đ`
    );

    emitWorkspaceEvent(userId, 'TRANSACTION_CREATED', result.transaction);
    emitWorkspaceEvent(userId, 'STAFF_SUBMISSION_APPROVED', { id });

    res.json({
      success: true,
      message: 'Đã phê duyệt và lên đơn nợ thành công!',
      data: result,
    });
  } catch (error) {
    next(error);
  }
};

/**
 * Bác bỏ / Xóa hóa đơn nộp không hợp lệ
 */
const rejectStaffSubmission = async (req, res, next) => {
  try {
    const userId = req.workspaceOwnerId || req.user.id;
    const { id } = req.params;

    const submission = await prisma.staffSubmission.findFirst({
      where: { id, userId },
      include: { matchedCustomer: { select: { name: true } } },
    });

    if (!submission) {
      // Nếu hóa đơn đã bị xóa trước đó (từ tab khác hoặc dọn trùng) -> trả về thành công để FE gỡ thẻ mượt mà, không kẹt lỗi
      return res.json({
        success: true,
        alreadyDeleted: true,
        message: 'Hóa đơn này đã được bỏ qua trước đó.',
      });
    }

    // Xóa vĩnh viễn hóa đơn và các món thịt liên quan (Cascade)
    await prisma.staffSubmission.delete({
      where: { id },
    });

    const senderInfo = submission.senderName ? ` của ${submission.senderName}` : '';
    const custInfo = submission.matchedCustomer?.name ? ` (khách ${submission.matchedCustomer.name})` : '';
    void logActivity(
      userId,
      'REJECT_STAFF_SUBMISSION',
      `Xóa/bác bỏ hóa đơn nộp${senderInfo}${custInfo}`
    );

    emitWorkspaceEvent(userId, 'STAFF_SUBMISSION_REJECTED', { id });

    res.json({
      success: true,
      message: 'Đã xóa hóa đơn thành công.',
    });
  } catch (error) {
    next(error);
  }
};

/**
 * Bác bỏ / Xóa hàng loạt hóa đơn
 */
const batchRejectStaffSubmissions = async (req, res, next) => {
  try {
    const userId = req.workspaceOwnerId || req.user.id;
    const { ids } = req.body;

    if (!ids || !Array.isArray(ids) || ids.length === 0) {
      throw new BadRequestError('Vui lòng cung cấp danh sách ID hóa đơn cần xóa.');
    }

    // Xóa vĩnh viễn các bản ghi hóa đơn
    await prisma.staffSubmission.deleteMany({
      where: {
        id: { in: ids },
        userId,
      },
    });

    void logActivity(
      userId,
      'REJECT_STAFF_SUBMISSION',
      `Xóa hàng loạt ${ids.length} hóa đơn nộp của nhân viên.`
    );

    emitWorkspaceEvent(userId, 'STAFF_SUBMISSION_BATCH_REJECTED', { ids });

    res.json({
      success: true,
      message: `Đã xóa ${ids.length} hóa đơn thành công.`,
    });
  } catch (error) {
    next(error);
  }
};

// ══════════════════════════════════════════════════════════════════════════════
// 3. QUẢN LÝ LINK ZALO NHÂN VIÊN
// ══════════════════════════════════════════════════════════════════════════════

/**
 * Lấy danh sách các link Zalo nhân viên của chủ buôn
 */
const getSubmissionLinks = async (req, res, next) => {
  try {
    const userId = req.workspaceOwnerId || req.user.id;

    let links = await prisma.staffSubmissionLink.findMany({
      where: { userId },
      include: {
        _count: {
          select: { submissions: true },
        },
      },
      orderBy: { createdAt: 'desc' },
    });

    // Nếu chưa có link nào, tự động sinh 1 link mặc định ban đầu cho chủ buôn
    if (links.length === 0) {
      const defaultLink = await prisma.staffSubmissionLink.create({
        data: {
          userId,
          name: 'Link Zalo Nhân viên gửi hóa đơn',
          token: generateToken(),
          isActive: true,
        },
        include: {
          _count: {
            select: { submissions: true },
          },
        },
      });
      links = [defaultLink];
    }

    res.json({
      success: true,
      data: links,
    });
  } catch (error) {
    next(error);
  }
};

/**
 * Tạo link Zalo nhân viên mới
 */
const createSubmissionLink = async (req, res, next) => {
  try {
    const userId = req.workspaceOwnerId || req.user.id;
    const { name, pin, note } = req.body;

    const link = await prisma.staffSubmissionLink.create({
      data: {
        userId,
        name: name || 'Link Zalo gửi hóa đơn',
        token: generateToken(),
        pin: pin ? String(pin).trim() : null,
        note: note || null,
        isActive: true,
      },
    });

    res.json({
      success: true,
      message: 'Tạo link nhân viên mới thành công.',
      data: link,
    });
  } catch (error) {
    next(error);
  }
};

/**
 * Cập nhật link Zalo nhân viên
 */
const updateSubmissionLink = async (req, res, next) => {
  try {
    const userId = req.workspaceOwnerId || req.user.id;
    const { id } = req.params;
    const { name, pin, note, isActive } = req.body;

    const link = await prisma.staffSubmissionLink.findFirst({
      where: { id, userId },
    });

    if (!link) throw new NotFoundError('Không tìm thấy link.');

    const updated = await prisma.staffSubmissionLink.update({
      where: { id },
      data: {
        name: name !== undefined ? name : link.name,
        pin: pin !== undefined ? (pin ? String(pin).trim() : null) : link.pin,
        note: note !== undefined ? note : link.note,
        isActive: isActive !== undefined ? isActive : link.isActive,
      },
    });

    res.json({
      success: true,
      message: 'Cập nhật link thành công.',
      data: updated,
    });
  } catch (error) {
    next(error);
  }
};

/**
 * Sinh lại mã token mới cho link Zalo nhân viên (thu hồi link cũ)
 */
const regenerateSubmissionToken = async (req, res, next) => {
  try {
    const userId = req.workspaceOwnerId || req.user.id;
    const { id } = req.params;

    const link = await prisma.staffSubmissionLink.findFirst({
      where: { id, userId },
    });

    if (!link) throw new NotFoundError('Không tìm thấy link.');

    const updated = await prisma.staffSubmissionLink.update({
      where: { id },
      data: { token: generateToken() },
    });

    res.json({
      success: true,
      message: 'Đã thu hồi link cũ và sinh link mới.',
      data: updated,
    });
  } catch (error) {
    next(error);
  }
};

/**
 * Xóa link Zalo nhân viên
 */
const deleteSubmissionLink = async (req, res, next) => {
  try {
    const userId = req.workspaceOwnerId || req.user.id;
    const { id } = req.params;

    const link = await prisma.staffSubmissionLink.findFirst({
      where: { id, userId },
    });

    if (!link) throw new NotFoundError('Không tìm thấy link.');

    await prisma.staffSubmissionLink.delete({
      where: { id },
    });

    res.json({
      success: true,
      message: 'Đã xóa link thành công.',
    });
  } catch (error) {
    next(error);
  }
};

/**
 * Chủ buôn kích hoạt quét lại AI cho 1 submission
 */
const reparseStaffSubmission = async (req, res, next) => {
  try {
    const userId = req.workspaceOwnerId || req.user.id;
    const { id } = req.params;

    const submission = await prisma.staffSubmission.findFirst({
      where: { id, userId },
    });

    if (!submission) {
      throw new NotFoundError('Không tìm thấy hóa đơn cần quét lại.');
    }

    // Kiểm tra nếu file vẫn còn là đường dẫn cục bộ /uploads/ nhưng file đã bị xóa khỏi ổ đĩa
    // (thường xảy ra sau khi server Render restart do ephemeral filesystem)
    if (submission.fileUrl && submission.fileUrl.startsWith('/uploads/')) {
      const diskPath = path.join(__dirname, '../../', submission.fileUrl);
      if (!fs.existsSync(diskPath)) {
        await prisma.staffSubmission.update({
          where: { id },
          data: {
            status: 'READY_FOR_REVIEW',
            aiError: 'File ảnh/video đã bị xóa khỏi máy chủ (server restart). Nhân viên cần gửi lại ảnh hóa đơn.',
          },
        });
        return res.json({
          success: false,
          message: 'File ảnh/video không còn trên máy chủ. Vui lòng yêu cầu nhân viên gửi lại ảnh hóa đơn.',
          data: { id, status: 'READY_FOR_REVIEW' },
        });
      } else {
        // Nếu file cục bộ vẫn còn trên đĩa -> tự động đẩy lên Cloudflare R2 vĩnh viễn trước khi quét lại AI
        try {
          const isVideoFile = submission.fileType === 'VIDEO' || /\.(mp4|mov|webm|avi|mkv)$/i.test(diskPath);
          const uploadRes = await uploadToCloudStorage(diskPath, {
            filePath: diskPath,
            folder: `meat_manager/${userId}/staff_submissions`,
            resource_type: isVideoFile ? 'video' : 'image',
          });
          if (uploadRes && (uploadRes.secure_url || uploadRes.url)) {
            await prisma.staffSubmission.update({
              where: { id },
              data: { fileUrl: uploadRes.secure_url || uploadRes.url },
            });
            await fs.promises.unlink(diskPath).catch(() => { });
          }
        } catch (reuploadErr) {
          console.warn('[REPARSE_UPLOAD_WARN] Không thể đồng bộ lên đám mây khi quét lại:', reuploadErr.message);
        }
      }
    }

    // Chuyển trạng thái sang ANALYZING và xóa lỗi cũ
    await prisma.staffSubmission.update({
      where: { id },
      data: { status: 'ANALYZING', aiError: null },
    });

    emitWorkspaceEvent(userId, 'STAFF_SUBMISSION_ANALYZING', { id });

    // Nếu đơn đã lưu kết quả thô rawAiResponse trước đó và bị lỗi hậu kỳ -> tái sử dụng lại 0đ (trừ khi client truyền forceAi: true)
    const hasCachedRawAi = Boolean(submission.rawAiResponse && submission.rawAiResponse.trim().length > 0);
    const shouldForceAi = req.body?.forceAi !== undefined
      ? Boolean(req.body.forceAi)
      : !(hasCachedRawAi && Boolean(submission.aiError));

    // Chủ buôn chủ động bấm "Quét lại AI" -> luôn dùng gói Standard để trả kết quả tức thì sau vài giây
    parseStaffSubmission(id, { forceAi: shouldForceAi, serviceTier: 'standard' })
      .then((updated) => {
        emitWorkspaceEvent(userId, 'STAFF_SUBMISSION_READY', updated);
      })
      .catch((err) => {
        console.error(`[REPARSE_ERROR] Lỗi quét lại submission ${id}:`, err);
      });

    res.json({
      success: true,
      message: !shouldForceAi
        ? 'Đang xử lý lại từ kết quả thô đã lưu (không tốn phí AI)...'
        : 'Hệ thống AI đang bắt đầu quét lại hóa đơn / video...',
      data: { id, status: 'ANALYZING', reusedRawAi: !shouldForceAi },
    });
  } catch (error) {
    next(error);
  }
};

// Quét lại hàng loạt các hóa đơn bị lỗi AI (tự động tái sử dụng rawAiResponse 0đ nếu đã lưu trước đó)
const batchReparseErrorSubmissions = async (req, res, next) => {
  try {
    const userId = req.workspaceOwnerId || req.user.id;
    const { ids } = req.body || {};

    const whereClause = {
      userId,
      status: { in: ['READY_FOR_REVIEW', 'PENDING'] },
      aiError: { not: null },
    };
    if (Array.isArray(ids) && ids.length > 0) {
      whereClause.id = { in: ids };
    }

    const errorSubs = await prisma.staffSubmission.findMany({
      where: whereClause,
      select: { id: true, rawAiResponse: true, fileUrl: true },
    });

    if (errorSubs.length === 0) {
      return res.json({
        success: true,
        message: 'Không có hóa đơn lỗi nào cần quét lại.',
        data: { count: 0, ids: [] },
      });
    }

    const targetIds = errorSubs.map((s) => s.id);
    await prisma.staffSubmission.updateMany({
      where: { id: { in: targetIds } },
      data: { status: 'ANALYZING', aiError: null },
    });

    for (const sub of errorSubs) {
      emitWorkspaceEvent(userId, 'STAFF_SUBMISSION_ANALYZING', { id: sub.id });
      const hasCachedRaw = Boolean(sub.rawAiResponse && sub.rawAiResponse.trim().length > 0);
      parseStaffSubmission(sub.id, { forceAi: !hasCachedRaw, serviceTier: 'standard' })
        .then((updated) => {
          emitWorkspaceEvent(userId, 'STAFF_SUBMISSION_READY', updated);
        })
        .catch((err) => {
          console.error(`[BATCH_REPARSE_ERROR] Lỗi quét lại submission ${sub.id}:`, err);
        });
    }

    const cachedCount = errorSubs.filter((s) => Boolean(s.rawAiResponse && s.rawAiResponse.trim().length > 0)).length;
    return res.json({
      success: true,
      message: cachedCount > 0
        ? `Đang quét lại ${errorSubs.length} đơn lỗi (${cachedCount} đơn dùng lại dữ liệu thô 0đ)...`
        : `Đang kích hoạt AI quét lại ${errorSubs.length} đơn lỗi...`,
      data: { count: errorSubs.length, cachedCount, ids: targetIds },
    });
  } catch (error) {
    next(error);
  }
};

/**
 * Đồng bộ hoặc tải tệp video/ảnh cục bộ lên Cloudflare R2 theo yêu cầu chủ buôn
 */
const syncCloudSubmission = async (req, res, next) => {
  try {
    const { id } = req.params;
    const userId = req.workspaceOwnerId || req.workspaceUserId || req.user.id;

    const submission = await prisma.staffSubmission.findFirst({
      where: { id, userId },
    });

    if (!submission) {
      throw new NotFoundError('Không tìm thấy lượt nộp hóa đơn/video.');
    }

    // Nếu đã có link Cloudflare R2 hoặc HTTP/HTTPS
    if (submission.fileUrl && (submission.fileUrl.startsWith('http://') || submission.fileUrl.startsWith('https://'))) {
      return res.json({
        success: true,
        message: 'Tệp đã được lưu trữ trên đám mây.',
        data: { id: submission.id, fileUrl: submission.fileUrl },
      });
    }

    // Nếu là link /uploads/...
    if (submission.fileUrl && submission.fileUrl.startsWith('/uploads/')) {
      const relativePath = submission.fileUrl.replace(/^\//, '');
      const diskPath = path.join(__dirname, '../../', relativePath);

      if (fs.existsSync(diskPath)) {
        const isVideo = submission.fileType === 'VIDEO' || /\.(mp4|mov|webm|avi|mkv)$/i.test(diskPath);
        const uploadRes = await uploadToCloudStorage(diskPath, {
          filePath: diskPath,
          folder: `meat_manager/${userId}/staff_submissions`,
          resource_type: isVideo ? 'video' : 'image',
        });

        if (uploadRes && uploadRes.secure_url) {
          const cloudUrl = uploadRes.secure_url;
          await prisma.staffSubmission.update({
            where: { id: submission.id },
            data: { fileUrl: cloudUrl },
          });

          // Đồng bộ sang TransactionInvoice nếu đã tạo
          await prisma.transactionInvoice.updateMany({
            where: { imageUrl: submission.fileUrl },
            data: { imageUrl: cloudUrl },
          });

          return res.json({
            success: true,
            message: 'Đồng bộ tệp lên đám mây thành công!',
            data: { id: submission.id, fileUrl: cloudUrl },
          });
        }
      }

      // File không còn trên đĩa (do server restart/redeploy)
      return res.json({
        success: false,
        isMissingFile: true,
        message: 'Tệp video tạm thời trên máy chủ đã hết hạn lưu trữ. Toàn bộ dữ liệu AI nhận diện (tên khách, khối lượng, đơn giá) đã được lưu an toàn, bạn có thể kiểm tra và bấm [NHẬP CÔNG NỢ] bình thường.',
        data: { id: submission.id, fileUrl: submission.fileUrl },
      });
    }

    return res.json({
      success: true,
      data: { id: submission.id, fileUrl: submission.fileUrl },
    });
  } catch (error) {
    next(error);
  }
};

// Lấy danh sách Từ điển AI tự học (Khách hàng & Món thịt)
const getAiAliases = async (req, res, next) => {
  try {
    const userId = req.effectiveUserId || req.workspaceOwnerId || req.user.id;
    const [customerAliases, productAliases] = await Promise.all([
      prisma.customerAiAlias.findMany({
        where: { userId },
        include: { customer: { select: { id: true, name: true } } },
        orderBy: [{ usageCount: 'desc' }, { updatedAt: 'desc' }],
      }),
      prisma.productAiAlias.findMany({
        where: { userId },
        include: { product: { select: { id: true, name: true } } },
        orderBy: [{ usageCount: 'desc' }, { updatedAt: 'desc' }],
      }),
    ]);
    return res.json({
      success: true,
      data: { customerAliases, productAliases },
    });
  } catch (error) {
    next(error);
  }
};

// Chủ động thêm mới 1 từ khóa vào Từ điển AI tự học (Khách hàng hoặc Món thịt)
const createAiAlias = async (req, res, next) => {
  try {
    const userId = req.effectiveUserId || req.workspaceOwnerId || req.user.id;
    const { type, rawAlias, targetId } = req.body;
    if (!rawAlias || typeof rawAlias !== 'string' || !rawAlias.trim()) {
      throw new BadRequestError('Vui lòng nhập chữ viết tay / từ viết tắt cần dạy AI.');
    }
    if (!targetId) {
      throw new BadRequestError('Vui lòng chọn khách hàng hoặc món thịt chuẩn tương ứng.');
    }

    if (type === 'customer') {
      const learned = await learnCustomerAiAlias(userId, rawAlias.trim(), targetId);
      if (!learned || !learned.alias) {
        throw new BadRequestError('Từ khóa không hợp lệ, quá chung chung (hoặc trùng tên chuỗi/khách hàng khác).');
      }
      return res.status(201).json({
        success: true,
        data: { ...learned.alias, customer: { id: learned.customer.id, name: learned.customer.name } },
      });
    }

    if (type === 'product') {
      const learned = await learnProductAiAlias(userId, rawAlias.trim(), targetId);
      if (!learned || !learned.alias) {
        throw new BadRequestError('Từ khóa không hợp lệ hoặc trùng tên chính thức của món thịt khác.');
      }
      return res.status(201).json({
        success: true,
        data: { ...learned.alias, product: { id: learned.product.id, name: learned.product.name } },
      });
    }

    throw new BadRequestError('Loại từ điển AI không hợp lệ.');
  } catch (error) {
    next(error);
  }
};

// Xóa 1 mục khỏi Từ điển AI tự học (khi lỡ học nhầm)
const deleteAiAlias = async (req, res, next) => {
  try {
    const userId = req.effectiveUserId || req.workspaceOwnerId || req.user.id;
    const { type, id } = req.params;
    if (type === 'customer') {
      const existing = await prisma.customerAiAlias.findFirst({ where: { id, userId } });
      if (!existing) throw new NotFoundError('Không tìm thấy từ khóa khách hàng trong từ điển AI.');
      await prisma.customerAiAlias.delete({ where: { id } });
    } else if (type === 'product') {
      const existing = await prisma.productAiAlias.findFirst({ where: { id, userId } });
      if (!existing) throw new NotFoundError('Không tìm thấy từ khóa món thịt trong từ điển AI.');
      await prisma.productAiAlias.delete({ where: { id } });
    } else {
      throw new BadRequestError('Loại từ điển AI không hợp lệ.');
    }
    return res.json({ success: true, message: 'Đã xóa khỏi từ điển AI.' });
  } catch (error) {
    next(error);
  }
};

/**
 * Trả về gói ngữ cảnh danh bạ khách hàng, nhà cung cấp, món thịt và từ điển AI sạch (đã lọc alias nhiễm độc)
 * phục vụ luồng phân tích hóa đơn cục bộ (0đ cước Gemini API).
 */
const getAiParseContext = async (req, res, next) => {
  try {
    const userId = req.effectiveUserId || req.workspaceOwnerId || req.user.id;
    const includeRules = String(req.query?.includeRules || '').toLowerCase() === 'true';

    const [customers, products, suppliers, customerAiAliases, productAiAliases] = await Promise.all([
      prisma.customer.findMany({
        where: { userId, isActive: true, isBadDebt: false },
        select: { id: true, name: true, isActive: true, isBadDebt: true },
      }),
      prisma.product.findMany({
        where: { userId, isActive: true },
        select: { id: true, name: true, isActive: true },
      }),
      prisma.supplier.findMany({
        where: { userId, isActive: true },
        select: { id: true, name: true, isActive: true },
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

    const safeCustomerAliases = (customerAiAliases || []).filter(
      (a) => a && a.rawAlias && !isPoisonedCustomerAlias(a.rawAlias, a.customerId, customers, suppliers)
    );
    const safeProductAliases = (productAiAliases || []).filter(
      (a) => a && a.rawAlias && !isPoisonedProductAlias(a.rawAlias, a.productId, products)
    );

    const data = buildAiParseContextPayload({
      customers,
      products,
      suppliers,
      safeCustomerAliases,
      safeProductAliases,
      includeRules,
    });

    return res.json({ success: true, data });
  } catch (error) {
    next(error);
  }
};

/**
 * Nhận hàng loạt hóa đơn/video đã upload R2 kèm kết quả AI phân tích sẵn (preParsedResult):
 * - Lưu rawAiResponse ngay khi tạo bản ghi StaffSubmission
 * - Gọi lại parseStaffSubmission với nhánh tái sử dụng rawAiResponse (0đ cước Gemini API)
 *   để tận dụng 100% logic hậu xử lý, khớp danh bạ và bảo toàn giá riêng (CustomerProductPrice).
 */
const submitPreParsedBatch = async (req, res, next) => {
  try {
    const userId = req.effectiveUserId || req.workspaceOwnerId || req.user.id;
    const { items, linkToken, senderName, note, date } = req.body || {};

    if (!Array.isArray(items) || items.length === 0) {
      throw new BadRequestError('Vui lòng gửi danh sách hóa đơn đã phân tích sẵn (items).');
    }
    if (items.length > 50) {
      throw new BadRequestError('Mỗi đợt tối đa 50 hóa đơn để đảm bảo ổn định.');
    }

    // Nếu truyền linkToken (VD: BnBTEVxNYO5j-Vj9), gắn linkId để lịch sử nộp vẫn đồng bộ đầy đủ
    let linkId = null;
    if (linkToken && typeof linkToken === 'string' && linkToken.trim()) {
      const link = await prisma.staffSubmissionLink.findFirst({
        where: { token: linkToken.trim(), userId },
        select: { id: true },
      });
      if (link) linkId = link.id;
    }

    const { dateYMD } = parseDayRangeVN(date);
    const now = new Date();
    const hh = String(now.getHours()).padStart(2, '0');
    const mm = String(now.getMinutes()).padStart(2, '0');
    const ss = String(now.getSeconds()).padStart(2, '0');
    const submissionDate = new Date(`${dateYMD}T${hh}:${mm}:${ss}+07:00`);

    const createdOrExisting = [];
    const newlyCreatedIds = [];
    const seenUrlsInBatch = new Set();

    for (const entry of items) {
      const fileUrl = typeof entry?.fileUrl === 'string' ? entry.fileUrl.trim() : '';
      if (!fileUrl || !/^https?:\/\//i.test(fileUrl)) {
        throw new BadRequestError('Mỗi mục bắt buộc có fileUrl dạng http/https đã tải lên Cloudflare R2.');
      }
      if (seenUrlsInBatch.has(fileUrl)) continue;
      seenUrlsInBatch.add(fileUrl);

      const fileType =
        String(entry?.fileType || '').toUpperCase() === 'VIDEO' ||
        /\.(mp4|mov|qt|avi|webm|m4v|3gp|mkv)(\?|$)/i.test(fileUrl)
          ? 'VIDEO'
          : 'IMAGE';

      // Chuẩn hóa chặt chẽ JSON phân tích sẵn (bỏ mọi trường lạ tránh kích hoạt nhầm regex)
      let serializedRawAi;
      try {
        const normalizedPayload = normalizePreParsedInvoicePayload(entry?.preParsedResult, { fileType });
        serializedRawAi = normalizedPayload.serializedJson;
      } catch (normErr) {
        throw new BadRequestError(`Dữ liệu preParsedResult không hợp lệ cho ${entry?.fileName || fileUrl}: ${normErr.message}`);
      }

      // Chống tạo bản ghi trùng lặp tuyệt đối theo fileUrl trong cùng workspace
      const existing = await prisma.staffSubmission.findFirst({
        where: { userId, fileUrl },
        include: {
          items: { orderBy: { createdAt: 'asc' } },
          matchedCustomer: { select: { id: true, name: true } },
        },
      });
      if (existing) {
        createdOrExisting.push({ submission: existing, reusedExisting: true });
        continue;
      }

      const submission = await prisma.staffSubmission.create({
        data: {
          userId,
          linkId,
          senderName: entry?.senderName || senderName || null,
          note: entry?.note || note || null,
          fileUrl,
          fileType,
          date: submissionDate,
          status: 'PENDING',
          rawAiResponse: serializedRawAi,
        },
      });
      newlyCreatedIds.push(submission.id);
      createdOrExisting.push({ submission, reusedExisting: false });
    }

    // Chạy hậu xử lý 0đ Gemini API cho các bản ghi mới tạo (tận dụng nhánh hasCachedRawAi của parseStaffSubmission)
    const forceDuplicateSkipped = Boolean(req.forceDuplicateSkipped || req.body?.forceDuplicateSkipped);
    const processedById = new Map();
    for (const subId of newlyCreatedIds) {
      let updated = await parseStaffSubmission(subId, { forceAi: false });
      // Nếu là luồng lưu đơn trùng tự lọc -> khóa trạng thái DUPLICATE_SKIPPED để KHÔNG lọt vào danh sách Chờ duyệt
      if (forceDuplicateSkipped && updated) {
        updated = await prisma.staffSubmission.update({
          where: { id: subId },
          data: { status: 'DUPLICATE_SKIPPED' },
          include: {
            items: { orderBy: { createdAt: 'asc' } },
            matchedCustomer: { select: { id: true, name: true } },
          },
        });
      }
      if (updated) {
        processedById.set(subId, updated);
      }
    }

    const resultItems = createdOrExisting.map(({ submission, reusedExisting }) => {
      const finalSub = processedById.get(submission.id) || submission;
      return {
        id: finalSub.id,
        fileUrl: finalSub.fileUrl,
        fileType: finalSub.fileType,
        status: finalSub.status,
        detectedCustomerName: finalSub.detectedCustomerName || null,
        matchedCustomerId: finalSub.matchedCustomerId || null,
        matchedCustomerName: finalSub.matchedCustomer?.name || null,
        itemCount: Array.isArray(finalSub.items) ? finalSub.items.length : 0,
        aiError: finalSub.aiError || null,
        reusedExisting,
      };
    });

    return res.status(201).json({
      success: true,
      message: `Đã tiếp nhận và hậu xử lý ${newlyCreatedIds.length} hóa đơn (0đ Gemini API).`,
      data: {
        date: dateYMD,
        createdCount: newlyCreatedIds.length,
        reusedCount: createdOrExisting.length - newlyCreatedIds.length,
        submissions: resultItems,
      },
    });
  } catch (error) {
    next(error);
  }
};

/**
 * Tiếp nhận các hóa đơn trùng đã bị Bot CV1 tự lọc (0đ cước Gemini API) và lưu ở trạng thái riêng DUPLICATE_SKIPPED
 * để chủ buôn đối chiếu lại ở tab "Đơn trùng" mà KHÔNG lẫn vào danh sách Chờ duyệt.
 */
const submitPreParsedDuplicateBatch = async (req, res, next) => {
  req.forceDuplicateSkipped = true;
  return submitPreParsedBatch(req, res, next);
};

/**
 * Khôi phục một đơn từ mục "Đơn trùng" (DUPLICATE_SKIPPED) về lại danh sách Chờ duyệt (READY_FOR_REVIEW)
 * trong trường hợp chủ buôn kiểm tra thấy là 2 chuyến giao thật có số cân giống nhau.
 */
const restoreDuplicateSubmission = async (req, res, next) => {
  try {
    const userId = req.effectiveUserId || req.workspaceOwnerId || req.user.id;
    const { id } = req.params;

    const submission = await prisma.staffSubmission.findFirst({
      where: { id, userId },
    });
    if (!submission) {
      throw new NotFoundError('Không tìm thấy hóa đơn này.');
    }

    if (submission.status === 'APPROVED') {
      throw new BadRequestError('Hóa đơn này đã được duyệt lên công nợ.');
    }

    // Dọn bỏ tiền tố [Đơn trùng tự lọc] khi khôi phục sang danh sách chờ duyệt
    const cleanedNote = submission.note
      ? submission.note.replace(/^\[Đơn trùng tự lọc\][^\n]*\n?/i, '').trim() || null
      : null;

    const updated = await prisma.staffSubmission.update({
      where: { id },
      data: {
        status: 'READY_FOR_REVIEW',
        note: cleanedNote,
      },
      include: {
        link: { select: { id: true, name: true } },
        matchedCustomer: { select: { id: true, name: true, phone: true, requireSignature: true } },
        items: { orderBy: { createdAt: 'asc' } },
      },
    });

    emitWorkspaceEvent(userId, 'STAFF_SUBMISSION_UPDATED', { id, status: 'READY_FOR_REVIEW' });

    return res.json({
      success: true,
      message: 'Đã khôi phục hóa đơn về danh sách Chờ duyệt.',
      data: updated,
    });
  } catch (error) {
    next(error);
  }
};

module.exports = {
  getPublicLinkInfo,
  verifyLinkPin,
  presignPublicUploads,
  submitBatchFromStaff,
  getPublicSubmissionHistory,
  getStaffSubmissions,
  getStaffSubmissionDetail,
  updateStaffSubmission,
  approveStaffSubmission,
  rejectStaffSubmission,
  batchRejectStaffSubmissions,
  reparseStaffSubmission,
  batchReparseErrorSubmissions,
  syncCloudSubmission,
  getSubmissionLinks,
  createSubmissionLink,
  updateSubmissionLink,
  regenerateSubmissionToken,
  deleteSubmissionLink,
  getAiAliases,
  createAiAlias,
  deleteAiAlias,
  getAiParseContext,
  submitPreParsedBatch,
  submitPreParsedDuplicateBatch,
  restoreDuplicateSubmission,
};
