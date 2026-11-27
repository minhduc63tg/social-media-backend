import * as path from 'path';

/**
 * Chuẩn hóa media URL (S3 key đã trích hoặc đường dẫn local `/uploads/...`) thành key dạng
 * `uploads/...` để so prefix. Trả về null nếu có `..` hoặc không thuộc thư mục uploads.
 */
export function toUploadKey(fileUrl: string | null | undefined, s3Key: string | null): string | null {
  const raw = s3Key ?? (String(fileUrl || '').startsWith('/uploads/') ? String(fileUrl).split(/[?#]/)[0].replace(/^\/+/, '') : null);
  if (!raw) return null;
  let decoded: string;
  try {
    decoded = decodeURIComponent(raw);
  } catch {
    return null;
  }
  if (decoded.includes('\\') || decoded.split('/').some((part) => part === '..' || part === '.')) return null;
  const normalized = path.posix.normalize(decoded);
  return normalized.startsWith('uploads/') ? normalized : null;
}

/** true nếu key nằm dưới prefix (ví dụ `uploads/posts/7/`). */
export function isUploadKeyUnder(key: string | null, prefix: string): boolean {
  if (!key) return false;
  const normalizedPrefix = prefix.endsWith('/') ? prefix : `${prefix}/`;
  return key.startsWith(normalizedPrefix) && key.length > normalizedPrefix.length;
}

/** Đường dẫn tuyệt đối an toàn cho key local; null nếu thoát ra ngoài thư mục uploads. */
export function resolveLocalUploadPath(key: string): string | null {
  const root = path.resolve(process.cwd(), 'uploads');
  const resolved = path.resolve(process.cwd(), key);
  return resolved.startsWith(root + path.sep) ? resolved : null;
}
