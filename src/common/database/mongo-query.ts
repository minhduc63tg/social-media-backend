import type { MongoRepository, ObjectLiteral, Repository } from 'typeorm';

/**
 * Repository của kết nối 'mongodb' thực chất là MongoRepository; ép kiểu để dùng truy vấn Mongo
 * ($in, $or, $regex, count, updateMany...) thay vì tải cả collection rồi lọc trong JS.
 */
export const asMongo = <T extends ObjectLiteral>(repo: Repository<T>) => repo as unknown as MongoRepository<T>;

/** Tin chưa hết hạn tự xóa (expiresAt null/không có, hoặc ở tương lai). */
export const notExpiredFilter = (now = new Date()) => ({
  $or: [{ expiresAt: null }, { expiresAt: { $gt: now } }],
});

/** Escape chuỗi người dùng nhập trước khi đưa vào $regex. */
export const escapeRegex = (value: string) => String(value || '').replace(/[.*+?^${}()|[\]\\]/g, '\\$&');

/**
 * Tin mà người xem còn thấy trong một hội thoại: không bị họ "xóa phía mình",
 * và tạo sau mốc họ xóa lịch sử (nếu có).
 */
export function visibleMessagesFilter(conversation: any, viewerId: number) {
  const member = (conversation?.members || []).find((item: any) => Number(item.userId) === Number(viewerId));
  const clearedAt = member?.deletedHistoryAt ? new Date(member.deletedHistoryAt) : null;
  return {
    conversationId: String(conversation?._id),
    deletedForUserIds: { $ne: Number(viewerId) },
    ...(clearedAt && !Number.isNaN(clearedAt.getTime()) ? { createdAt: { $gt: clearedAt } } : {}),
  };
}
