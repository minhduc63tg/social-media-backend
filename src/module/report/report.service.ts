import { BadRequestException, ForbiddenException, Injectable, NotFoundException } from "@nestjs/common";
import { InjectRepository } from "@nestjs/typeorm";
import { ObjectId } from "mongodb";
import { In, Like, Repository } from "typeorm";
import { Report } from "./report.entity";
import { ReportStatus } from "../../common/enum/report-status.enum";
import { ReportType } from "../../common/enum/report-type.enum";
import { User } from "../user/user.entity";
import { Post } from "../post/post.entity";
import { Comment } from "../comment/comment.entity";
import { UserRole } from "../../common/enum/user-role.enum";
import { UserStatus } from "../../common/enum/user-status.enum";
import { AuditLog } from "../audit-log/audit-log.entity";
import { RefreshToken } from "../auth/refresh-token.entity";
import { asMongo } from "../../common/database/mongo-query";
import { Notification } from "../notification/notification.entity";
import { clearChatUserRevocation, emitPostEvent, emitToStaff, emitToUser, revokeChatUserSessions } from "../../common/socket/chat-socket";
import { SystemSettingService } from "../system-setting/system-setting.service";
import { assertPasswordPolicy } from "../../common/auth/password-policy";
import { Message } from "../message/message.entity";
import { notifyWebRevalidate } from "../../common/utils/web-revalidate";
import { PushService } from "../push/push.service";
import { AnonQuestion } from "../ask/anon-question.entity";

const MODERATION_POST_STATUSES = new Set(["published", "hidden", "deleted"]);

function toClientUser(user: any) {
	const permissions = typeof user?.permissions === 'string'
		? user.permissions.split(',').map((item: string) => item.trim()).filter(Boolean)
		: Array.isArray(user?.permissions) ? user.permissions : [];
	return {
		id: user?.userId,
		username: user?.username || null,
		email: user?.email || null,
		phone: user?.phone || null,
		fullName: user?.displayName || user?.fullName || '',
		avatarUrl: user?.avatarUrl || null,
		role: String(user?.role || '').toLowerCase(),
		accountStatus: String(user?.status || user?.accountStatus || '').toLowerCase(),
		isVerified: Boolean(user?.isVerified),
		lockedUntil: user?.lockedUntil || null,
		warningCount: Number(user?.warningCount || 0),
		restrictionReason: user?.restrictionReason || null,
		permissions,
	};
}

function roleOf(actor: any) {
	return String(actor?.role || '').toUpperCase();
}

function isAdmin(actor: any) {
	return roleOf(actor) === UserRole.ADMIN;
}

function isModerator(actor: any) {
	return roleOf(actor) === UserRole.MODERATOR;
}

const DEFAULT_MODERATOR_PERMISSIONS = [
	'manage_posts',
	'manage_reports',
	'manage_comments',
	'manage_users',
];

function normalizePermissions(value: any, fallback: string[] = []) {
	const raw = Array.isArray(value)
		? value
		: typeof value === 'string'
			? value.split(',')
			: fallback;
	return Array.from(new Set(raw.map((item: any) => String(item || '').trim()).filter(Boolean)));
}

@Injectable()
export class ReportService {
	constructor(
		@InjectRepository(Report, 'mariadb')
		private readonly reportRepository: Repository<Report>,
		@InjectRepository(User, 'mariadb')
		private readonly userRepository: Repository<User>,
		@InjectRepository(Post, 'mongodb')
		private readonly postRepository: Repository<Post>,
		@InjectRepository(Comment, 'mongodb')
		private readonly commentRepository: Repository<Comment>,
		@InjectRepository(AuditLog, 'mariadb')
		private readonly auditLogRepository: Repository<AuditLog>,
		@InjectRepository(RefreshToken, 'mariadb')
		private readonly refreshTokenRepository: Repository<RefreshToken>,
		@InjectRepository(Notification, 'mongodb')
		private readonly notificationRepository: Repository<Notification>,
		@InjectRepository(Message, 'mongodb')
		private readonly messageRepository: Repository<Message>,
		private readonly systemSettingService: SystemSettingService,
		private readonly pushService?: PushService,
		@InjectRepository(AnonQuestion, 'mongodb')
		private readonly questionRepository?: Repository<AnonQuestion>,
	) {}

