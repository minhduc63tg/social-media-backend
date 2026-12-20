import { Injectable, NotFoundException } from '@nestjs/common';
import { InjectRepository } from '@nestjs/typeorm';
import { ObjectId } from 'mongodb';
import { ILike, In, IsNull, Not, Repository } from 'typeorm';

import { Post } from '../post/post.entity';
import { Comment } from '../comment/comment.entity';
import { User } from '../user/user.entity';
import { PostService, PostViewer } from '../post/post.service';
import { UserService } from '../user/user.service';
import { asMongo, escapeRegex } from '../../common/database/mongo-query';
import { isAccountUsable, REVOKED_ACCOUNT_STATUSES } from '../../common/auth/account-status';
import { UserStatus } from '../../common/enum/user-status.enum';
import { extractHashtags, normalizeHashtag, postPathSegment, slugify } from '../../common/utils/slugify';
import { isPublicVisibility, publicVisibilityFilter } from '../../common/social/visibility';
import { publicProfileExtras } from '../user/profile-extras';

/** Trường an toàn của tác giả: không bao giờ có email/SĐT/ngày sinh. */
export type PublicAuthor = {
  userId: number;
  username: string | null;
  displayName: string;
  avatarUrl: string | null;
  isVerified: boolean;
  allowSearchIndexing: boolean;
};

export type PublicPost = {
  id: string;
  slug: string;
  path: string;
  content: string;
  mediaUrl: string | null;
  hashtags: string[];
  visibility: string;
  status: string;
  isPublic: boolean;
  /** true khi được phép cho công cụ tìm kiếm index (bài công khai + tác giả cho phép). */
  isIndexable: boolean;
  reactionCount: number;
  commentCount: number;
  viewerReaction: string | null;
  createdAt: string;
  updatedAt: string;
  author: PublicAuthor;
  sharedPost: (Omit<PublicPost, 'sharedPost' | 'viewerReaction'> | { id: string; unavailable: true }) | null;
};

type Paging = { page?: number; limit?: number; cursor?: string };

/** Trạng thái tài khoản không được hiện công khai (khóa/xóa/ẩn/tạm khóa). */
const HIDDEN_ACCOUNT_STATUSES: UserStatus[] = [...REVOKED_ACCOUNT_STATUSES, UserStatus.TEMP_LOCKED];
const SITEMAP_MAX = 50_000;

const viewerIdOf = (viewer: PostViewer) =>
  typeof viewer === 'number' ? viewer : Number(viewer?.id || 0) || undefined;

const isStaff = (viewer: PostViewer) => {
  const role = typeof viewer === 'object' && viewer ? String(viewer.role || '').toUpperCase() : '';
  return role === 'ADMIN' || role === 'MODERATOR';
};

const iso = (value: unknown) => {
  const date = value ? new Date(value as any) : null;
  return date && !Number.isNaN(date.getTime()) ? date.toISOString() : new Date(0).toISOString();
};

@Injectable()
export class PublicService {
  constructor(
    @InjectRepository(Post, 'mongodb') private readonly postsRepository: Repository<Post>,
    @InjectRepository(Comment, 'mongodb') private readonly commentsRepository: Repository<Comment>,
    @InjectRepository(User, 'mariadb') private readonly usersRepository: Repository<User>,
    private readonly postService: PostService,
    private readonly userService: UserService,
  ) {}

  // ── Ánh xạ dữ liệu an toàn ────────────────────────────────────────────────

  toPublicAuthor(user: User | null | undefined, fallbackId = 0): PublicAuthor {
    return {
      userId: Number(user?.userId || fallbackId),
      username: user?.username || null,
      displayName: user?.displayName || 'Người dùng',
      // Người dùng tắt "hiện ảnh đại diện" → không trả avatar ra ngoài.
      avatarUrl: user && user.privacyProfilePhoto !== false ? user.avatarUrl || null : null,
      isVerified: Boolean(user?.isVerified),
      allowSearchIndexing: Boolean(user) && user!.allowSearchIndexing !== false && isAccountUsable(user),
    };
  }

