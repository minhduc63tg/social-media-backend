import { BadRequestException, ForbiddenException, Injectable, NotFoundException } from "@nestjs/common";
import { ObjectId } from "mongodb";
import { Like, Repository } from "typeorm";
import { InjectRepository } from "@nestjs/typeorm";

import { Post } from "./post.entity";
import { User } from "../user/user.entity";
import { Comment } from "../comment/comment.entity";
import { SavedPost } from "./saved-post.entity";
import { NotificationService } from "../notification/notification.service";
import { emitPostEvent, emitSocialEvent } from "../../common/socket/chat-socket";
import { asMongo, escapeRegex } from "../../common/database/mongo-query";
import { deleteStoredFile, storeUpload } from "../../common/storage/storage";
import { assertMediaUpload, buildMediaFileName, decodeBase64Upload, UPLOAD_LIMITS } from "../../common/storage/upload-policy";
import { extractHashtags, slugify } from "../../common/utils/slugify";
import { POST_VISIBILITIES as VISIBILITY_LIST, publicVisibilityFilter } from "../../common/social/visibility";
import { Friendship } from "../friendship/friendship.entity";
import { FriendshipStatus } from "../../common/enum/friendship-status.enum";
import { In } from "typeorm";
import { notifyWebRevalidate } from "../../common/utils/web-revalidate";

/** Người xem: object user từ JWT ({ id, role }) hoặc chỉ userId. */
export type PostViewer = { id?: number; role?: string } | number | null | undefined;

const POST_VISIBILITIES = new Set<string>(VISIBILITY_LIST);

type AdminPostQuery = {
    q?: string;
    status?: string;
    visibility?: string;
    limit?: number;
};

@Injectable()
export class PostService {
    constructor(
        @InjectRepository(Post, 'mongodb')
        private readonly postsRepository: Repository<Post>,
        @InjectRepository(Comment, 'mongodb')
        private readonly commentsRepository: Repository<Comment>,
        @InjectRepository(User, 'mariadb')
        private readonly usersRepository: Repository<User>,
        @InjectRepository(SavedPost, 'mariadb')
        private readonly savedPostsRepository: Repository<SavedPost>,
        @InjectRepository(Friendship, 'mariadb')
        private readonly friendshipRepository: Repository<Friendship>,
        private readonly notificationService: NotificationService,
    ) { }

    private normalizeViewer(viewer: PostViewer) {
        if (typeof viewer === 'number') return { id: viewer, role: '' };
        return { id: Number(viewer?.id || 0), role: String(viewer?.role || '').toUpperCase() };
    }

    private isStaffViewer(viewer: PostViewer) {
        const { role } = this.normalizeViewer(viewer);
        return role === 'ADMIN' || role === 'MODERATOR';
    }

    /**
     * Quy tắc hiển thị bài viết (đồng bộ, không tra bạn bè):
     * - staff: xem mọi bài;
     * - 'deleted': chỉ staff;
     * - 'hidden' (bị kiểm duyệt) hoặc 'private': chỉ tác giả;
     * - 'friends': chỉ tác giả ở hàm này — bạn bè được xét ở canViewPostAsync;
     * - 'published' + 'public': mọi người.
     */
    canViewPost(row: any, viewer: PostViewer) {
        if (!row) return false;
        if (this.isStaffViewer(viewer)) return true;
        const { id } = this.normalizeViewer(viewer);
        const isAuthor = Boolean(id) && Number(row.authorId) === id;
        const status = String(row.status || 'published');
        if (status === 'deleted') return false;
        if (status !== 'published') return isAuthor;
        const visibility = String(row.visibility || 'public');
        if (visibility === 'private' || visibility === 'friends') return isAuthor;
        return true;
    }

    /** Như canViewPost, và bài 'friends' đã đăng thì bạn bè (đã chấp nhận) của tác giả xem được. */
    async canViewPostAsync(row: any, viewer: PostViewer) {
        if (this.canViewPost(row, viewer)) return true;
        const { id } = this.normalizeViewer(viewer);
        if (!row || !id || String(row.status || 'published') !== 'published' || String(row.visibility) !== 'friends') return false;
        return this.isAcceptedFriend(id, Number(row.authorId));
    }

    private async isAcceptedFriend(userA: number, userB: number) {
        if (!userA || !userB) return false;
        const [a, b] = userA < userB ? [userA, userB] : [userB, userA];
        const row = await this.friendshipRepository.findOne({ where: { userId1: a, userId2: b, status: FriendshipStatus.ACCEPTED } });
        return Boolean(row);
    }

