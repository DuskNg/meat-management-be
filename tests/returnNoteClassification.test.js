// meat-management-be/tests/returnNoteClassification.test.js
// Test THUẦN (không đụng DB): khóa hành vi nhận diện / bóc tách phiếu "Trả hàng – Nhập hàng" ở NGUỒN DUY NHẤT của FE
// và canh chừng việc ai đó viết lại bản sao cục bộ ở màn hình khác (nguyên nhân từng gây lỗi "[TRẢ] hiện thành thanh toán" ở portal).
import { describe, it, expect } from 'vitest';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import {
  RETURN_NOTE_MARKERS,
  isReturnPayment,
  noteIndicatesReturn,
  parseReturnItems,
} from '../../meat-management-fe/src/utils/debtAllocationHelper.js';

const FE_ROOT = fileURLToPath(new URL('../../meat-management-fe/', import.meta.url));

// Ghi chú do hệ thống / người dùng tạo ra cho phiếu trả hàng – nhập hàng (định dạng thật đã gặp)
const RETURN_NOTES = [
  '[TRẢ] 5kg bò',
  '[NHẬP] 3kg gầu',
  '[Trả lại hàng] gầu 210 13.87kg',
  '[Trả hàng nhanh] 2kg nạm',
  '[Trả hàng] 1kg',
  '[Nhập hàng] 4kg',
  '[trả] 5kg',
  '[nhập] 3kg',
  'Trả hàng',
  'trả hàng',
  'TRẢ HÀNG',
  'Trả lại hàng',
  'hoàn hàng',
  'Nhập hàng ngày 5',
  '[offsetPairId:9] [NHẬP] 2kg',
];

// Ghi chú của khoản thu tiền thông thường — KHÔNG được coi là trả hàng
const NORMAL_NOTES = [
  'Thanh toán nợ tháng 9',
  'Thanh toán nợ ngày 21/09/2026',
  'Chuyển khoản',
  'Tiền mặt',
  'Trường Hoàng',
  'Trả nợ',
  'Trả góp',
  '',
  '   ',
  null,
  undefined,
];

describe('Nhận diện phiếu Trả hàng / Nhập hàng từ ghi chú payment', () => {
  it('nhận diện đủ các thẻ chuẩn và cách gõ tay thường gặp (không phân biệt hoa/thường)', () => {
    RETURN_NOTES.forEach((note) => {
      expect(isReturnPayment({ note }), `phải là phiếu trả hàng: ${note}`).toBe(true);
    });
  });

  it('KHÔNG coi khoản thu tiền thông thường là trả hàng', () => {
    NORMAL_NOTES.forEach((note) => {
      expect(isReturnPayment({ note }), `phải là thu tiền thường: ${String(note)}`).toBe(false);
    });
  });

  it('chấp nhận dữ liệu rỗng và chỉ nhìn trường note', () => {
    expect(isReturnPayment(null)).toBe(false);
    expect(isReturnPayment(undefined)).toBe(false);
    expect(isReturnPayment({})).toBe(false);
    expect(isReturnPayment({ note: 'thu nợ', details: '[TRẢ] x' })).toBe(false);
  });

  it('noteIndicatesReturn cho kết quả giống isReturnPayment trên mọi ghi chú mẫu', () => {
    [...RETURN_NOTES, ...NORMAL_NOTES].forEach((note) => {
      expect(noteIndicatesReturn(note)).toBe(isReturnPayment({ note }));
    });
  });

  it('danh sách dấu hiệu không bị thu hẹp ngoài ý muốn', () => {
    ['[trả]', '[nhập]', '[trả lại hàng]', '[trả hàng nhanh]', '[trả hàng]', '[nhập hàng]', 'trả lại hàng', 'trả hàng', 'trả lại', 'hoàn hàng', 'nhập hàng'].forEach((m) => {
      expect(RETURN_NOTE_MARKERS).toContain(m);
    });
  });
});