  private async loadAuthors(ids: number[]) {
    const unique = Array.from(new Set(ids.map(Number).filter((id) => id > 0)));
    const map = new Map<number, User>();
    if (!unique.length) return map;
    const rows = await this.usersRepository.find({ where: { userId: In(unique) } });
    for (const row of rows) map.set(Number(row.userId), row);
    return map;
  }

  private mapPost(row: any, authors: Map<number, User>, viewer: PostViewer, shared: PublicPost['sharedPost'] = null): PublicPost {
    const author = authors.get(Number(row.authorId));
    const content = String(row.content || '');
    const id = String(row._id);
    const isPublic = String(row.status || 'published') === 'published' && isPublicVisibility(row.visibility);
    const publicAuthor = this.toPublicAuthor(author, Number(row.authorId));
    const viewerId = viewerIdOf(viewer);
    return {
      id,
      slug: slugify(content),
      path: postPathSegment(id, content),
      content,
      mediaUrl: row.mediaUrl || null,
      hashtags: Array.isArray(row.hashtags) ? row.hashtags : extractHashtags(content),
      visibility: String(row.visibility || 'public'),
      status: String(row.status || 'published'),
      isPublic,
      isIndexable: isPublic && publicAuthor.allowSearchIndexing,
      reactionCount: (row.reactions || []).length,
      commentCount: Number(row.commentCount || 0),
      viewerReaction: viewerId
        ? (row.reactions || []).find((r: any) => Number(r.userId) === viewerId)?.type || null
        : null,
      createdAt: iso(row.createdAt),
      updatedAt: iso(row.updatedAt || row.createdAt),
      author: publicAuthor,
      sharedPost: shared,
    };
  }

  /** Map nhiều bài cùng lúc: nạp tác giả một lần, kèm bản xem trước bài được chia sẻ. */
  private async mapPosts(rows: any[], viewer: PostViewer): Promise<PublicPost[]> {
    const sharedIds = rows.map((row) => row.sharedPostId).filter((id) => id && ObjectId.isValid(String(id)));
    const sharedRows = sharedIds.length
      ? await asMongo(this.postsRepository).find({ where: { _id: { $in: sharedIds.map((id) => new ObjectId(String(id))) } } as any })
      : [];
    const authors = await this.loadAuthors([...rows, ...(sharedRows as any[])].map((row) => row.authorId));
    const sharedMap = new Map<string, any>((sharedRows as any[]).map((row) => [String(row._id), row]));

    return rows.map((row) => {
      let shared: PublicPost['sharedPost'] = null;
      if (row.sharedPostId) {
        const original = sharedMap.get(String(row.sharedPostId));
        const originalAuthor = original ? authors.get(Number(original.authorId)) : undefined;
        if (original && this.postService.canViewPost(original, viewer) && (isAccountUsable(originalAuthor) || isStaff(viewer))) {
          const { sharedPost: _ignored, viewerReaction: _r, ...preview } = this.mapPost(original, authors, viewer);
          shared = preview;
        } else {
          shared = { id: String(row.sharedPostId), unavailable: true };
        }
      }
      return this.mapPost(row, authors, viewer, shared);
    });
  }

  // ── Truy vấn ──────────────────────────────────────────────────────────────

  /** Bài đã đăng + công khai, của tác giả còn hoạt động. */
  private async publicFilter(extra: Record<string, unknown> = {}, opts: { indexableOnly?: boolean } = {}) {
    const hiddenAuthors = await this.usersRepository.find({
      where: opts.indexableOnly
        ? [{ status: In(HIDDEN_ACCOUNT_STATUSES) }, { allowSearchIndexing: false }]
        : [{ status: In(HIDDEN_ACCOUNT_STATUSES) }],
      select: ['userId'],
    });
    return {
      status: 'published',
      visibility: publicVisibilityFilter(),
      ...(hiddenAuthors.length ? { authorId: { $nin: hiddenAuthors.map((u) => Number(u.userId)) } } : {}),
      ...extra,
    } as Record<string, any>;
  }