    private async friendIdsOf(userId?: number): Promise<number[]> {
        if (!userId) return [];
        const rows = await this.friendshipRepository.find({
            where: [
                { userId1: userId, status: FriendshipStatus.ACCEPTED },
                { userId2: userId, status: FriendshipStatus.ACCEPTED },
            ],
            select: ['userId1', 'userId2'],
        });
        return rows.map((row) => (Number(row.userId1) === Number(userId) ? Number(row.userId2) : Number(row.userId1)));
    }

    private normalizeVisibility(value: unknown, fallback = 'public') {
        const raw = String(value || fallback).toLowerCase();
        if (!POST_VISIBILITIES.has(raw)) throw new BadRequestException('Chế độ hiển thị không hợp lệ');
        return raw;
    }

    private assertAdmin(actor: any) {
        if (String(actor?.role || '').toLowerCase() !== 'admin') {
            throw new ForbiddenException('Chỉ admin mới có quyền truy cập');
        }
    }

    /**
     * Chỉ xóa file nằm trong thư mục của chính tác giả (`uploads/posts/{ownerId}/`)
     * và không còn bài nào khác (ví dụ bài share) dùng chung.
     */
    private async deleteMediaUrl(fileUrl: string | null | undefined, ownerId: number, ignorePostId?: string) {
        if (!fileUrl || !ownerId) return;

        const sharedRows = await this.postsRepository.find({ where: { mediaUrl: fileUrl } as any });
        const stillReferenced = (sharedRows as any[]).some(
            (item) => String(item._id) !== String(ignorePostId || '') && item.status !== 'deleted',
        );
        if (stillReferenced) return;

        await deleteStoredFile(fileUrl, `uploads/posts/${Number(ownerId)}/`);
    }

    private async toFeedPost(row: any, viewerUserId?: number) {
        const author = await this.usersRepository.findOne({ where: { userId: row.authorId } });
        const sharedPost = row.sharedPostId ? await this.toSharedPostPreview(row.sharedPostId, viewerUserId) : null;
        return {
            id: String(row._id),
            authorId: row.authorId,
            authorName: author?.displayName || 'Nguoi dung',
            authorUsername: author?.username || null,
            authorAvatar: author?.avatarUrl || null,
            authorRole: author?.role || 'USER',
            authorAccountStatus: author?.status || 'ACTIVE',
            content: row.content || '',
            slug: slugify(row.content || ''),
            hashtags: Array.isArray(row.hashtags) ? row.hashtags : extractHashtags(row.content || ''),
            mediaUrl: row.mediaUrl || null,
            sharedPostId: row.sharedPostId || null,
            sharedPost,
            visibility: row.visibility,
            status: row.status,
            reactionCount: (row.reactions || []).length,
            commentCount: Number(row.commentCount || 0),
            viewerReaction: (row.reactions || []).find((r: any) => Number(r.userId) === Number(viewerUserId))?.type || null,
            createdAt: row.createdAt,
            updatedAt: row.updatedAt,
        };
    }

    private async toSharedPostPreview(postId: string, viewerUserId?: number) {
        try {
            const original = await this.postsRepository.findOne({ where: { _id: new ObjectId(postId) as any } as any });
            if (!original || !(await this.canViewPostAsync(original, viewerUserId))) {
                return { id: postId, unavailable: true };
            }
            const author = await this.usersRepository.findOne({ where: { userId: (original as any).authorId } });
            return {
                id: String((original as any)._id),
                authorId: (original as any).authorId,
                authorName: author?.displayName || 'Nguoi dung',
                authorUsername: author?.username || null,
                authorAvatar: author?.avatarUrl || null,
                content: (original as any).content || '',
                slug: slugify((original as any).content || ''),
                mediaUrl: (original as any).mediaUrl || null,
                reactionCount: ((original as any).reactions || []).length,
                commentCount: Number((original as any).commentCount || 0),
                createdAt: (original as any).createdAt,
                unavailable: (original as any).status !== 'published',
            };
        } catch (_error) {
            return { id: postId, unavailable: true };
        }
    }

    /** Điều kiện Mongo: bài đã đăng, công khai, của chính người xem, hoặc 'friends' của bạn bè. */
    private publishedVisibleFilter(viewerUserId?: number, friendIds: number[] = []) {
        return {
            status: 'published',
            $or: [
                { visibility: publicVisibilityFilter() },
                ...(viewerUserId ? [{ authorId: Number(viewerUserId) }] : []),
                ...(friendIds.length ? [{ visibility: 'friends', authorId: { $in: friendIds } }] : []),
            ],
        };
    }

