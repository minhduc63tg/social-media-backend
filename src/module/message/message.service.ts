import { BadRequestException, ForbiddenException, Injectable, NotFoundException } from "@nestjs/common";
import { InjectRepository } from "@nestjs/typeorm";
import { ObjectId } from "mongodb";
import { Repository } from "typeorm";
import { Message } from "./message.entity";
import { ConversationService } from "../conversation/conversation.service";
import { UserService } from "../user/user.service";
import { NotificationService } from "../notification/notification.service";
import { FriendshipService } from "../friendship/friendship.service";
import { UserStatus } from "../../common/enum/user-status.enum";
import { isAccountUsable } from "../../common/auth/account-status";
import { emitToConversation } from "../../common/socket/chat-socket";
import { asMongo, escapeRegex, notExpiredFilter, visibleMessagesFilter } from "../../common/database/mongo-query";
import { createDirectUploadUrl, deleteStoredFile, storeUpload } from "../../common/storage/storage";
import { decodeBase64Upload, UPLOAD_LIMITS } from "../../common/storage/upload-policy";
import { PostService } from "../post/post.service";
import { isPublicVisibility } from "../../common/social/visibility";
import { normalizeClientMessage, SYSTEM_MESSAGE_TYPES, type SystemMessageType } from "./message-types";

const MAX_SYSTEM_TEXT = 1000;

@Injectable()
export class MessageService {
	private readonly allowedMessageReactions = new Set(["smile", "sad", "like", "love", "wow", "cry", "angry"]);

	constructor(
		@InjectRepository(Message, "mongodb")
		private readonly messageRepository: Repository<Message>,
		private readonly conversationService: ConversationService,
		private readonly userService: UserService,
		private readonly notificationService: NotificationService,
		private readonly friendshipService: FriendshipService,
		private readonly postService: PostService,
	) {}

	private async hydrateMemberAvatars(conversation: any) {
		const members = conversation?.members || [];
		if (!members.length) return;
		const avatarMap = await this.userService.getAvatarMap(members.map((m: any) => Number(m.userId)));
		for (const member of members) {
			if (avatarMap.has(Number(member.userId))) {
				member.avatarUrl = avatarMap.get(Number(member.userId)) || null;
			}
		}
	}

	private mapMessage(row: any, viewerUserId?: number, conversation?: any) {
		const senderId = Number(row.senderId || 0);
		const senderMember = (conversation?.members || []).find((item: any) => Number(item.userId) === senderId);
		const senderName = senderMember?.nickname || row.senderName || row.meta?.senderName || senderMember?.fullName || `Người dùng #${senderId}`;
		const senderAvatar = senderMember?.avatarUrl || row.senderAvatar || row.meta?.senderAvatar || null;
		const reactions = (row.reactions || []).map((item: any) => ({
			userId: Number(item.userId),
			reaction: String(item.type || item.reaction || "like"),
			createdAt: item.createdAt || null,
		}));
		const viewerReaction = reactions.find((item: any) => Number(item.userId) === Number(viewerUserId))?.reaction || null;
		const readBy = (row.readBy || []).map((item: any) => ({
			userId: Number(item.userId),
			at: item.at || item.readAt || null,
		}));
		const deliveredTo = (row.deliveredTo || []).map((item: any) => ({
			userId: Number(item.userId),
			at: item.at || item.deliveredAt || null,
		}));
		const recipientIds = (conversation?.members || [])
			.map((item: any) => Number(item.userId))
			.filter((id: number) => id > 0 && id !== senderId);
		const seenCount = readBy.filter((item: any) => recipientIds.includes(Number(item.userId))).length;
		const deliveredCount = deliveredTo.filter((item: any) => recipientIds.includes(Number(item.userId))).length;
		const status = seenCount > 0 ? "seen" : deliveredCount > 0 ? "delivered" : "sent";

		return {
			id: String(row._id),
			conversationId: row.conversationId,
			senderId,
			senderName,
			senderAvatar,
			type: row.type,
			text: row.isRecalled ? "Tin nhắn đã được thu hồi" : row.text || null,
			mediaUrl: row.isRecalled ? null : row.mediaUrl || null,
			fileName: row.fileName || null,
			mimeType: row.mimeType || null,
			fileSize: row.fileSize || null,
			meta: row.meta || null,
			links: Array.isArray(row.links) ? row.links : this.extractLinks(row.text),
			status,
			readBy,
			deliveredTo,
			reactionCount: reactions.length,
			viewerReaction,
			reactions,
			createdAt: row.createdAt,
			updatedAt: row.updatedAt,
			expiresAt: row.expiresAt || null,
			isDeleted: Boolean(row.isRecalled),
			isRecalled: Boolean(row.isRecalled),
			isPinned: (conversation?.pinnedMessageIds || []).map(String).includes(String(row._id)),
			replyTo: row.meta?.replyTo || null,
		};
	}

