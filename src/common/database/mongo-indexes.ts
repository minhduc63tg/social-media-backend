import { Injectable, Logger, OnApplicationBootstrap } from '@nestjs/common';
import { InjectDataSource } from '@nestjs/typeorm';
import type { IndexDescription } from 'mongodb';
import { DataSource, EntityTarget, ObjectLiteral } from 'typeorm';
import { Message } from '../../module/message/message.entity';
import { Conversation } from '../../module/conversation/conversation.entity';
import { Notification } from '../../module/notification/notification.entity';
import { CallLog } from '../../module/call/call-log.entity';
import { Comment } from '../../module/comment/comment.entity';
import { Post } from '../../module/post/post.entity';
import { AiMessage } from '../../module/ai/ai-message.entity';

/** Index cho các truy vấn thường dùng; createIndexes bỏ qua index đã tồn tại nên chạy lại an toàn. */
const INDEXES: Array<[EntityTarget<ObjectLiteral>, IndexDescription[]]> = [
  [Message, [
    { key: { conversationId: 1, createdAt: -1 }, name: 'conversation_createdAt' },
    { key: { mediaUrl: 1 }, name: 'mediaUrl', sparse: true },
  ]],
  [Conversation, [{ key: { 'members.userId': 1 }, name: 'members_userId' }]],
  [Notification, [{ key: { userId: 1, createdAt: -1 }, name: 'user_createdAt' }]],
  [CallLog, [
    { key: { participantIds: 1, createdAt: -1 }, name: 'participant_createdAt' },
    { key: { conversationId: 1, createdAt: -1 }, name: 'conversation_createdAt' },
  ]],
  [Comment, [{ key: { postId: 1, createdAt: 1 }, name: 'post_createdAt' }]],
  [Post, [
    { key: { status: 1, createdAt: -1 }, name: 'status_createdAt' },
    { key: { authorId: 1, createdAt: -1 }, name: 'author_createdAt' },
    { key: { mediaUrl: 1 }, name: 'mediaUrl', sparse: true },
    // Trang hashtag + trending của web (W0).
    { key: { hashtags: 1, createdAt: -1 }, name: 'hashtags_createdAt' },
  ]],
  [AiMessage, [{ key: { userId: 1, createdAt: -1 }, name: 'user_createdAt' }]],
];

@Injectable()
export class MongoIndexes implements OnApplicationBootstrap {
  private readonly logger = new Logger(MongoIndexes.name);

  constructor(@InjectDataSource('mongodb') private readonly dataSource: DataSource) {}

  async onApplicationBootstrap() {
    for (const [entity, specs] of INDEXES) {
      try {
        await this.dataSource.getMongoRepository(entity).createCollectionIndexes(specs);
      } catch (error) {
        // Không chặn khởi động nếu tạo index lỗi (ví dụ trùng tên khác định nghĩa).
        this.logger.warn(`Không tạo được index cho ${String((entity as any).name || entity)}: ${error instanceof Error ? error.message : error}`);
      }
    }
  }
}
