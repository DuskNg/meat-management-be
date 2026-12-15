// meat-management-be/tests/customerBehavior.test.js
// Kiểm thử tự động hệ thống tự học hành vi Khách hàng (Nhóm 1: 6 tính năng bổ trợ AI — cách ly 100%, không gọi Gemini, không chạm DB thật)
import { describe, it, expect } from 'vitest';

const {
  buildCustomerProfileFromTransactions,
  resolveAmbiguousProductByBehavior,
  inferSignatureProductByBehavior,
  disambiguateCustomerByBehavior,
  detectBehaviorAnomalies,
  buildCustomerBehaviorPromptHint,
} = require('../src/services/customerBehaviorService');

const NOW = new Date('2026-12-04T12:00:00+07:00');

// Danh mục sản phẩm giả lập sát thực tế
const mockProducts = [
  { id: 'p_suon', name: 'Sườn' },
  { id: 'p_suon_xg', name: 'Sườn xg' },
  { id: 'p_tai', name: 'Tái (bò)' },
  { id: 'p_than', name: 'Thăn bò' },
  { id: 'p_gan', name: 'Gân bò' },
  { id: 'p_gau', name: 'Gầu bò' },
  { id: 'p_chin', name: 'Chín(vai + lạm)' },
  { id: 'p_co', name: 'Cổ bò' },
  { id: 'p_xo', name: 'xô' },
  { id: 'p_diemm', name: 'Diềm bò' },
  { id: 'p_nam', name: 'Nạm' },
  { id: 'p_bap', name: 'Bắp bò' },
  { id: 'p_xg', name: 'Xg bò' },
];

// Helper tạo nhanh giao dịch mẫu
const mkTx = (id, daysAgo, totalAmount, items = []) => ({
  id,
  date: new Date(NOW.getTime() - daysAgo * 24 * 60 * 60 * 1000).toISOString(),
  totalAmount,
  items: items.map(([productId, productName, quantity]) => ({
    productId,
    quantity,
    product: { name: productName },
  })),
});

