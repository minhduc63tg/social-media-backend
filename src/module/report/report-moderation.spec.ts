import { ForbiddenException } from '@nestjs/common';
import { ReportService } from './report.service';
import { UserRole } from '../../common/enum/user-role.enum';
import { UserStatus } from '../../common/enum/user-status.enum';

/** Repository giả: findOne trả user theo id, save trả lại entity. */
function createService(users: Record<number, any>) {
  const userRepository: any = {
    findOne: jest.fn(async ({ where: { userId } }: any) => (users[userId] ? { ...users[userId] } : null)),
    save: jest.fn(async (entity: any) => entity),
  };
  const auditLogRepository: any = { save: jest.fn(), create: (x: any) => x };
  const notificationRepository: any = { save: jest.fn(async (x: any) => ({ ...x, _id: 'n1' })), create: (x: any) => x };
  const refreshTokenRepository: any = { delete: jest.fn(async () => undefined) };
  const systemSettingService: any = { getAdminSettings: async () => ({ settings: { logging: false } }) };
  const service = new ReportService(
    null as any, // reportRepository
    userRepository,
    null as any, // postRepository
    null as any, // commentRepository
    auditLogRepository,
    refreshTokenRepository,
    notificationRepository,
    systemSettingService,
  );
  return { service, userRepository };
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