	private async notifyModerationAction(userId: number, title: string, body: string, meta: any = {}) {
		const notification = await this.notificationRepository.save(
			this.notificationRepository.create({
				userId: Number(userId),
				type: 'moderation',
				title,
				body,
				meta,
				isRead: false,
				createdAt: new Date(),
			}),
		);
		emitToUser(Number(userId), 'notification:new', {
			id: String((notification as any)._id),
			userId: Number(userId),
			type: 'moderation',
			title,
			body,
			meta,
			isRead: false,
			createdAt: (notification as any).createdAt,
		});
	}

	private emitUserChanged(user: any, actor: any, action = 'updated') {
		const payload = {
			user: toClientUser(user),
			userId: Number(user?.userId || user?.id || 0),
			actorId: actor?.id || null,
			action,
			updatedAt: new Date().toISOString(),
		};
		// Payload có email/SĐT → chỉ gửi cho staff và chính người dùng đó.
		emitToStaff('user:updated', payload);
		emitToStaff('user:moderation-updated', payload);
		if (payload.userId) emitToUser(payload.userId, 'user:updated', payload);
	}

	private async enrichReports(rows: any[]): Promise<any[]> {
		const userIds = new Set<number>();
		rows.forEach((r) => {
			if (r.userId) userIds.add(Number(r.userId));
			if (r.reviewerId) userIds.add(Number(r.reviewerId));
			if (r.assignedTo) userIds.add(Number(r.assignedTo));
		});
		const userMap = new Map<number, string>();
		if (userIds.size > 0) {
			const users = await this.userRepository.find({ where: { userId: In([...userIds]) } });
			users.forEach((u) => userMap.set(u.userId, u.displayName || u.username || `#${u.userId}`));
		}
		return rows.map((r) => ({
			...r,
			// Alias cho client (app đọc id/targetType/details/createdAt).
			id: r.reportId,
			targetType: String(r.reportType || '').toLowerCase(),
			details: r.description,
			createdAt: r.createAt,
			reporterName: r.userId ? (userMap.get(Number(r.userId)) || null) : null,
			reviewerName: r.reviewerId ? (userMap.get(Number(r.reviewerId)) || null) : null,
			assigneeName: r.assignedTo ? (userMap.get(Number(r.assignedTo)) || null) : null,
		}));
	}

	/**
	 * Đối tượng bị báo cáo (bài viết / bình luận / tin nhắn / câu hỏi ẩn danh / người dùng) kèm tác giả,
	 * để kiểm duyệt viên xem và xử lý ngay người vi phạm. Không trả email/SĐT.
	 */
	private async loadReportTarget(reportType: string, targetId: string, viewerId = 0) {
		const type = String(reportType || '').toUpperCase();
		const id = String(targetId || '');
		const base = { type: type.toLowerCase(), id, exists: false } as any;
		try {
			let authorId = 0;
			if (type === 'POST' && ObjectId.isValid(id)) {
				const post: any = await this.postRepository.findOne({ where: { _id: new ObjectId(id) as any } as any });
				if (post) {
					Object.assign(base, { exists: true, content: post.content || '', mediaUrl: post.mediaUrl || null, status: post.status || 'published', visibility: post.visibility || 'public', createdAt: post.createdAt });
					authorId = Number(post.authorId || 0);
				}
			} else if (type === 'COMMENT' && ObjectId.isValid(id)) {
				const comment: any = await this.commentRepository.findOne({ where: { _id: new ObjectId(id) as any } as any });
				if (comment) {
					Object.assign(base, { exists: true, content: comment.content || comment.text || '', mediaUrl: comment.file || null, status: comment.status || 'visible', postId: comment.postId || null, createdAt: comment.createdAt });
					authorId = Number(comment.userId || 0);
				}
			} else if (type === 'MESSAGE' && ObjectId.isValid(id)) {
				const message: any = await this.messageRepository.findOne({ where: { _id: new ObjectId(id) as any } as any });
				if (message) {
					Object.assign(base, { exists: true, content: message.isRecalled ? '(đã thu hồi)' : message.text || '', mediaUrl: message.isRecalled ? null : message.mediaUrl || null, status: message.isRecalled ? 'recalled' : 'visible', createdAt: message.createdAt });
					authorId = Number(message.senderId || 0);
				}
			} else if (type === 'QUESTION' && ObjectId.isValid(id)) {
				const question: any = await this.questionRepository?.findOne({ where: { _id: new ObjectId(id) as any } as any });
				if (question) {
					const owner = await this.userRepository.findOne({ where: { userId: Number(question.toUserId) } });
					Object.assign(base, {
						exists: true,
						content: question.text || '',
						answer: question.answer || null,
						status: question.status,
						createdAt: question.createdAt,
						recipient: owner ? { id: owner.userId, username: owner.username || null, fullName: owner.displayName } : null,
					});
					// Người gửi (nếu đã đăng nhập) chỉ lộ cho kiểm duyệt viên. Kiểm duyệt viên là CHÍNH người nhận
					// thì không được xem, nếu không họ có thể tự báo cáo để lật danh tính người hỏi mình.
					if (viewerId !== Number(question.toUserId)) authorId = Number(question.senderUserId || 0);
				}
			} else if (type === 'USER' && /^\d+$/.test(id)) {
				authorId = Number(id);
				base.exists = true;
			}
			if (authorId) {
				const author = await this.userRepository.findOne({ where: { userId: authorId } });
				if (author) {
					const client = toClientUser(author);
					base.author = { id: client.id, username: client.username, fullName: client.fullName, avatarUrl: client.avatarUrl, role: client.role, accountStatus: client.accountStatus, warningCount: client.warningCount };
				}
				if (type === 'USER' && !author) base.exists = false;
			}
		} catch {
			// targetId không hợp lệ → trả exists: false
		}
		return base;
	}