    async listFeed(viewer: PostViewer, includeHidden = false, limit = 40) {
        const viewerUserId = this.normalizeViewer(viewer).id || undefined;
        // Chỉ staff mới xem được bài ẩn/xóa trong feed.
        const showHidden = includeHidden && this.isStaffViewer(viewer);
        // Lọc trong DB rồi mới giới hạn số bài → feed luôn đủ `limit` bài nếu có.
        const rows = await asMongo(this.postsRepository).find({
            where: (showHidden ? {} : this.publishedVisibleFilter(viewerUserId, await this.friendIdsOf(viewerUserId))) as any,
            order: { createdAt: 'DESC' },
            take: Math.min(Math.max(Number(limit || 40), 1), 100),
        });

        const posts: any[] = [];
        for (const row of rows as any[]) {
            posts.push(await this.toFeedPost(row, viewerUserId));
        }

        return { posts };
    }

    async listUserPosts(authorId: number, viewer: PostViewer, limit = 20) {
        const viewerUserId = this.normalizeViewer(viewer).id || undefined;
        const rows = await asMongo(this.postsRepository).find({
            where: { authorId: Number(authorId), ...this.publishedVisibleFilter(viewerUserId, await this.friendIdsOf(viewerUserId)) } as any,
            order: { createdAt: 'DESC' },
            take: Math.min(Math.max(Number(limit || 20), 1), 100),
        });

        const posts: any[] = [];
        for (const row of rows as any[]) {
            posts.push(await this.toFeedPost(row, viewerUserId));
        }

        return { posts };
    }

    async createFeedPost(actorId: number, body: any) {
        if (!body?.content && !body?.mediaUrl && !body?.sharedPostId) {
            throw new BadRequestException('Bai viet can co noi dung hoac media');
        }

        const visibility = this.normalizeVisibility(body?.visibility);
        if (body?.sharedPostId) {
            // Chỉ được chia sẻ bài mà mình xem được.
            await this.getViewablePost(String(body.sharedPostId), actorId);
        }

        const row = await this.postsRepository.save(this.postsRepository.create({
            content: body?.content || '',
            hashtags: extractHashtags(body?.content || ''),
            mediaUrl: body?.mediaUrl || null,
            sharedPostId: body?.sharedPostId ? String(body.sharedPostId) : null,
            visibility,
            status: 'published',
            authorId: actorId,
            createdAt: new Date(),
            updatedAt: new Date(),
            reactions: [],
            commentCount: 0,
        }));

        const post = await this.toFeedPost(row, actorId);
        emitPostEvent('post:created', post, { post, actorId });
        return { post };
    }

    async getPostById(postId: string) {
        if (!ObjectId.isValid(String(postId || ''))) {
            throw new NotFoundException('Khong tim thay bai viet');
        }
        const row = await this.postsRepository.findOne({ where: { _id: new ObjectId(postId) as any } as any });
        if (!row) {
            throw new NotFoundException('Khong tim thay bai viet');
        }
        return row as any;
    }

    /** Lấy bài và kiểm tra quyền xem; không xem được thì coi như không tồn tại. */
    async getViewablePost(postId: string, viewer: PostViewer) {
        const row = await this.getPostById(postId);
        if (!(await this.canViewPostAsync(row, viewer))) {
            throw new NotFoundException('Khong tim thay bai viet');
        }
        return row;
    }

    async getFeedPost(postId: string, viewer: PostViewer) {
        const row = await this.getViewablePost(postId, viewer);
        return { post: await this.toFeedPost(row, this.normalizeViewer(viewer).id || undefined) };
    }

    async listAdminPosts(actor: any, query: AdminPostQuery = {}) {
        this.assertAdmin(actor);

        const keyword = String(query.q || '').trim();
        const normalizedStatus = String(query.status || '').trim().toLowerCase();
        const normalizedVisibility = String(query.visibility || '').trim().toLowerCase();
        const safeLimit = Math.min(Math.max(Number(query.limit || 200), 1), 500);

        const where: any = {};
        if (normalizedStatus) where.status = normalizedStatus;
        if (normalizedVisibility) where.visibility = normalizedVisibility;
        if (keyword) {
            // Tìm theo nội dung hoặc tên tác giả (tên nằm ở MariaDB → lấy danh sách id trước).
            const authors = await this.usersRepository.find({
                where: { displayName: Like(`%${keyword}%`) },
                select: ['userId'],
                take: 200,
            });
            where.$or = [
                { content: { $regex: escapeRegex(keyword), $options: 'i' } },
                ...(authors.length ? [{ authorId: { $in: authors.map((u) => u.userId) } }] : []),
            ];
        }

        const rows = await asMongo(this.postsRepository).find({ where, order: { createdAt: 'DESC' }, take: safeLimit });
        const posts: any[] = [];
        for (const row of rows as any[]) {
            posts.push(await this.toFeedPost(row, actor?.id));
        }

        return { posts };
    }

