import { Logger } from '@nestjs/common';

const logger = new Logger('WebRevalidate');

/**
 * Báo cho web (Next.js) làm mới trang ISR ngay khi bài viết/hồ sơ đổi, thay vì chờ hết 60s.
 * Chỉ chạy khi có `WEB_URL` và `REVALIDATE_SECRET`; lỗi mạng không ảnh hưởng request chính.
 */
export function notifyWebRevalidate(payload: { postId?: string; questionId?: string; authorId?: number; username?: string | null }) {
  const webUrl = String(process.env.WEB_URL || '').trim().replace(/\/+$/, '');
  const secret = String(process.env.REVALIDATE_SECRET || '').trim();
  if (!webUrl || !secret) return;

  void fetch(`${webUrl}/api/revalidate`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', 'x-revalidate-secret': secret },
    body: JSON.stringify(payload),
    signal: AbortSignal.timeout(3000),
  }).catch((error) => {
    logger.debug(`Không gọi được revalidate: ${error instanceof Error ? error.message : error}`);
  });
}