	private assertAdmin(actor: any) {
		if (!isAdmin(actor)) {
			throw new ForbiddenException('Chỉ admin mới có quyền truy cập');
		}
	}

	private assertStaff(actor: any, permission?: string) {
		if (!isAdmin(actor) && !isModerator(actor)) {
			throw new ForbiddenException('Chỉ admin hoặc kiểm duyệt viên mới có quyền truy cập');
		}
	}

	private assertPermission(actor: any, permission: string) {
		if (isAdmin(actor)) return;
		if (!isModerator(actor)) {
			throw new ForbiddenException('Only staff can access this resource');
		}
		const permissions = normalizePermissions(actor?.permissions, []);
		if (permissions.length > 0 && !permissions.includes(permission)) {
			throw new ForbiddenException('Moderator does not have permission for this action');
		}
	}

	private revokeUserSession(userId: number, reason: string) {
		void this.refreshTokenRepository.delete({ userId }).catch(() => undefined);
		// Tài khoản bị khóa/xóa: thiết bị cũ không nhận push nữa.
		void this.pushService?.unregisterAll(userId).catch(() => undefined);
		revokeChatUserSessions(userId, reason);
	}

	private async audit(actor: any, action: string, targetType: string, targetId?: string | number | null, description?: string | null) {
		const { settings } = await this.systemSettingService.getAdminSettings();
		if (!settings.logging) return;
		await this.auditLogRepository.save(this.auditLogRepository.create({
			actorId: actor?.id ? Number(actor.id) : null,
			actorRole: roleOf(actor) || 'UNKNOWN',
			action,
			targetType,
			targetId: targetId === undefined || targetId === null ? null : String(targetId),
			description: description || null,
			createdAt: new Date(),
		}));
	}

	private normalizeReportStatus(status: string | undefined, fallback = ReportStatus.PENDING) {
		const raw = String(status || fallback).toUpperCase();
		if (raw === 'REVIEWED') return ReportStatus.IN_REVIEW;
		if (!Object.values(ReportStatus).includes(raw as ReportStatus)) {
			throw new BadRequestException('Trạng thái báo cáo không hợp lệ');
		}
		return raw as ReportStatus;
	}

	private normalizeReportType(value: string | undefined) {
		const raw = String(value || 'POST').toUpperCase();
		if (!Object.values(ReportType).includes(raw as ReportType)) {
			throw new BadRequestException('Loại báo cáo không hợp lệ');
		}
		return raw as ReportType;
	}

	private normalizeUserStatus(status: string | undefined, fallback = UserStatus.ACTIVE) {
		const raw = String(status || fallback).toUpperCase();
		if (!Object.values(UserStatus).includes(raw as UserStatus)) {
			throw new BadRequestException('Trạng thái tài khoản không hợp lệ');
		}
		return raw as UserStatus;
	}

	private normalizeUserRole(role: unknown) {
		const raw = String(role || '').toUpperCase();
		if (!Object.values(UserRole).includes(raw as UserRole)) {
			throw new BadRequestException('Vai trò không hợp lệ');
		}
		return raw as UserRole;
	}

	/** Trạng thái do admin áp đặt — moderator không được thay đổi. */
	private static readonly ADMIN_ONLY_STATUSES = [UserStatus.LOCKED, UserStatus.DELETED, UserStatus.BLOCKED, UserStatus.HIDDEN];