	private extractLinks(value: unknown) {
		const matches = String(value || "").match(/https?:\/\/[^\s<>()]+/gi) || [];
		return [...new Set(matches.map((item) => item.replace(/[.,!?;:]+$/, "")))];
	}

	private isVisibleAfterHistoryClear(row: any, conversation: any, actorId: number) {
		const member = (conversation?.members || []).find((item: any) => Number(item.userId) === Number(actorId));
		if (!member?.deletedHistoryAt) return true;
		const rowTime = new Date(row.createdAt).getTime();
		const clearedTime = new Date(member.deletedHistoryAt).getTime();
		return Number.isNaN(rowTime) || Number.isNaN(clearedTime) || rowTime > clearedTime;
	}

	private isExpiredMessage(row: any) {
		if (!row?.expiresAt) return false;
		const expiresAt = new Date(row.expiresAt).getTime();
		return !Number.isNaN(expiresAt) && expiresAt <= Date.now();
	}

	private getConversationExpiresAt(conversation: any, createdAt: Date) {
		const seconds = Number(conversation?.autoDeleteAfterSeconds || 0);
		if (!seconds || seconds <= 0) return null;
		return new Date(createdAt.getTime() + seconds * 1000);
	}

	/** Điều kiện chung để gửi/chuyển tiếp tin vào một hội thoại: tài khoản còn quyền và không bị chặn (chat 1-1). */
	private async assertCanPostToConversation(actorId: number, conversation: any) {
		await this.assertCanSendMessage(actorId);
		if (conversation?.type === "direct") {
			const peer = (conversation.members || []).find((member: any) => Number(member.userId) !== Number(actorId));
			if (peer && await this.friendshipService.isBlockedBetween(actorId, Number(peer.userId))) {
				throw new ForbiddenException("Không thể gửi tin nhắn vì một trong hai bên đã chặn người còn lại");
			}
		}
	}

	/** Ảnh chụp nội dung tin được trả lời (lưu vào meta.replyTo). Bỏ qua nếu id không hợp lệ hoặc khác hội thoại. */
	private async buildReplyPreview(replyToId: unknown, conversation: any, actorId: number) {
		const id = String(replyToId || "").trim();
		if (!id || !ObjectId.isValid(id)) return null;
		const target: any = await this.messageRepository.findOne({ where: { _id: new ObjectId(id) as any } });
		if (!target || String(target.conversationId) !== String(conversation._id)) return null;
		if ((target.deletedForUserIds || []).some((uid: number) => Number(uid) === Number(actorId))) return null;
		const mapped = this.mapMessage(target, actorId, conversation);
		return {
			id: mapped.id,
			senderId: mapped.senderId,
			senderName: mapped.senderName,
			text: mapped.text,
			type: mapped.type,
		};
	}

	private async assertCanSendMessage(actorId: number) {
		const user = await this.userService.findOne(actorId);
		if (!user) {
			throw new ForbiddenException("Tài khoản không còn khả dụng");
		}
		if (!isAccountUsable(user)) {
			throw new ForbiddenException("Tài khoản đang bị khóa nên không thể gửi tin nhắn");
		}
		if (user.status === UserStatus.RESTRICTED) {
			throw new ForbiddenException("Tài khoản đang bị hạn chế nên không thể gửi tin nhắn");
		}
	}