    async updateAdminPost(actor: any, postId: string, body: any) {
        this.assertAdmin(actor);

        const row = await this.getPostById(postId);
        const nextVisibility = body?.visibility ? String(body.visibility) : row.visibility || 'public';
        const nextStatus = body?.status ? String(body.status) : row.status || 'published';
        row.visibility = nextVisibility;
        row.status = nextStatus;
        row.updatedAt = new Date();
        await this.postsRepository.save(row);
        notifyWebRevalidate({ postId: String(row._id), authorId: Number(row.authorId) });

        return { message: 'Đã cập nhật bài viết', post: await this.toFeedPost(row, actor?.id) };
    }

    async deleteAdminPost(actor: any, postId: string) {
        this.assertAdmin(actor);

        const row = await this.getPostById(postId);
        row.status = 'deleted';
        row.updatedAt = new Date();
        await this.postsRepository.save(row);
        emitSocialEvent('post:deleted', { postId, actorId: actor?.id || null });
        notifyWebRevalidate({ postId, authorId: Number(row.authorId) });

        return { message: 'Đã xóa bài viết', post: await this.toFeedPost(row, actor?.id) };
    }

    async uploadPostBase64(actorId: number, body: { fileName: string; contentType: string; base64Data: string }) {
        const { contentType, ext } = assertMediaUpload(body?.contentType, 'image-video');
        const buffer = decodeBase64Upload(body?.base64Data, UPLOAD_LIMITS.post);
        const outputName = buildMediaFileName(body?.fileName || 'post-media', ext);
        const { url } = await storeUpload({
            key: `uploads/posts/${actorId}/${outputName}`,
            buffer,
            contentType,
        });
        return { message: 'Đã tải media bài viết', mediaUrl: url };
    }

    async increaseCommentCount(postId: string) {
        const row = await this.getPostById(postId);
        row.commentCount = Number(row.commentCount || 0) + 1;
        row.updatedAt = new Date();
        await this.postsRepository.save(row);
    }

    async decreaseCommentCount(postId: string) {
        const row = await this.getPostById(postId);
        row.commentCount = Math.max(0, Number(row.commentCount || 0) - 1);
        row.updatedAt = new Date();
        await this.postsRepository.save(row);
    }

    async updateFeedPost(actorId: number, postId: string, body: any) {
        const row = await this.getPostById(postId);
        if (Number(row.authorId) !== Number(actorId)) {
            throw new ForbiddenException('Bạn không có quyền sửa bài viết này');
        }

        const nextContent = body?.content !== undefined ? String(body.content || '') : row.content || '';
        const nextMedia = body?.mediaUrl !== undefined ? (body.mediaUrl || null) : row.mediaUrl || null;
        if (!nextContent.trim() && !nextMedia) {
            throw new BadRequestException('Bai viet can co noi dung hoac media');
        }

        if (row.mediaUrl && row.mediaUrl !== nextMedia) {
            await this.deleteMediaUrl(row.mediaUrl, Number(row.authorId), String(row._id));
        }

        row.content = nextContent;
        row.hashtags = extractHashtags(nextContent);
        row.mediaUrl = nextMedia;
        row.visibility = body?.visibility !== undefined ? this.normalizeVisibility(body.visibility) : row.visibility || 'public';
        row.updatedAt = new Date();
        await this.postsRepository.save(row);
        const post = await this.toFeedPost(row, actorId);
        emitPostEvent('post:updated', post, { post, actorId });
        notifyWebRevalidate({ postId: String(row._id), authorId: Number(row.authorId) });
        return { message: 'Đã cập nhật bài viết', post };
    }

    async deleteFeedPost(actorId: number, postId: string) {
        const row = await this.getPostById(postId);
        if (Number(row.authorId) !== Number(actorId)) {
            throw new ForbiddenException('Bạn không có quyền xóa bài viết này');
        }

        row.status = 'deleted';
        row.updatedAt = new Date();
        await this.postsRepository.save(row);
        emitSocialEvent('post:deleted', { postId, actorId });
        notifyWebRevalidate({ postId, authorId: Number(row.authorId) });
        return { message: 'Da xoa bai viet' };
    }

