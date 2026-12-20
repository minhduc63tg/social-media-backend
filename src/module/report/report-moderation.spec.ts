import { ForbiddenException } from '@nestjs/common';
import { ReportService } from './report.service';
import { UserRole } from '../../common/enum/user-role.enum';
import { UserStatus } from '../../common/enum/user-status.enum';

/** Repository giả: findOne trả user theo id, save trả lại entity. */
function createService(users: Record<number, any>, extra: { post?: any; report?: any; comment?: any } = {}) {
  const userRepository: any = {
    findOne: jest.fn(async ({ where: { userId } }: any) => (users[userId] ? { ...users[userId] } : null)),
    save: jest.fn(async (entity: any) => entity),
    find: jest.fn(async () => Object.values(users)),
  };
  const auditLogRepository: any = { save: jest.fn(), create: (x: any) => x };
  const notificationRepository: any = { save: jest.fn(async (x: any) => ({ ...x, _id: 'n1' })), create: (x: any) => x };
  const refreshTokenRepository: any = { delete: jest.fn(async () => undefined) };
  const postRepository: any = { findOne: jest.fn(async () => (extra.post ? { ...extra.post } : null)), save: jest.fn(async (x: any) => x) };
  const commentRepository: any = { findOne: jest.fn(async () => extra.comment ?? null) };
  const reportRepository: any = { findOne: jest.fn(async () => extra.report ?? null), find: jest.fn(async () => []) };
  const messageRepository: any = { findOne: jest.fn(async () => null) };
  const systemSettingService: any = { getAdminSettings: async () => ({ settings: { logging: false } }) };
  const service = new ReportService(
    reportRepository,
    userRepository,
    postRepository,
    commentRepository,
    auditLogRepository,
    refreshTokenRepository,
    notificationRepository,
    messageRepository,
    systemSettingService,
  );
  return { service, userRepository, postRepository, notificationRepository };
}

const moderator = { id: 2, role: 'MODERATOR', permissions: [] };
const admin = { id: 1, role: 'ADMIN', permissions: [] };

describe('Quyền kiểm duyệt (S10)', () => {
  const users = {
    1: { userId: 1, role: UserRole.ADMIN, status: UserStatus.ACTIVE },
    2: { userId: 2, role: UserRole.MODERATOR, status: UserStatus.ACTIVE },
    3: { userId: 3, role: UserRole.MODERATOR, status: UserStatus.ACTIVE },
    10: { userId: 10, role: UserRole.USER, status: UserStatus.ACTIVE },
    11: { userId: 11, role: UserRole.USER, status: UserStatus.LOCKED },
    12: { userId: 12, role: UserRole.USER, status: UserStatus.RESTRICTED },
  };

  it('moderator không tác động được lên admin hoặc moderator khác', async () => {
    const { service } = createService(users);
    await expect(service.tempLockUser(moderator, 1)).rejects.toBeInstanceOf(ForbiddenException);
    await expect(service.warnUser(moderator, 3)).rejects.toBeInstanceOf(ForbiddenException);
  });

  it('moderator không mở khóa được tài khoản admin đã khóa', async () => {
    const { service } = createService(users);
    await expect(service.restoreUser(moderator, 11)).rejects.toBeInstanceOf(ForbiddenException);
    await expect(service.warnUser(moderator, 11)).rejects.toBeInstanceOf(ForbiddenException);
  });

  it('không ai tự xử lý tài khoản của chính mình', async () => {
    const { service } = createService(users);
    await expect(service.warnUser(moderator, 2)).rejects.toBeInstanceOf(ForbiddenException);
    await expect(service.deleteUser(admin, 1)).rejects.toBeInstanceOf(ForbiddenException);
  });

  it('cảnh cáo không hạ nhẹ trạng thái đang bị hạn chế', async () => {
    const { service, userRepository } = createService(users);
    await service.warnUser(moderator, 12, 'spam');
    const saved = userRepository.save.mock.calls[0][0];
    expect(saved.status).toBe(UserStatus.RESTRICTED);
    expect(saved.warningCount).toBe(1);
  });

  it('moderator xử lý được người dùng thường; admin mở khóa được tài khoản bị khóa', async () => {
    const { service, userRepository } = createService(users);
    await service.warnUser(moderator, 10);
    expect(userRepository.save.mock.calls[0][0].status).toBe(UserStatus.WARNING);
    await service.restoreUser(admin, 11);
    expect(userRepository.save.mock.calls[1][0].status).toBe(UserStatus.ACTIVE);
  });

  it('không cấp quyền ADMIN qua endpoint phân quyền moderator', async () => {
    const { service } = createService(users);
    await expect(service.updateModeratorPermissions(admin, 3, { role: 'ADMIN' })).rejects.toBeInstanceOf(ForbiddenException);
  });
});