	private async markDelivered(rows: any[], conversation: any, actorId: number) {
		const now = new Date();
		for (const row of rows as any[]) {
			if (Number(row.senderId) === Number(actorId)) continue;
			const deliveredTo = Array.isArray(row.deliveredTo) ? [...row.deliveredTo] : [];
			if (deliveredTo.some((item: any) => Number(item.userId) === Number(actorId))) continue;
			deliveredTo.push({ userId: actorId, at: now });
			row.deliveredTo = deliveredTo;
			row.updatedAt = now;
			await this.messageRepository.save(row);
			emitToConversation(row.conversationId, "message:delivery", {
				conversationId: row.conversationId,
				messageId: String(row._id),
				userId: actorId,
				deliveredAt: now,
			});
		}
	}

	private shouldNotifyMember(member: any) {
		if (member.notificationsEnabled === false && !member.mutedUntil) return false;
		if (!member.mutedUntil) return true;
		const mutedUntil = new Date(member.mutedUntil).getTime();
		return Number.isNaN(mutedUntil) || mutedUntil <= Date.now();
	}

	private sanitizeFileName(name: string) {
		return String(name || "file")
			.replace(/[^a-zA-Z0-9._-]/g, "-")
			.replace(/-+/g, "-")
			.slice(0, 120);
	}

	/**
	 * Chỉ xóa file thuộc thư mục của chính hội thoại chứa tin nhắn (`uploads/messages/{conversationId}/`)
	 * và không còn tin nào khác (ví dụ tin chuyển tiếp) dùng chung.
	 */
	private async deleteMediaUrl(fileUrl: string | null | undefined, conversationId: string, ignoreMessageId?: string) {
		if (!fileUrl || !conversationId) return;

		const sharedRows = await this.messageRepository.find({ where: { mediaUrl: fileUrl } as any });
		const isStillReferenced = (sharedRows as any[]).some((item) =>
			String(item._id) !== String(ignoreMessageId || "") && !item.isRecalled,
		);
		if (isStillReferenced) return;

		await deleteStoredFile(fileUrl, `uploads/messages/${conversationId}/`);
	}

	/** Điều kiện Mongo cho bộ lọc của màn chat (người gửi, loại tin, ngày gửi, từ khóa). */
	private buildFacetFilter(filters?: { senderId?: number; type?: string; sentDate?: string; q?: string }) {
		const and: any[] = [];
		if (filters?.senderId) and.push({ senderId: Number(filters.senderId) });
		const keyword = String(filters?.q || "").trim();
		if (keyword) and.push({ text: { $regex: escapeRegex(keyword), $options: "i" } });
		const wantedType = String(filters?.type || "").trim().toLowerCase();
		if (wantedType === "link") {
			and.push({ $or: [{ type: "link" }, { "links.0": { $exists: true } }, { text: { $regex: "https?://", $options: "i" } }] });
		} else if (wantedType === "text") {
			and.push({ $or: [{ type: "text" }, { type: null }] });
		} else if (wantedType) {
			and.push({ type: wantedType });
		}
		if (filters?.sentDate) {
			const day = new Date(filters.sentDate);
			if (Number.isNaN(day.getTime())) return null; // ngày không hợp lệ → không có kết quả (giống trước)
			const start = new Date(day.toISOString().slice(0, 10) + "T00:00:00.000Z");
			and.push({ createdAt: { $gte: start, $lt: new Date(start.getTime() + 86_400_000) } });
		}
		return and;
	}

	async listMessages(
		actorId: number,
		conversationId: string,
		limit = 30,
		beforeId?: string,
		filters?: { senderId?: number; type?: string; sentDate?: string; q?: string },
	) {
		const conversation = await this.conversationService.ensureMembership(conversationId, actorId);
		await this.hydrateMemberAvatars(conversation);
		const take = Math.min(Math.max(Number(limit || 30), 1), 100);
		const facets = this.buildFacetFilter(filters);
		if (!facets) return { messages: [] };

		const and: any[] = [notExpiredFilter(), ...facets];
		if (beforeId && ObjectId.isValid(beforeId)) and.push({ _id: { $lt: new ObjectId(beforeId) } });
		const rows = await asMongo(this.messageRepository).find({
			where: { ...visibleMessagesFilter(conversation, actorId), $and: and },
			order: { createdAt: "DESC", _id: "DESC" } as any,
			take,
		});
		await this.markDelivered(rows, conversation, actorId);

		return { messages: rows.reverse().map((item) => this.mapMessage(item, actorId, conversation)) };
	}

