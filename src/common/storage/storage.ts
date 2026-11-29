import { BadRequestException, Logger } from '@nestjs/common';
import { DeleteObjectCommand, PutObjectCommand, S3Client } from '@aws-sdk/client-s3';
import { getSignedUrl } from '@aws-sdk/s3-request-presigner';
import * as crypto from 'crypto';
import * as fs from 'fs/promises';
import * as path from 'path';
import { isUploadKeyUnder, resolveLocalUploadPath, toUploadKey } from './media-path';
import { s3ObjectHeadersFor } from './upload-policy';

/**
 * Lưu trữ file tải lên, chọn backend theo cấu hình .env:
 * 1. Cloudinary: CLOUD_NAME + CLOUD_API_KEY + CLOUD_API_SECRET (hoặc CLOUDINARY_* / CLOUDINARY_URL)
 * 2. Amazon S3: AWS_S3_BUCKET
 * 3. Local: thư mục `uploads/` (phục vụ qua /uploads)
 *
 * Mọi file đều có "key" dạng `uploads/<loại>/<chủ sở hữu>/<tên>` để kiểm tra quyền sở hữu khi xóa,
 * bất kể đang lưu ở đâu.
 */
export type StorageDriver = 'cloudinary' | 's3' | 'local';

const logger = new Logger('Storage');

type CloudinaryConfig = { cloudName: string; apiKey: string; apiSecret: string; folder: string };

function getCloudinaryConfig(): CloudinaryConfig | null {
  const folder = String(process.env.CLOUDINARY_FOLDER || 'chatrealtime').replace(/^\/+|\/+$/g, '');
  const url = String(process.env.CLOUDINARY_URL || '').trim();
  if (url.startsWith('cloudinary://')) {
    try {
      const parsed = new URL(url);
      if (parsed.hostname && parsed.username && parsed.password) {
        return {
          cloudName: parsed.hostname,
          apiKey: decodeURIComponent(parsed.username),
          apiSecret: decodeURIComponent(parsed.password),
          folder,
        };
      }
    } catch {
      // bỏ qua, thử các biến rời
    }
  }
  const cloudName = String(process.env.CLOUD_NAME || process.env.CLOUDINARY_CLOUD_NAME || '').trim();
  const apiKey = String(process.env.CLOUD_API_KEY || process.env.CLOUDINARY_API_KEY || '').trim();
  const apiSecret = String(process.env.CLOUD_API_SECRET || process.env.CLOUDINARY_API_SECRET || '').trim();
  return cloudName && apiKey && apiSecret ? { cloudName, apiKey, apiSecret, folder } : null;
}

function getS3Config() {
  const bucket = String(process.env.AWS_S3_BUCKET || process.env.AWS_BUCKET_NAME || process.env.S3_BUCKET || '').trim();
  const region = process.env.AWS_REGION || process.env.AWS_DEFAULT_REGION || 'ap-southeast-1';
  return { bucket, region };
}

let s3Client: S3Client | null = null;
function getS3Client() {
  if (!s3Client) {
    s3Client = new S3Client({
      region: getS3Config().region,
      credentials: process.env.AWS_ACCESS_KEY_ID && process.env.AWS_SECRET_ACCESS_KEY
        ? {
          accessKeyId: process.env.AWS_ACCESS_KEY_ID,
          secretAccessKey: process.env.AWS_SECRET_ACCESS_KEY,
          sessionToken: process.env.AWS_SESSION_TOKEN || undefined,
        }
        : undefined,
    });
  }
  return s3Client;
}

export function getStorageDriver(): StorageDriver {
  if (getCloudinaryConfig()) return 'cloudinary';
  if (getS3Config().bucket) return 's3';
  return 'local';
}

/** Gọi khi khởi động để log backend đang dùng. */
export function logStorageDriver() {
  const driver = getStorageDriver();
  logger.log(
    driver === 'cloudinary'
      ? `File upload: Cloudinary (thư mục "${getCloudinaryConfig()!.folder}")`
      : driver === 's3'
        ? `File upload: Amazon S3 (bucket "${getS3Config().bucket}")`
        : 'File upload: lưu local trong thư mục uploads/',
  );
}

// ---------- Cloudinary ----------

type CloudinaryResourceType = 'image' | 'video' | 'raw';

const cloudinaryResourceType = (contentType: string): CloudinaryResourceType => {
  const mime = String(contentType || '').toLowerCase();
  if (mime.startsWith('image/')) return 'image';
  // Cloudinary xếp âm thanh vào nhóm "video".
  if (mime.startsWith('video/') || mime.startsWith('audio/')) return 'video';
  return 'raw';
};

/** Chữ ký API Cloudinary: sha1 của các tham số đã sắp xếp + api_secret. */
const signCloudinary = (params: Record<string, string>, apiSecret: string) => {
  const toSign = Object.keys(params)
    .sort()
    .map((key) => `${key}=${params[key]}`)
    .join('&');
  return crypto.createHash('sha1').update(toSign + apiSecret).digest('hex');
};