describe('Bóc tách món hàng từ ghi chú phiếu trả hàng', () => {
  it('đọc được khối lượng và đơn giá ở dạng "kg Tên x giá"', () => {
    expect(parseReturnItems('[NHẬP] 4.1kg Bắp bò x 250', 1025000)).toEqual([
      { type: 'RETURN', name: 'NHẬP: BẮP BÒ', quantity: 4.1, price: 250000, amount: 1025000 },
    ]);
  });

  it('đọc được dạng ghi nhanh "tên giá khối lượng"', () => {
    expect(parseReturnItems('[Trả lại hàng] gầu 210 13.87kg', 2912700)).toEqual([
      { type: 'RETURN', name: 'TRẢ: GẦU', quantity: 13.87, price: 210000, amount: 2912700 },
    ]);
  });

  it('đọc được dạng "kg Tên x giá = thành tiền"', () => {
    expect(parseReturnItems('[TRẢ] 10kg ba chỉ x 120k = 1.200.000', 1200000)).toEqual([
      { type: 'RETURN', name: 'TRẢ: BA CHỈ', quantity: 10, price: 120000, amount: 1200000 },
    ]);
  });

  it('tách nhiều món trong cùng một ghi chú', () => {
    const items = parseReturnItems('[Trả hàng] ba chỉ 2kg, nạm 3kg; gầu 1kg', 0);
    expect(items.map((i) => [i.name, i.quantity])).toEqual([
      ['TRẢ: BA CHỈ', 2],
      ['TRẢ: NẠM', 3],
      ['TRẢ: GẦU', 1],
    ]);
  });

  it('ghi chú chỉ có thẻ (không có món) thì giữ nguyên số tiền gốc, không mất tiền', () => {
    expect(parseReturnItems('[TRẢ]', 500000)).toEqual([
      { type: 'RETURN', name: 'TRẢ HÀNG', quantity: null, price: null, amount: 500000 },
    ]);
    expect(parseReturnItems('', 700000)[0].amount).toBe(700000);
  });
});

describe('Không nhân bản logic nhận diện phiếu trả hàng ở FE (canh chừng "chắp vá")', () => {
  const collect = (dir) => fs.readdirSync(dir, { withFileTypes: true }).flatMap((e) => {
    const full = path.join(dir, e.name);
    if (e.isDirectory()) return ['node_modules', '.expo', 'dist'].includes(e.name) ? [] : collect(full);
    return e.name.endsWith('.js') ? [full] : [];
  });
  const rel = (f) => path.relative(FE_ROOT, f).split(path.sep).join('/');
  const files = [...collect(path.join(FE_ROOT, 'src')), ...collect(path.join(FE_ROOT, 'app'))];

  it('isReturnPayment / parseReturnItems chỉ được định nghĩa ở file chuẩn (DailyReportModal chỉ là hàm bọc theo hình dạng dòng báo cáo)', () => {
    const allowed = new Set(['src/utils/debtAllocationHelper.js', 'src/components/DailyReportModal.js']);
    const re = /\b(?:const|let|var|function)\s+(?:isReturnPayment|parseReturnItems)\b/;
    const offenders = files.filter((f) => re.test(fs.readFileSync(f, 'utf8'))).map(rel).filter((r) => !allowed.has(r));
    expect(offenders, `Đã có bản sao cục bộ — hãy import từ src/utils/debtAllocationHelper.js: ${offenders.join(', ')}`).toEqual([]);
  });

  it('không tự kiểm tra thẻ [TRẢ] / [NHẬP] bằng includes ở nơi khác — hãy dùng isReturnPayment / noteIndicatesReturn', () => {
    // StaffSubmissionReviewModal: luồng duyệt bài nộp (khác miền, chưa gom) — xem ROADMAP.md GĐ0-E
    const allowed = new Set(['src/components/StaffSubmissionReviewModal.js']);
    const re = /includes\(\s*['"]\[(?:TRẢ|NHẬP)\]['"]\s*\)/i;
    const offenders = files.filter((f) => re.test(fs.readFileSync(f, 'utf8'))).map(rel).filter((r) => !allowed.has(r));
    expect(offenders, `Tự kiểm tra thẻ trả hàng ngoài nguồn chuẩn: ${offenders.join(', ')}`).toEqual([]);
  });
});
