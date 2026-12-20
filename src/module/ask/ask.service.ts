import { BadRequestException, ForbiddenException, HttpException, HttpStatus, Injectable, NotFoundException } from '@nestjs/common';
import { InjectRepository } from '@nestjs/typeorm';
import { createHmac } from 'crypto';
import { ObjectId } from 'mongodb';
import { Repository } from 'typeorm';

import { getAccessTokenSecret } from '../../common/auth/jwt-secrets';
import { asMongo } from '../../common/database/mongo-query';
import { UserStatus } from '../../common/enum/user-status.enum';
import { clientIp } from '../../common/rate-limit/rate-limit';
import { notifyWebRevalidate } from '../../common/utils/web-revalidate';
import { AiTasksService } from '../ai/ai-tasks.service';
import { FriendshipService } from '../friendship/friendship.service';
import { NotificationService } from '../notification/notification.service';
import { PublicService } from '../public/public.service';
import { ReportService } from '../report/report.service';
import { acceptsQuestions, cleanText, publicProfileExtras } from '../user/profile-extras';
import { User } from '../user/user.entity';
import { UserService } from '../user/user.service';
import { AnonQuestion, type QuestionStatus } from './anon-question.entity';
import { AskBlock } from './ask-block.entity';

export const QUESTION_MAX = 300;
export const ANSWER_MAX = 500;
const PER_SENDER_PER_HOUR = 5;
const PER_OWNER_PER_DAY = 50;
const PAGE_SIZE = 20;
const INBOX_STATUSES: QuestionStatus[] = ['pending', 'answered', 'hidden'];

/** Người gửi: HMAC(IP + trình duyệt). Đổi JWT_ACCESS_SECRET thì các khóa cũ hết tác dụng. */
export function senderKeyOf(request: any): string {
  const userAgent = String(request?.headers?.['user-agent'] || '').slice(0, 300);
  return createHmac('sha256', getAccessTokenSecret()).update(`ask:${clientIp(request)}|${userAgent}`).digest('hex').slice(0, 40);
}

export type QuestionSender = { key: string; userId: number | null };

const pageOf = (value: unknown) => Math.max(Math.floor(Number(value) || 1), 1);
const rateLimitEnabled = () => String(process.env.RATE_LIMIT_ENABLED || '').toLowerCase() !== 'false';
const tooMany = (message: string) => new HttpException({ statusCode: HttpStatus.TOO_MANY_REQUESTS, message }, HttpStatus.TOO_MANY_REQUESTS);
/** Khớp người gửi theo thiết bị, và theo tài khoản nếu đã đăng nhập. */
const senderMatch = (sender: QuestionSender) => [{ senderKey: sender.key }, ...(sender.userId ? [{ senderUserId: sender.userId }] : [])];

@Injectable()
export class AskService {
  constructor(
    @InjectRepository(AnonQuestion, 'mongodb') private readonly questions: Repository<AnonQuestion>,
    @InjectRepository(AskBlock, 'mongodb') private readonly blocks: Repository<AskBlock>,
    private readonly userService: UserService,
    private readonly publicService: PublicService,
    private readonly friendshipService: FriendshipService,
    private readonly notificationService: NotificationService,
    private readonly aiTasks: AiTasksService,
    private readonly reportService: ReportService,
  ) {}

  // ── Công khai ─────────────────────────────────────────────────────────────