	async sendMessage(actorId: number, conversationId: string, body: any) {
		const conversation = await this.conversationService.ensureMembership(conversationId, actorId);
		await this.assertCanPostToConversation(actorId, conversation);
		const replyTo = await this.buildReplyPreview(body?.replyToId, conversation, actorId);

		const input = normalizeClientMessage(body);
		const links = this.extractLinks(input.text);
		const type = input.type === "text" && links.length > 0 && links.join("") === String(input.text || "").trim() ? "link" : input.type;
		const baseMeta = input.type === "share_post" ? await this.buildSharedPostMeta(String(input.meta?.postId || ""), actorId) : input.meta;

		const now = new Date();
		const created = await this.messageRepository.save(
			this.messageRepository.create({
				conversationId,
				senderId: actorId,
				type,
				text: input.text,
				mediaUrl: input.mediaUrl,
				fileName: input.fileName,
				mimeType: input.mimeType,
				fileSize: input.fileSize,
				meta: replyTo ? { ...(baseMeta || {}), replyTo } : baseMeta,
				links,
				reactions: [],
				createdAt: now,
				updatedAt: now,
				expiresAt: this.getConversationExpiresAt(conversation, now),
				isRecalled: false,
				deletedForUserIds: [],
				deliveredTo: [],
				readBy: [],
			}),
		);

		const payload = this.mapMessage(created, actorId, conversation);
		await this.conversationService.touchLastMessage(conversationId, {
			id: payload.id,
			senderId: payload.senderId,
			senderName: payload.senderName,
			senderAvatar: payload.senderAvatar,
			type: payload.type,
			text: payload.text,
			mediaUrl: payload.mediaUrl,
			createdAt: payload.createdAt,
			expiresAt: payload.expiresAt || null,
		});
		emitToConversation(conversationId, "message:new", payload);

		for (const member of conversation.members || []) {
			if (Number(member.userId) === Number(actorId) || !this.shouldNotifyMember(member)) continue;
			await this.notificationService.createNotification({
				userId: member.userId,
				type: "message",
				title: "Tin nhắn mới",
				body: payload.text || "Bạn nhận được một tin nhắn đa phương tiện",
				meta: { conversationId, messageId: payload.id },
			});
		}

		return { message: payload };
	}

	/**
	 * Thẻ "chia sẻ bài viết": server tự lấy tác giả/nội dung/ảnh từ bài thật (client không giả được).
	 * Người gửi phải xem được bài. Bài không công khai (bạn bè/riêng tư) chỉ gửi kèm postId, không gửi nội dung.
	 */
	private async buildSharedPostMeta(postId: string, actorId: number) {
		const post: any = await this.postService.getViewablePost(postId, actorId);
		const author = await this.userService.findOne(Number(post.authorId));
		const isPublic = isPublicVisibility(post.visibility) && String(post.status || "published") === "published";
		return {
			postId: String(post._id),
			postAuthor: author?.displayName || "Người dùng",
			postAuthorUsername: author?.username || null,
			postContent: isPublic ? String(post.content || "").slice(0, 300) : "",
			postMediaUrl: isPublic ? post.mediaUrl || "" : "",
			restricted: !isPublic,
		};
	}

