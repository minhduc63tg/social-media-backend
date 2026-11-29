import { BadRequestException, ForbiddenException, Injectable, NotFoundException } from "@nestjs/common";
import { InjectRepository } from "@nestjs/typeorm";
import { ObjectId } from "mongodb";
import { Repository } from "typeorm";
import { Comment } from "./comment.entity";
import { UserService } from "../user/user.service";
import { PostService, PostViewer } from "../post/post.service";
import { NotificationService } from "../notification/notification.service";
import { emitPostEvent } from "../../common/socket/chat-socket";
import { storeUpload } from "../../common/storage/storage";
import { assertMediaUpload, buildMediaFileName, decodeBase64Upload, UPLOAD_LIMITS } from "../../common/storage/upload-policy";

@Injectable()
export class CommentService {
	constructor(
		@InjectRepository(Comment, 'mongodb')
		private readonly commentRepository: Repository<Comment>,
		private readonly userService: UserService,
		private readonly postService: PostService,
		private readonly notificationService: NotificationService,
	) { }

	private isValidObjectId(value: string) {
		return ObjectId.isValid(String(value || ''));
	}

	private async findCommentById(commentId: string) {
		if (!this.isValidObjectId(commentId)) return null;
		return this.commentRepository.findOne({ where: { _id: new ObjectId(commentId) as any } });
	}

	private async mapComment(row: any, viewerUserId?: number) {
		const author = await this.userService.findOne(row.userId);
		return {
			id: String(row._id),
			postId: row.postId,
			parentCommentId: row.parentCommentId || null,
			userId: row.userId,
			authorName: author?.displayName || 'Nguoi dung',
			authorAvatar: author?.avatarUrl || null,
			authorRole: author?.role || 'USER',
			content: row.content || '',
			imageUrl: row.file || null,
			file: row.file || null,
			status: row.status,
			reactionCount: (row.reactions || []).length,
			viewerReaction: (row.reactions || []).find((r: any) => Number(r.userId) === Number(viewerUserId))?.type || null,
			replies: [],
			createdAt: row.createdAt,
			updatedAt: row.updatedAt,
		};
	}

	async listPostComments(postId: string, viewer: PostViewer, limit = 20, offset = 0) {
		await this.postService.getViewablePost(postId, viewer);
		const viewerUserId = typeof viewer === 'number' ? viewer : Number(viewer?.id || 0) || undefined;
		const rows = await this.commentRepository.find({
			where: { postId } as any,
			order: { createdAt: 'ASC' },
		});
		const visibleRows = (rows as any[]).filter((row) => row.status === 'visible');
		const safeOffset = Math.max(Number(offset || 0), 0);
		const safeLimit = Math.min(Math.max(Number(limit || 20), 1), 50);
		const mapped = await Promise.all(visibleRows.map((row) => this.mapComment(row, viewerUserId)));
		const byParent = new Map<string, any[]>();
		for (const comment of mapped) {
			const parentKey = comment.parentCommentId ? String(comment.parentCommentId) : '';
			byParent.set(parentKey, [...(byParent.get(parentKey) || []), comment]);
		}
		const attachReplies = (comment: any): any => ({
			...comment,
			replies: (byParent.get(String(comment.id)) || []).map(attachReplies),
		});
		const topLevel = (byParent.get('') || []).map(attachReplies);
		const comments = topLevel.slice(safeOffset, safeOffset + safeLimit);

		return {
			comments,
			total: topLevel.length,
			limit: safeLimit,
			offset: safeOffset,
			hasMore: safeOffset + comments.length < topLevel.length,
		};
	}

	async createComment(actorId: number, postId: string, content: string, parentCommentId?: string | null, imageUrl?: string | null) {
		await this.postService.getViewablePost(postId, actorId);
		const normalizedContent = String(content || '').trim();
		const normalizedImageUrl = imageUrl ? String(imageUrl).trim() : null;
		const normalizedParentId = parentCommentId ? String(parentCommentId).trim() : null;
		if (!normalizedContent && !normalizedImageUrl) {
			throw new BadRequestException('Binh luan can co noi dung hoac anh');
		}
		if (normalizedParentId) {
			const parent = await this.findCommentById(normalizedParentId);
			if (!parent || parent.status !== 'visible' || String(parent.postId) !== String(postId)) {
				throw new NotFoundException('Khong tim thay binh luan cha');
			}
		}
		const now = new Date();
		const row = await this.commentRepository.save(
			this.commentRepository.create({
				postId,
				parentCommentId: normalizedParentId as any,
				userId: actorId,
				content: normalizedContent,
				file: normalizedImageUrl as any,
				status: 'visible',
				reactions: [],
				createdAt: now,
				updatedAt: now,
			}),
		);

		await this.postService.increaseCommentCount(postId);
		const post = await this.postService.getPostById(postId);
		if (Number(post.authorId) !== Number(actorId)) {
			const actor = await this.userService.findOne(actorId);
			await this.notificationService.createNotification({
				userId: Number(post.authorId),
				type: 'comment',
				title: `${actor?.displayName || 'Mot nguoi dung'} da binh luan bai viet`,
				body: (normalizedContent || 'Da gui anh trong binh luan').slice(0, 120),
				meta: { postId, commentId: String((row as any)._id), actorId },
			});
		}

		const comment = await this.mapComment(row, actorId);
		// Bài private/ẩn: chỉ gửi cho tác giả + staff (giống event bài viết).
		emitPostEvent('comment:created', post, {
			postId,
			parentCommentId: normalizedParentId,
			actorId,
			comment,
			commentCount: Number(post.commentCount || 0),
		});
		return { comment };
	}

