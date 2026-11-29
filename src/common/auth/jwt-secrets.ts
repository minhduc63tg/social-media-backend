import { Logger } from '@nestjs/common';

const DEV_ACCESS_SECRET = 'dev-only-access-secret-change-me';
const DEV_REFRESH_SECRET = 'dev-only-refresh-secret-change-me';
const logger = new Logger('JwtSecrets');
let warned = false;

const isProduction = () => process.env.NODE_ENV === 'production';

function readSecret(key: 'JWT_ACCESS_SECRET' | 'JWT_REFRESH_SECRET', devFallback: string) {
  const value = String(process.env[key] || '').trim();
  if (value) return value;
  if (isProduction()) {
    throw new Error(`${key} is required when NODE_ENV=production`);
  }
  if (!warned) {
    warned = true;
    logger.warn('JWT_ACCESS_SECRET/JWT_REFRESH_SECRET chưa cấu hình — đang dùng secret mặc định chỉ dành cho môi trường dev.');
  }
  return devFallback;
}

export const getAccessTokenSecret = () => readSecret('JWT_ACCESS_SECRET', DEV_ACCESS_SECRET);
export const getRefreshTokenSecret = () => readSecret('JWT_REFRESH_SECRET', DEV_REFRESH_SECRET);

/** Gọi khi khởi động để production dừng ngay nếu thiếu secret hoặc hai secret trùng nhau. */
export function assertJwtSecretsConfigured() {
  const access = getAccessTokenSecret();
  const refresh = getRefreshTokenSecret();
  if (isProduction() && access === refresh) {
    throw new Error('JWT_ACCESS_SECRET và JWT_REFRESH_SECRET phải khác nhau');
  }
}