  /**
   * Khách hoặc người đã đăng nhập gửi câu hỏi. Câu bị bộ lọc giữ lại vẫn trả lời "Đã gửi"
   * như bình thường, để người gửi không dò được bộ lọc.
   */
  async send(username: string, rawText: unknown, sender: QuestionSender) {
    const owner = await this.publicService.findVisibleUserByUsername(username);
    if (sender.userId && sender.userId === Number(owner.userId)) throw new BadRequestException('Bạn không thể tự gửi câu hỏi cho mình');
    if (!acceptsQuestions(owner)) throw new ForbiddenException('Người này chưa bật nhận câu hỏi ẩn danh');

    const text = this.requireText(rawText, QUESTION_MAX, 'Câu hỏi');
    await this.assertSenderAllowed(owner, sender);
    if (rateLimitEnabled()) await this.assertWithinLimits(owner, sender);

    const moderation = await this.aiTasks.moderate(text);
    const now = new Date();
    const saved = await this.questions.save(
      this.questions.create({
        toUserId: Number(owner.userId),
        text,
        senderUserId: sender.userId,
        senderKey: sender.key,
        status: moderation.flagged ? 'hidden' : 'pending',
        moderation,
        moderatedByStaff: false,
        answer: null,
        answeredAt: null,
        createdAt: now,
        updatedAt: now,
      }),
    );
    if (!moderation.flagged) {
      await this.notificationService.createNotification({
        userId: Number(owner.userId),
        type: 'ask_question',
        title: 'Bạn có câu hỏi ẩn danh mới',
        body: text.length > 100 ? `${text.slice(0, 99)}…` : text,
        meta: { questionId: String(saved._id) },
      });
    }
    return { message: 'Đã gửi câu hỏi ẩn danh' };
  }

  async listAnswers(username: string, page?: unknown, limit?: unknown) {
    const owner = await this.publicService.findVisibleUserByUsername(username);
    const size = Math.min(Math.max(Math.floor(Number(limit) || 10), 1), 30);
    const current = pageOf(page);
    const where = { toUserId: Number(owner.userId), status: 'answered' } as any;
    const repo = asMongo(this.questions);
    const [rows, total] = await Promise.all([
      repo.find({ where, order: { answeredAt: 'DESC' }, skip: (current - 1) * size, take: size }),
      repo.count(where),
    ]);
    return {
      answers: rows.map((row) => this.toPublicAnswer(row)),
      isIndexable: this.isIndexable(owner),
      page: current,
      limit: size,
      total,
      totalPages: Math.max(1, Math.ceil(total / size)),
    };
  }

  async getAnswer(username: string, id: string) {
    const owner = await this.publicService.findVisibleUserByUsername(username);
    const row = await this.findById(id);
    if (!row || Number(row.toUserId) !== Number(owner.userId) || row.status !== 'answered') throw new NotFoundException('Không tìm thấy câu trả lời');
    return {
      answer: this.toPublicAnswer(row),
      isIndexable: this.isIndexable(owner),
      author: { ...this.publicService.toPublicAuthor(owner), ...publicProfileExtras(owner) },
    };
  }

  // ── Hộp thư của chủ ───────────────────────────────────────────────────────

  async inbox(ownerId: number, status?: string, page?: unknown) {
    const wanted = INBOX_STATUSES.includes(status as QuestionStatus) ? (status as QuestionStatus) : 'pending';
    const current = pageOf(page);
    const repo = asMongo(this.questions);
    const where = (s: QuestionStatus) => ({ toUserId: ownerId, status: s }) as any;
    const [rows, counts] = await Promise.all([
      repo.find({
        where: where(wanted),
        order: wanted === 'answered' ? { answeredAt: 'DESC' } : { createdAt: 'DESC' },
        skip: (current - 1) * PAGE_SIZE,
        take: PAGE_SIZE,
      }),
      Promise.all(INBOX_STATUSES.map((s) => repo.count(where(s)))),
    ]);
    const total = counts[INBOX_STATUSES.indexOf(wanted)];
    return {
      questions: rows.map((row) => this.toInboxItem(row)),
      counts: Object.fromEntries(INBOX_STATUSES.map((s, i) => [s, counts[i]])),
      page: current,
      total,
      totalPages: Math.max(1, Math.ceil(total / PAGE_SIZE)),
    };
  }

