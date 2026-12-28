// meat-management-be/src/routes/staffSubmission.js
const express = require('express');
const router = express.Router();
const staffSubmissionController = require('../controllers/staffSubmission');
const { authenticateToken, resolveWorkspace } = require('../middlewares/auth');

// ─── 1. CÁC ROUTE CÔNG KHAI DÀNH CHO NHÂN VIÊN QUA LINK ZALO (KHÔNG CẦN LOGIN APP) ───
// Lấy thông tin cơ bản của link gửi qua token
router.get('/public/info/:token', staffSubmissionController.getPublicLinkInfo);

// Xác thực mã PIN (nếu link có cài PIN)
router.post('/public/verify-pin/:token', staffSubmissionController.verifyLinkPin);

// Cấp phát Presigned URL tải thẳng ảnh/video nhị phân lên Cloudflare R2 (không qua Render)
router.post('/public/presign/:token', staffSubmissionController.presignPublicUploads);

// Nhân viên gửi hàng loạt ảnh hóa đơn / video (hỗ trợ cả URL R2 đã tải trực tiếp và fallback Base64)
router.post('/public/submit/:token', staffSubmissionController.submitBatchFromStaff);

// Lịch sử gửi trong ngày của link (để nhân viên kiểm tra không gửi trùng)
router.get('/public/history/:token', staffSubmissionController.getPublicSubmissionHistory);

// ─── 2. CÁC ROUTE DÀNH CHO CHỦ BUÔN TRÊN APP (CẦN LOGIN & RESOLVE WORKSPACE) ───
// Quản lý Từ điển AI tự học (Khách hàng & Món thịt)
router.get('/ai-aliases', authenticateToken, resolveWorkspace, staffSubmissionController.getAiAliases);
router.post('/ai-aliases', authenticateToken, resolveWorkspace, staffSubmissionController.createAiAlias);
router.delete('/ai-aliases/:type/:id', authenticateToken, resolveWorkspace, staffSubmissionController.deleteAiAlias);

// Lấy gói ngữ cảnh danh bạ & từ điển phục vụ AI phân tích cục bộ (0đ cước Gemini API)
router.get('/ai-context', authenticateToken, resolveWorkspace, staffSubmissionController.getAiParseContext);

// Tiếp nhận hóa đơn đã phân tích sẵn (0đ cước Gemini API) và chạy hậu xử lý + giá riêng
router.post('/pre-parsed', authenticateToken, resolveWorkspace, staffSubmissionController.submitPreParsedBatch);

// Tiếp nhận hóa đơn trùng đã tự lọc (0đ cước Gemini API) vào mục riêng DUPLICATE_SKIPPED để chủ kiểm tra lại
router.post('/pre-parsed-duplicates', authenticateToken, resolveWorkspace, staffSubmissionController.submitPreParsedDuplicateBatch);

// Lấy danh sách hóa đơn nhân viên nộp (lọc theo ngày, trạng thái)
router.get('/', authenticateToken, resolveWorkspace, staffSubmissionController.getStaffSubmissions);

// Lấy chi tiết 1 hóa đơn
router.get('/:id', authenticateToken, resolveWorkspace, staffSubmissionController.getStaffSubmissionDetail);

// Cập nhật/sửa thông tin AI bóc tách sai
router.put('/:id', authenticateToken, resolveWorkspace, staffSubmissionController.updateStaffSubmission);

// Phê duyệt và tự động tạo đơn nợ Transaction + TransactionInvoice
router.post('/:id/approve', authenticateToken, resolveWorkspace, staffSubmissionController.approveStaffSubmission);

// Xóa/bác bỏ hàng loạt hóa đơn
router.post('/batch-reject', authenticateToken, resolveWorkspace, staffSubmissionController.batchRejectStaffSubmissions);

// Quét lại hàng loạt các hóa đơn bị lỗi AI
router.post('/batch-reparse', authenticateToken, resolveWorkspace, staffSubmissionController.batchReparseErrorSubmissions);

// Khôi phục đơn trùng tự lọc sang danh sách Chờ duyệt
router.post('/:id/restore-duplicate', authenticateToken, resolveWorkspace, staffSubmissionController.restoreDuplicateSubmission);

// Bác bỏ/xóa hóa đơn
router.post('/:id/reject', authenticateToken, resolveWorkspace, staffSubmissionController.rejectStaffSubmission);

// Đồng bộ video/ảnh lên đám mây Cloudflare R2
router.post('/:id/sync-cloud', authenticateToken, resolveWorkspace, staffSubmissionController.syncCloudSubmission);

// Quét lại bằng AI
router.post('/:id/reparse', authenticateToken, resolveWorkspace, staffSubmissionController.reparseStaffSubmission);

// ─── 3. QUẢN LÝ LINK ZALO NHÂN VIÊN ───
// Lấy danh sách link Zalo nhân viên
router.get('/manage/links', authenticateToken, resolveWorkspace, staffSubmissionController.getSubmissionLinks);

// Tạo link Zalo nhân viên mới
router.post('/manage/links', authenticateToken, resolveWorkspace, staffSubmissionController.createSubmissionLink);

// Cập nhật link
router.put('/manage/links/:id', authenticateToken, resolveWorkspace, staffSubmissionController.updateSubmissionLink);

// Thu hồi và sinh token mới
router.post('/manage/links/:id/regenerate-token', authenticateToken, resolveWorkspace, staffSubmissionController.regenerateSubmissionToken);

// Xóa link
router.delete('/manage/links/:id', authenticateToken, resolveWorkspace, staffSubmissionController.deleteSubmissionLink);

module.exports = router;