  private normalizePaging(paging: Paging, defaultLimit = 20, maxLimit = 50) {
    const limit = Math.min(Math.max(Number(paging.limit) || defaultLimit, 1), maxLimit);
    const page = Math.max(Math.floor(Number(paging.page) || 1), 1);
    const cursorDate = paging.cursor ? new Date(String(paging.cursor)) : null;
    const cursor = cursorDate && !Number.isNaN(cursorDate.getTime()) ? cursorDate : null;
    return { limit, page, cursor };
  }

  /** Phân trang hai kiểu: `cursor` (createdAt của bài cuối) cho cuộn vô hạn, `page` cho URL crawl được. */
  private async pagedPosts(filter: Record<string, any>, paging: Paging, viewer: PostViewer) {
    const { limit, page, cursor } = this.normalizePaging(paging);
    const where = cursor ? { ...filter, createdAt: { $lt: cursor } } : filter;
    const repo = asMongo(this.postsRepository);
    const [rows, total] = await Promise.all([
      repo.find({ where: where as any, order: { createdAt: 'DESC' }, skip: cursor ? 0 : (page - 1) * limit, take: limit + 1 }),
      repo.count(filter as any),
    ]);
    const hasMore = rows.length > limit;
    const pageRows = (rows as any[]).slice(0, limit);
    const posts = await this.mapPosts(pageRows, viewer);
    return {
      posts,
      page: cursor ? null : page,
      limit,
      total,
      totalPages: Math.max(1, Math.ceil(total / limit)),
      hasMore,
      nextCursor: hasMore && pageRows.length ? iso(pageRows[pageRows.length - 1].createdAt) : null,
    };
  }

  /** Tài khoản còn hoạt động theo username (dùng chung với hỏi ẩn danh); không có → 404. */
  async findVisibleUserByUsername(username: string) {
    const user = await this.userService.findOneByUsername(String(username || '').replace(/^@+/, ''));
    if (!user || !isAccountUsable(user)) throw new NotFoundException('Không tìm thấy người dùng');
    return user;
  }

  // ── Endpoint ──────────────────────────────────────────────────────────────

  async getUserProfile(username: string) {
    const user = await this.findVisibleUserByUsername(username);
    const postCount = await asMongo(this.postsRepository).count(await this.publicFilter({ authorId: Number(user.userId) }));
    return { user: { ...this.toPublicAuthor(user), ...publicProfileExtras(user), postCount } };
  }

  /** Tra username từ id (để web chuyển `/u/123` hoặc link cũ về `/@username`). */
  async getUserById(userId: number) {
    const user = await this.userService.findOne(Number(userId));
    if (!user || !isAccountUsable(user)) throw new NotFoundException('Không tìm thấy người dùng');
    return { user: this.toPublicAuthor(user) };
  }

  async listUserPosts(username: string, paging: Paging, viewer: PostViewer) {
    const user = await this.findVisibleUserByUsername(username);
    return this.pagedPosts(await this.publicFilter({ authorId: Number(user.userId) }), paging, viewer);
  }

  /** Bài công khai mới nhất (trang chủ khi chưa đăng nhập, Khám phá). */
  async listLatest(paging: Paging, viewer: PostViewer) {
    return this.pagedPosts(await this.publicFilter(), paging, viewer);
  }

  async getPost(postId: string, viewer: PostViewer) {
    const row = await this.postService.getViewablePost(postId, viewer);
    const [post] = await this.mapPosts([row], viewer);
    const author = await this.userService.findOne(Number(row.authorId));
    const viewerId = viewerIdOf(viewer);
    if (!isAccountUsable(author) && !isStaff(viewer) && viewerId !== Number(row.authorId)) {
      throw new NotFoundException('Khong tim thay bai viet');
    }
    return { post };
  }

