import {
  CallHandler,
  ExecutionContext,
  HttpException,
  HttpStatus,
  Injectable,
  NestInterceptor,
  SetMetadata,
} from '@nestjs/common';
import { Reflector } from '@nestjs/core';
import { createHmac } from 'crypto';
import type { Observable } from 'rxjs';
import { getAccessTokenSecret } from '../auth/jwt-secrets';

/**
 * Giới hạn tần suất dùng chung (cửa sổ trượt, trong bộ nhớ — đủ cho một bản backend).
 * Gắn `@RateLimit('scope', max, windowSec)` lên route; RateLimitInterceptor (toàn cục) áp dụng.
 * Khóa theo user đã đăng nhập, khách thì theo IP (đã băm, không lưu IP thô).
 * Tắt bằng RATE_LIMIT_ENABLED=false.
 */
export type RateLimitRule = { scope: string; max: number; windowSec: number; by?: 'user' | 'ip' | 'user-or-ip' };

export const RATE_LIMIT_KEY = 'zchat:rate-limit';
export const RateLimit = (scope: string, max: number, windowSec: number, by: RateLimitRule['by'] = 'user-or-ip') =>
  SetMetadata(RATE_LIMIT_KEY, { scope, max, windowSec, by } satisfies RateLimitRule);

@Injectable()
export class RateLimitService {
  private readonly hits = new Map<string, number[]>();
  private lastPrune = Date.now();

  /** Ghi nhận 1 lượt; trả `retryAfterSec` > 0 nếu vượt giới hạn (lượt bị từ chối không được tính). */
  hit(key: string, max: number, windowSec: number, now = Date.now()): { allowed: boolean; remaining: number; retryAfterSec: number } {
    const windowMs = windowSec * 1000;
    const list = (this.hits.get(key) || []).filter((t) => now - t < windowMs);
    if (list.length >= max) {
      this.hits.set(key, list);
      return { allowed: false, remaining: 0, retryAfterSec: Math.max(1, Math.ceil((list[0] + windowMs - now) / 1000)) };
    }
    list.push(now);
    this.hits.set(key, list);
    this.prune(now);
    return { allowed: true, remaining: max - list.length, retryAfterSec: 0 };
  }

  reset() {
    this.hits.clear();
  }

  private prune(now: number) {
    if (now - this.lastPrune < 5 * 60 * 1000) return;
    this.lastPrune = now;
    // Bỏ khóa không còn lượt trong 1 giờ gần nhất.
    for (const [key, list] of this.hits) {
      if (!list.length || now - list[list.length - 1] > 3600 * 1000) this.hits.delete(key);
    }
  }
}

/** IP của client: địa chỉ đầu trong X-Forwarded-For (web BFF chuyển tiếp). Chỉ dùng để băm, không lưu/ghi log. */
export function clientIp(request: any): string {
  const forwarded = String(request?.headers?.['x-forwarded-for'] || '').split(',')[0].trim();
  return forwarded || String(request?.ip || request?.socket?.remoteAddress || 'unknown');
}

/** IP đã băm HMAC, dùng làm khóa giới hạn tần suất. */
export function clientIpKey(request: any): string {
  return createHmac('sha256', getAccessTokenSecret()).update(`ip:${clientIp(request)}`).digest('hex').slice(0, 32);
}

export function rateLimitKey(rule: RateLimitRule, request: any): string {
  const userId = Number(request?.user?.id || 0);
  if (rule.by === 'ip' || (rule.by !== 'user' && !userId)) return `${rule.scope}:ip:${clientIpKey(request)}`;
  return `${rule.scope}:u:${userId || 'anon'}`;
}

@Injectable()
export class RateLimitInterceptor implements NestInterceptor {
  constructor(
    private readonly reflector: Reflector,
    private readonly limiter: RateLimitService,
  ) {}

  intercept(context: ExecutionContext, next: CallHandler): Observable<unknown> {
    const rule = this.reflector.getAllAndOverride<RateLimitRule | undefined>(RATE_LIMIT_KEY, [context.getHandler(), context.getClass()]);
    if (!rule || String(process.env.RATE_LIMIT_ENABLED || '').toLowerCase() === 'false' || context.getType() !== 'http') {
      return next.handle();
    }
    const http = context.switchToHttp();
    const request = http.getRequest();
    const result = this.limiter.hit(rateLimitKey(rule, request), rule.max, rule.windowSec);
    const response = http.getResponse();
    response?.setHeader?.('X-RateLimit-Limit', String(rule.max));
    response?.setHeader?.('X-RateLimit-Remaining', String(result.remaining));
    if (!result.allowed) {
      response?.setHeader?.('Retry-After', String(result.retryAfterSec));
      throw new HttpException(
        { statusCode: 429, message: `Bạn thao tác quá nhanh. Vui lòng thử lại sau ${formatWait(result.retryAfterSec)}.`, retryAfter: result.retryAfterSec },
        HttpStatus.TOO_MANY_REQUESTS,
      );
    }
    return next.handle();
  }
}

function formatWait(seconds: number) {
  if (seconds < 60) return `${seconds} giây`;
  const minutes = Math.ceil(seconds / 60);
  return minutes < 60 ? `${minutes} phút` : `${Math.ceil(minutes / 60)} giờ`;
}
