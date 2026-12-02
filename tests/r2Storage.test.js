// meat-management-be/tests/r2Storage.test.js
import { describe, it, expect } from 'vitest';
require('../src/index');
const { isR2Configured, uploadToR2, deleteFromR2, createR2PresignedUploadUrl, ensureR2BucketCors } = require('../src/utils/r2');
const { isCloudStorageConfigured, uploadToCloudStorage } = require('../src/utils/cloudStorage');

describe('Luồng Nghiệp Vụ: Tích Hợp Lưu Trữ Đám Mây Cloudflare R2', () => {
  it('1. Kiểm tra cấu hình Cloudflare R2: Phải nhận diện đầy đủ biến môi trường', () => {
    expect(typeof isR2Configured).toBe('function');
    // Khi chạy test, biến môi trường R2_ACCOUNT_ID đã được nạp
    expect(isCloudStorageConfigured()).toBe(true);
  });

  it('2. uploadToCloudStorage tự động chuyển tiếp sang Cloudflare R2 khi R2 đã cấu hình', async () => {
    // 1 ảnh pixel 1x1 base64
    const sampleImageBase64 = 'data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNk+M9QDwADhgGAWjR9awAAAABJRU5ErkJggg==';
    const uploadRes = await uploadToCloudStorage(sampleImageBase64, {
      folder: 'test_auto_unit',
    });

    expect(uploadRes).toBeDefined();
    expect(uploadRes.secure_url).toBeDefined();
    expect(uploadRes.secure_url).toContain('.r2.dev');
    expect(uploadRes.resource_type).toBe('image');

    // Dọn dẹp sau test
    if (uploadRes.public_id) {
      await deleteFromR2(uploadRes.public_id);
    }
  });

  it('3. createR2PresignedUploadUrl cấp phát URL ký số và PUT nhị phân trực tiếp lên Cloudflare R2 thành công', async () => {
    const signed = await createR2PresignedUploadUrl({
      folder: 'test_auto_unit',
      fileType: 'IMAGE',
      contentType: 'image/jpeg',
      fileName: 'presign_test.jpg',
    });

    expect(signed).toBeDefined();
    expect(signed.uploadUrl).toContain('r2.cloudflarestorage.com');
    expect(signed.publicUrl).toContain('.r2.dev');
    expect(signed.fileType).toBe('IMAGE');

    // Gửi PUT nhị phân trực tiếp bằng Presigned URL (mô phỏng trình duyệt tải thẳng không qua Render)
    const sampleBinary = Buffer.from('test-presigned-binary-payload');
    const putRes = await fetch(signed.uploadUrl, {
      method: 'PUT',
      headers: { 'Content-Type': signed.contentType },
      body: sampleBinary,
    });
    expect(putRes.ok).toBe(true);

    // Dọn dẹp tệp mẫu sau test
    if (signed.key) {
      await deleteFromR2(signed.key);
    }
  });

  it('4. ensureR2BucketCors chạy an toàn không ném ngoại lệ', async () => {
    const corsResult = await ensureR2BucketCors();
    expect(typeof corsResult).toBe('boolean');
  });
});
