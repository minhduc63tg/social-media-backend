import { MessageCleanupJob } from './message-cleanup.job';
import { previousVnDayKey, vnDayKey } from '../../common/utils/vn-time';

describe('vnDayKey (G0)', () => {
  it('tính ngày theo giờ Việt Nam (UTC+7)', () => {
    expect(vnDayKey(new Date('2026-12-08T16:59:00Z'))).toBe('2026-12-08'); // 23:59 VN
    expect(vnDayKey(new Date('2026-12-08T17:00:00Z'))).toBe('2026-12-09'); // 00:00 VN hôm sau
  });
  it('ngày liền trước, qua đầu tháng/năm', () => {
    expect(previousVnDayKey('2026-12-09')).toBe('2026-12-08');
    expect(previousVnDayKey('2027-01-01')).toBe('2026-12-31');
    expect(previousVnDayKey('2028-03-01')).toBe('2028-02-29');
  });
});

describe('MessageCleanupJob (G0)', () => {
  it('xóa tin hết hạn quá 1 giờ, chỉ xóa tệp khi không còn tin nào dùng chung', async () => {
    const rows = [
      { _id: 'a', mediaUrl: null, conversationId: 'c1' },
      { _id: 'b', mediaUrl: '/uploads/messages/c1/shared.png', conversationId: 'c1' },
    ];
    let served = false;
    const repo: any = {
      find: jest.fn(async ({ where }: any) => {
        expect(where.expiresAt.$lt.getTime()).toBe(new Date('2026-12-08T09:00:00Z').getTime());
        if (served) return [];
        served = true;
        return rows;
      }),
      deleteMany: jest.fn(async () => ({ deletedCount: 2 })),
      // Tệp còn được 1 tin chuyển tiếp dùng → không xóa.
      count: jest.fn(async () => 1),
    };
    const job = new MessageCleanupJob(repo);
    await expect(job.purgeExpired(new Date('2026-12-08T10:00:00Z'))).resolves.toBe(2);
    expect(repo.deleteMany).toHaveBeenCalledWith({ _id: { $in: ['a', 'b'] } });
    expect(repo.count).toHaveBeenCalledWith({ mediaUrl: '/uploads/messages/c1/shared.png' });
  });
});
