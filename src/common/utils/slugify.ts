/**
 * Tiện ích chuỗi dùng cho URL thân thiện SEO (slug bài viết), hashtag và username.
 * Đồng bộ với bản web: ChatRealTime-Web/src/shared/slugify.ts.
 */

/** Bỏ dấu tiếng Việt (và dấu kết hợp Unicode nói chung); `đ/Đ` → `d/D`. */
export function removeVietnameseTones(input: string): string {
  return String(input || '')
    .normalize('NFD')
    .replace(/[̀-ͯ]/g, '')
    .replace(/đ/g, 'd')
    .replace(/Đ/g, 'D');
}

/**
 * Slug từ ~`maxWords` từ đầu của nội dung: chữ thường, không dấu, nối bằng `-`.
 * Bỏ hashtag/URL/@mention để slug dễ đọc. Rỗng thì trả `''` (URL chỉ còn id).
 */
export function slugify(input: string, maxWords = 8): string {
  const cleaned = removeVietnameseTones(String(input || ''))
    .replace(/https?:\/\/\S+/gi, ' ')
    .replace(/[#@]/g, ' ')
    .toLowerCase()
    .replace(/[^a-z0-9\s-]/g, ' ')
    .trim();
  const words = cleaned.split(/[\s-]+/).filter(Boolean).slice(0, Math.max(1, maxWords));
  return words.join('-').slice(0, 80).replace(/-+$/g, '');
}

/** Đoạn URL của bài viết: `<id>-<slug>` (hoặc chỉ `<id>` nếu không có slug). */
export function postPathSegment(id: string, content: string): string {
  const slug = slugify(content);
  return slug ? `${id}-${slug}` : String(id);
}

/**
 * Tách hashtag từ nội dung: `#Du_lịch` → `du_lich`. Chuẩn hóa chữ thường, bỏ dấu,
 * chỉ giữ `[a-z0-9_]`, dài 2–50 ký tự, không trùng, tối đa 30 tag.
 */
export function extractHashtags(content: string): string[] {
  const text = String(content || '');
  const found = new Set<string>();
  // Ký tự trước # phải là đầu chuỗi hoặc khoảng trắng/dấu câu (tránh bắt "abc#def" hoặc URL có #).
  const pattern = /(^|[\s(\[{,.;:!?"'])#([\p{L}\p{N}_]{2,60})/gu;
  let match: RegExpExecArray | null;
  while ((match = pattern.exec(text)) !== null) {
    const tag = normalizeHashtag(match[2]);
    if (tag) found.add(tag);
    if (found.size >= 30) break;
  }
  return Array.from(found);
}

/** Chuẩn hóa một hashtag (có hoặc không có `#`); không hợp lệ trả `''`. */
export function normalizeHashtag(raw: string): string {
  const tag = removeVietnameseTones(String(raw || '').replace(/^#+/, ''))
    .toLowerCase()
    .replace(/[^a-z0-9_]/g, '');
  if (tag.length < 2 || tag.length > 50) return '';
  if (/^\d+$/.test(tag)) return ''; // "#1", "#2024" thường là số thứ tự, không phải chủ đề
  return tag;
}

export const USERNAME_MIN = 3;
export const USERNAME_MAX = 30;
export const USERNAME_PATTERN = /^[a-z0-9._]{3,30}$/;

/** Tên dành riêng: trùng route của web hoặc dễ gây nhầm lẫn. */
export const RESERVED_USERNAMES = new Set([
  'admin', 'administrator', 'moderator', 'mod', 'root', 'system', 'support', 'help',
  'api', 'auth', 'login', 'logout', 'register', 'signup', 'settings', 'messages', 'friends',
  'notifications', 'explore', 'hashtag', 'search', 'about', 'privacy', 'terms', 'zchat',
  'home', 'feed', 'p', 'u', 'ai', 'me', 'null', 'undefined',
]);

/** Định dạng hợp lệ: `[a-z0-9._]{3,30}`, không bắt đầu/kết thúc bằng dấu chấm, không có `..`. */
export function isValidUsernameFormat(username: string): boolean {
  const value = String(username || '');
  if (!USERNAME_PATTERN.test(value)) return false;
  if (value.startsWith('.') || value.endsWith('.') || value.includes('..')) return false;
  return true;
}

/** Username do hệ thống tự sinh kiểu cũ (`user_<timestamp>`, `abc_<timestamp>`) → nên đổi. */
export function isLegacyGeneratedUsername(username: string | null | undefined): boolean {
  const value = String(username || '');
  return !value || /_\d{12,}$/.test(value);
}

/** Chuẩn hóa chuỗi người dùng nhập thành ứng viên username (chưa kiểm tra trùng). */
export function normalizeUsernameInput(raw: string): string {
  return removeVietnameseTones(String(raw || '').trim().replace(/^@+/, ''))
    .toLowerCase()
    .replace(/\s+/g, '.')
    .replace(/[^a-z0-9._]/g, '')
    .replace(/\.{2,}/g, '.')
    .replace(/^\.+|\.+$/g, '')
    .slice(0, USERNAME_MAX);
}

/** Gốc username từ tên hiển thị/email: "Nguyễn Văn A" → "nguyenvana". Luôn trả chuỗi ≥ 3 ký tự. */
export function usernameBaseFrom(source: string): string {
  const base = removeVietnameseTones(String(source || '').split('@')[0])
    .toLowerCase()
    .replace(/[^a-z0-9]/g, '')
    .slice(0, USERNAME_MAX - 4);
  if (base.length >= USERNAME_MIN && !RESERVED_USERNAMES.has(base)) return base;
  return `user${base}`.slice(0, USERNAME_MAX - 4).padEnd(USERNAME_MIN, '0');
}
