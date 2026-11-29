// meat-management-be/src/schedulers/staffSubmissionRecoveryScheduler.js
const path = require('path');
const fs = require('fs');
const prisma = require('../utils/db');
const { uploadToCloudStorage } = require('../utils/cloudStorage');
const { parseStaffSubmission } = require('../services/aiInvoiceParser');

let isRecovering = false;

/**
 * Tự động phục hồi các submission bị kẹt hoặc chưa hoàn tất tải lên Cloudflare R2
 */
const recoverStuckSubmissions = async () => {
  if (isRecovering) return;
  isRecovering = true;

  try {
    const now = new Date();
    // 1. Phục hồi các bản ghi bị kẹt ở trạng thái ANALYZING quá 3 phút hoặc PENDING quá 2 phút (do server restart mất hàng đợi RAM)
    const threeMinutesAgo = new Date(now.getTime() - 3 * 60 * 1000);
    const twoMinutesAgo = new Date(now.getTime() - 2 * 60 * 1000);
    const stuckSubmissions = await prisma.staffSubmission.findMany({
      where: {
        OR: [
          {
            status: 'ANALYZING',
            updatedAt: { lt: threeMinutesAgo },
          },
          {
            status: 'PENDING',
            updatedAt: { lt: twoMinutesAgo },
            NOT: { fileUrl: { startsWith: '/uploads/' } },
          },
        ],
      },
      orderBy: { createdAt: 'asc' },
      take: 20,
    });

    for (const sub of stuckSubmissions) {
      console.log(`[AUTO_RECOVERY] Đang phục hồi quét AI cho submission bị kẹt (${sub.status}): ${sub.id}`);
      try {
        await parseStaffSubmission(sub.id);
      } catch (err) {
        console.error(`[AUTO_RECOVERY] Lỗi khi phục hồi submission ${sub.id}:`, err.message);
      }
    }

    // 2. Phục hồi các bản ghi video/ảnh StaffSubmission còn link nội bộ /uploads/ nếu file còn trên ổ đĩa
    const localUploads = await prisma.staffSubmission.findMany({
      where: {
        fileUrl: { startsWith: '/uploads/' },
      },
      take: 10,
    });

    for (const sub of localUploads) {
      try {
        const relativePath = sub.fileUrl.replace(/^\//, '');
        const diskPath = path.join(__dirname, '../../', relativePath);

        if (fs.existsSync(diskPath)) {
          console.log(`[AUTO_RECOVERY] Đang tải lên Cloudflare R2 cho file cục bộ: ${sub.fileUrl}`);
          const isVideo = sub.fileType === 'VIDEO' || /\.(mp4|mov|webm|avi|mkv)$/i.test(diskPath);
          const uploadRes = await uploadToCloudStorage(diskPath, {
            filePath: diskPath,
            folder: `meat_manager/${sub.userId}/staff_submissions`,
            resource_type: isVideo ? 'video' : 'image',
          });

          if (uploadRes && uploadRes.secure_url) {
            await prisma.staffSubmission.update({
              where: { id: sub.id },
              data: { fileUrl: uploadRes.secure_url },
            });

            // Nếu đang PENDING hoặc ANALYZING, tiến hành quét AI
            if (sub.status === 'PENDING' || sub.status === 'ANALYZING') {
              parseStaffSubmission(sub.id).catch((pErr) => {
                console.error(`[AUTO_RECOVERY] Lỗi quét AI sau khi upload Cloudflare R2 ${sub.id}:`, pErr.message);
              });
            }
          }
        }
      } catch (uploadErr) {
        console.warn(`[AUTO_RECOVERY] Không thể tải file ${sub.id} lên Cloudflare R2:`, uploadErr.message);
      }
    }

    // 3. Tự động đồng bộ hóa đơn TransactionInvoice còn link /uploads/ lên Cloudflare R2 vĩnh viễn
    //    Đảm bảo video/ảnh không bị mất khi server restart trước khi user kịp mở xem
    const localInvoices = await prisma.transactionInvoice.findMany({
      where: {
        imageUrl: { startsWith: '/uploads/' },
      },
      take: 10,
    });

    for (const invoice of localInvoices) {
      try {
        const relativePath = invoice.imageUrl.replace(/^\//, '');
        const diskPath = path.join(__dirname, '../../', relativePath);

        if (fs.existsSync(diskPath)) {
          console.log(`[AUTO_RECOVERY] Đang đồng bộ hóa đơn lên Cloudflare R2: ${invoice.imageUrl}`);
          const isVideo = /\.(mp4|mov|webm|m4v|avi|mkv)$/i.test(diskPath);
          const uploadRes = await uploadToCloudStorage(diskPath, {
            filePath: diskPath,
            folder: isVideo ? 'meat_invoices/videos' : 'meat_invoices',
            resource_type: isVideo ? 'video' : 'image',
          });

          if (uploadRes && uploadRes.secure_url) {
            const cloudUrl = uploadRes.secure_url;

            // Cập nhật TransactionInvoice sang URL Cloudflare R2 vĩnh viễn
            await prisma.transactionInvoice.update({
              where: { id: invoice.id },
              data: { imageUrl: cloudUrl },
            });

            // Đồng bộ ngược sang StaffSubmission nếu có liên kết cùng URL cũ
            await prisma.staffSubmission.updateMany({
              where: { fileUrl: invoice.imageUrl },
              data: { fileUrl: cloudUrl },
            });

            console.log(`[AUTO_RECOVERY] ✅ Đã đồng bộ hóa đơn ${invoice.id} lên Cloudflare R2: ${cloudUrl}`);
          }
        } else {
          // File tạm đã hết hạn hoặc được dọn dẹp khỏi ổ cứng, bỏ qua không ghi log spam
        }
      } catch (uploadErr) {
        console.warn(`[AUTO_RECOVERY] Không thể đồng bộ hóa đơn ${invoice.id} lên Cloudflare R2:`, uploadErr.message);
      }
    }
  } catch (error) {
    console.error('[AUTO_RECOVERY_ERROR]:', error);
  } finally {
    isRecovering = false;
  }
};

/**
 * Khởi chạy Scheduler tự phục hồi submission
 */
const initStaffSubmissionRecoveryScheduler = () => {
  // Chạy lần đầu sau 10 giây khi server khởi động xong
  setTimeout(() => {
    recoverStuckSubmissions();
  }, 10 * 1000);

  // Lặp lại mỗi 3 phút
  setInterval(() => {
    recoverStuckSubmissions();
  }, 3 * 60 * 1000);

  console.log('🛡️ [SCHEDULER] Tiến trình tự động phục hồi đơn nộp nhân viên (Auto-Recovery) đã được kích hoạt.');
};

module.exports = {
  initStaffSubmissionRecoveryScheduler,
  recoverStuckSubmissions,
};