	/**
	 * Tin do hệ thống tạo (thẻ kèo, chia tiền, game, chúc mừng chuỗi lửa…): lưu, cập nhật tin cuối
	 * của hội thoại và phát `message:new`. Chỉ gọi từ code server — không có endpoint client.
	 */
	async postSystemMessage(
		conversationId: string,
		input: { type: SystemMessageType; text: string; meta?: Record<string, unknown>; senderId?: number },
	) {
		if (!(SYSTEM_MESSAGE_TYPES as readonly string[]).includes(input.type)) {
			throw new BadRequestException("Loại tin hệ thống không hợp lệ");
		}
		const conversation = await this.conversationService.getConversationById(conversationId);
		if (!conversation) throw new NotFoundException("Không tìm thấy cuộc trò chuyện");
		const now = new Date();
		const created = await this.messageRepository.save(
			this.messageRepository.create({
				conversationId,
				senderId: Number(input.senderId || 0),
				type: input.type,
				text: String(input.text || "").slice(0, MAX_SYSTEM_TEXT),
				mediaUrl: null,
				fileName: null,
				mimeType: null,
				fileSize: null,
				meta: { ...(input.meta || {}), system: true },
				links: [],
				reactions: [],
				createdAt: now,
				updatedAt: now,
				expiresAt: this.getConversationExpiresAt(conversation, now),
				isRecalled: false,
				deletedForUserIds: [],
				deliveredTo: [],
				readBy: [],
			}),
		);
		const payload = this.mapMessage(created, Number(input.senderId || 0), conversation);
		await this.conversationService.touchLastMessage(conversationId, {
			id: payload.id,
			senderId: payload.senderId,
			senderName: payload.senderName,
			senderAvatar: payload.senderAvatar,
			type: payload.type,
			text: payload.text,
			mediaUrl: null,
			createdAt: payload.createdAt,
			expiresAt: payload.expiresAt || null,
		});
		emitToConversation(conversationId, "message:new", payload);
		return payload;
	}

	async searchMessages(actorId: number, q: string) {
		const keyword = String(q || "").trim();
		if (!keyword) {
			throw new BadRequestException("Thiếu từ khóa tìm kiếm");
		}

		// Chỉ tìm trong các hội thoại mình là thành viên, lọc và giới hạn ngay trong DB.
		const conversations = await this.conversationService.listMemberConversations(actorId);
		if (!conversations.length) return { messages: [] };
		const byId = new Map(conversations.map((item: any) => [String(item._id), item]));
		const rows = await asMongo(this.messageRepository).find({
			where: {
				conversationId: { $in: [...byId.keys()] },
				deletedForUserIds: { $ne: Number(actorId) },
				isRecalled: { $ne: true },
				text: { $regex: escapeRegex(keyword), $options: "i" },
				$and: [notExpiredFilter()],
			},
			order: { createdAt: "DESC" },
			take: 50,
		});

		const messages = (rows as any[])
			.filter((item) => this.isVisibleAfterHistoryClear(item, byId.get(String(item.conversationId)), actorId))
			.map((item) => this.mapMessage(item, actorId, byId.get(String(item.conversationId))));
		return { messages };
	}

	async reactMessage(actorId: number, messageId: string, type: string) {
		const message = await this.messageRepository.findOne({ where: { _id: new ObjectId(messageId) as any } });
		if (!message || message.isRecalled) {
			throw new NotFoundException("Không tìm thấy tin nhắn");
		}
		if (this.isExpiredMessage(message)) {
			throw new NotFoundException("Không tìm thấy tin nhắn");
		}

		const conversation = await this.conversationService.ensureMembership(message.conversationId, actorId);
		const reactionType = String(type || "like");
		if (!this.allowedMessageReactions.has(reactionType)) {
			throw new BadRequestException("Cảm xúc tin nhắn không hợp lệ");
		}
		const reactions = (message.reactions || []).filter((item: any) => item.userId !== actorId);
		reactions.push({ userId: actorId, type: reactionType, createdAt: new Date() });
		message.reactions = reactions;
		message.updatedAt = new Date();
		const saved = await this.messageRepository.save(message);
		const payload = this.mapMessage(saved, actorId, conversation);
		emitToConversation(message.conversationId, "message:reaction", {
			conversationId: message.conversationId,
			message: payload,
		});
		return { message: "Đã cập nhật tương tác tin nhắn", chatMessage: this.mapMessage(saved, actorId) };
	}

	async removeReaction(actorId: number, messageId: string) {
		const message = await this.messageRepository.findOne({ where: { _id: new ObjectId(messageId) as any } });
		if (!message || message.isRecalled) {
			throw new NotFoundException("Không tìm thấy tin nhắn");
		}
		if (this.isExpiredMessage(message)) {
			throw new NotFoundException("Không tìm thấy tin nhắn");
		}
		const conversation = await this.conversationService.ensureMembership(message.conversationId, actorId);
		message.reactions = (message.reactions || []).filter((item: any) => item.userId !== actorId);
		message.updatedAt = new Date();
		const saved = await this.messageRepository.save(message);
		const payload = this.mapMessage(saved, actorId, conversation);
		emitToConversation(message.conversationId, "message:reaction", {
			conversationId: message.conversationId,
			message: payload,
		});
		return { message: "Đã gỡ tương tác tin nhắn", chatMessage: this.mapMessage(saved, actorId) };
	}