/** Ảnh/video: Cloudinary tự gắn đuôi theo định dạng nên public_id bỏ đuôi; raw giữ nguyên đuôi. */
const cloudinaryPublicId = (cfg: CloudinaryConfig, key: string, resourceType: CloudinaryResourceType) => {
  const withoutExt = resourceType === 'raw' ? key : key.replace(/\.[a-z0-9]+$/i, '');
  return cfg.folder ? `${cfg.folder}/${withoutExt}` : withoutExt;
};

async function cloudinaryRequest(cfg: CloudinaryConfig, resourceType: CloudinaryResourceType, action: string, form: FormData) {
  const response = await fetch(`https://api.cloudinary.com/v1_1/${encodeURIComponent(cfg.cloudName)}/${resourceType}/${action}`, {
    method: 'POST',
    body: form,
  });
  const data = (await response.json().catch(() => ({}))) as any;
  if (!response.ok) {
    throw new Error(data?.error?.message || `Cloudinary HTTP ${response.status}`);
  }
  return data;
}

async function uploadToCloudinary(cfg: CloudinaryConfig, key: string, buffer: Buffer, contentType: string) {
  const resourceType = cloudinaryResourceType(contentType);
  const params = {
    public_id: cloudinaryPublicId(cfg, key, resourceType),
    timestamp: String(Math.floor(Date.now() / 1000)),
  };
  const form = new FormData();
  form.append('file', new Blob([new Uint8Array(buffer)], { type: contentType || 'application/octet-stream' }), path.posix.basename(key));
  form.append('api_key', cfg.apiKey);
  form.append('timestamp', params.timestamp);
  form.append('public_id', params.public_id);
  form.append('signature', signCloudinary(params, cfg.apiSecret));
  const data = await cloudinaryRequest(cfg, resourceType, 'upload', form);
  if (!data?.secure_url) throw new Error('Cloudinary không trả về URL');
  return String(data.secure_url);
}

/** Phân tích URL Cloudinary của chính cloud này → resource type, public_id và key `uploads/...`. */
function parseCloudinaryUrl(cfg: CloudinaryConfig, fileUrl: string) {
  let url: URL;
  try {
    url = new URL(fileUrl);
  } catch {
    return null;
  }
  if (url.hostname !== 'res.cloudinary.com') return null;
  const match = url.pathname.match(/^\/([^/]+)\/(image|video|raw)\/upload\/(?:v\d+\/)?(.+)$/);
  if (!match || match[1] !== cfg.cloudName) return null;
  const resourceType = match[2] as CloudinaryResourceType;
  let assetPath: string;
  try {
    assetPath = decodeURIComponent(match[3]);
  } catch {
    return null;
  }
  const folderPrefix = cfg.folder ? `${cfg.folder}/` : '';
  if (folderPrefix && !assetPath.startsWith(folderPrefix)) return null;
  const rawKey = assetPath.slice(folderPrefix.length);
  const publicId = resourceType === 'raw' ? assetPath : assetPath.replace(/\.[a-z0-9]+$/i, '');
  return { resourceType, publicId, rawKey };
}

async function deleteFromCloudinary(cfg: CloudinaryConfig, resourceType: CloudinaryResourceType, publicId: string) {
  const params = { public_id: publicId, timestamp: String(Math.floor(Date.now() / 1000)) };
  const form = new FormData();
  form.append('api_key', cfg.apiKey);
  form.append('timestamp', params.timestamp);
  form.append('public_id', params.public_id);
  form.append('signature', signCloudinary(params, cfg.apiSecret));
  await cloudinaryRequest(cfg, resourceType, 'destroy', form);
}

// ---------- S3 ----------

function extractS3Key(fileUrl: string) {
  const { bucket } = getS3Config();
  if (!bucket) return null;
  try {
    const url = new URL(fileUrl);
    if (url.hostname === `${bucket}.s3.amazonaws.com` || url.hostname.startsWith(`${bucket}.s3.`)) {
      return decodeURIComponent(url.pathname.replace(/^\/+/, ''));
    }
    const parts = url.pathname.replace(/^\/+/, '').split('/');
    if (parts[0] === bucket) return decodeURIComponent(parts.slice(1).join('/'));
  } catch {
    return null;
  }
  return null;
}

// ---------- API dùng chung ----------

function assertUploadKey(key: string) {
  const normalized = toUploadKey(`/${key}`, null);
  if (!normalized || normalized !== key) {
    throw new BadRequestException('Đường dẫn lưu tệp không hợp lệ');
  }
  return normalized;
}

/**
 * Lưu file và trả về URL công khai.
 * @param key đường dẫn logic, ví dụ `uploads/posts/7/1712345-anh.png`
 */
