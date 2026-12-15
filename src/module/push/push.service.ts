import { BadRequestException, Injectable, Logger } from '@nestjs/common';
import { InjectRepository } from '@nestjs/typeorm';
import { In, Repository } from 'typeorm';
import { PushToken } from './push-token.entity';
import { User } from '../user/user.entity';

const EXPO_PUSH_URL = 'https://exp.host/--/api/v2/push/send';
const EXPO_TOKEN = /^(ExponentPushToken|ExpoPushToken)\[[A-Za-z0-9_-]{10,}\]$/;
const MAX_TOKENS_PER_USER = 10;
const CHUNK = 100;

export type PushPayload = { title: string; body: string; data?: Record<string, unknown> };

/** Loại thông báo → cài đặt của người dùng quyết định có gửi push không. */
const SETTING_BY_TYPE: Record<string, 'notificationMessages' | 'notificationCalls'> = {
  message: 'notificationMessages',
  call_missed: 'notificationCalls',
  call: 'notificationCalls',
};

/**
 * Gửi push tới app mobile qua Expo Push API (mobile dùng expo-notifications).
 * Tắt bằng PUSH_ENABLED=false. EXPO_ACCESS_TOKEN (tùy chọn) khi bật "Enhanced Security" trên Expo.
 * Token hết hiệu lực (DeviceNotRegistered) bị xóa tự động.
 */
@Injectable()
export class PushService {
  private readonly logger = new Logger(PushService.name);

  constructor(
    @InjectRepository(PushToken, 'mariadb') private readonly tokenRepository: Repository<PushToken>,
    @InjectRepository(User, 'mariadb') private readonly userRepository: Repository<User>,
  ) {}

  private enabled() {
    return String(process.env.PUSH_ENABLED || '').toLowerCase() !== 'false';
  }

  async register(userId: number, token: string, platform?: string) {
    const value = String(token || '').trim();
    if (!EXPO_TOKEN.test(value)) throw new BadRequestException('Push token không hợp lệ');
    const now = new Date();
    const existing = await this.tokenRepository.findOne({ where: { token: value } });
    if (existing) {
      // Thiết bị đổi tài khoản → token chuyển sang người đăng nhập mới.
      existing.userId = userId;
      existing.platform = String(platform || existing.platform || 'unknown').slice(0, 16);
      existing.lastSeenAt = now;
      await this.tokenRepository.save(existing);
    } else {
      await this.tokenRepository.save(this.tokenRepository.create({ userId, token: value, platform: String(platform || 'unknown').slice(0, 16), createdAt: now, lastSeenAt: now }));
    }
    // Giữ tối đa 10 thiết bị gần nhất.
    const rows = await this.tokenRepository.find({ where: { userId }, order: { lastSeenAt: 'DESC' } });
    const stale = rows.slice(MAX_TOKENS_PER_USER);
    if (stale.length) await this.tokenRepository.delete(stale.map((r) => r.id));
    return { registered: true };
  }

  async unregister(userId: number, token: string) {
    await this.tokenRepository.delete({ userId, token: String(token || '').trim() });
    return { registered: false };
  }

  /** Xóa mọi token của user (đăng xuất mọi thiết bị, khóa tài khoản). */
  async unregisterAll(userId: number) {
    await this.tokenRepository.delete({ userId });
  }

  /** Gửi push theo loại thông báo, tôn trọng cài đặt "Thông báo tin nhắn/cuộc gọi" của người nhận. */
  async notify(userId: number, type: string, payload: PushPayload) {
    if (!this.enabled()) return { sent: 0 };
    const setting = SETTING_BY_TYPE[type];
    if (setting) {
      const user = await this.userRepository.findOne({ where: { userId }, select: ['userId', setting] as any });
      if (user && (user as any)[setting] === false) return { sent: 0 };
    }
    return this.sendToUsers([userId], { ...payload, data: { type, ...(payload.data || {}) } });
  }

  async sendToUsers(userIds: number[], payload: PushPayload) {
    if (!this.enabled() || !userIds.length) return { sent: 0 };
    const rows = await this.tokenRepository.find({ where: { userId: In(userIds) } });
    if (!rows.length) return { sent: 0 };
    let sent = 0;
    for (let i = 0; i < rows.length; i += CHUNK) {
      const batch = rows.slice(i, i + CHUNK);
      const messages = batch.map((row) => ({
        to: row.token,
        title: payload.title.slice(0, 100),
        body: payload.body.slice(0, 200),
        data: payload.data || {},
        sound: 'default',
        priority: 'high',
        channelId: 'default',
      }));
      try {
        const res = await fetch(EXPO_PUSH_URL, {
          method: 'POST',
          headers: {
            Accept: 'application/json',
            'Content-Type': 'application/json',
            ...(process.env.EXPO_ACCESS_TOKEN ? { Authorization: `Bearer ${process.env.EXPO_ACCESS_TOKEN}` } : {}),
          },
          body: JSON.stringify(messages),
          signal: AbortSignal.timeout(8000),
        });
        const json: any = await res.json().catch(() => ({}));
        const tickets: any[] = Array.isArray(json?.data) ? json.data : [];
        const dead: string[] = [];
        tickets.forEach((ticket, index) => {
          if (ticket?.status === 'ok') sent += 1;
          else if (ticket?.details?.error === 'DeviceNotRegistered') dead.push(batch[index].token);
        });
        if (dead.length) await this.tokenRepository.delete({ token: In(dead) });
      } catch (error) {
        this.logger.warn(`Gửi push lỗi: ${error instanceof Error ? error.message : error}`);
      }
    }
    return { sent };
  }
}