	async recallMessage(actorId: number, messageId: string) {
		const message = await this.messageRepository.findOne({ where: { _id: new ObjectId(messageId) as any } });
		if (!message) {
			throw new NotFoundException("Không tìm thấy tin nhắn");
		}

		const conversation = await this.conversationService.ensureMembership(message.conversationId, actorId);
		if (Number(message.senderId) !== Number(actorId)) {
			throw new ForbiddenException("Bạn chỉ có thể thu hồi tin nhắn của mình");
		}

		const recalledMediaUrl = message.mediaUrl;
		message.isRecalled = true;
		message.updatedAt = new Date();
		const saved = await this.messageRepository.save(message);
		await this.deleteMediaUrl(recalledMediaUrl, String(message.conversationId), String(saved._id));
		const payload = this.mapMessage(saved, actorId, conversation);

		// Auto-unpin nếu tin nhắn đang được ghim
		const pinnedIds = (conversation.pinnedMessageIds || []).map(String);
		const wasPinned = pinnedIds.includes(String(saved._id));
		if (wasPinned) {
			await this.conversationService.unpinMessage(message.conversationId, actorId, String(saved._id));
		}

		emitToConversation(message.conversationId, "message:updated", {
			conversationId: message.conversationId,
			message: payload,
			unpinnedMessageId: wasPinned ? String(saved._id) : undefined,
		});
		return { message: "Đã thu hồi tin nhắn", chatMessage: payload };
	}

	async forwardMessage(actorId: number, messageId: string, targetConversationId: string) {
		const message = await this.messageRepository.findOne({ where: { _id: new ObjectId(messageId) as any } });
		if (!message || message.isRecalled) {
			throw new NotFoundException("Không tìm thấy tin nhắn");
		}
		if (this.isExpiredMessage(message)) {
			throw new NotFoundException("Không tìm thấy tin nhắn");
		}

		await this.conversationService.ensureMembership(message.conversationId, actorId);
		if ((SYSTEM_MESSAGE_TYPES as readonly string[]).includes(String(message.type))) {
			throw new BadRequestException("Không thể chuyển tiếp tin nhắn hệ thống");
		}
		const targetConversation = await this.conversationService.ensureMembership(targetConversationId, actorId);
		await this.assertCanPostToConversation(actorId, targetConversation);
		const { replyTo: _droppedReply, ...forwardMeta } = (message.meta || {}) as any;

		const now = new Date();
		const forwarded = await this.messageRepository.save(
			this.messageRepository.create({
				conversationId: targetConversationId,
				senderId: actorId,
				type: message.type,
				text: message.text,
				mediaUrl: message.mediaUrl,
				fileName: message.fileName,
				mimeType: message.mimeType,
				fileSize: message.fileSize,
				meta: {
					...forwardMeta,
					forwardedFromMessageId: String(message._id),
					forwardedFromConversationId: message.conversationId,
				},
				reactions: [],
				links: Array.isArray(message.links) ? message.links : this.extractLinks(message.text),
				createdAt: now,
				updatedAt: now,
				expiresAt: this.getConversationExpiresAt(targetConversation, now),
				isRecalled: false,
				deletedForUserIds: [],
				deliveredTo: [],
				readBy: [],
			}),
		);

		const payload = this.mapMessage(forwarded, actorId, targetConversation);
		await this.conversationService.touchLastMessage(targetConversationId, {
			id: payload.id,
			senderId: payload.senderId,
			senderName: payload.senderName,
			senderAvatar: payload.senderAvatar,
			type: payload.type,
			text: payload.text,
			mediaUrl: payload.mediaUrl,
			createdAt: payload.createdAt,
		});
		emitToConversation(targetConversationId, "message:new", payload);

		for (const member of targetConversation.members || []) {
			if (Number(member.userId) === Number(actorId) || !this.shouldNotifyMember(member)) continue;
			await this.notificationService.createNotification({
				userId: member.userId,
				type: "message",
				title: "Tin nhắn được chuyển tiếp",
				body: payload.text || "Bạn nhận được một tin nhắn đa phương tiện",
				meta: { conversationId: targetConversationId, messageId: payload.id },
			});
		}

		return { message: "Đã chuyển tiếp tin nhắn", chatMessage: payload };
	}