	/**
	 * Quy tắc chung khi staff tác động lên một tài khoản:
	 * - Không ai tự xử lý chính mình.
	 * - Moderator không được tác động lên ADMIN/MODERATOR, cũng như tài khoản đang ở trạng thái do admin áp đặt.
	 */
	private async loadModerationTarget(actor: any, userId: number) {
		const user = await this.userRepository.findOne({ where: { userId } });
		if (!user) throw new NotFoundException('Không tìm thấy người dùng');
		if (Number(actor?.id) === Number(user.userId)) {
			throw new ForbiddenException('Không thể tự thực hiện thao tác này trên tài khoản của mình');
		}
		if (!isAdmin(actor)) {
			const targetRole = String(user.role || '').toUpperCase();
			if (targetRole === UserRole.ADMIN || targetRole === UserRole.MODERATOR) {
				throw new ForbiddenException('Kiểm duyệt viên không thể xử lý tài khoản quản trị');
			}
			if (ReportService.ADMIN_ONLY_STATUSES.includes(user.status)) {
				throw new ForbiddenException('Tài khoản này đang được quản trị viên xử lý');
			}
		} else if (String(user.role || '').toUpperCase() === UserRole.ADMIN) {
			throw new ForbiddenException('Không thể xử lý tài khoản quản trị viên khác');
		}
		return user;
	}

	async submitReport(actorId: number, body: any) {
		const reason = body?.reason || 'Khác';
		const report = await this.reportRepository.save(
			this.reportRepository.create({
				status: ReportStatus.PENDING,
				createAt: new Date(),
				updatedAt: new Date(),
				description: body?.details || body?.description || reason,
				targetId: String(body?.targetId),
				resolutionNote: null,
				reviewerId: null,
				assignedTo: null,
				resolvedBy: null,
				reason,
				reportType: this.normalizeReportType(body?.targetType),
				userId: actorId,
			}),
		);
		emitToStaff('report:created', { report, actorId });
		emitToStaff('report:queueUpdated', { report, actorId });
		const { settings } = await this.systemSettingService.getAdminSettings();
		if (settings.notify) {
			emitToStaff('report:priorityCreated', { report, actorId });
		}

		return {
			message: 'Đã gửi báo cáo',
			report,
		};
	}

	async listReports(actor: any, status?: string, limit = 100) {
		this.assertStaff(actor);
		this.assertPermission(actor, 'manage_reports');

		const rows = await this.reportRepository.find({
			where: status ? { status: this.normalizeReportStatus(status) } : undefined,
			order: { createAt: 'DESC' },
			take: Math.min(Math.max(Number(limit || 100), 1), 200),
		});

		const enriched = await this.enrichReports(rows);
		return { reports: enriched };
	}

	async getReport(actor: any, reportId: number) {
		this.assertStaff(actor);
		this.assertPermission(actor, 'manage_reports');
		const report = await this.reportRepository.findOne({ where: { reportId } });
		if (!report) throw new NotFoundException('Không tìm thấy báo cáo');
		const [enriched] = await this.enrichReports([report]);
		const target = await this.loadReportTarget(String(report.reportType || ''), String(report.targetId || ''), Number(actor?.id || 0));
		// targetContent giữ cho client cũ (mobile).
		return { report: { ...enriched, target, targetContent: target.content ?? null } };
	}

	async reviewReport(actor: any, reportId: number, body: any) {
		this.assertStaff(actor);
		this.assertPermission(actor, 'manage_reports');

		const report = await this.reportRepository.findOne({ where: { reportId } });
		if (!report) {
			throw new NotFoundException('Không tìm thấy báo cáo');
		}

		report.status = this.normalizeReportStatus(body?.status, report.status);
		report.resolutionNote = body?.resolutionNote || body?.resolution || null;
		report.reviewerId = actor.id;
		if ([ReportStatus.RESOLVED, ReportStatus.REJECTED].includes(report.status)) {
			report.resolvedBy = actor.id;
		}
		report.updatedAt = new Date();
		await this.reportRepository.save(report);
		await this.audit(actor, 'Cập nhật trạng thái báo cáo', 'REPORT', reportId, report.resolutionNote);

		if (report.status === ReportStatus.IN_REVIEW) {
			emitToStaff('report:reviewing', { report, actorId: actor?.id || null });
		}
		if (report.status === ReportStatus.RESOLVED) {
			emitToStaff('report:resolved', { report, actorId: actor?.id || null });
		}
		emitToStaff('report:queueUpdated', { report, actorId: actor?.id || null });
		emitToStaff('report:updated', { report, actorId: actor?.id || null });
		return { message: 'Đã cập nhật trạng thái báo cáo', report };
	}

