import { BadRequestException } from '@nestjs/common';
import { z } from 'zod';

/**
 * Loại tin nhắn client được gửi qua POST chat/conversations/:id/messages, kèm schema `meta` cho từng loại.
 * Trước đây server lưu nguyên `type`/`meta` client gửi → có thể giả mạo thẻ bài viết, thẻ hệ thống…
 *
 * Loại "hệ thống" (call-history, plan, bill, game, moment_reply, system) CHỈ server tạo,
 * qua MessageService.postSystemMessage.
 */
export const CLIENT_MESSAGE_TYPES = ['text', 'link', 'image', 'video', 'file', 'sticker', 'share_post'] as const;
export const SYSTEM_MESSAGE_TYPES = ['system', 'call-history', 'plan', 'bill', 'game', 'moment_reply'] as const;
export type ClientMessageType = (typeof CLIENT_MESSAGE_TYPES)[number];
export type SystemMessageType = (typeof SYSTEM_MESSAGE_TYPES)[number];

export const MAX_META_BYTES = 4096;
export const MAX_TEXT_LENGTH = 5000;

const dimension = z.number().int().min(0).max(20000).optional();

/** Schema meta theo loại; `.strip()` bỏ mọi khóa lạ (kể cả `system`, `replyTo` do client tự gửi). */
const META_SCHEMAS: Record<ClientMessageType, z.ZodTypeAny> = {
  text: z.object({}).strip(),
  link: z.object({}).strip(),
  image: z.object({ width: dimension, height: dimension }).strip(),
  video: z.object({ width: dimension, height: dimension, duration: z.number().min(0).max(86400).optional() }).strip(),
  file: z.object({}).strip(),
  // Token nhãn dán của app (vd. "emoji:smile", "icon:heart") hoặc 1 emoji.
  sticker: z.object({ sticker: z.string().min(1).max(64) }).strip(),
  // Server tự điền tác giả/nội dung/ảnh từ postId (xem MessageService) — không tin dữ liệu client.
  share_post: z.object({ postId: z.string().regex(/^[a-f0-9]{24}$/i, 'postId không hợp lệ') }).strip(),
};

const MEDIA_TYPES = new Set<ClientMessageType>(['image', 'video', 'file']);

/** URL media hợp lệ: http(s) tuyệt đối hoặc đường dẫn /uploads/ của chính backend. */
function isAllowedMediaUrl(url: string) {
  return /^https?:\/\/[^\s]+$/i.test(url) || /^\/?uploads\/[^\s]+$/i.test(url);
}

export type NormalizedClientMessage = {
  type: ClientMessageType;
  text: string | null;
  mediaUrl: string | null;
  fileName: string | null;
  mimeType: string | null;
  fileSize: number | null;
  meta: Record<string, unknown> | null;
};

/**
 * Kiểm tra và chuẩn hóa tin client gửi. Ném BadRequestException với thông báo tiếng Việt nếu không hợp lệ.
 * Loại `text` chỉ có URL được đổi thành `link` ở MessageService (giữ hành vi cũ).
 */
export function normalizeClientMessage(body: any): NormalizedClientMessage {
  const type = String(body?.type || 'text') as ClientMessageType;
  if ((SYSTEM_MESSAGE_TYPES as readonly string[]).includes(type)) {
    throw new BadRequestException('Loại tin nhắn này chỉ hệ thống mới tạo được');
  }
  if (!(CLIENT_MESSAGE_TYPES as readonly string[]).includes(type)) {
    throw new BadRequestException('Loại tin nhắn không hợp lệ');
  }

  const text = body?.text === undefined || body?.text === null ? null : String(body.text).trim();
  if (text && text.length > MAX_TEXT_LENGTH) {
    throw new BadRequestException(`Tin nhắn tối đa ${MAX_TEXT_LENGTH} ký tự`);
  }
  if ((type === 'text' || type === 'link') && !text) {
    throw new BadRequestException('Tin nhắn văn bản không được để trống');
  }

  const mediaUrl = body?.mediaUrl ? String(body.mediaUrl).trim() : null;
  if (MEDIA_TYPES.has(type)) {
    if (!mediaUrl) throw new BadRequestException('Thiếu tệp đính kèm');
    if (mediaUrl.length > 1000 || !isAllowedMediaUrl(mediaUrl)) throw new BadRequestException('Đường dẫn tệp không hợp lệ');
  }

  // Nhãn dán: app cũ gửi `sticker` ở body thay vì trong meta.
  const rawMeta = body?.meta && typeof body.meta === 'object' ? body.meta : type === 'sticker' && body?.sticker ? { sticker: body.sticker } : {};
  let serialized = '';
  try {
    serialized = JSON.stringify(rawMeta);
  } catch {
    throw new BadRequestException('Dữ liệu tin nhắn không hợp lệ');
  }
  if (Buffer.byteLength(serialized, 'utf8') > MAX_META_BYTES) {
    throw new BadRequestException('Dữ liệu đính kèm tin nhắn quá lớn');
  }
  const parsed = META_SCHEMAS[type].safeParse(rawMeta);
  if (!parsed.success) {
    throw new BadRequestException(parsed.error.issues[0]?.message || 'Dữ liệu tin nhắn không hợp lệ');
  }
  const meta = parsed.data as Record<string, unknown>;

  const fileSize = body?.fileSize === undefined || body?.fileSize === null || body?.fileSize === '' ? null : Number(body.fileSize);
  return {
    type,
    text: text || null,
    mediaUrl: MEDIA_TYPES.has(type) ? mediaUrl : null,
    fileName: MEDIA_TYPES.has(type) && body?.fileName ? String(body.fileName).slice(0, 255) : null,
    mimeType: MEDIA_TYPES.has(type) && body?.mimeType ? String(body.mimeType).slice(0, 120) : null,
    fileSize: MEDIA_TYPES.has(type) && Number.isFinite(fileSize) && (fileSize as number) >= 0 ? (fileSize as number) : null,
    meta: Object.keys(meta).length ? meta : null,
  };
}