	async deleteMessage(actor: any, messageId: string) {
		const actorId = Number(actor?.id || actor?.userId || actor || 0);
		const message = await this.messageRepository.findOne({ where: { _id: new ObjectId(messageId) as any } });
		if (!message) {
			throw new NotFoundException("Không tìm thấy tin nhắn");
		}

		const actorRole = String(actor?.role || '').toLowerCase();
		const canModerate = actorRole === 'admin' || actorRole === 'moderator';
		const conversation = canModerate
			? await this.conversationService.getConversationById(message.conversationId)
			: await this.conversationService.ensureMembership(message.conversationId, actorId);
		if (!conversation) {
			throw new NotFoundException("Không tìm thấy hội thoại");
		}

		if (canModerate && Number(message.senderId) !== Number(actorId)) {
			message.isRecalled = true;
			message.meta = {
				...(message.meta || {}),
				moderatedBy: actorId,
				moderatedRole: actorRole,
				moderatedAt: new Date().toISOString(),
			};
		} else {
			const deletedForUserIds = Array.isArray(message.deletedForUserIds) ? [...message.deletedForUserIds] : [];
			if (!deletedForUserIds.some((uid) => Number(uid) === Number(actorId))) {
				deletedForUserIds.push(actorId);
			}
			message.deletedForUserIds = deletedForUserIds;
		}
		message.updatedAt = new Date();
		await this.messageRepository.save(message);

		// Auto-unpin nếu tin nhắn đang được ghim
		const pinnedIds = (conversation.pinnedMessageIds || []).map(String);
		const wasPinned = pinnedIds.includes(String(message._id));
		const actorIsMember = (conversation.members || []).some((item: any) => Number(item.userId) === Number(actorId));
		if (wasPinned && actorIsMember) {
			await this.conversationService.unpinMessage(message.conversationId, actorId, String(message._id));
		}

		if (Number(message.senderId) === Number(actorId) || canModerate) {
			emitToConversation(message.conversationId, "message:deleted", {
				conversationId: message.conversationId,
				messageId: String(message._id),
				deletedBy: actorId,
				unpinnedMessageId: wasPinned ? String(message._id) : undefined,
			});
		}

		return { message: canModerate ? "Đã khóa tin nhắn vi phạm" : "Đã xóa tin nhắn ở phía bạn" };
	}

	async clearConversationMessages(actorId: number, conversationId: string) {
		await this.conversationService.clearHistoryCursor(conversationId, actorId);
		await asMongo(this.messageRepository).updateMany(
			{ conversationId, deletedForUserIds: { $ne: Number(actorId) } },
			{ $push: { deletedForUserIds: Number(actorId) } as any, $set: { updatedAt: new Date() } },
		);

		return { message: "Đã xóa đoạn chat ở phía bạn" };
	}

	async markConversationRead(actorId: number, conversationId: string, lastReadMessageId?: string | null) {
		const conversation = await this.conversationService.ensureMembership(conversationId, actorId);
		const now = new Date();
		const mongo = asMongo(this.messageRepository);
		// Chỉ lấy id các tin người khác gửi mà mình chưa đọc, rồi cập nhật một lượt.
		const unread = await mongo.find({
			where: {
				...visibleMessagesFilter(conversation, actorId),
				senderId: { $ne: Number(actorId) },
				"readBy.userId": { $ne: Number(actorId) },
				$and: [notExpiredFilter(now)],
			},
			select: ["_id"] as any,
			order: { createdAt: "ASC" },
		});
		const ids = (unread as any[]).map((row) => row._id);
		if (ids.length) {
			await mongo.updateMany(
				{ _id: { $in: ids } },
				{ $push: { readBy: { userId: Number(actorId), at: now } } as any, $set: { updatedAt: now } },
			);
			for (const id of ids) {
				emitToConversation(conversationId, "message:seen", {
					conversationId,
					messageId: String(id),
					userId: actorId,
					seenAt: now,
				});
			}
		}
		const effectiveLastId = ids.length ? String(ids[ids.length - 1]) : lastReadMessageId || null;
		await this.conversationService.setSeen(conversationId, actorId, effectiveLastId);
		return { message: "Đã cập nhật trạng thái đã xem" };
	}