	async moderatePost(actor: any, postId: string, body: any) {
		this.assertStaff(actor);
		this.assertPermission(actor, 'manage_posts');

		if (!ObjectId.isValid(postId)) {
			throw new BadRequestException('ID bài viết không hợp lệ');
		}

		const post = await this.postRepository.findOne({ where: { _id: new ObjectId(postId) as any } as any });
		if (!post) {
			throw new NotFoundException('Không tìm thấy bài viết');
		}

		const nextStatus = String(body?.status || 'hidden').toLowerCase();
		if (!MODERATION_POST_STATUSES.has(nextStatus)) {
			throw new BadRequestException('Trạng thái bài viết không hợp lệ');
		}
		const previousStatus = String((post as any).status || 'published');
		(post as any).status = nextStatus;
		(post as any).updatedAt = new Date();
		await this.postRepository.save(post);
		// Trang công khai (ISR) của bài/tác giả làm mới ngay thay vì chờ 60s.
		notifyWebRevalidate({ postId, authorId: Number((post as any).authorId || 0) });
		if (nextStatus !== previousStatus && (post as any).authorId && nextStatus !== 'published') {
			const reason = body?.resolutionNote || body?.resolution || body?.reason;
			await this.notifyModerationAction(
				Number((post as any).authorId),
				nextStatus === 'deleted' ? 'Bài viết của bạn đã bị gỡ' : 'Bài viết của bạn đã bị ẩn',
				reason ? `Lý do: ${String(reason).slice(0, 200)}` : 'Bài viết vi phạm tiêu chuẩn cộng đồng.',
				{ action: `post_${nextStatus}`, postId },
			);
		}
		const author = await this.userRepository.findOne({ where: { userId: Number((post as any).authorId || 0) } });
		emitPostEvent('post:updated', post as any, {
			post: {
				id: String((post as any)._id || postId),
				authorId: (post as any).authorId,
				authorName: author?.displayName || 'Người dùng',
				authorAvatar: author?.avatarUrl || null,
				content: (post as any).content || '',
				mediaUrl: (post as any).mediaUrl || null,
				visibility: (post as any).visibility || 'public',
				status: (post as any).status || 'hidden',
				reactionCount: ((post as any).reactions || []).length,
				commentCount: Number((post as any).commentCount || 0),
				viewerReaction: null,
				createdAt: (post as any).createdAt,
				updatedAt: (post as any).updatedAt,
			},
			actorId: actor?.id || null,
		});
		await this.audit(actor, 'Kiểm duyệt bài viết', 'POST', postId, body?.resolutionNote || `Trạng thái: ${(post as any).status}`);

		return { message: 'Đã cập nhật trạng thái bài viết', post };
	}

	/** Gỡ (deleted) hoặc ẩn (hidden) một câu hỏi ẩn danh; chủ hộp thư không tự khôi phục được. */
	async moderateQuestion(actor: any, questionId: string, body: any) {
		this.assertStaff(actor);
		this.assertPermission(actor, 'manage_comments');
		const status = String(body?.status || 'hidden').toLowerCase();
		if (status !== 'hidden' && status !== 'deleted') throw new BadRequestException('Trạng thái câu hỏi không hợp lệ');
		const question = ObjectId.isValid(questionId)
			? await this.questionRepository?.findOne({ where: { _id: new ObjectId(questionId) as any } as any })
			: null;
		if (!question) throw new NotFoundException('Không tìm thấy câu hỏi');

		const wasPublic = question.status === 'answered';
		question.status = status;
		question.moderatedByStaff = true;
		question.updatedAt = new Date();
		await this.questionRepository!.save(question);

		if (wasPublic) {
			const ownerId = Number(question.toUserId);
			const owner = await this.userRepository.findOne({ where: { userId: ownerId } });
			notifyWebRevalidate({ questionId, authorId: ownerId, username: owner?.username || null });
			const reason = body?.resolutionNote || body?.reason;
			await this.notifyModerationAction(
				ownerId,
				'Một câu trả lời của bạn đã bị gỡ',
				reason ? `Lý do: ${String(reason).slice(0, 200)}` : 'Nội dung vi phạm tiêu chuẩn cộng đồng.',
				{ action: `question_${status}`, questionId },
			);
		}
		await this.audit(actor, 'Kiểm duyệt câu hỏi ẩn danh', 'QUESTION', questionId, body?.resolutionNote || `Trạng thái: ${status}`);
		return { message: 'Đã cập nhật câu hỏi', status };
	}