  /** Trả lời (hoặc sửa câu trả lời), ẩn, hoặc bỏ ẩn một câu hỏi. */
  async update(ownerId: number, id: string, body: { answer?: unknown; status?: unknown }) {
    const row = await this.findOwned(ownerId, id);
    const wasPublic = row.status === 'answered';

    if (body?.answer !== undefined) {
      if (row.status === 'hidden') throw new BadRequestException('Hãy bỏ ẩn câu hỏi trước khi trả lời');
      const owner = await this.userService.findOne(ownerId);
      if (owner?.status === UserStatus.RESTRICTED) throw new ForbiddenException('Tài khoản đang bị hạn chế nên không thể đăng câu trả lời');
      row.answer = this.requireText(body.answer, ANSWER_MAX, 'Câu trả lời');
      row.answeredAt = row.answeredAt || new Date();
      row.status = 'answered';
    } else if (body?.status === 'hidden') {
      row.status = 'hidden';
    } else if (body?.status === 'pending') {
      if (row.status === 'hidden') this.assertRestorable(row);
      // Câu đã trả lời rồi bị ẩn → bỏ ẩn thì hiện lại câu trả lời.
      row.status = row.answer ? 'answered' : 'pending';
    } else {
      throw new BadRequestException('Không có thay đổi hợp lệ');
    }

    row.updatedAt = new Date();
    await this.questions.save(row);
    if (wasPublic || row.status === 'answered') await this.revalidate(ownerId, id);
    return { question: this.toInboxItem(row) };
  }

  async remove(ownerId: number, id: string) {
    const row = await this.findOwned(ownerId, id);
    // Xóa mềm: vẫn tính vào giới hạn tần suất và giữ cho báo cáo đang xử lý.
    await this.close(row, 'deleted');
    return { message: 'Đã xóa câu hỏi' };
  }

  /** Chặn người gửi của một câu hỏi. Không cho biết người đó đã bị chặn từ câu khác hay chưa. */
  async blockSender(ownerId: number, id: string) {
    const row = await this.findOwned(ownerId, id);
    const questionId = String(row._id);
    const existing = await this.blocks.findOne({ where: { ownerId, questionId } as any });
    if (!existing) {
      await this.blocks.save(
        this.blocks.create({
          ownerId,
          questionId,
          excerpt: row.text.slice(0, 80),
          senderKey: row.senderKey,
          senderUserId: row.senderUserId ?? null,
          createdAt: new Date(),
        }),
      );
    }
    if (row.status === 'pending') await this.close(row, 'hidden');
    return { message: 'Đã chặn người gửi câu hỏi này' };
  }

  async listBlocked(ownerId: number) {
    const rows = await this.blocks.find({ where: { ownerId } as any, order: { createdAt: 'DESC' }, take: 200 });
    return { blocked: rows.map((row) => ({ id: String(row._id), excerpt: row.excerpt, createdAt: row.createdAt })) };
  }

  async unblock(ownerId: number, blockId: string) {
    if (ObjectId.isValid(blockId)) await asMongo(this.blocks).deleteOne({ _id: new ObjectId(blockId), ownerId });
    return { message: 'Đã bỏ chặn' };
  }

  /** Báo cáo câu hỏi vào hàng kiểm duyệt (W7) và ẩn khỏi hộp thư. */
  async report(ownerId: number, id: string, body: { reason?: unknown; details?: unknown }) {
    const row = await this.findOwned(ownerId, id);
    await this.reportService.submitReport(ownerId, {
      targetType: 'question',
      targetId: String(row._id),
      reason: cleanText(String(body?.reason || 'Quấy rối')).slice(0, 120),
      details: cleanText(String(body?.details || ''), { multiline: true }).slice(0, 500) || undefined,
    });
    await this.close(row, 'hidden');
    return { message: 'Đã gửi báo cáo cho kiểm duyệt viên' };
  }

  // ── Nội bộ ────────────────────────────────────────────────────────────────

  /** Đưa câu hỏi ra khỏi hộp thư/trang công khai. */
  private async close(row: AnonQuestion, status: 'hidden' | 'deleted') {
    const wasPublic = row.status === 'answered';
    row.status = status;
    row.updatedAt = new Date();
    await this.questions.save(row);
    if (wasPublic) await this.revalidate(Number(row.toUserId), String(row._id));
  }

  private requireText(raw: unknown, max: number, label: string) {
    if (typeof raw !== 'string') throw new BadRequestException(`${label} không hợp lệ`);
    const text = cleanText(raw, { multiline: true });
    if (text.length < 2) throw new BadRequestException(`${label} quá ngắn`);
    if (text.length > max) throw new BadRequestException(`${label} tối đa ${max} ký tự`);
    return text;
  }