	async getSharedConversationContent(actorId: number, conversationId: string) {
		const conversation = await this.conversationService.ensureMembership(conversationId, actorId);
		// Chỉ lấy tin có media hoặc link (tối đa 300 tin gần nhất).
		const visible = await asMongo(this.messageRepository).find({
			where: {
				...visibleMessagesFilter(conversation, actorId),
				isRecalled: { $ne: true },
				$and: [
					notExpiredFilter(),
					{ $or: [{ mediaUrl: { $nin: [null, ""] } }, { type: "link" }, { "links.0": { $exists: true } }] },
				],
			},
			order: { createdAt: "DESC" },
			take: 300,
		});
		const mapped = visible.map((item) => this.mapMessage(item, actorId, conversation));
		return {
			photosVideos: mapped.filter((item) => item.type === "image" || item.type === "video"),
			files: mapped.filter((item) => item.type === "file" || (item.mediaUrl && item.type !== "image" && item.type !== "video")),
			links: mapped.filter((item) => item.type === "link" || (item.links || []).length > 0),
		};
	}

	async pinMessage(actorId: number, messageId: string) {
		const message = await this.messageRepository.findOne({ where: { _id: new ObjectId(messageId) as any } });
		if (!message) {
			throw new NotFoundException("Không tìm thấy tin nhắn");
		}
		await this.conversationService.pinMessage(message.conversationId, actorId, messageId);
		return { message: "Đã ghim tin nhắn" };
	}

	async unpinMessage(actorId: number, messageId: string) {
		const message = await this.messageRepository.findOne({ where: { _id: new ObjectId(messageId) as any } });
		if (!message) {
			throw new NotFoundException("Không tìm thấy tin nhắn");
		}
		await this.conversationService.unpinMessage(message.conversationId, actorId, messageId);
		return { message: "Đã bỏ ghim tin nhắn" };
	}

	/** Kiểm tra conversationId hợp lệ + người gọi là thành viên trước khi cho upload. */
	private async assertCanUpload(actorId: number, conversationId: string) {
		const id = String(conversationId || "").trim();
		if (!ObjectId.isValid(id) || String(new ObjectId(id)) !== id.toLowerCase()) {
			throw new BadRequestException("Mã hội thoại không hợp lệ");
		}
		await this.assertCanSendMessage(actorId);
		await this.conversationService.ensureMembership(id, actorId);
		return String(new ObjectId(id));
	}

	async getMessageUploadUrl(actorId: number, rawConversationId: string, body: any) {
		const conversationId = await this.assertCanUpload(actorId, rawConversationId);
		const fileName = this.sanitizeFileName(body?.fileName || `file-${Date.now()}`);
		return createDirectUploadUrl(
			`uploads/messages/${conversationId}/${Date.now()}-${fileName}`,
			body?.contentType || "application/octet-stream",
		);
	}

	async uploadMessageBase64(actorId: number, rawConversationId: string, body: any) {
		const conversationId = await this.assertCanUpload(actorId, rawConversationId);
		const fileName = this.sanitizeFileName(body?.fileName || `file-${Date.now()}.bin`);
		const buffer = decodeBase64Upload(body?.base64Data, UPLOAD_LIMITS.message);
		const contentType = body?.contentType || "application/octet-stream";
		const { url, driver } = await storeUpload({
			key: `uploads/messages/${conversationId}/${Date.now()}-${fileName}`,
			buffer,
			contentType,
			fileName,
		});
		return {
			fileUrl: url,
			contentType,
			fileName,
			size: buffer.length,
			note: `Đã tải tệp lên (${driver}).`,
		};
	}
}