	async createReply(actorId: number, parentCommentId: string, content: string, imageUrl?: string | null) {
		const parent = await this.findCommentById(parentCommentId);
		if (!parent || parent.status !== 'visible') {
			throw new NotFoundException('Khong tim thay binh luan cha');
		}
		return this.createComment(actorId, parent.postId, content, parentCommentId, imageUrl);
	}

	async uploadCommentBase64(actorId: number, body: { fileName: string; contentType: string; base64Data: string }) {
		const { contentType, ext } = assertMediaUpload(body?.contentType, 'image');
		const buffer = decodeBase64Upload(body?.base64Data, UPLOAD_LIMITS.comment);
		const outputName = buildMediaFileName(body?.fileName || 'comment-image', ext);
		const { url } = await storeUpload({
			key: `uploads/comments/${actorId}/${outputName}`,
			buffer,
			contentType,
		});
		return { mediaUrl: url };
	}

	async reactComment(actorId: number, commentId: string, type: string) {
		const row = await this.findCommentById(commentId);
		if (!row || row.status !== 'visible') {
			throw new NotFoundException('Khong tim thay binh luan');
		}
		const post = await this.postService.getViewablePost(row.postId, actorId);
		row.reactions = (row.reactions || []).filter((item: any) => Number(item.userId) !== Number(actorId));
		row.reactions.push({ userId: actorId, type: type || 'like', createdAt: new Date() });
		row.updatedAt = new Date();
		await this.commentRepository.save(row);
		emitPostEvent('comment:reaction', post, {
			postId: row.postId,
			commentId,
			actorId,
			reaction: type || 'like',
			reactionCount: (row.reactions || []).length,
		});
		if (Number(row.userId) !== Number(actorId)) {
			const actor = await this.userService.findOne(actorId);
			await this.notificationService.createNotification({
				userId: Number(row.userId),
				type: 'like',
				title: `${actor?.displayName || 'Mot nguoi dung'} da tha cam xuc binh luan`,
				body: String(row.content || '').slice(0, 120),
				meta: { postId: row.postId, commentId, actorId, reaction: type || 'like' },
			});
		}
		return { message: 'Da cap nhat tuong tac binh luan', comment: await this.mapComment(row, actorId) };
	}

	async listCommentReactions(commentId: string, viewer: PostViewer) {
		const row = await this.findCommentById(commentId);
		if (!row || row.status !== 'visible') {
			throw new NotFoundException('Khong tim thay binh luan');
		}
		await this.postService.getViewablePost(row.postId, viewer);
		const reactions: any[] = [];
		for (const reaction of row.reactions || []) {
			const actor = await this.userService.findOne(Number(reaction.userId));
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

	async removeCommentReaction(actorId: number, commentId: string) {
		const row = await this.findCommentById(commentId);
		if (!row || row.status !== 'visible') {
			throw new NotFoundException('Khong tim thay binh luan');
		}
		const post = await this.postService.getViewablePost(row.postId, actorId);
		row.reactions = (row.reactions || []).filter((item: any) => Number(item.userId) !== Number(actorId));
		row.updatedAt = new Date();
		await this.commentRepository.save(row);
		emitPostEvent('comment:reaction', post, {
			postId: row.postId,
			commentId,
			actorId,
			reaction: null,
			reactionCount: (row.reactions || []).length,
		});
		return { message: 'Da go tuong tac binh luan', comment: await this.mapComment(row, actorId) };
	}

	async deleteComment(actor: any, commentId: string) {
		const actorId = Number(actor?.id || actor?.userId || actor || 0);
		const actorRole = String(actor?.role || '').toLowerCase();
		const canModerate = actorRole === 'admin' || actorRole === 'moderator';
		const row = await this.findCommentById(commentId);
		if (!row) {
			throw new NotFoundException('Khong tim thay binh luan');
		}
		if (row.status !== 'visible') {
			if (canModerate) {
				return { message: 'Binh luan da duoc xu ly truoc do', alreadyDeleted: true };
			}
			throw new NotFoundException('Khong tim thay binh luan');
		}

		const post = await this.postService.getPostById(row.postId);
		if (Number(row.userId) !== Number(actorId) && Number(post.authorId) !== Number(actorId) && !canModerate) {
			throw new ForbiddenException('Bạn không có quyền xóa bình luận này');
		}

		row.status = 'deleted';
		row.updatedAt = new Date();
		await this.commentRepository.save(row);
		await this.postService.decreaseCommentCount(row.postId);
		const updatedPost = await this.postService.getPostById(row.postId);
		emitPostEvent('comment:deleted', updatedPost, {
			postId: row.postId,
			commentId,
			actorId,
			commentCount: Number(updatedPost.commentCount || 0),
		});
		return { message: 'Đã xóa bình luận' };
	}
}