  /** Bình luận hiển thị của bài (cây 1 cấp trả lời), kèm username tác giả để web tạo link. */
  async listComments(postId: string, paging: Paging, viewer: PostViewer) {
    await this.postService.getViewablePost(postId, viewer);
    const { limit, page } = this.normalizePaging(paging, 20, 50);
    const rows = (await asMongo(this.commentsRepository).find({
      where: { postId: String(postId), status: 'visible' } as any,
      order: { createdAt: 'ASC' },
    })) as any[];
    const authors = await this.loadAuthors(rows.map((row) => row.userId));
    const viewerId = viewerIdOf(viewer);
    const map = (row: any) => ({
      id: String(row._id),
      parentCommentId: row.parentCommentId ? String(row.parentCommentId) : null,
      content: String(row.content || ''),
      imageUrl: row.file || null,
      reactionCount: (row.reactions || []).length,
      viewerReaction: viewerId ? (row.reactions || []).find((r: any) => Number(r.userId) === viewerId)?.type || null : null,
      createdAt: iso(row.createdAt),
      author: this.toPublicAuthor(authors.get(Number(row.userId)), Number(row.userId)),
      replies: [] as any[],
    });
    const mapped = rows.map(map);
    const byId = new Map(mapped.map((c) => [c.id, c]));
    const topLevel: any[] = [];
    for (const comment of mapped) {
      const parent = comment.parentCommentId ? byId.get(comment.parentCommentId) : undefined;
      if (parent) parent.replies.push(comment);
      else topLevel.push(comment);
    }
    const total = topLevel.length;
    return {
      comments: topLevel.slice((page - 1) * limit, page * limit),
      page,
      limit,
      total,
      totalPages: Math.max(1, Math.ceil(total / limit)),
    };
  }

  async listHashtagPosts(rawTag: string, paging: Paging, viewer: PostViewer) {
    const tag = normalizeHashtag(rawTag);
    if (!tag) throw new NotFoundException('Hashtag không hợp lệ');
    const result = await this.pagedPosts(await this.publicFilter({ hashtags: tag }), paging, viewer);
    return { tag, ...result };
  }

  async trendingHashtags(limit = 20, days = 30) {
    const safeLimit = Math.min(Math.max(Number(limit) || 20, 1), 50);
    const run = async (since: Date | null) =>
      (await asMongo(this.postsRepository)
        .aggregate([
          { $match: await this.publicFilter(since ? { createdAt: { $gte: since } } : {}) },
          { $unwind: '$hashtags' },
          { $group: { _id: '$hashtags', count: { $sum: 1 }, lastPostAt: { $max: '$createdAt' } } },
          { $sort: { count: -1, lastPostAt: -1 } },
          { $limit: safeLimit },
        ])
        .toArray()) as any[];
    let rows = await run(new Date(Date.now() - days * 24 * 3600 * 1000));
    // Ít bài gần đây (môi trường local) → lấy toàn thời gian cho trang không trống.
    if (rows.length < Math.min(5, safeLimit)) rows = await run(null);
    return { hashtags: rows.map((row) => ({ tag: String(row._id), count: Number(row.count), lastPostAt: iso(row.lastPostAt) })) };
  }

  async search(q: string, type: string, paging: Paging, viewer: PostViewer) {
    const keyword = String(q || '').trim().slice(0, 100);
    if (!keyword) return { q: '', type, posts: [], users: [], total: 0, page: 1, totalPages: 1, hasMore: false };

    if (type === 'users') {
      const { limit, page } = this.normalizePaging(paging, 20, 50);
      const term = keyword.replace(/^@+/, '');
      const [rows, total] = await this.usersRepository.findAndCount({
        where: [
          { displayName: ILike(`%${term}%`), status: Not(In(HIDDEN_ACCOUNT_STATUSES)) },
          { username: ILike(`%${term}%`), status: Not(In(HIDDEN_ACCOUNT_STATUSES)) },
        ],
        order: { userId: 'ASC' },
        skip: (page - 1) * limit,
        take: limit,
      });
      return {
        q: keyword,
        type: 'users',
        users: rows.map((user) => this.toPublicAuthor(user)),
        total,
        page,
        totalPages: Math.max(1, Math.ceil(total / limit)),
        hasMore: page * limit < total,
      };
    }

    const hashtag = keyword.startsWith('#') ? normalizeHashtag(keyword) : '';
    const filter = hashtag
      ? { hashtags: hashtag }
      : { content: { $regex: escapeRegex(keyword), $options: 'i' } };
    const result = await this.pagedPosts(await this.publicFilter(filter), paging, viewer);
    return { q: keyword, type: 'posts', ...result };
  }