	async getAdminStats(actor: any) {
		this.assertAdmin(actor);

		// Đếm và cộng dồn ngay trong DB thay vì tải toàn bộ bài/bình luận/báo cáo.
		const sumReactions = async (repo: Repository<any>) => {
			const [row] = await asMongo(repo).aggregate([
				{ $project: { n: { $size: { $ifNull: ['$reactions', []] } } } },
				{ $group: { _id: null, total: { $sum: '$n' } } },
			]).toArray();
			return Number((row as any)?.total || 0);
		};
		const [users, posts, comments, pendingReports, resolvedReports, postReactions, commentReactions] = await Promise.all([
			this.userRepository.count(),
			this.postRepository.count(),
			this.commentRepository.count(),
			this.reportRepository.count({ where: { status: ReportStatus.PENDING } }),
			this.reportRepository.count({ where: { status: ReportStatus.RESOLVED } }),
			sumReactions(this.postRepository),
			sumReactions(this.commentRepository),
		]);
		const totalReactions = postReactions + commentReactions;

		return {
			stats: {
				totalUsers: users,
				totalPosts: posts,
				totalComments: comments,
				totalReactions,
				pendingReports,
				resolvedReports,
				totalCalls: 0,
				systemActivities: await this.auditLogRepository.count(),
			},
		};
	}

	async listUsers(actor: any, keyword = '', limit = 50) {
		this.assertStaff(actor);
		this.assertPermission(actor, 'manage_users');

		// Lọc trong DB trước rồi mới giới hạn (trước đây lấy N người đầu rồi mới lọc → tìm sót).
		const take = Math.min(Math.max(Number(limit || 50), 1), 200);
		const normalized = String(keyword || '').trim();
		const pattern = Like(`%${normalized}%`);
		const where = normalized
			? [
				{ displayName: pattern },
				{ email: pattern },
				{ phone: pattern },
				{ username: pattern },
				...(/^\d+$/.test(normalized) ? [{ userId: Number(normalized) }] : []),
			]
			: undefined;
		const rows = await this.userRepository.find({ where, order: { userId: 'DESC' }, take });
		const users = rows.map((item) => toClientUser(item));

		return { users };
	}

	async updateUser(actor: any, userId: number, body: any) {
		this.assertAdmin(actor);

		const user = await this.loadModerationTarget(actor, userId);

		if (body?.role) {
			user.role = this.normalizeUserRole(body.role);
		}
		if (body?.accountStatus) {
			(user as any).status = this.normalizeUserStatus(body.accountStatus);
		}
		if (body?.lockedUntil !== undefined) {
			(user as any).lockedUntil = body.lockedUntil ? new Date(body.lockedUntil) : null;
		}
		if (body?.restrictionReason !== undefined) {
			(user as any).restrictionReason = body.restrictionReason || null;
		}
		if ([UserStatus.BLOCKED, UserStatus.DELETED, UserStatus.LOCKED, UserStatus.TEMP_LOCKED].includes(user.status)) {
			user.refreshToken = null as any;
		}

		await this.userRepository.save(user);
		await this.audit(actor, 'Cập nhật người dùng', 'USER', userId, body?.reason || body?.restrictionReason || null);
		this.emitUserChanged(user, actor, 'updated');
		if ([UserStatus.BLOCKED, UserStatus.DELETED, UserStatus.LOCKED, UserStatus.TEMP_LOCKED].includes(user.status)) {
			this.revokeUserSession(userId, user.status);
		}
		return { message: 'Đã cập nhật người dùng', user: toClientUser(user) };
	}

	async getAdminDashboard(actor: any) {
		this.assertAdmin(actor);
		const [stats, users, reports] = await Promise.all([
			this.getAdminStats(actor),
			this.listUsers(actor, '', 8),
			this.listReports(actor, undefined, 8),
		]);
		return { ...stats, recentUsers: users.users, recentReports: reports.reports };
	}

	async getModeratorDashboard(actor: any) {
		this.assertStaff(actor);
		this.assertPermission(actor, 'manage_reports');
		const [reports, users] = await Promise.all([
			this.listReports(actor, undefined, 12),
			this.listUsers(actor, '', 12),
		]);
		return {
			reports: reports.reports,
			reportedUsers: users.users.filter((item: any) => ['restricted', 'warning', 'temp_locked', 'locked'].includes(String(item.accountStatus))),
			stats: {
				pendingReports: reports.reports.filter((item: any) => item.status === ReportStatus.PENDING).length,
				inReviewReports: reports.reports.filter((item: any) => item.status === ReportStatus.IN_REVIEW).length,
				resolvedReports: reports.reports.filter((item: any) => item.status === ReportStatus.RESOLVED).length,
			},
		};
	}

