// meat-management-be/src/utils/cloudStorage.js
const cloudinary = require('cloudinary').v2;

// Cấu hình fallback SDK cũ nếu hệ thống vẫn còn biến môi trường lưu trữ cũ
const cloudName = process.env.CLOUDINARY_CLOUD_NAME;
const apiKey = process.env.CLOUDINARY_API_KEY;
const apiSecret = process.env.CLOUDINARY_API_SECRET;
const cloudinaryUrl = process.env.CLOUDINARY_URL;

if (cloudinaryUrl) {
  cloudinary.config({ cloudinary_url: cloudinaryUrl });
} else if (cloudName && apiKey && apiSecret) {
  cloudinary.config({
    cloud_name: cloudName,
    api_key: apiKey,
    api_secret: apiSecret,
    secure: true,
  });
}

const { isR2Configured, uploadToR2, deleteFromR2, compressMedia, ensureR2BucketCors, createR2PresignedUploadUrl } = require('./r2');

const hasLegacyCloudFallback = () => {
  if (process.env.CLOUDINARY_URL) return true;
  return Boolean(
    process.env.CLOUDINARY_CLOUD_NAME &&
    process.env.CLOUDINARY_API_KEY &&
    process.env.CLOUDINARY_API_SECRET
  );
};

/**
 * Kiểm tra xem dịch vụ lưu trữ đám mây (Cloudflare R2) đã được cấu hình hay chưa
 * @returns {boolean}
 */
const isCloudStorageConfigured = () => {
  if (isR2Configured()) return true;
  return hasLegacyCloudFallback();
};

/**
 * Tải ảnh hoặc video lên Cloudflare R2
 * @param {string|Buffer} fileData - Chuỗi data URI base64, URL hoặc đường dẫn file trên đĩa
 * @param {Object} [options] - Tùy chọn bổ sung (folder, public_id, resource_type, filePath, v.v.)
 * @returns {Promise<{ secure_url: string, public_id: string, resource_type: string }>}
 */
const uploadToCloudStorage = async (fileData, options = {}) => {
  // Ưu tiên tải lên Cloudflare R2
  if (isR2Configured()) {
    return await uploadToR2(fileData, options);
  }

  if (!hasLegacyCloudFallback()) {
    console.warn('[CLOUD_STORAGE] Chưa cấu hình dịch vụ lưu trữ đám mây Cloudflare R2.');
    return null;
  }

  const fs = require('fs');
  const maxRetries = 3;
  const localFilePath = options.filePath || (typeof fileData === 'string' && !fileData.startsWith('data:') && !fileData.startsWith('http') && fs.existsSync(fileData) ? fileData : null);

  const isVideo =
    options.resource_type === 'video' ||
    (typeof fileData === 'string' && (
      fileData.startsWith('data:video/') ||
      /\.(mp4|mov|webm|m4v|avi|mkv)($|\?)/i.test(fileData)
    )) ||
    (localFilePath && /\.(mp4|mov|webm|m4v|avi|mkv)$/i.test(localFilePath));

  let uploadOptions = {
    folder: options.folder || 'meat_invoices',
    ...options,
  };

  if (isVideo) {
    uploadOptions = {
      ...uploadOptions,
      resource_type: 'video',
      chunk_size: 6000000,
    };
  } else {
    uploadOptions = {
      resource_type: 'image',
      format: 'jpg',
      quality: 'auto:good',
      fetch_format: 'auto',
      ...uploadOptions,
    };
  }

  let lastError = null;
  for (let attempt = 1; attempt <= maxRetries; attempt++) {
    try {
      let result = null;
      if (isVideo && localFilePath && fs.existsSync(localFilePath)) {
        result = await new Promise((resolve, reject) => {
          cloudinary.uploader.upload_large(localFilePath, uploadOptions, (err, res) => {
            if (err) return reject(err);
            resolve(res);
          });
        });
      } else {
        const sourceToUpload = localFilePath || fileData;
        result = await cloudinary.uploader.upload(sourceToUpload, uploadOptions);
      }

      let finalUrl = result.secure_url || result.url;
      if (isVideo && finalUrl && /\.mov(\?.*)?$/i.test(finalUrl)) {
        finalUrl = finalUrl.replace(/\.mov(\?.*)?$/i, '.mp4$1');
      }

      return {
        secure_url: finalUrl,
        public_id: result.public_id,
        resource_type: result.resource_type || (isVideo ? 'video' : 'image'),
        bytes: result.bytes,
        width: result.width,
        height: result.height,
        duration: result.duration,
      };
    } catch (error) {
      lastError = error;
      console.warn(`[CLOUD_STORAGE] Lỗi tải file (Lần ${attempt}/${maxRetries}):`, error.message);
      if (attempt < maxRetries) {
        const delayMs = Math.pow(2, attempt) * 1000;
        await new Promise((res) => setTimeout(res, delayMs));
      }
    }
  }

  console.error('[CLOUD_STORAGE] Đã thử lại 3 lần nhưng tải file lên đám mây vẫn thất bại:', lastError.message);
  throw lastError;
};

/**
 * Xóa ảnh hoặc video trên Cloudflare R2 theo key hoặc URL
 * @param {string} publicId
 * @param {Object} [options] - { resource_type: 'image' | 'video' }
 * @returns {Promise<any>}
 */
const deleteFromCloudStorage = async (publicId, options = {}) => {
  if (!publicId) return null;

  const urlStr = String(publicId).trim();
  const r2Domain = (process.env.R2_PUBLIC_DOMAIN || '').replace(/\/+$/, '');
  const isR2File =
    urlStr.includes('.r2.dev') ||
    (r2Domain && urlStr.includes(r2Domain)) ||
    (isR2Configured() && !urlStr.includes('res.cloudinary.com'));

  // Xóa trực tiếp trên Cloudflare R2
  if (isR2Configured() && isR2File) {
    return await deleteFromR2(urlStr);
  }

  // Hỗ trợ xóa các link lưu trữ cũ (nếu còn sót) khi có cấu hình fallback
  if (!hasLegacyCloudFallback()) return null;
  try {
    let cleanPublicId = urlStr;
    if (cleanPublicId.includes('res.cloudinary.com')) {
      const parts = cleanPublicId.split('/upload/');
      if (parts.length > 1) {
        const afterUpload = parts[1].replace(/^v\d+\//, '');
        cleanPublicId = afterUpload.substring(0, afterUpload.lastIndexOf('.')) || afterUpload;
      }
    }
    const resource_type = options.resource_type || (urlStr.includes('/video/') || options.isVideo ? 'video' : 'image');
    return await cloudinary.uploader.destroy(cleanPublicId, { resource_type });
  } catch (error) {
    console.error('[CLOUD_STORAGE] Lỗi xóa file:', error.message);
    return null;
  }
};

module.exports = {
  isCloudStorageConfigured,
  uploadToCloudStorage,
  deleteFromCloudStorage,
  // Xuất trực tiếp các hàm Cloudflare R2
  isR2Configured,
  uploadToR2,
  deleteFromR2,
  compressMedia,
  ensureR2BucketCors,
  createR2PresignedUploadUrl,
};
