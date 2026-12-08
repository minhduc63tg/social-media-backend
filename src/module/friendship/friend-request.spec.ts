import { ForbiddenException } from '@nestjs/common';
import { FriendshipService } from './friendship.service';
import { FriendshipStatus } from '../../common/enum/friendship-status.enum';

/** requestFriend tôn trọng cài đặt "Nhận lời mời kết bạn" và danh sách chặn (W5). */
function makeService(opts: { allowFriendRequests?: boolean; blocked?: boolean; row?: any } = {}) {
  const friendshipRepository: any = {
    findOne: jest.fn(async () => opts.row ?? null),
    create: jest.fn((x) => x),
    save: jest.fn(async (x) => x),
  };
  const blockedUserRepository: any = { findOne: jest.fn(async () => (opts.blocked ? { id: 1 } : null)) };
  const userService: any = { findOne: jest.fn(async (id: number) => ({ userId: id, allowFriendRequests: opts.allowFriendRequests ?? true })) };
  const notificationService: any = { createNotification: jest.fn(async () => undefined) };
  return { service: new FriendshipService(friendshipRepository, blockedUserRepository, userService, notificationService), friendshipRepository };
}

describe('FriendshipService.requestFriend (W5)', () => {
  it('cho gửi khi người nhận bật nhận lời mời', async () => {
    const { service, friendshipRepository } = makeService();
    await expect(service.requestFriend(1, 2, 'A')).resolves.toEqual({ message: 'Đã gửi yêu cầu kết bạn' });
    expect(friendshipRepository.save).toHaveBeenCalled();
  });

  it('chặn khi người nhận tắt "Nhận lời mời kết bạn"', async () => {
    const { service, friendshipRepository } = makeService({ allowFriendRequests: false });
    await expect(service.requestFriend(1, 2, 'A')).rejects.toBeInstanceOf(ForbiddenException);
    expect(friendshipRepository.save).not.toHaveBeenCalled();
  });

  it('vẫn cho nếu chính người nhận đã mời mình trước', async () => {
    const row = { userId1: 1, userId2: 2, status: FriendshipStatus.PENDING, requesterId: 2 };
    const { service } = makeService({ allowFriendRequests: false, row });
    await expect(service.requestFriend(1, 2, 'A')).resolves.toBeDefined();
  });

  it('chặn khi một trong hai đã chặn người kia', async () => {
    const { service } = makeService({ blocked: true });
    await expect(service.requestFriend(1, 2, 'A')).rejects.toBeInstanceOf(ForbiddenException);
  });
});