	async listModerators(actor: any) {
		this.assertAdmin(actor);
		const rows = await this.userRepository.find({ where: { role: UserRole.MODERATOR } });
		return { moderators: rows.map(toClientUser) };
	}

	async createModerator(actor: any, body: any) {
		this.assertAdmin(actor);
		const username = String(body?.username || '').trim();
		const password = String(body?.password || '');
		if (!username || !password) throw new BadRequestException('Tên đăng nhập và mật khẩu là bắt buộc');
		assertPasswordPolicy(password);
		const existing = await this.userRepository.findOne({ where: { username } });
		if (existing) throw new BadRequestException('Tên đăng nhập đã tồn tại');
		const bcrypt = await import('bcryptjs');
		const moderator = await this.userRepository.save(this.userRepository.create({
			username,
			displayName: body?.displayName || 'Kiểm duyệt viên',
			email: body?.email || null,
			phone: body?.phone || null,
			password: await bcrypt.hash(password, 10),
			avatarUrl: '',
			isVerified: true,
			refreshToken: null,
			role: UserRole.MODERATOR,
			status: UserStatus.ACTIVE,
			warningCount: 0,
			restrictionReason: null,
			lockedUntil: null,
			permissions: DEFAULT_MODERATOR_PERMISSIONS.join(','),
		}));
		await this.audit(actor, 'Tạo kiểm duyệt viên', 'USER', moderator.userId, username);
		return { message: 'Đã tạo kiểm duyệt viên', moderator: toClientUser(moderator) };
	}

	async deleteUser(actor: any, userId: number) {
		this.assertAdmin(actor);
		const user = await this.loadModerationTarget(actor, userId);
		user.status = UserStatus.DELETED;
		user.refreshToken = null as any;
		await this.userRepository.save(user);
		await this.audit(actor, 'Xóa tài khoản', 'USER', userId, user.username || user.displayName);
		this.emitUserChanged(user, actor, 'deleted');
		this.revokeUserSession(userId, UserStatus.DELETED);
		return { message: 'Đã xóa tài khoản', user: toClientUser(user) };
	}

	async updateModeratorPermissions(actor: any, userId: number, body: any) {
		this.assertAdmin(actor);
		const user = await this.loadModerationTarget(actor, userId);
		const nextRole = body?.role ? this.normalizeUserRole(body.role) : UserRole.MODERATOR;
		if (nextRole === UserRole.ADMIN) {
			throw new ForbiddenException('Không thể cấp quyền quản trị viên qua chức năng này');
		}
		user.role = nextRole;
		if (body?.accountStatus) user.status = this.normalizeUserStatus(body.accountStatus);
		if (body?.permissions !== undefined) {
			user.permissions = normalizePermissions(body.permissions, DEFAULT_MODERATOR_PERMISSIONS).join(',');
		}
		await this.userRepository.save(user);
		await this.audit(actor, 'Phân quyền kiểm duyệt viên', 'USER', userId, JSON.stringify(body || {}));
		return { message: 'Đã cập nhật quyền kiểm duyệt viên', moderator: toClientUser(user) };
	}

	async assignReport(actor: any, reportId: number, body: any) {
		this.assertAdmin(actor);
		const report = await this.reportRepository.findOne({ where: { reportId } });
		if (!report) throw new NotFoundException('Không tìm thấy báo cáo');
		report.assignedTo = Number(body?.assignedTo || body?.moderatorId || 0) || null;
		report.status = ReportStatus.IN_REVIEW;
		report.updatedAt = new Date();
		await this.reportRepository.save(report);
		await this.audit(actor, 'Phân công báo cáo', 'REPORT', reportId, `Giao cho #${report.assignedTo}`);
		const [enriched] = await this.enrichReports([report]);
		emitToStaff('report:queueUpdated', { report: enriched, actorId: actor?.id || null });
		emitToStaff('report:updated', { report: enriched, actorId: actor?.id || null });
		if (report.assignedTo) {
			emitToUser(report.assignedTo, 'report:assigned', { report: enriched });
		}
		return { message: 'Đã phân công báo cáo', report: enriched };
	}

	async listAuditLogs(actor: any, limit = 100) {
		this.assertAdmin(actor);
		const logs = await this.auditLogRepository.find({ order: { createdAt: 'DESC' }, take: Math.min(Math.max(Number(limit || 100), 1), 300) });
		return { logs };
	}

	async getSystemSettings(actor: any) {
		this.assertAdmin(actor);
		const { settings, updatedAt } = await this.systemSettingService.getAdminSettings();
		return {
			settings,
			updatedAt,
		};
	}

