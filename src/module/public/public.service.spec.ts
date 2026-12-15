import { NotFoundException } from '@nestjs/common';
import { ObjectId } from 'mongodb';
import { PublicService } from './public.service';
import { PostService } from '../post/post.service';
import { UserStatus } from '../../common/enum/user-status.enum';

const baseUser = {
  userId: 7,
  username: 'nguyenan',
  displayName: 'Nguyễn An',
  email: 'an@example.com',
  phone: '0900000000',
  password: 'hash',
  dateOfBirth: new Date('2000-01-01'),
  avatarUrl: '/uploads/a.png',
  isVerified: true,
  privacyProfilePhoto: true,
  allowSearchIndexing: true,
  status: UserStatus.ACTIVE,
  lockedUntil: null,
} as any;

/** PostService thật (chỉ dùng canViewPost/getViewablePost) với repository giả. */
function makeService(opts: { post?: any; user?: any } = {}) {
  const postsRepository: any = { findOne: jest.fn(async () => opts.post ?? null) };
  const postService = new PostService(postsRepository, null as any, null as any, null as any, { findOne: async () => null, find: async () => [] } as any, null as any);
  const usersRepository: any = { find: jest.fn(async () => (opts.user ? [opts.user] : [])) };
  const userService: any = { findOne: jest.fn(async () => opts.user ?? null) };
  const asMongoPosts: any = { ...postsRepository, find: jest.fn(async () => []) };
  return new PublicService(asMongoPosts, null as any, usersRepository, postService, userService);
}

describe('PublicService.toPublicAuthor (W0)', () => {
  const service = makeService();

  it('không bao giờ trả email/SĐT/mật khẩu/ngày sinh', () => {
    const author = service.toPublicAuthor(baseUser) as any;
    expect(Object.keys(author).sort()).toEqual(['allowSearchIndexing', 'avatarUrl', 'displayName', 'isVerified', 'userId', 'username']);
    expect(JSON.stringify(author)).not.toContain('an@example.com');
    expect(JSON.stringify(author)).not.toContain('0900000000');
  });

  it('ẩn avatar khi người dùng tắt hiện ảnh đại diện', () => {
    expect(service.toPublicAuthor({ ...baseUser, privacyProfilePhoto: false }).avatarUrl).toBeNull();
  });

  it('allowSearchIndexing = false khi user tắt, hoặc tài khoản bị khóa', () => {
    expect(service.toPublicAuthor(baseUser).allowSearchIndexing).toBe(true);
    expect(service.toPublicAuthor({ ...baseUser, allowSearchIndexing: false }).allowSearchIndexing).toBe(false);
    expect(service.toPublicAuthor({ ...baseUser, status: UserStatus.LOCKED }).allowSearchIndexing).toBe(false);
  });
});

describe('PublicService.getPost (W0)', () => {
  const id = new ObjectId().toHexString();
  const post = (overrides: Record<string, unknown> = {}) => ({
    _id: new ObjectId(id),
    authorId: 7,
    content: 'Chào buổi sáng #HaNoi',
    status: 'published',
    visibility: 'public',
    reactions: [{ userId: 3, type: 'love' }],
    commentCount: 2,
    createdAt: new Date('2026-11-01T00:00:00Z'),
    updatedAt: new Date('2026-11-02T00:00:00Z'),
    ...overrides,
  });

  it('bài công khai: có slug, path, hashtag, isIndexable', async () => {
    const { post: result } = await makeService({ post: post(), user: baseUser }).getPost(id, undefined);
    expect(result.path).toBe(`${id}-chao-buoi-sang-hanoi`);
    expect(result.hashtags).toEqual(['hanoi']);
    expect(result.isIndexable).toBe(true);
    expect(result.viewerReaction).toBeNull();
    expect(result.author.username).toBe('nguyenan');
  });

  it('người xem đã đăng nhập thấy cảm xúc của mình', async () => {
    const { post: result } = await makeService({ post: post(), user: baseUser }).getPost(id, { id: 3, role: 'USER' });
    expect(result.viewerReaction).toBe('love');
  });

  it('tác giả tắt index → bài vẫn xem được nhưng isIndexable = false', async () => {
    const { post: result } = await makeService({ post: post(), user: { ...baseUser, allowSearchIndexing: false } }).getPost(id, undefined);
    expect(result.isIndexable).toBe(false);
  });

  it.each([
    ['private', { visibility: 'private' }],
    ['ẩn do kiểm duyệt', { status: 'hidden' }],
    ['đã xóa', { status: 'deleted' }],
  ])('bài %s: khách nhận 404', async (_label, overrides) => {
    await expect(makeService({ post: post(overrides), user: baseUser }).getPost(id, undefined)).rejects.toBeInstanceOf(NotFoundException);
  });

  it('bài private: tác giả xem được nhưng không index', async () => {
    const { post: result } = await makeService({ post: post({ visibility: 'private' }), user: baseUser }).getPost(id, { id: 7 });
    expect(result.isPublic).toBe(false);
    expect(result.isIndexable).toBe(false);
  });

  it('tác giả bị khóa: khách nhận 404', async () => {
    const locked = { ...baseUser, status: UserStatus.LOCKED };
    await expect(makeService({ post: post(), user: locked }).getPost(id, undefined)).rejects.toBeInstanceOf(NotFoundException);
  });
});

describe('Bài chế độ bạn bè không lọt ra API công khai (G0)', () => {
  const id = new ObjectId().toHexString();
  it('khách nhận 404 với bài friends', async () => {
    const post = { _id: new ObjectId(id), authorId: 7, content: 'Chỉ bạn bè', status: 'published', visibility: 'friends', reactions: [], createdAt: new Date() };
    await expect(makeService({ post, user: baseUser }).getPost(id, undefined)).rejects.toBeInstanceOf(NotFoundException);
  });
});
