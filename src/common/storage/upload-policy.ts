import { BadRequestException } from '@nestjs/common';
import * as path from 'path';

const IMAGE_TYPES: Record<string, string> = {
  'image/jpeg': 'jpg',
  'image/jpg': 'jpg',
  'image/png': 'png',
  'image/webp': 'webp',
  'image/gif': 'gif',
  'image/heic': 'heic',
  'image/heif': 'heif',
};

const VIDEO_TYPES: Record<string, string> = {
  'video/mp4': 'mp4',
  'video/quicktime': 'mov',
  'video/webm': 'webm',
  'video/3gpp': '3gp',
  'video/x-matroska': 'mkv',
};

const AUDIO_TYPES: Record<string, string> = {
  'audio/mpeg': 'mp3',
  'audio/mp4': 'm4a',
  'audio/aac': 'aac',
  'audio/ogg': 'ogg',
  'audio/wav': 'wav',
  'audio/webm': 'weba',
};

/** Đuôi file được phép hiển thị inline (ảnh/video/âm thanh). Còn lại phải tải xuống. */
const INLINE_SAFE_EXTENSIONS = new Set(
  [...Object.values(IMAGE_TYPES), ...Object.values(VIDEO_TYPES), ...Object.values(AUDIO_TYPES), 'jpeg'].map((ext) => `.${ext}`),
);

export type MediaKind = 'image' | 'image-video';

export const UPLOAD_LIMITS = {
  avatar: 5 * 1024 * 1024,
  comment: 8 * 1024 * 1024,
  post: 15 * 1024 * 1024,
  message: 15 * 1024 * 1024,
};

const normalizeMime = (value: unknown) => String(value || '').split(';')[0].trim().toLowerCase();

/** Giải mã base64 (có hoặc không có tiền tố data:) và kiểm tra kích thước. */
export function decodeBase64Upload(base64Data: unknown, maxBytes: number): Buffer {
  const raw = String(base64Data || '');
  const payload = raw.startsWith('data:') ? raw.slice(raw.indexOf(',') + 1) : raw;
  const buffer = Buffer.from(payload, 'base64');
  if (!buffer.length) {
    throw new BadRequestException('Thiếu dữ liệu tệp');
  }
  if (buffer.length > maxBytes) {
    throw new BadRequestException(`Tệp vượt quá giới hạn ${Math.round(maxBytes / 1024 / 1024)}MB`);
  }
  return buffer;
}

/**
 * Chỉ chấp nhận ảnh (và video nếu kind = 'image-video'). Trả về content-type chuẩn hóa
 * và đuôi file ép theo mime, để không thể upload .html/.svg giả làm ảnh.
 */
export function assertMediaUpload(contentType: unknown, kind: MediaKind) {
  const mime = normalizeMime(contentType);
  const ext = IMAGE_TYPES[mime] || (kind === 'image-video' ? VIDEO_TYPES[mime] : undefined);
  if (!ext) {
    throw new BadRequestException(
      kind === 'image' ? 'Chỉ hỗ trợ ảnh JPG, PNG, WEBP, GIF, HEIC' : 'Chỉ hỗ trợ ảnh hoặc video',
    );
  }
  return { contentType: mime === 'image/jpg' ? 'image/jpeg' : mime, ext };
}

/** Tên file an toàn với đuôi ép theo mime. */
export function buildMediaFileName(originalName: unknown, ext: string) {
  const base = path
    .basename(String(originalName || 'upload'), path.extname(String(originalName || '')))
    .replace(/[^a-zA-Z0-9-_]/g, '-')
    .replace(/-+/g, '-')
    .slice(0, 64) || 'upload';
  return `${Date.now()}-${base}.${ext}`;
}

export const isInlineSafeContentType = (contentType: unknown) => {
  const mime = normalizeMime(contentType);
  return Boolean(IMAGE_TYPES[mime] || VIDEO_TYPES[mime] || AUDIO_TYPES[mime]);
};

export const isInlineSafeFilePath = (filePath: string) =>
  INLINE_SAFE_EXTENSIONS.has(path.extname(filePath).toLowerCase());

/**
 * Header S3 cho tệp tin nhắn: ảnh/video/âm thanh hiển thị inline, còn lại buộc tải xuống
 * với content-type trung tính để trình duyệt không render HTML/SVG.
 */
export function s3ObjectHeadersFor(contentType: unknown, fileName: string) {
  if (isInlineSafeContentType(contentType)) {
    return { ContentType: normalizeMime(contentType) };
  }
  const safeName = String(fileName || 'file').replace(/["\\\r\n]/g, '');
  return {
    ContentType: 'application/octet-stream',
    ContentDisposition: `attachment; filename="${safeName}"`,
  };
}