	async updateSystemSettings(actor: any, body: any) {
		this.assertAdmin(actor);
		const next = await this.systemSettingService.updateAdminSettings(body?.settings || body || {});
		await this.audit(actor, 'Cập nhật cấu hình hệ thống', 'SYSTEM_SETTING', 'admin_console', JSON.stringify(next));
		return { message: 'Đã cập nhật cấu hình hệ thống', settings: next };
	}

	async warnUser(actor: any, userId: number, reason?: string) {
		this.assertStaff(actor);
		this.assertPermission(actor, 'manage_users');
		const user = await this.loadModerationTarget(actor, userId);
		user.warningCount = Number(user.warningCount || 0) + 1;
		// Không hạ nhẹ trạng thái đang nặng hơn (hạn chế, tạm khóa...).
		if ([UserStatus.ACTIVE, UserStatus.WARNING].includes(user.status)) {
			user.status = UserStatus.WARNING;
		}
		user.restrictionReason = reason || 'Cảnh cáo bởi kiểm duyệt viên';
		await this.userRepository.save(user);
		await this.audit(actor, 'Cảnh cáo người dùng', 'USER', userId, user.restrictionReason);
		await this.notifyModerationAction(userId, 'Tài khoản của bạn đã bị cảnh cáo', user.restrictionReason, { action: 'warn' });
		this.emitUserChanged(user, actor, 'warn');
		return { message: 'Đã cảnh cáo người dùng', user: toClientUser(user) };
	}

	async restrictUser(actor: any, userId: number, reason?: string) {
		this.assertStaff(actor);
		this.assertPermission(actor, 'manage_users');
		const user = await this.loadModerationTarget(actor, userId);
		if (user.status === UserStatus.TEMP_LOCKED) {
			throw new BadRequestException('Tài khoản đang bị tạm khóa; hãy khôi phục trước khi đổi sang hạn chế');
		}
		user.status = UserStatus.RESTRICTED;
		user.restrictionReason = reason || 'Hạn chế bởi kiểm duyệt viên';
		await this.userRepository.save(user);
		await this.audit(actor, 'Hạn chế tài khoản', 'USER', userId, user.restrictionReason);
		await this.notifyModerationAction(userId, 'Tài khoản của bạn đã bị hạn chế', user.restrictionReason, { action: 'restrict' });
		this.emitUserChanged(user, actor, 'restrict');
		return { message: 'Đã hạn chế tài khoản', user: toClientUser(user) };
	}

	async tempLockUser(actor: any, userId: number, reason?: string) {
		this.assertStaff(actor);
		this.assertPermission(actor, 'manage_users');
		const user = await this.loadModerationTarget(actor, userId);
		user.status = UserStatus.TEMP_LOCKED;
		user.lockedUntil = new Date(Date.now() + 7 * 24 * 60 * 60 * 1000);
		user.restrictionReason = reason || 'Tạm khóa bởi kiểm duyệt viên';
		user.refreshToken = null as any;
		await this.userRepository.save(user);
		await this.audit(actor, 'Tạm khóa tài khoản', 'USER', userId, user.restrictionReason);
		await this.notifyModerationAction(userId, 'Tài khoản của bạn đã bị tạm khóa', `${user.restrictionReason}. Thời hạn khóa đến ${user.lockedUntil.toLocaleString('vi-VN')}.`, { action: 'temp_lock', lockedUntil: user.lockedUntil });
		this.emitUserChanged(user, actor, 'temp_lock');
		this.revokeUserSession(userId, UserStatus.TEMP_LOCKED);
		return { message: 'Đã tạm khóa tài khoản', user: toClientUser(user) };
	}

	async restoreUser(actor: any, userId: number) {
		this.assertStaff(actor);
		this.assertPermission(actor, 'manage_users');
		const user = await this.loadModerationTarget(actor, userId);
		user.status = UserStatus.ACTIVE;
		user.lockedUntil = null as any;
		user.restrictionReason = null as any;
		await this.userRepository.save(user);
		await this.audit(actor, 'Khôi phục tài khoản', 'USER', userId, 'Khôi phục bởi kiểm duyệt viên');
		await this.notifyModerationAction(userId, 'Tài khoản của bạn đã được khôi phục', 'Tài khoản đã trở lại trạng thái hoạt động bình thường.', { action: 'restore' });
		clearChatUserRevocation(userId);
		this.emitUserChanged(user, actor, 'restore');
		return { message: 'Đã khôi phục tài khoản', user: toClientUser(user) };
	}
}  
