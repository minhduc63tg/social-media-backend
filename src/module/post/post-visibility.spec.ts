import { PostService } from './post.service';

/** canViewPost không dùng repository nên khởi tạo service với dependency rỗng. */
const friendships: Array<{ userId1: number; userId2: number; status: string }> = [{ userId1: 10, userId2: 20, status: 'ACCEPTED' }];
const friendshipRepository: any = {
  findOne: async ({ where }: any) => friendships.find((f) => f.userId1 === where.userId1 && f.userId2 === where.userId2 && f.status === where.status) || null,
};
const service = new PostService(null as any, null as any, null as any, null as any, friendshipRepository, null as any);

const post = (overrides: Record<string, unknown> = {}) => ({
  authorId: 10,
  status: 'published',
  visibility: 'public',
  ...overrides,
});

describe('PostService.canViewPost (S11)', () => {
  it('bài công khai đã đăng: ai cũng xem được, kể cả khách', () => {
    expect(service.canViewPost(post(), undefined)).toBe(true);
    expect(service.canViewPost(post(), 99)).toBe(true);
  });

  it('bài private: chỉ tác giả (và staff)', () => {
    const row = post({ visibility: 'private' });
    expect(service.canViewPost(row, 10)).toBe(true);
    expect(service.canViewPost(row, 99)).toBe(false);
    expect(service.canViewPost(row, undefined)).toBe(false);
    expect(service.canViewPost(row, { id: 99, role: 'moderator' })).toBe(true);
  });

  it('bài bị ẩn do kiểm duyệt: chỉ tác giả và staff', () => {
    const row = post({ status: 'hidden' });
    expect(service.canViewPost(row, 10)).toBe(true);
    expect(service.canViewPost(row, 99)).toBe(false);
    expect(service.canViewPost(row, { id: 1, role: 'ADMIN' })).toBe(true);
  });

  it('bài đã xóa: chỉ staff, kể cả tác giả cũng không', () => {
    const row = post({ status: 'deleted' });
    expect(service.canViewPost(row, 10)).toBe(false);
    expect(service.canViewPost(row, { id: 1, role: 'admin' })).toBe(true);
  });

  it('không nhận role từ chuỗi tùy ý (USER không phải staff)', () => {
    expect(service.canViewPost(post({ visibility: 'private' }), { id: 99, role: 'user' })).toBe(false);
  });
});

describe('PostService: chế độ bạn bè (G0)', () => {
  const row = post({ visibility: 'friends' });

  it('canViewPost (đồng bộ) chỉ cho tác giả và staff', () => {
    expect(service.canViewPost(row, 10)).toBe(true);
    expect(service.canViewPost(row, 20)).toBe(false);
    expect(service.canViewPost(row, undefined)).toBe(false);
    expect(service.canViewPost(row, { id: 1, role: 'admin' })).toBe(true);
  });

  it('canViewPostAsync: bạn bè đã chấp nhận xem được, người lạ và khách thì không', async () => {
    await expect(service.canViewPostAsync(row, 20)).resolves.toBe(true);
    await expect(service.canViewPostAsync(row, 99)).resolves.toBe(false);
    await expect(service.canViewPostAsync(row, undefined)).resolves.toBe(false);
  });

  it('bài friends bị ẩn: bạn bè cũng không xem được', async () => {
    await expect(service.canViewPostAsync(post({ visibility: 'friends', status: 'hidden' }), 20)).resolves.toBe(false);
  });
});
