import { BadRequestException } from '@nestjs/common';
import { z } from 'zod';
import type { User } from './user.entity';
import { isAccountUsable } from '../../common/auth/account-status';
import { vnDayKey } from '../../common/utils/vn-time';

/**
 * Phần "link-in-bio" của hồ sơ (G1): giới thiệu, liên kết, màu chủ đề, đang nghe, nhận câu hỏi ẩn danh.
 * Đây là dữ liệu CÔNG KHAI (hiện trên /@username cho cả khách).
 */
export const PROFILE_THEMES = ['violet', 'sunset', 'ocean', 'forest', 'candy', 'midnight'] as const;
export type ProfileTheme = (typeof PROFILE_THEMES)[number];
export type ProfileLink = { title: string; url: string };

export const BIO_MAX = 160;
export const NOW_PLAYING_MAX = 80;
export const MAX_PROFILE_LINKS = 5;
/** Tuổi tối thiểu để nhận câu hỏi ẩn danh. */
export const ASK_MIN_AGE = 18;

/** Bỏ ký tự điều khiển và ký tự đảo chiều chữ (dùng để giả mạo tên miền/nội dung); gộp khoảng trắng thừa. */
export function cleanText(value: string, opts: { multiline?: boolean } = {}): string {
  const text = String(value || '')
    .replace(/\r\n?/g, '\n')
    .replace(/[\u0000-\u0009\u000B-\u001F\u007F\u200E\u200F\u202A-\u202E\u2066-\u2069]/g, ' ');
  return (opts.multiline ? text.replace(/[^\S\n]+/g, ' ').replace(/ ?\n ?/g, '\n').replace(/\n{3,}/g, '\n\n') : text.replace(/\s+/g, ' ')).trim();
}

/** Chỉ nhận http(s), có tên miền thật, không kèm user:pass@ (hay dùng để lừa đảo). Thiếu giao thức → thêm https://. */
export function normalizeProfileUrl(raw: string): string | null {
  const value = String(raw || '').trim();
  if (!value || value.length > 300) return null;
  const withProtocol = /^[a-z][a-z0-9+.-]*:/i.test(value) && !/^[\w.-]+\.[a-z]{2,}:\d+/i.test(value) ? value : `https://${value}`;
  try {
    const url = new URL(withProtocol);
    if (url.protocol !== 'https:' && url.protocol !== 'http:') return null;
    if (url.username || url.password) return null;
    if (!/^[a-z0-9-]+(\.[a-z0-9-]+)+$/i.test(url.hostname) || /^[\d.]+$/.test(url.hostname)) return null;
    const href = url.toString();
    return href.length <= 300 ? href : null;
  } catch {
    return null;
  }
}

const textOrNull = (max: number, label: string, multiline = false) =>
  z
    .union([z.string(), z.null()])
    .transform((v) => (v === null ? '' : cleanText(v, { multiline })))
    .refine((v) => v.length <= max, `${label} tối đa ${max} ký tự`)
    .transform((v) => v || null);

const linkSchema = z.object({ title: z.string().optional().default(''), url: z.string() }).transform((link, ctx) => {
  const url = normalizeProfileUrl(link.url);
  if (!url) {
    ctx.addIssue({ code: z.ZodIssueCode.custom, message: `Liên kết không hợp lệ: ${String(link.url).slice(0, 60)}` });
    return z.NEVER;
  }
  const title = cleanText(link.title).slice(0, 40) || new URL(url).hostname.replace(/^www\./, '').slice(0, 40);
  return { title, url };
});

const extrasSchema = z.object({
  bio: textOrNull(BIO_MAX, 'Giới thiệu', true).optional(),
  nowPlaying: textOrNull(NOW_PLAYING_MAX, 'Đang nghe').optional(),
  profileTheme: z.enum(PROFILE_THEMES, { errorMap: () => ({ message: 'Màu chủ đề không hợp lệ' }) }).nullable().optional(),
  profileLinks: z.array(linkSchema).max(MAX_PROFILE_LINKS, `Tối đa ${MAX_PROFILE_LINKS} liên kết`).nullable().optional(),
});

export type ProfileExtrasInput = z.infer<typeof extrasSchema>;

/** Kiểm tra phần link-in-bio client gửi; field không gửi thì không đổi. */
export function parseProfileExtras(body: any): ProfileExtrasInput {
  const result = extrasSchema.safeParse({
    bio: body?.bio,
    nowPlaying: body?.nowPlaying,
    profileTheme: body?.profileTheme,
    profileLinks: body?.profileLinks,
  });
  if (!result.success) throw new BadRequestException(result.error.issues[0]?.message || 'Dữ liệu hồ sơ không hợp lệ');
  return Object.fromEntries(Object.entries(result.data).filter(([, v]) => v !== undefined)) as ProfileExtrasInput;
}

/** Tuổi theo lịch Việt Nam; không có/không hợp lệ/ở tương lai → null. Cột `date` của MariaDB trả chuỗi "YYYY-MM-DD". */
export function ageFrom(dateOfBirth: Date | string | null | undefined, now = new Date()): number | null {
  if (!dateOfBirth) return null;
  const raw = dateOfBirth instanceof Date ? (Number.isNaN(dateOfBirth.getTime()) ? '' : vnDayKey(dateOfBirth)) : String(dateOfBirth).slice(0, 10);
  const match = /^(\d{4})-(\d{2})-(\d{2})$/.exec(raw);
  if (!match) return null;
  const today = vnDayKey(now);
  const age = Number(today.slice(0, 4)) - Number(match[1]) - (today.slice(5) < raw.slice(5) ? 1 : 0);
  return age >= 0 && age <= 120 ? age : null;
}

export type AskEligibility = 'ok' | 'missing_dob' | 'under_age';

export function askEligibility(user: Pick<User, 'dateOfBirth'> | null | undefined): AskEligibility {
  const age = ageFrom(user?.dateOfBirth);
  if (age === null) return 'missing_dob';
  return age >= ASK_MIN_AGE ? 'ok' : 'under_age';
}

/**
 * Có đang nhận câu hỏi ẩn danh không. Tính lại mỗi lần đọc (không chỉ dựa vào cờ đã lưu)
 * nên đổi ngày sinh thành dưới 18 tuổi là tắt ngay.
 */
export const acceptsQuestions = (user: User | null | undefined): boolean =>
  Boolean(user?.allowAnonymousQuestions) && askEligibility(user) === 'ok' && isAccountUsable(user);

const asTheme = (value: unknown): ProfileTheme => (PROFILE_THEMES.includes(value as ProfileTheme) ? (value as ProfileTheme) : 'violet');

/** Phần công khai thêm vào hồ sơ. Không bao giờ chứa ngày sinh hay lý do không nhận câu hỏi. */
export function publicProfileExtras(user: User | null | undefined) {
  return {
    bio: user?.bio || null,
    nowPlaying: user?.nowPlaying || null,
    profileTheme: asTheme(user?.profileTheme),
    // Kiểm tra lại khi đọc: dữ liệu cũ/sửa tay trong DB cũng không thành liên kết javascript:.
    profileLinks: (Array.isArray(user?.profileLinks) ? user!.profileLinks : [])
      .map((link) => ({ title: String(link?.title || ''), url: normalizeProfileUrl(String(link?.url || '')) }))
      .filter((link): link is ProfileLink => Boolean(link.url))
      .slice(0, MAX_PROFILE_LINKS),
    acceptsQuestions: acceptsQuestions(user),
  };
}
