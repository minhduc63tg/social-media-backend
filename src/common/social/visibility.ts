/**
 * Chế độ hiển thị bài viết:
 * - `public`: mọi người (kể cả khách, trang công khai, sitemap);
 * - `friends`: tác giả + bạn bè đã chấp nhận (không bao giờ vào API công khai/sitemap/socket toàn cục);
 * - `private`: chỉ tác giả.
 * Bài cũ không có trường visibility được coi là `public`.
 */
export const POST_VISIBILITIES = ['public', 'friends', 'private'] as const;
export type PostVisibility = (typeof POST_VISIBILITIES)[number];

export const NON_PUBLIC_VISIBILITIES: PostVisibility[] = ['private', 'friends'];

/** Điều kiện Mongo cho bài công khai (gồm cả bài cũ thiếu trường visibility). */
export const publicVisibilityFilter = () => ({ $nin: [...NON_PUBLIC_VISIBILITIES] });

export function isPublicVisibility(value: unknown): boolean {
  return !NON_PUBLIC_VISIBILITIES.includes(String(value || 'public') as PostVisibility);
}
