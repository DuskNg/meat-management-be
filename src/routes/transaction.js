// meat-management-be/src/routes/transaction.js
const express = require('express');
const router = express.Router();
const transactionController = require('../controllers/transaction');
const { authenticateToken, requirePermission, resolveWorkspace } = require('../middlewares/auth');

// Bảo vệ toàn bộ các API giao dịch mua bán bằng token và quyền quản lý khách hàng
router.use(authenticateToken);
router.use(resolveWorkspace); // Chuyển hướng userId sang workspace owner nếu là nhân viên
router.use(requirePermission('canManageCustomers'));

// Ghi nhận hóa đơn mua thịt nợ mới
router.post('/', transactionController.createTransaction);

// Lấy lịch sử giao dịch mua hàng ghi nợ (có hỗ trợ lọc theo customerId)
router.get('/', transactionController.getTransactions);

// Cập nhật đơn ghi nợ theo ID (thay thế toàn bộ items, ngày, ghi chú)
router.put('/:id', transactionController.updateTransaction);

// Xóa đơn ghi nợ theo ID
router.delete('/:id', transactionController.deleteTransaction);

// Xóa hàng loạt đơn ghi nợ theo danh sách ID
router.post('/bulk-delete', transactionController.deleteTransactionsBulk);


// Lấy danh sách ảnh hóa đơn (lọc theo ngày, khách hàng, tìm kiếm)
router.get('/invoices', transactionController.getInvoiceImages);

// Tải lên hàng loạt ảnh hóa đơn và tự động đính kèm vào đơn công nợ
router.post('/invoices/batch', transactionController.uploadBatchInvoices);

// Xóa một ảnh hóa đơn
router.delete('/invoices/:id', transactionController.deleteInvoiceImage);

// Đồng bộ ảnh/video hóa đơn lên Cloudflare R2 khi vẫn còn lưu tạm trên máy chủ cục bộ
router.post('/invoices/:id/sync-cloud', transactionController.syncCloudInvoice);

// Kiểm tra từng cặp (khách hàng + ngày) có giao dịch công nợ nào không — để cảnh báo sót công nợ khi lưu ảnh
router.post('/check-debt-existence', transactionController.checkDebtExistence);

// Kích hoạt dọn dẹp ảnh và video của các đơn công nợ đã được thu nợ sau 15 ngày
router.post('/cleanup-paid-media', transactionController.cleanupPaidDebtMediaAction);

// Lấy danh sách công nợ chưa có ký nhận của các nhà hàng thuộc nhóm yêu cầu ký nhận (nhóm Trường Hoàng)
router.get('/unsigned-debts', transactionController.getUnsignedDebts);

// Đánh dấu nhanh một đơn công nợ là đã ký nhận
router.patch('/:id/mark-signed', transactionController.markTransactionSigned);

// Lấy và lưu danh sách key đơn trùng đã xác nhận hợp lệ ("Bằng cân nhưng đúng") đồng bộ liên thiết bị
router.get('/confirmed-duplicates', transactionController.getConfirmedDuplicates);
router.post('/confirmed-duplicates', transactionController.saveConfirmedDuplicates);

module.exports = router;