describe('Kiểm duyệt bài viết và chi tiết báo cáo (W7)', () => {
  const users = {
    2: { userId: 2, role: UserRole.MODERATOR, status: UserStatus.ACTIVE },
    10: { userId: 10, role: UserRole.USER, status: UserStatus.ACTIVE, displayName: 'Tác giả', username: 'tacgia', email: 'tg@example.com', phone: '0900' },
  };
  const postId = '6b0cd679169f73d70b929424';
  const post = { _id: postId, authorId: 10, content: 'Nội dung vi phạm', status: 'published', reactions: [] };

  it('chỉ nhận published | hidden | deleted', async () => {
    const { service } = createService(users, { post });
    await expect(service.moderatePost(moderator, postId, { status: 'abc' })).rejects.toThrow('Trạng thái bài viết không hợp lệ');
  });

  it('ẩn bài → lưu trạng thái và báo cho tác giả kèm lý do', async () => {
    const { service, postRepository, notificationRepository } = createService(users, { post });
    await service.moderatePost(moderator, postId, { status: 'hidden', resolutionNote: 'Spam' });
    expect(postRepository.save.mock.calls[0][0].status).toBe('hidden');
    const notice = notificationRepository.save.mock.calls[0][0];
    expect(notice.userId).toBe(10);
    expect(notice.body).toContain('Spam');
  });

  it('khôi phục (published) không gửi thông báo phạt', async () => {
    const { service, notificationRepository } = createService(users, { post: { ...post, status: 'hidden' } });
    await service.moderatePost(moderator, postId, { status: 'published' });
    expect(notificationRepository.save).not.toHaveBeenCalled();
  });

  it('chi tiết báo cáo: có nội dung + tác giả, không lộ email/SĐT', async () => {
    const report = { reportId: 5, reportType: 'POST', targetId: postId, userId: 2, status: 'PENDING' };
    const { service } = createService(users, { post, report });
    const { report: detail } = await service.getReport(moderator, 5);
    expect(detail.target.exists).toBe(true);
    expect(detail.target.content).toBe('Nội dung vi phạm');
    expect(detail.target.author.username).toBe('tacgia');
    expect(JSON.stringify(detail.target)).not.toContain('tg@example.com');
    expect(detail.targetContent).toBe('Nội dung vi phạm');
  });

  it('báo cáo người dùng: target là chính người đó', async () => {
    const report = { reportId: 6, reportType: 'USER', targetId: '10', userId: 2, status: 'PENDING' };
    const { service } = createService(users, { report });
    const { report: detail } = await service.getReport(moderator, 6);
    expect(detail.target.author.id).toBe(10);
  });
});

describe('Kiểm duyệt câu hỏi ẩn danh (G1)', () => {
  const id = '65f000000000000000000001';
  function setup(status = 'answered') {
    const users: Record<number, any> = {
      2: { userId: 2, role: UserRole.MODERATOR, status: UserStatus.ACTIVE, displayName: 'Mod' },
      10: { userId: 10, role: UserRole.USER, status: UserStatus.ACTIVE, displayName: 'Chủ', username: 'chu' },
      11: { userId: 11, role: UserRole.USER, status: UserStatus.ACTIVE, displayName: 'Người gửi' },
    };
    const question: any = { _id: id, toUserId: 10, senderUserId: 11, senderKey: 'khoa', text: 'Xấu', status, answer: 'ok' };
    const questionRepository: any = { findOne: jest.fn(async () => question), save: jest.fn(async (x: any) => x) };
    const notificationRepository: any = { save: jest.fn(async (x: any) => ({ ...x, _id: 'n' })), create: (x: any) => x };
    const service = new ReportService(
      { findOne: async () => ({ reportId: 1, reportType: 'QUESTION', targetId: id, userId: 10 }) } as any,
      { findOne: async ({ where }: any) => users[where.userId] || null, find: async () => [] } as any,
      null as any,
      null as any,
      null as any,
      null as any,
      notificationRepository,
      null as any,
      { getAdminSettings: async () => ({ settings: { logging: false } }) } as any,
      undefined,
      questionRepository,
    );
    return { service, question, notificationRepository };
  }

  it('kiểm duyệt viên thấy người gửi để xử lý, nhưng không thấy khóa thiết bị', async () => {
    const { report } = (await setup().service.getReport(moderator, 1)) as any;
    expect(report.target.author.id).toBe(11);
    expect(report.target.recipient.username).toBe('chu');
    expect(JSON.stringify(report)).not.toContain('khoa');
  });

  it('kiểm duyệt viên là chính người nhận → không xem được ai đã hỏi', async () => {
    const { report } = (await setup().service.getReport({ id: 10, role: 'MODERATOR', permissions: [] }, 1)) as any;
    expect(report.target.exists).toBe(true);
    expect(report.target.author).toBeUndefined();
    expect(JSON.stringify(report)).not.toContain('Người gửi');
  });

  it('gỡ câu hỏi: khóa khôi phục, báo chủ nếu đang công khai; người thường bị chặn', async () => {
    const ctx = setup();
    await ctx.service.moderateQuestion(moderator, id, { status: 'deleted', resolutionNote: 'Vi phạm' });
    expect(ctx.question).toMatchObject({ status: 'deleted', moderatedByStaff: true });
    expect(ctx.notificationRepository.save).toHaveBeenCalledWith(expect.objectContaining({ userId: 10 }));
    await expect(ctx.service.moderateQuestion({ id: 11, role: 'USER' }, id, {})).rejects.toBeInstanceOf(ForbiddenException);
    const pending = setup('pending');
    await pending.service.moderateQuestion(moderator, id, {});
    expect(pending.notificationRepository.save).not.toHaveBeenCalled();
  });
});