describe('Hệ thống tự học hành vi Khách hàng bổ trợ AI (Nhóm 1)', () => {
  // 1. Bà bé: chuyên Sườn, Bắp bò, Gân bò
  const pBaBe = buildCustomerProfileFromTransactions(
    { id: 'c_babe', name: 'Bà bé' },
    [
      mkTx('bb1', 1, 1200000, [['p_suon', 'Sườn', 6.5], ['p_bap', 'Bắp bò', 3.7]]),
      mkTx('bb2', 2, 1100000, [['p_suon', 'Sườn', 6.8], ['p_gan', 'Gân bò', 1.1]]),
      mkTx('bb3', 3, 1300000, [['p_suon', 'Sườn', 6.2], ['p_bap', 'Bắp bò', 3.5]]),
      mkTx('bb4', 5, 1150000, [['p_suon', 'Sườn', 6.6]]),
    ],
    { now: NOW }
  );

  // 2. Bếp tổng: 100% Sườn xg (món tủ)
  const pBepTong = buildCustomerProfileFromTransactions(
    { id: 'c_beptong', name: 'Bếp tổng' },
    [
      mkTx('bt1', 1, 5400000, [['p_suon_xg', 'Sườn xg', 34]]),
      mkTx('bt2', 3, 5200000, [['p_suon_xg', 'Sườn xg', 33]]),
      mkTx('bt3', 5, 5600000, [['p_suon_xg', 'Sườn xg', 35]]),
      mkTx('bt4', 7, 5400000, [['p_suon_xg', 'Sườn xg', 34]]),
    ],
    { now: NOW }
  );

  // 3. Hương mỹ đình: 100% xô (~22.4kg)
  const pHuong = buildCustomerProfileFromTransactions(
    { id: 'c_huong', name: 'Hương mỹ đình(xô 230)' },
    [
      mkTx('h1', 2, 5150000, [['p_xo', 'xô', 22.4]]),
      mkTx('h2', 4, 5200000, [['p_xo', 'xô', 22.6]]),
      mkTx('h3', 6, 5100000, [['p_xo', 'xô', 22.2]]),
      mkTx('h4', 8, 5250000, [['p_xo', 'xô', 22.8]]),
    ],
    { now: NOW }
  );

  // 4. Cuốn láng hạ: Thăn bò (~0.7kg) + Diềm bò (~0.7kg)
  const pCuonLangHa = buildCustomerProfileFromTransactions(
    { id: 'c_cuon', name: 'Cuốn láng hạ' },
    [
      mkTx('cl1', 1, 400000, [['p_than', 'Thăn bò', 0.68], ['p_diemm', 'Diềm bò', 0.7]]),
      mkTx('cl2', 2, 420000, [['p_than', 'Thăn bò', 0.72], ['p_diemm', 'Diềm bò', 0.75]]),
      mkTx('cl3', 3, 390000, [['p_than', 'Thăn bò', 0.65], ['p_diemm', 'Diềm bò', 0.68]]),
      mkTx('cl4', 4, 410000, [['p_than', 'Thăn bò', 0.7], ['p_diemm', 'Diềm bò', 0.7]]),
      mkTx('cl5', 5, 405000, [['p_than', 'Thăn bò', 0.7], ['p_diemm', 'Diềm bò', 0.72]]),
    ],
    { now: NOW }
  );

  // 5. Phở đông: Tái (bò) + Xg bò + Gầu bò
  const pPhoDong = buildCustomerProfileFromTransactions(
    { id: 'c_phodong', name: 'Phở đông' },
    [
      mkTx('pd1', 1, 2400000, [['p_tai', 'Tái (bò)', 4.6], ['p_xg', 'Xg bò', 20], ['p_gau', 'Gầu bò', 3.8]]),
      mkTx('pd2', 2, 2350000, [['p_tai', 'Tái (bò)', 4.5], ['p_xg', 'Xg bò', 20], ['p_gau', 'Gầu bò', 3.6]]),
      mkTx('pd3', 3, 2500000, [['p_tai', 'Tái (bò)', 4.8], ['p_xg', 'Xg bò', 20], ['p_gau', 'Gầu bò', 4.0]]),
      mkTx('pd4', 4, 2400000, [['p_tai', 'Tái (bò)', 4.6], ['p_xg', 'Xg bò', 20]]),
    ],
    { now: NOW }
  );

  // 6. Chị trang vạn phúc: Gân bò + Diềm bò
  const pTrangVP = buildCustomerProfileFromTransactions(
    { id: 'c_trangvp', name: 'Chị trang vạn phúc' },
    [
      mkTx('tv1', 1, 800000, [['p_gan', 'Gân bò', 5.5], ['p_diemm', 'Diềm bò', 8.0]]),
      mkTx('tv2', 2, 820000, [['p_gan', 'Gân bò', 5.6], ['p_diemm', 'Diềm bò', 8.1]]),
      mkTx('tv3', 3, 790000, [['p_gan', 'Gân bò', 5.4], ['p_diemm', 'Diềm bò', 7.9]]),
    ],
    { now: NOW }
  );

  // 7. Hai khách trùng tên "Tuyết"
  const pChiTuyetToanNga = buildCustomerProfileFromTransactions(
    { id: 'c_tuyet_tn', name: 'Chị tuyết(toan nga thái dũng)' },
    [
      mkTx('tn1', 1, 2100000, [['p_chin', 'Chín(vai + lạm)', 21.3], ['p_nam', 'Nạm', 15.0]]),
      mkTx('tn2', 2, 2200000, [['p_chin', 'Chín(vai + lạm)', 22.0], ['p_nam', 'Nạm', 14.5]]),
      mkTx('tn3', 3, 2000000, [['p_chin', 'Chín(vai + lạm)', 20.5], ['p_than', 'Thăn bò', 3.4]]),
    ],
    { now: NOW }
  );

  const pChiQuangTuyet = buildCustomerProfileFromTransactions(
    { id: 'c_quang_tuyet', name: 'Chị Quang Tuyết' },
    [
      mkTx('qt1', 1, 800000, [['p_co', 'Cổ bò', 4.1], ['p_suon', 'Sườn', 3.5]]),
      mkTx('qt2', 2, 850000, [['p_co', 'Cổ bò', 4.2], ['p_suon', 'Sườn', 3.4]]),
      mkTx('qt3', 4, 780000, [['p_co', 'Cổ bò', 4.0], ['p_than', 'Thăn bò', 8.9]]),
    ],
    { now: NOW }
  );

  // 8. Bà lưu: 100% NHẬP NHANH
  const pBaLuu = buildCustomerProfileFromTransactions(
    { id: 'c_baluu', name: 'Bà lưu' },
    [
      mkTx('bl1', 1, 2500000, []),
      mkTx('bl2', 2, 2400000, []),
      mkTx('bl3', 3, 2600000, []),
      mkTx('bl4', 4, 2550000, []),
      mkTx('bl5', 5, 2450000, []),
    ],
    { now: NOW }
  );

  it('1. Lọc bỏ khách lâu không lấy hàng (> 30 ngày) và khách quá ít đơn (< 2 đơn)', () => {
    // Arrange & Act
    const inactiveCust = buildCustomerProfileFromTransactions(
      { id: 'c_old', name: 'Khách nghỉ lâu' },
      [
        mkTx('o1', 45, 1000000, [['p_tai', 'Tái (bò)', 4]]),
        mkTx('o2', 50, 1000000, [['p_tai', 'Tái (bò)', 4]]),
      ],
      { now: NOW, activeWithinDays: 30 }
    );
    const singleOrderCust = buildCustomerProfileFromTransactions(
      { id: 'c_one', name: 'Khách lẻ 1 lần' },
      [mkTx('s1', 2, 500000, [['p_tai', 'Tái (bò)', 2]])],
      { now: NOW, minOrders: 2 }
    );

    // Assert
    expect(inactiveCust).toBeNull();
    expect(singleOrderCust).toBeNull();
    expect(pBaBe.preferredMode).toBe('DETAILED');
    expect(pBaLuu.preferredMode).toBe('QUICK');
    expect(pHuong.signatureProduct?.productId).toBe('p_xo');
    expect(pBepTong.signatureProduct?.productId).toBe('p_suon_xg');
  });

  it('2. Mục 1 — Giải mã chữ viết tắt theo từng khách hàng (cùng ký tự nhưng khác món)', () => {
    // "s": Bà bé -> Sườn, Bếp tổng -> Sườn xg
    const sBaBe = resolveAmbiguousProductByBehavior('s', pBaBe, mockProducts);
    const sBepTong = resolveAmbiguousProductByBehavior('s', pBepTong, mockProducts);
    expect(sBaBe?.product?.id).toBe('p_suon');
    expect(sBepTong?.product?.id).toBe('p_suon_xg');

    // "t": Phở đông -> Tái (bò), Cuốn láng hạ -> Thăn bò
    const tPhoDong = resolveAmbiguousProductByBehavior('t', pPhoDong, mockProducts);
    const tCuon = resolveAmbiguousProductByBehavior('t', pCuonLangHa, mockProducts);
    expect(tPhoDong?.product?.id).toBe('p_tai');
    expect(tCuon?.product?.id).toBe('p_than');

    // "g": Chị trang vạn phúc -> Gân bò, Phở đông -> Gầu bò
    const gTrang = resolveAmbiguousProductByBehavior('g', pTrangVP, mockProducts);
    const gPhoDong = resolveAmbiguousProductByBehavior('g', pPhoDong, mockProducts);
    expect(gTrang?.product?.id).toBe('p_gan');
    expect(gPhoDong?.product?.id).toBe('p_gau');

    // "c": Chị tuyết toan nga -> Chín(vai + lạm), Chị Quang Tuyết -> Cổ bò
    const cTuyet = resolveAmbiguousProductByBehavior('c', pChiTuyetToanNga, mockProducts);
    const cQuangTuyet = resolveAmbiguousProductByBehavior('c', pChiQuangTuyet, mockProducts);
    expect(cTuyet?.product?.id).toBe('p_chin');
    expect(cQuangTuyet?.product?.id).toBe('p_co');
  });

  it('3. Mục 2 — Tự điền món tủ khi tích kê chỉ ghi số cân (không ghi tên hàng)', () => {
    // Hương mỹ đình (100% xô) ghi trống tên hàng + 22.4kg -> tự điền xô
    const resHuong = inferSignatureProductByBehavior('', 22.4, pHuong, mockProducts);
    expect(resHuong?.product?.id).toBe('p_xo');

    // Bếp tổng (100% Sườn xg) ghi chung chung "Thịt lẻ" + 34kg -> tự điền Sườn xg
    const resBepTong = inferSignatureProductByBehavior('Thịt lẻ', 34, pBepTong, mockProducts);
    expect(resBepTong?.product?.id).toBe('p_suon_xg');

    // Khách lấy nhiều món (Phở đông) hoặc khách nhập nhanh (Bà lưu) -> KHÔNG tự điền bừa
    expect(inferSignatureProductByBehavior('', 5, pPhoDong, mockProducts)).toBeNull();
    expect(inferSignatureProductByBehavior('', 5, pBaLuu, mockProducts)).toBeNull();
  });

  it('4. Mục 3 — Phân biệt khách trùng tên "Chị Tuyết" nhờ tập món thịt trong đơn', () => {
    const customers = [
      { id: 'c_tuyet_tn', name: 'Chị tuyết(toan nga thái dũng)' },
      { id: 'c_quang_tuyet', name: 'Chị Quang Tuyết' },
    ];
    const profilesMap = new Map([
      ['c_tuyet_tn', pChiTuyetToanNga],
      ['c_quang_tuyet', pChiQuangTuyet],
    ]);

    // Đơn có Chín + Nạm -> Chị tuyết(toan nga thái dũng)
    const match1 = disambiguateCustomerByBehavior(
      'Chị Tuyết',
      [{ name: 'Chín', quantity: 21 }, { name: 'Nạm', quantity: 14 }],
      customers,
      profilesMap
    );
    expect(match1?.customer?.id).toBe('c_tuyet_tn');

    // Đơn có Cổ bò + Sườn -> Chị Quang Tuyết
    const match2 = disambiguateCustomerByBehavior(
      'Chị Tuyết',
      [{ name: 'Cổ bò', quantity: 4 }, { name: 'Sườn', quantity: 3.5 }],
      customers,
      profilesMap
    );
    expect(match2?.customer?.id).toBe('c_quang_tuyet');
  });

  it('5. Mục 4 & 5 — Cảnh báo lệch số kg (nhầm dấu chấm thập phân), lệch tổng tiền & nhận diện khách NHẬP NHANH', () => {
    // Cuốn láng hạ: Thăn bò bình thường ~0.7kg, AI đọc nhầm thành 7kg (gấp 10 lần) -> phải cảnh báo QTY_OUTLIER và AMOUNT_OUTLIER
    const reportCuon = detectBehaviorAnomalies(pCuonLangHa, [
      { matchedProductId: 'p_than', quantity: 7, amount: 1890000 },
    ]);
    expect(reportCuon.hasWarnings).toBe(true);
    expect(reportCuon.warnings.some((w) => w.type === 'QTY_OUTLIER' && w.productId === 'p_than')).toBe(true);
    expect(reportCuon.warnings.some((w) => w.type === 'AMOUNT_OUTLIER')).toBe(true);

    // Đơn bình thường của Cuốn láng hạ -> không có cảnh báo
    const reportNormal = detectBehaviorAnomalies(pCuonLangHa, [
      { matchedProductId: 'p_than', quantity: 0.7, amount: 189000 },
      { matchedProductId: 'p_diemm', quantity: 0.72, amount: 180000 },
    ]);
    expect(reportNormal.hasWarnings).toBe(false);

    // Khách chuyên NHẬP NHANH (Bà lưu)
    const reportQuick = detectBehaviorAnomalies(pBaLuu, [
      { matchedProductId: null, quantity: null, amount: 2500000 },
    ]);
    expect(reportQuick.isQuickModeCustomer).toBe(true);
    expect(reportQuick.preferredMode).toBe('QUICK');
    expect(reportQuick.hasWarnings).toBe(false);
    expect(reportQuick.warnings.some((w) => w.type === 'QUICK_MODE_CONFIRMED')).toBe(true);
  });

  it('6. Mục 6 — Tạo gợi ý hành vi siêu gọn để bơm vào prompt AI', () => {
    const hint = buildCustomerBehaviorPromptHint([pBaBe, pHuong, pBaLuu], 10);
    expect(hint).toContain('Bà bé:');
    expect(hint).toContain('Sườn(~6.55kg)');
    expect(hint).toContain('Hương mỹ đình(xô 230): xô(~22.5kg)');
    expect(hint).toContain('Bà lưu: [NHẬP NHANH ~2,5tr]');
  });

  it('7. Chống lỗi lặp dòng ảo (Hallucination Repetition Loop) của Gemini AI', () => {
    const { collapseAiHallucinationLoop } = require('../src/services/aiInvoiceParser');

    // Trường hợp thực tế 1: Bò viên(null) + 19 dòng Bò viên(9.1) -> gộp còn đúng 1 dòng Bò viên(9.1)
    const hallucinated1 = [
      { name: 'Bò viên', quantity: null },
      ...Array.from({ length: 19 }, () => ({ name: 'Bò viên', quantity: 9.1 })),
    ];
    const fixed1 = collapseAiHallucinationLoop(hallucinated1);
    expect(fixed1).toHaveLength(1);
    expect(fixed1[0]).toEqual({ name: 'Bò viên', quantity: 9.1 });

    // Trường hợp thực tế 2: Diềm bò(null) + 6 dòng Diềm bò(3.5) -> gộp còn đúng 1 dòng Diềm bò(3.5)
    const hallucinated2 = [
      { name: 'Diềm bò', quantity: null },
      ...Array.from({ length: 6 }, () => ({ name: 'Diềm bò', quantity: 3.5, amount: 875000 })),
    ];
    const fixed2 = collapseAiHallucinationLoop(hallucinated2);
    expect(fixed2).toHaveLength(1);
    expect(fixed2[0].quantity).toBe(3.5);

    // Trường hợp thực tế 3: AI sinh 3 dòng rỗng liên tiếp cùng tên "Tái (bò)" (quantity=null, amount=null) -> gộp còn đúng 1 dòng
    const hallucinated3 = [
      { name: 'Chín(vai + lạm)', quantity: null, amount: null },
      { name: 'Tái (bò)', quantity: null, amount: null },
      { name: 'Tái (bò)', quantity: null, amount: null },
      { name: 'Tái (bò)', quantity: null, amount: null },
    ];
    const fixed3 = collapseAiHallucinationLoop(hallucinated3);
    expect(fixed3).toHaveLength(2);
    expect(fixed3.map((x) => x.name)).toEqual(['Chín(vai + lạm)', 'Tái (bò)']);

    // Trường hợp thực tế 4: Cùng món đã có dòng hợp lệ thì bỏ dòng rỗng thừa
    const hallucinated4 = [
      { name: 'Tái (bò)', quantity: 3.95, amount: 967000 },
      { name: 'Tái (bò)', quantity: null, amount: null },
    ];
    const fixed4 = collapseAiHallucinationLoop(hallucinated4);
    expect(fixed4).toHaveLength(1);
    expect(fixed4[0].quantity).toBe(3.95);

    // Hóa đơn thật có 2 dòng giống nhau (VD: 2 túi Lá vai cùng 5kg) -> KHÔNG được gộp mất
    const realInvoice = [
      { name: 'Lá vai', quantity: 5 },
      { name: 'Lá vai', quantity: 5 },
      { name: 'Sườn', quantity: 3.2 },
    ];
    expect(collapseAiHallucinationLoop(realInvoice)).toHaveLength(3);
  });
});
