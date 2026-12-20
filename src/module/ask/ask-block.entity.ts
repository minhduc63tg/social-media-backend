import { Column, Entity, ObjectId, ObjectIdColumn } from 'typeorm';

/**
 * Người gửi ẩn danh bị chặn. Mỗi câu hỏi bị chặn là một dòng riêng (kể cả khi cùng người gửi),
 * để chủ hộp thư không suy ra được hai câu hỏi là của cùng một người.
 */
@Entity('ask_block')
export class AskBlock {
  @ObjectIdColumn()
  _id: ObjectId;

  @Column()
  ownerId: number;

  @Column()
  questionId: string;

  /** Trích câu hỏi để chủ nhận ra khi bỏ chặn. */
  @Column()
  excerpt: string;

  @Column()
  senderKey: string;

  @Column({ nullable: true })
  senderUserId: number | null;

  @Column()
  createdAt: Date;
}