export async function storeUpload(params: { key: string; buffer: Buffer; contentType: string; fileName?: string }) {
  const key = assertUploadKey(params.key);
  const contentType = params.contentType || 'application/octet-stream';
  const driver = getStorageDriver();
  try {
    if (driver === 'cloudinary') {
      return { url: await uploadToCloudinary(getCloudinaryConfig()!, key, params.buffer, contentType), driver };
    }
    if (driver === 's3') {
      const { bucket, region } = getS3Config();
      await getS3Client().send(new PutObjectCommand({
        Bucket: bucket,
        Key: key,
        Body: params.buffer,
        ...s3ObjectHeadersFor(contentType, params.fileName || path.posix.basename(key)),
      }));
      return { url: `https://${bucket}.s3.${region}.amazonaws.com/${key}`, driver };
    }
  } catch (error) {
    const detail = error instanceof Error ? error.message : 'Lỗi không xác định';
    logger.error(`Upload ${driver} thất bại: ${detail}`);
    throw new BadRequestException(`Không thể tải tệp lên (${driver}): ${detail}`);
  }

  const target = resolveLocalUploadPath(key);
  if (!target) throw new BadRequestException('Đường dẫn lưu tệp không hợp lệ');
  await fs.mkdir(path.dirname(target), { recursive: true });
  await fs.writeFile(target, params.buffer);
  return { url: `/${key}`, driver: 'local' as StorageDriver };
}

/** Key `uploads/...` của một URL do hệ thống lưu (Cloudinary, S3 hoặc local); null nếu không nhận ra. */
export function uploadKeyFromUrl(fileUrl: string | null | undefined): string | null {
  const value = String(fileUrl || '').trim();
  if (!value) return null;
  const cloudinary = getCloudinaryConfig();
  if (cloudinary) {
    const parsed = parseCloudinaryUrl(cloudinary, value);
    if (parsed) return toUploadKey(null, parsed.rawKey);
  }
  return toUploadKey(value, extractS3Key(value));
}

/** true nếu URL là file hệ thống lưu, nằm dưới prefix (ví dụ `uploads/posts/7/`). */
export function isStoredUnder(fileUrl: string | null | undefined, prefix: string) {
  return isUploadKeyUnder(uploadKeyFromUrl(fileUrl), prefix);
}

/**
 * Xóa file nếu nó nằm dưới `allowedPrefix`. Không ném lỗi khi xóa thất bại (chỉ log),
 * để thao tác chính (sửa bài, thu hồi tin) vẫn thành công.
 */
export async function deleteStoredFile(fileUrl: string | null | undefined, allowedPrefix: string) {
  const value = String(fileUrl || '').trim();
  const key = uploadKeyFromUrl(value);
  if (!isUploadKeyUnder(key, allowedPrefix)) return false;

  try {
    const cloudinary = getCloudinaryConfig();
    const parsed = cloudinary ? parseCloudinaryUrl(cloudinary, value) : null;
    if (cloudinary && parsed) {
      await deleteFromCloudinary(cloudinary, parsed.resourceType, parsed.publicId);
      return true;
    }
    const s3Key = extractS3Key(value);
    if (s3Key) {
      await getS3Client().send(new DeleteObjectCommand({ Bucket: getS3Config().bucket, Key: key! }));
      return true;
    }
    if (value.startsWith('/uploads/')) {
      const target = resolveLocalUploadPath(key!);
      if (target) await fs.unlink(target).catch(() => undefined);
      return true;
    }
  } catch (error) {
    logger.warn(`Không xóa được tệp ${key}: ${error instanceof Error ? error.message : String(error)}`);
  }
  return false;
}

/** URL upload trực tiếp từ client (chỉ S3 hỗ trợ presigned URL). */
export async function createDirectUploadUrl(key: string, contentType: string) {
  const safeKey = assertUploadKey(key);
  const driver = getStorageDriver();
  if (driver === 's3') {
    const { bucket, region } = getS3Config();
    const command = new PutObjectCommand({
      Bucket: bucket,
      Key: safeKey,
      // Client phải gửi đúng header đã ký (S3 là origin khác).
      ContentType: contentType || 'application/octet-stream',
    });
    return {
      uploadUrl: await getSignedUrl(getS3Client(), command, { expiresIn: 900 }),
      fileUrl: `https://${bucket}.s3.${region}.amazonaws.com/${safeKey}`,
      expiresIn: 900,
      note: 'Đã tạo URL tải tệp lên Amazon S3.',
    };
  }
  if (driver === 'cloudinary') {
    throw new BadRequestException('Cloudinary không hỗ trợ URL tải trực tiếp; hãy dùng endpoint upload-base64');
  }
  return {
    uploadUrl: `/${safeKey}`,
    fileUrl: `/${safeKey}`,
    expiresIn: 900,
    note: 'Đã tạo URL tải tệp lên bộ nhớ cục bộ.',
  };
}
