import { Injectable, InternalServerErrorException } from "@nestjs/common";
import { InjectRepository } from "@nestjs/typeorm";
import { ObjectId } from "mongodb";
import { Repository } from "typeorm";
import { Notification } from "./notification.entity";
import { emitToUser } from "../../common/socket/chat-socket";
import { asMongo } from "../../common/database/mongo-query";
import { PushService } from "../push/push.service";

@Injectable()
export class NotificationService {
	constructor(
		@InjectRepository(Notification, 'mongodb')
		private readonly notificationRepository: Repository<Notification>,
		private readonly pushService: PushService,
	) {}

	private toSocketPayload(notification: Notification) {
		return {
			id: String((notification as any)._id),
			userId: Number(notification.userId),
			type: notification.type,
			title: notification.title,
			body: notification.body,
			meta: notification.meta || null,
			isRead: Boolean(notification.isRead),
			is_read: notification.isRead ? 1 : 0,
			createdAt: notification.createdAt,
			created_at: notification.createdAt instanceof Date ? notification.createdAt.toISOString() : String(notification.createdAt),
		};
	}

	async createNotification(payload: {
		userId: number;
		type: string;
		title: string;
		body: string;
		meta?: any;
	}) {
		const notification = await this.notificationRepository.save(
			this.notificationRepository.create({
				userId: Number(payload.userId),
				type: payload.type,
				title: payload.title,
				body: payload.body,
				meta: payload.meta || null,
				isRead: false,
				createdAt: new Date(),
			}),
		);
		emitToUser(Number(payload.userId), 'notification:new', {
			...this.toSocketPayload(notification),
		});
		// Push tới app mobile (không chờ, lỗi push không ảnh hưởng thông báo trong app).
		void this.pushService
			.notify(Number(payload.userId), payload.type, {
				title: payload.title,
				body: payload.body,
				data: { notificationId: String((notification as any)._id), ...(payload.meta && typeof payload.meta === 'object' ? payload.meta : {}) },
			})
			.catch(() => undefined);
		return notification;
	}

	async listByUser(userId: number, limit = 50) {
		try {
			const safeLimit = Math.min(Math.max(Number(limit || 50), 1), 200);
			const sorted = (await this.notificationRepository.find({
				where: { userId: Number(userId) } as any,
				order: { createdAt: 'DESC' },
				take: safeLimit,
			})) as any[];

			return {
				notifications: sorted.map((item: any) => ({
					id: String(item._id),
					userId: item.userId,
					type: item.type,
					title: item.title,
					body: item.body ?? '',
					meta: item.meta || null,
					meta_json: item.meta ? JSON.stringify(item.meta) : null,
					is_read: item.isRead ? 1 : 0,
					created_at: item.createdAt instanceof Date ? item.createdAt.toISOString() : String(item.createdAt),
				})),
			};
		} catch (error) {
			throw new InternalServerErrorException('Không thể tải thông báo');
		}
	}

	async markRead(userId: number, id: string) {
		try {
			const row = await this.notificationRepository.findOne({ where: { _id: new ObjectId(id) as any } });
			if (row && Number(row.userId) === Number(userId)) {
				row.isRead = true;
				await this.notificationRepository.save(row);
				emitToUser(Number(userId), 'notification:updated', this.toSocketPayload(row));
			}
		} catch {
			// non-critical: ignore DB errors for read marking
		}
		return { message: 'Đã đánh dấu đã đọc' };
	}

	async markUnread(userId: number, id: string) {
		try {
			const row = await this.notificationRepository.findOne({ where: { _id: new ObjectId(id) as any } });
			if (row && Number(row.userId) === Number(userId)) {
				row.isRead = false;
				await this.notificationRepository.save(row);
				emitToUser(Number(userId), 'notification:updated', this.toSocketPayload(row));
			}
		} catch {
			// non-critical: ignore DB errors for read marking
		}
		return { message: 'Đã đánh dấu chưa đọc' };
	}

	async markAllRead(userId: number) {
		try {
			await asMongo(this.notificationRepository).updateMany(
				{ userId: Number(userId), isRead: { $ne: true } },
				{ $set: { isRead: true } },
			);
			emitToUser(Number(userId), 'notification:all-read', { userId: Number(userId) });
		} catch {
			// non-critical: ignore DB errors for bulk read marking
		}
		return { message: 'Đã đánh dấu toàn bộ đã đọc' };
	}

	async deleteNotification(userId: number, id: string) {
		try {
			const row = await this.notificationRepository.findOne({ where: { _id: new ObjectId(id) as any } });
			if (row && Number(row.userId) === Number(userId)) {
				await this.notificationRepository.remove(row);
				emitToUser(Number(userId), 'notification:deleted', { id: String((row as any)._id), userId: Number(userId) });
			}
		} catch {
			// non-critical: ignore DB errors for deletion
		}
		return { message: 'Đã xóa thông báo' };
	}
}