  private async assertSenderAllowed(owner: User, sender: QuestionSender) {
    const denied = () => new ForbiddenException('Bạn không thể gửi câu hỏi cho người này');
    const ownerId = Number(owner.userId);
    if (await asMongo(this.blocks).findOne({ where: { ownerId, $or: senderMatch(sender) } as any })) throw denied();
    if (!sender.userId) return;
    if (await this.friendshipService.isBlockedBetween(ownerId, sender.userId)) throw denied();
    const account = await this.userService.findOne(sender.userId);
    if (account?.status === UserStatus.RESTRICTED) throw new ForbiddenException('Tài khoản đang bị hạn chế nên không thể gửi câu hỏi');
  }

  /** Đếm trong DB (không phải bộ nhớ) nên khởi động lại backend không đặt lại giới hạn ngày. */
  private async assertWithinLimits(owner: User, sender: QuestionSender) {
    const repo = asMongo(this.questions);
    const since = (ms: number) => ({ $gte: new Date(Date.now() - ms) });
    // Đã đăng nhập → tính theo tài khoản: mã thiết bị (IP + trình duyệt) trùng nhau giữa nhiều người
    // dùng chung wifi, nhất là trên app mobile. Khách thì chỉ có mã thiết bị để dựa vào.
    const identity = sender.userId ? { senderUserId: sender.userId } : { senderKey: sender.key, senderUserId: null };
    const [bySender, byOwner] = await Promise.all([
      repo.count({ ...identity, createdAt: since(3600_000) } as any),
      repo.count({ toUserId: Number(owner.userId), createdAt: since(24 * 3600_000) } as any),
    ]);
    if (bySender >= PER_SENDER_PER_HOUR) throw tooMany(`Bạn chỉ gửi được ${PER_SENDER_PER_HOUR} câu hỏi mỗi giờ. Vui lòng thử lại sau.`);
    if (byOwner >= PER_OWNER_PER_DAY) throw tooMany('Hộp thư của người này hôm nay đã đầy. Hãy quay lại vào ngày mai nhé.');
  }

  private assertRestorable(row: AnonQuestion) {
    if (row.moderatedByStaff) throw new ForbiddenException('Câu hỏi này đã bị kiểm duyệt viên ẩn');
    if (row.moderation?.severity === 'high') throw new ForbiddenException('Câu hỏi này vi phạm nghiêm trọng tiêu chuẩn cộng đồng nên không thể bỏ ẩn');
  }

  private async findById(id: string) {
    if (!ObjectId.isValid(id)) return null;
    return asMongo(this.questions).findOne({ where: { _id: new ObjectId(id) } as any });
  }

  private async findOwned(ownerId: number, id: string) {
    const row = await this.findById(id);
    if (!row || Number(row.toUserId) !== Number(ownerId) || row.status === 'deleted') throw new NotFoundException('Không tìm thấy câu hỏi');
    return row;
  }

  private isIndexable(owner: User) {
    return this.publicService.toPublicAuthor(owner).allowSearchIndexing && acceptsQuestions(owner);
  }

  private toPublicAnswer(row: AnonQuestion) {
    return { id: String(row._id), text: row.text, answer: row.answer || '', answeredAt: row.answeredAt };
  }

  /** Liệt kê rõ từng field: senderUserId/senderKey không được lọt ra client. */
  private toInboxItem(row: AnonQuestion) {
    const filtered = Boolean(row.moderation?.flagged);
    return {
      id: String(row._id),
      text: row.text,
      status: row.status,
      answer: row.answer || null,
      answeredAt: row.answeredAt || null,
      createdAt: row.createdAt,
      /** Bị bộ lọc tự động giữ lại (khác với chủ tự ẩn). */
      filtered,
      filterReason: filtered ? row.moderation?.reason || null : null,
      canRestore: row.status === 'hidden' && !row.moderatedByStaff && row.moderation?.severity !== 'high',
    };
  }

  private async revalidate(ownerId: number, questionId: string) {
    const owner = await this.userService.findOne(ownerId);
    notifyWebRevalidate({ questionId, authorId: ownerId, username: owner?.username || null });
  }
}
