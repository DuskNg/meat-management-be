// meat-management-be/src/routes/supplier.js
const express = require('express');
const router = express.Router();
const supplierController = require('../controllers/supplier');
const { authenticateToken, requirePermission, resolveWorkspace } = require('../middlewares/auth');

// Bảo vệ tất cả các tuyến đường bằng middleware xác thực token
router.use(authenticateToken);
router.use(resolveWorkspace); // Chuyển hướng userId sang workspace owner nếu là nhân viên

// Báo cáo quản lý lợi nhuận toàn diện (Phân quyền riêng: canManageProfit)
router.get('/profit-report', requirePermission('canManageProfit'), supplierController.getProfitReport);

// Các chức năng nhà cung cấp và công nợ còn lại yêu cầu quyền canManageDebt
router.use(requirePermission('canManageDebt'));

// Lấy danh sách nhập hàng nhà cung cấp trong ngày (phục vụ xuất ảnh báo cáo ngày)
router.get('/daily-imports', supplierController.getDailySupplierImports);

// Hệ thống tự học hành vi & cảnh báo bất thường nhà cung cấp (5 lớp bảo vệ)
router.get('/behavior-profiles', supplierController.getSupplierBehaviorProfiles);
router.get('/anomalies', supplierController.getSupplierAnomaliesHandler);
router.post('/transactions/check-anomaly', supplierController.checkSupplierTransactionAnomalyHandler);
router.patch('/transactions/:id/confirm-valid', supplierController.confirmSupplierTransactionValid);

// Lấy danh sách toàn bộ nhà cung cấp kèm công nợ
router.get('/', supplierController.getSuppliers);

// Tạo mới nhà cung cấp
router.post('/', supplierController.createSupplier);


// Cập nhật thông tin nhà cung cấp
router.put('/:id', supplierController.updateSupplier);

// Xóa mềm nhà cung cấp
router.delete('/:id', supplierController.deleteSupplier);

// Lấy lịch sử dòng chảy nợ và thanh toán của một nhà cung cấp
router.get('/:id/history', supplierController.getSupplierHistory);

// Lấy bảng giá riêng theo nhà cung cấp
router.get('/:id/prices', supplierController.getSupplierPrices);

// Cập nhật bảng giá nhập riêng theo nhà cung cấp
router.put('/:id/prices', supplierController.updateSupplierPrices);

// Tạo giao dịch nhập hàng (ghi nhận thêm nợ của chủ sạp đối với nhà cung cấp)
router.post('/transactions', supplierController.createSupplierTransaction);

// Cập nhật giao dịch nhập hàng
router.put('/transactions/:id', supplierController.updateSupplierTransaction);

// Xóa giao dịch nhập hàng
router.delete('/transactions/:id', supplierController.deleteSupplierTransaction);

// Tạo giao dịch trả nợ (ghi nhận thanh toán cho nhà cung cấp)
router.post('/payments', supplierController.createSupplierPayment);

// Cập nhật giao dịch trả nợ
router.put('/payments/:id', supplierController.updateSupplierPayment);

// Xóa giao dịch trả nợ
router.delete('/payments/:id', supplierController.deleteSupplierPayment);

// Tải lên hình ảnh hoặc video chứng từ nhà cung cấp
router.post('/media/upload', supplierController.uploadSupplierMedia);

module.exports = router;
