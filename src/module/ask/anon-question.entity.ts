import { Column, Entity, ObjectId, ObjectIdColumn } from 'typeorm';
import type { ModerationResult } from '../ai/ai-tasks.service';

/** pending: chờ trả lời · answered: đã trả lời (công khai) · hidden: bị lọc hoặc chủ ẩn · deleted: đã xóa. */
export type QuestionStatus = 'pending' | 'answered' | 'hidden' | 'deleted';

/**
 * Câu hỏi ẩn danh (G1). `senderUserId` và `senderKey` KHÔNG BAO GIỜ được trả cho người nhận:
 * chỉ dùng để giới hạn tần suất, chặn người gửi và xử lý báo cáo.
 */
@Entity('anon_question')
export class AnonQuestion {
  @ObjectIdColumn()
  _id: ObjectId;

  @Column()
  toUserId: number;

  @Column()
  text: string;

  @Column({ nullable: true })
  senderUserId: number | null;

  /** HMAC(IP + trình duyệt) — không lưu IP thô. */
  @Column()
  senderKey: string;

  @Column()
  status: QuestionStatus;

  @Column({ nullable: true })
  moderation: ModerationResult | null;

  /** Kiểm duyệt viên đã gỡ/ẩn → chủ không tự khôi phục được. */
  @Column({ nullable: true })
  moderatedByStaff: boolean;

  @Column({ nullable: true })
  answer: string | null;

  @Column({ nullable: true })
  answeredAt: Date | null;

  @Column()
  createdAt: Date;

  @Column()
  updatedAt: Date;
}
