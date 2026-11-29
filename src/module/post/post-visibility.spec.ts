import { PostService } from './post.service';

/** canViewPost không dùng repository nên khởi tạo service với dependency rỗng. */
const service = new PostService(null as any, null as any, null as any, null as any, null as any);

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
