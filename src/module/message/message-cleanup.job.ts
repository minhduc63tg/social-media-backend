import { Injectable, Logger } from '@nestjs/common';
import { Cron, CronExpression } from '@nestjs/schedule';
import { InjectRepository } from '@nestjs/typeorm';
import { Repository } from 'typeorm';
import { Message } from './message.entity';
import { asMongo } from '../../common/database/mongo-query';
import { deleteStoredFile } from '../../common/storage/storage';
import { schedulerEnabled } from '../../common/utils/vn-time';

/** Giữ thêm 1 giờ sau khi hết hạn rồi mới xóa hẳn (tin hết hạn đã bị ẩn khi đọc). */
const GRACE_MS = 60 * 60 * 1000;
const BATCH = 500;

/**
 * Xóa hẳn tin nhắn tự hủy đã hết hạn (`expiresAt`, theo cài đặt hội thoại) và tệp đính kèm của chúng.
 * Trước đây tin hết hạn chỉ bị lọc khi đọc, dữ liệu và tệp vẫn nằm lại mãi.
 * Tệp chỉ bị xóa khi không còn tin nào khác dùng chung (tin chuyển tiếp giữ nguyên mediaUrl).
 */
@Injectable()
export class MessageCleanupJob {
  private readonly logger = new Logger(MessageCleanupJob.name);
  private running = false;

  constructor(@InjectRepository(Message, 'mongodb') private readonly messageRepository: Repository<Message>) {}

  @Cron(CronExpression.EVERY_30_MINUTES, { name: 'purge-expired-messages' })
  async handle() {
    if (!schedulerEnabled() || this.running) return;
    this.running = true;
    try {
      const removed = await this.purgeExpired();
      if (removed) this.logger.log(`Đã xóa ${removed} tin nhắn tự hủy hết hạn.`);
    } catch (error) {
      this.logger.warn(`Dọn tin hết hạn lỗi: ${error instanceof Error ? error.message : error}`);
    } finally {
      this.running = false;
    }
  }

  async purgeExpired(now = new Date()): Promise<number> {
    const repo = asMongo(this.messageRepository);
    const cutoff = new Date(now.getTime() - GRACE_MS);
    let total = 0;
    for (;;) {
      const rows = (await repo.find({
        where: { expiresAt: { $ne: null, $lt: cutoff } } as any,
        select: ['_id', 'mediaUrl', 'conversationId'] as any,
        take: BATCH,
      })) as any[];
      if (!rows.length) break;
      const ids = rows.map((r) => r._id);
      await repo.deleteMany({ _id: { $in: ids } } as any);
      total += rows.length;
      for (const row of rows) {
        if (!row.mediaUrl) continue;
        const stillUsed = await repo.count({ mediaUrl: row.mediaUrl } as any);
        if (!stillUsed) {
          await deleteStoredFile(row.mediaUrl, `uploads/messages/${row.conversationId}/`).catch(() => undefined);
        }
      }
      if (rows.length < BATCH) break;
    }
    return total;
  }
}