    async reactPost(actorId: number, postId: string, type: string) {
        const row = await this.getViewablePost(postId, actorId);
        row.reactions = (row.reactions || []).filter((item: any) => Number(item.userId) !== Number(actorId));
        row.reactions.push({ userId: actorId, type: type || 'like', createdAt: new Date() });
        row.updatedAt = new Date();
        await this.postsRepository.save(row);
        emitPostEvent('post:reactionUpdated', row, {
            postId,
            actorId,
            reaction: type || 'like',
            reactionCount: (row.reactions || []).length,
            post: await this.toFeedPost(row, actorId),
        });
        emitPostEvent('post:reaction', row, {
            postId,
            actorId,
            reaction: type || 'like',
            reactionCount: (row.reactions || []).length,
            post: await this.toFeedPost(row, actorId),
        });
        if (Number(row.authorId) !== Number(actorId)) {
            const actor = await this.usersRepository.findOne({ where: { userId: actorId } });
            await this.notificationService.createNotification({
                userId: Number(row.authorId),
                type: 'like',
                title: `${actor?.displayName || 'Một người dùng'} đã thả cảm xúc bài viết`,
                body: String(row.content || '').slice(0, 120) || 'Bài viết có media mới được tương tác.',
                meta: { postId, actorId, reaction: type || 'like' },
            });
        }
        return { message: 'Da cap nhat tuong tac', post: await this.toFeedPost(row, actorId) };
    }

    async listPostReactions(postId: string, viewer: PostViewer) {
        const row = await this.getViewablePost(postId, viewer);
        const reactions: any[] = [];
        for (const reaction of row.reactions || []) {
            const actor = await this.usersRepository.findOne({ where: { userId: Number(reaction.userId) } });
            reactions.push({
                userId: Number(reaction.userId),
                fullName: actor?.displayName || `Người dùng #${reaction.userId}`,
                avatarUrl: actor?.avatarUrl || null,
                reaction: reaction.type || 'like',
                createdAt: reaction.createdAt || null,
            });
        }
        return { reactions };
    }

    async removeReaction(actorId: number, postId: string) {
        const row = await this.getViewablePost(postId, actorId);
        row.reactions = (row.reactions || []).filter((item: any) => Number(item.userId) !== Number(actorId));
        row.updatedAt = new Date();
        await this.postsRepository.save(row);
        emitPostEvent('post:reactionUpdated', row, {
            postId,
            actorId,
            reaction: null,
            reactionCount: (row.reactions || []).length,
            post: await this.toFeedPost(row, actorId),
        });
        emitPostEvent('post:reaction', row, {
            postId,
            actorId,
            reaction: null,
            reactionCount: (row.reactions || []).length,
            post: await this.toFeedPost(row, actorId),
        });
        return { message: 'Da go tuong tac', post: await this.toFeedPost(row, actorId) };
    }

    async moderatePost(postId: string, status: string) {
        const row = await this.getPostById(postId);
        row.status = status;
        row.updatedAt = new Date();
        await this.postsRepository.save(row);
        emitPostEvent('post:updated', row, { post: await this.toFeedPost(row), actorId: null });
        notifyWebRevalidate({ postId: String(row._id), authorId: Number(row.authorId) });
        return row;
    }

    async savePost(userId: number, postId: string): Promise<void> {
        await this.getViewablePost(postId, userId);
        await this.savedPostsRepository
            .createQueryBuilder()
            .insert()
            .into(SavedPost)
            .values({ userId, postId })
            .orIgnore()
            .execute();
    }

    async unsavePost(userId: number, postId: string): Promise<void> {
        await this.savedPostsRepository.delete({ userId, postId });
    }

    async listSavedPosts(userId: number): Promise<any[]> {
        const saved = await this.savedPostsRepository.find({
            where: { userId },
            order: { createdAt: 'DESC' },
        });
        const posts = await Promise.all(
            saved.map(async (s) => {
                try {
                    const row = await this.postsRepository.findOne({ where: { _id: new ObjectId(s.postId) as any } as any });
                    if (!row || !(await this.canViewPostAsync(row, userId))) return null;
                    return await this.toFeedPost(row, userId);
                } catch {
                    return null;
                }
            })
        );
        return posts.filter(Boolean);
    }
}
