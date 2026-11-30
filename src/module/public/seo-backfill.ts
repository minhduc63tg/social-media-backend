import { Injectable, Logger, OnApplicationBootstrap } from '@nestjs/common';
import { InjectRepository } from '@nestjs/typeorm';
import { Repository } from 'typeorm';
import { Post } from '../post/post.entity';
import { User } from '../user/user.entity';
import { UserService } from '../user/user.service';
import { asMongo } from '../../common/database/mongo-query';
import { extractHashtags, isLegacyGeneratedUsername, isValidUsernameFormat } from '../../common/utils/slugify';

/**
 * Backfill cho web/SEO (chạy lại an toàn, chỉ đụng bản ghi còn thiếu):
 * - bài viết chưa có `hashtags` → tách từ nội dung;
 * - user chưa có username, username kiểu cũ `xxx_<timestamp>` hoặc sai định dạng → sinh từ tên.
 * Tắt bằng SEO_BACKFILL=false.
 */
@Injectable()
export class SeoBackfill implements OnApplicationBootstrap {
  private readonly logger = new Logger(SeoBackfill.name);

  constructor(
    @InjectRepository(Post, 'mongodb') private readonly postsRepository: Repository<Post>,
    @InjectRepository(User, 'mariadb') private readonly usersRepository: Repository<User>,
    private readonly userService: UserService,
  ) {}

  async onApplicationBootstrap() {
    if (String(process.env.SEO_BACKFILL || '').toLowerCase() === 'false') return;
    try {
      await this.backfillHashtags();
      await this.backfillUsernames();
    } catch (error) {
      this.logger.warn(`Backfill SEO lỗi: ${error instanceof Error ? error.message : error}`);
    }
  }

  async backfillHashtags() {
    const repo = asMongo(this.postsRepository);
    const rows = (await repo.find({ where: { hashtags: { $exists: false } } as any, select: ['_id', 'content'] as any })) as any[];
    for (const row of rows) {
      await repo.updateOne({ _id: row._id }, { $set: { hashtags: extractHashtags(row.content || '') } });
    }
    if (rows.length) this.logger.log(`Đã tách hashtag cho ${rows.length} bài viết.`);
    return rows.length;
  }

  async backfillUsernames() {
    // Ứng viên: chưa có username, có "_" (kiểu cũ xxx_<timestamp>), có ký tự ngoài [a-z0-9._] hoặc chữ hoa.
    const candidates = await this.usersRepository
      .createQueryBuilder('u')
      .select(['u.userId', 'u.username', 'u.displayName', 'u.email'])
      .where('u.username IS NULL')
      .orWhere("u.username LIKE '%\\_%'")
      .orWhere("NOT (u.username REGEXP BINARY '^[a-z0-9._]{3,30}$')")
      .getMany();

    let changed = 0;
    for (const user of candidates) {
      const current = String(user.username || '');
      const lower = current.toLowerCase();
      let next: string | null = null;
      if (current && !isLegacyGeneratedUsername(current) && isValidUsernameFormat(lower)) {
        // Hợp lệ, chỉ khác chữ hoa → hạ chữ (nếu không đụng người khác).
        if (lower !== current && (await this.userService.isUsernameAvailable(lower, user.userId))) next = lower;
      } else {
        next = await this.userService.generateUniqueUsername(user.displayName || user.email || 'user', user.userId);
      }
      if (next && next !== current) {
        await this.usersRepository.update({ userId: user.userId }, { username: next });
        changed++;
      }
    }
    if (changed) this.logger.log(`Đã chuẩn hóa username cho ${changed} tài khoản.`);
    return changed;
  }
}