  // ── Sitemap ───────────────────────────────────────────────────────────────

  private sitemapPaging(page?: number, limit?: number) {
    const safeLimit = Math.min(Math.max(Number(limit) || SITEMAP_MAX, 1), SITEMAP_MAX);
    const safePage = Math.max(Math.floor(Number(page) || 1), 1);
    return { limit: safeLimit, skip: (safePage - 1) * safeLimit, page: safePage };
  }

  private indexableUsersWhere() {
    return { allowSearchIndexing: true, status: Not(In(HIDDEN_ACCOUNT_STATUSES)), username: Not(IsNull()) };
  }

  async sitemapStats() {
    const posts = await asMongo(this.postsRepository).count(await this.publicFilter({}, { indexableOnly: true }));
    const users = await this.usersRepository.count({ where: this.indexableUsersWhere() });
    const hashtagRows = (await asMongo(this.postsRepository)
      .aggregate([
        { $match: await this.publicFilter({}, { indexableOnly: true }) },
        { $unwind: '$hashtags' },
        { $group: { _id: '$hashtags' } },
        { $count: 'total' },
      ])
      .toArray()) as any[];
    const hashtags = Number(hashtagRows[0]?.total || 0);
    return { posts, users, hashtags, pageSize: SITEMAP_MAX };
  }

  async sitemapPosts(page?: number, limit?: number) {
    const paging = this.sitemapPaging(page, limit);
    const rows = (await asMongo(this.postsRepository).find({
      where: (await this.publicFilter({}, { indexableOnly: true })) as any,
      order: { _id: 'ASC' } as any,
      skip: paging.skip,
      take: paging.limit,
      select: ['_id', 'content', 'updatedAt', 'createdAt'] as any,
    })) as any[];
    return {
      page: paging.page,
      items: rows.map((row) => ({
        id: String(row._id),
        path: postPathSegment(String(row._id), row.content || ''),
        updatedAt: iso(row.updatedAt || row.createdAt),
      })),
    };
  }

  async sitemapUsers(page?: number, limit?: number) {
    const paging = this.sitemapPaging(page, limit);
    const rows = await this.usersRepository.find({
      where: this.indexableUsersWhere(),
      order: { userId: 'ASC' },
      skip: paging.skip,
      take: paging.limit,
      select: ['userId', 'username'],
    });
    return {
      page: paging.page,
      items: rows
        .filter((row) => row.username)
        // Không dùng lastActiveAt làm lastmod: sitemap công khai sẽ lộ thời điểm hoạt động.
        .map((row) => ({ username: row.username!, updatedAt: null })),
    };
  }

  async sitemapHashtags(page?: number, limit?: number) {
    const paging = this.sitemapPaging(page, limit);
    const rows = (await asMongo(this.postsRepository)
      .aggregate([
        { $match: await this.publicFilter({}, { indexableOnly: true }) },
        { $unwind: '$hashtags' },
        { $group: { _id: '$hashtags', updatedAt: { $max: '$updatedAt' }, count: { $sum: 1 } } },
        { $sort: { _id: 1 } },
        { $skip: paging.skip },
        { $limit: paging.limit },
      ])
      .toArray()) as any[];
    return {
      page: paging.page,
      items: rows.map((row) => ({ tag: String(row._id), updatedAt: iso(row.updatedAt), count: Number(row.count) })),
    };
  }
}
